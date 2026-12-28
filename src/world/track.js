import { TERRAIN_TYPES } from "./terrain.js";
import { usePrimaryTerrainWithBlend } from "./terrain-blend-utils.js";
import { TrackPaint } from "./paint-grid.js";
import { convertZonesToPaint } from "./paint-migration.js";
import { tunnelCutReach, cutTunnelHeight } from "./tunnel-geometry.js";
import {
  TERRAIN_FEATURES,
  insideTerrainShape,
  isTerrainShape,
  isWaterShape,
  withRoughness,
  ROUGHNESS_JITTER_AMPLITUDE,
  roughnessNoise,
  getTunnelPath,
} from "./terrain-features.js";
import { createIceSampler } from "../objects/water-field.js";
import { DEFAULT_BORDER_WALL, isBuriedInBorderWall } from "../objects/BorderWall.js";

const TRACK_SCHEMA_VERSION = 4;

const TERRAIN_BY_NAME = new Map(Object.values(TERRAIN_TYPES).map((type) => [type.name, type]));

// How far the ground extends past the editable area on each side. Height fades to
// flat across exactly this strip (see HEIGHT_BLEND_OUTER in getHeightAt), so the
// two are the same number by definition, not by coincidence.
const GROUND_BORDER = 10;

// Outside-border strip between the track edge and the perimeter wall: the
// breakup there is a fraction of full roughness, and the ground rises into a
// berm against the wall. BERM_START is the fraction of the strip (0 = track
// edge, 1 = wall) where the rise begins.
const BORDER_JITTER_SCALE = 0.35;
const BORDER_BERM_HEIGHT = 1.5;
const BORDER_BERM_START = 0.3;

// Ground lattice density. GROUND_CELL_TARGET is the world-space spacing between
// terrain vertices, and it is the hard floor on terrain detail: the mesh samples
// the analytic height field at these points and nothing narrower survives. A
// feature under ~2 cells wide aliases into pyramids (one lone displaced vertex
// renders as a cell-sized pyramid whose height depends on where the vertex
// happened to land inside it); ~4 cells reads as smooth. So the smallest hill
// that can look like a hill is roughly 2x this, and a good one 4x.
//
// Costs scale with the vertex count, i.e. quadratically as this shrinks. Halving
// it quadruples: editor rebuild time, the Havok collision mesh, and the water
// field lattice (water-field.js derives its own grid from this). Measured on a
// 180x180 ground, a full terrain rebuild is ~5ms at cell 2.81 and ~38ms at cell
// 1.0; per-tick drag cost stays far smaller because the editor only re-samples
// the edited feature's bounds.
const GROUND_CELL_TARGET = 1.0;
// Guard rail for very large tracks — past this the vertex count wins regardless
// of the target, and cells simply get coarser.
const GROUND_SUBDIVISIONS_MAX = 256;

// Point-list feature types that are meaningless with zero points. Loaded tracks
// strip any of these that carry an empty `points` array (see Track.fromJSON).
const EMPTY_STRIP_TYPES = new Set(['terrainPath', 'polyWall', 'polyCurb', 'polyHill', 'aiPath', 'tunnel']);

function getFeatureSerializationPriority(feature) {
  if (!feature || typeof feature !== 'object') return 10;
  if (feature.type === 'meshGrid') return 0;
  if (feature.type === 'bridgeMesh') return 1;
  if (feature.type === 'driveBox') return 1;
  return 10;
}

/**
 * Track system for defining 3D terrain layouts with different surface types
 * Tracks are composed of features (ridges, hills, valleys, jumps, etc.)
 */

export class Track {
  constructor(name = "Untitled Track", width = 160, depth = 160) {
    this.schemaVersion = TRACK_SCHEMA_VERSION;
    this.name = name;
    this.id = name.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]+/g, '');
    this.hidden = true;
    this.packId = null;
    // Procedural dirt-chunk scatter (off-road dressing). On by default; turn off
    // for on-road / paved tracks.
    this.dirtChunks = true;
    // Procedural grass-blade scatter — the same dressing, but only over grass
    // terrain. On by default; a no-op on tracks with no grass.
    this.grassBlades = true;
    // When true, driving off the track perimeter into the surrounding dead space
    // triggers the out-of-bounds countdown/respawn (in addition to any explicit
    // out-of-bounds zones). Off by default.
    this.oobDeadSpace = false;
    // Perimeter wall appearance (see src/objects/BorderWall.js). Turn `enabled`
    // off for open tracks with no visible boundary.
    this.borderWall = { ...DEFAULT_BORDER_WALL };
    this.width = width;
    this.depth = depth;
    this.features = [];
    // Drawn with the editor's brush. Lies on top of every feature's terrain.
    this.paint = new TrackPaint();
    this.defaultTerrainType = TERRAIN_TYPES.PACKED_DIRT;
    this.borderTerrainType = TERRAIN_TYPES.PACKED_DIRT;
    this.image = null;
    // Some tracks' terrain only works one way (a one-way descent, a jump with
    // no landing from the other side, etc.) — false excludes them from reverse
    // selection entirely. Doesn't affect this.features; see setReverse().
    this.allowReverse = true;
    // Arena/indoor tracks use the 4 stadium corner floodlights during the day
    // (no sun); every other track defaults to a single directional sun, which
    // reads better on open outdoor terrain. See applyDisplaySettings
    // in scene-lighting.js.
    this.stadiumLighting = false;
    this._reverse = false;
    // See setWeather().
    this.weather = "clear";
    this.weatherSeed = 0;
    // In winter, the frozen water (createIceSampler); otherwise null.
    this._ice = null;
  }

  /**
   * Switches between the track's forward and reverse feature layout. A feature
   * may opt into reverse-only behaviour with:
   *   - `reverseOverride: {...}` — shallow-merged onto the feature when reversed
   *     (e.g. `{ rotation: 210 }` to turn a ramp around).
   *   - `forwardOnly: true` — dropped when reversed ("removed in reverse").
   *   - `reverseOnly: true` — only exists when reversed ("added in reverse").
   * Nothing is cached — getFeatures()/getHeightAt()/getTerrainTypeAt() all read
   * `features` live against this flag, so edits made to `features` (the editor
   * mutates it directly, all over the place, with no single funnel) are always
   * picked up without needing to call this again.
   */
  setReverse(reverse) {
    this._reverse = !!reverse;
    return this;
  }

  /**
   * Per-race weather: "clear", "rain" or "winter" (WEATHERS in constants.js).
   *
   * Rain wets the terrain grid and scatters puddles, placed by `seed`, when the
   * grid is built (see puddles.js).
   *
   * Winter freezes the track's water: getHeightAt()/getTerrainTypeAt() then
   * answer with the ice sheet, so the ground mesh, physics and AI all treat it as ground.
   * Call after setReverse(). The water levels are read once here, so later edits
   * to `features` need another call.
   */
  setWeather(weather, seed = 0) {
    this.weather = weather;
    this.weatherSeed = seed;
    this._ice = weather === "winter" ? createIceSampler(this) : null;
    return this;
  }

  get isWinter() {
    return this.weather === "winter";
  }

  get isRaining() {
    return this.weather === "rain";
  }

  get isReversed() {
    return this._reverse;
  }

  /**
   * Direction-aware view of one feature: null if it doesn't exist in the
   * active direction (forwardOnly/reverseOnly), otherwise the feature itself
   * or — only when reversed with a reverseOverride — a shallow-merged clone.
   * The hot-path terrain queries use this directly against live `features` to
   * avoid materializing a whole extra array on every call.
   */
  _resolveFeature(feature) {
    if (this._reverse) {
      if (feature.forwardOnly) return null;
      return feature.reverseOverride ? { ...feature, ...feature.reverseOverride } : feature;
    }
    return feature.reverseOnly ? null : feature;
  }

  /** The feature list for the active direction — what SceneBuilder should
   *  iterate instead of `features` directly. Resolved fresh each call (cheap;
   *  only called at scene-build time, never per-frame). */
  getFeatures() {
    const out = [];
    for (const feature of this.features) {
      const resolved = this._resolveFeature(feature);
      if (resolved) out.push(resolved);
    }
    return out;
  }

  /**
   * Dimensions of the ground mesh for this track: the playable area plus its
   * border, and how finely the mesh is subdivided across it.
   *
   * SceneBuilder builds the mesh from these numbers and the water builder samples
   * heights on exactly this lattice, so shorelines land where the drawn terrain
   * actually is rather than where the analytic field says it would be if the mesh
   * were smooth. Both need the same answer, so it lives with the track rather
   * than in either of them.
   */
  getGroundLattice() {
    const width = (this.width ?? 160) + GROUND_BORDER * 2;
    const depth = (this.depth ?? 160) + GROUND_BORDER * 2;
    const subdivisions = Math.max(32, Math.min(
      GROUND_SUBDIVISIONS_MAX,
      Math.round(Math.max(width, depth) / GROUND_CELL_TARGET),
    ));
    return { width, depth, subdivisions };
  }

  // Add a checkpoint gate for racing
  // heading is in radians (0 = facing +Z, PI/2 = facing +X)
  // checkpointNumber: optional number for ordered checkpoints (1, 2, 3, etc.)
  addCheckpoint(centerX, centerZ, heading, width = 8, checkpointNumber = null) {
    this.features.push({
      type: "checkpoint",
      centerX,
      centerZ,
      heading,
      width,
      checkpointNumber,
      passed: false, // Track if checkpoint has been passed
    });
    return this;
  }

  getTerrainSlopeAt(x, z, heading, fwdSlopeDist = 1.0, offset = 0) {
    const ox = x + Math.sin(heading) * offset;
    const oz = z + Math.cos(heading) * offset;
    const hx = ox + Math.sin(heading) * fwdSlopeDist;
    const hz = oz + Math.cos(heading) * fwdSlopeDist;
    const hbx = ox - Math.sin(heading) * fwdSlopeDist;
    const hbz = oz - Math.cos(heading) * fwdSlopeDist;

    const slopeRad = Math.atan2(
      this.getHeightAt(hx, hz) - this.getHeightAt(hbx, hbz),
      fwdSlopeDist * 2
    );
    const slopeDeg = slopeRad * 180 / Math.PI;
    return slopeDeg;
  }

  // Height of the surface at a world position: the ground, or in winter the ice
  // over any water there.
  getHeightAt(x, z) {
    const bed = this.getBedHeightAt(x, z);
    return this._ice ? Math.max(bed, this._ice.heightAt(x, z)) : bed;
  }

  // Get the ground height at a world position, under any water. `skip` optionally drops features from the
  // sum — the water builder uses it to read the ambient ground under a pool with
  // the pool itself, and anything sitting inside it, taken out.
  //
  // The additive features' sum (_uncutHeightAt), then each tunnel's cuttings,
  // which cap it rather than add to it (see tunnel-geometry.js).
  getBedHeightAt(x, z, skip = null) {
    let h = this._uncutHeightAt(x, z, skip);
    for (const feature of this.features) {
      if (feature?.type !== "tunnel") continue;
      if (skip !== null && skip(feature)) continue;
      const tp = getTunnelPath(feature);
      if (!tp) continue;
      const reach = tunnelCutReach(feature);
      if (x < tp.minX - reach || x > tp.maxX + reach || z < tp.minZ - reach || z > tp.maxZ + reach) continue;
      h = cutTunnelHeight(tp, feature, x, z, h, () => {
        const { path } = tp;
        const end = path[path.length - 1];
        return [this._uncutHeightAt(path[0].x, path[0].z, skip), this._uncutHeightAt(end.x, end.z, skip)];
      });
    }
    return h;
  }

  _uncutHeightAt(x, z, skip = null) {
    let totalHeight = 0;
    const rough = this.paint.roughness.blendAt(x, z);
    if (rough) totalHeight = roughnessNoise(x, z) * ROUGHNESS_JITTER_AMPLITUDE * rough;

    for (const raw of this.features) {
      const feature = this._resolveFeature(raw);
      if (!feature) continue;
      if (skip !== null && skip(feature)) continue;
      const shape = TERRAIN_FEATURES[feature.type];
      if (!shape?.heightAt) continue;
      const height = shape.heightAt(feature, x, z);
      // Painted roughness replaces the bumps of the shapes under it.
      totalHeight += height && isTerrainShape(feature) ? height * (1 - this.paint.roughness.coverAt(x, z)) : height;
    }

    // Fade height from the editable boundary through the full outside border area
    // so elevation transitions smoothly to flat terrain.
    const halfW = (this.width ?? 160) / 2;
    const halfD = (this.depth ?? 160) / 2;
    const HEIGHT_BLEND_INNER = 0;
    const HEIGHT_BLEND_OUTER = GROUND_BORDER;
    const signedDistToEdge = Math.min(halfW - Math.abs(x), halfD - Math.abs(z));

    let blendedHeight;
    if (signedDistToEdge >= HEIGHT_BLEND_INNER) {
      blendedHeight = totalHeight;
    } else if (signedDistToEdge <= -HEIGHT_BLEND_OUTER) {
      blendedHeight = 0;
    } else {
      const span = HEIGHT_BLEND_INNER + HEIGHT_BLEND_OUTER;
      const t = (signedDistToEdge + HEIGHT_BLEND_OUTER) / span;
      const blend = Math.max(0, Math.min(1, t));
      blendedHeight = totalHeight * blend;
    }

    // Add subtle vertical breakup in the outside border strip so the border
    // is less uniformly flat while keeping the track edge transition smooth.
    // Skipped with no perimeter wall: the outskirt plain (src/objects/Outskirts.js)
    // butts against the mesh edge at y = 0, and jitter there would open a
    // ragged seam along the whole boundary.
    if (signedDistToEdge < 0 && this.borderWall?.enabled !== false) {
      const borderT = Math.max(0, Math.min(1, -signedDistToEdge / HEIGHT_BLEND_OUTER));
      const jitterMask = Math.max(0, Math.min(1, (borderT - 0.2) / 0.8));
      blendedHeight += roughnessNoise(x, z) * ROUGHNESS_JITTER_AMPLITUDE * BORDER_JITTER_SCALE * jitterMask;
      // Dirt piled against the wall: flat at the track edge, curving up to
      // BORDER_BERM_HEIGHT where the ground meets the wall.
      const bermT = Math.max(0, Math.min(1, (borderT - BORDER_BERM_START) / (1 - BORDER_BERM_START)));
      blendedHeight += BORDER_BERM_HEIGHT * bermT * bermT;
    }

    return blendedHeight;
  }

  // Get the terrain type at a world position (returns null if not specified)
  getTerrainTypeAt(x, z) {
    const painted = this._paintedTerrainTypeAt(x, z);
    if (!this._ice) return painted;
    if (this._ice.heightAt(x, z) > this.getBedHeightAt(x, z)) return TERRAIN_TYPES.ICE;
    // Puddles freeze where they lie.
    if (this.hasPuddleAt(x, z) && !this._ice.covers(x, z)) return TERRAIN_TYPES.ICE;
    if ((painted?.name ?? painted) !== "water") return painted;
    // Water paint: a pool's dry banks are bare ground; anywhere else it's
    // standing in for water, so it freezes.
    return this._ice.covers(x, z) ? TERRAIN_TYPES.PACKED_DIRT : TERRAIN_TYPES.ICE;
  }

  _paintedTerrainTypeAt(x, z) {
    const type = this._unroughenedTerrainTypeAt(x, z);
    const roughness = this.paint.roughness.at(x, z);
    return roughness === undefined || !type ? type : withRoughness(type, roughness);
  }

  /** Whether the track has puddles of its own, dry weather or not. */
  get hasPuddles() {
    return !this.paint.water.isEmpty || this.features.some(isWaterShape);
  }

  /** Whether a puddle was put here, by the brush or by a terrain shape of water. */
  hasPuddleAt(x, z) {
    return !!this.paint.water.at(x, z) || !!this.waterShapeAt(x, z);
  }

  /** The water shape showing at a point: the one no terrain was laid over. Or undefined. */
  waterShapeAt(x, z) {
    if (!this.features.some(isWaterShape) || this.paint.terrain.at(x, z)) return undefined;
    for (let i = this.features.length - 1; i >= 0; i--) {
      const f = this._resolveFeature(this.features[i]);
      if (!f?.terrainType) continue;
      if (isWaterShape(f)) {
        if (insideTerrainShape(f, x, z) >= 0) return f;
      } else if (TERRAIN_FEATURES[f.type]?.terrainAt?.(f, x, z)) return undefined;
    }
    return undefined;
  }

  // The type before any painted roughness.
  _unroughenedTerrainTypeAt(x, z) {
    const brushed = TERRAIN_BY_NAME.get(this.paint.terrain.at(x, z));
    if (brushed) return brushed;

    // Check features in reverse order so later additions take priority
    for (let i = this.features.length - 1; i >= 0; i--) {
      const feature = this._resolveFeature(this.features[i]);
      if (!feature) continue;

      if (!feature.terrainType) continue;

      const terrainType = TERRAIN_FEATURES[feature.type]?.terrainAt?.(feature, x, z);
      if (terrainType) return terrainType;
    }

    const halfW = (this.width ?? 160) / 2;
    const halfD = (this.depth ?? 160) / 2;

    // Blend across the full border transition zone around the editable area:
    // inside the edge + outside the edge. This avoids a hard ring where border
    // terrain starts and gives the shader enough gradient to smooth the seam.
    const BORDER_BLEND_INNER = 10;
    const BORDER_BLEND_OUTER = 10;
    const signedDistToEdge = Math.min(halfW - Math.abs(x), halfD - Math.abs(z));

    const useDefaultTerrain = usePrimaryTerrainWithBlend(
      x,
      z,
      signedDistToEdge,
      BORDER_BLEND_INNER,
      BORDER_BLEND_OUTER
    );
    return useDefaultTerrain
      ? this.defaultTerrainType
      : (this.borderTerrainType ?? this.defaultTerrainType);
  }

  /**
   * Widen a dirty-height region (e.g. the union of a feature's
   * getFeatureHeightBounds before and after an edit) for tunnels: a tunnel's
   * floor follows the ground at its two ends, so an edit touching either end
   * re-cuts the whole tunnel. Tunnels read the uncut ground there, so one pass
   * is enough. Returns `region` itself when nothing needs widening.
   */
  expandHeightRegionForTunnels(region) {
    if (!region) return region;
    let out = region;
    const inside = (p) => p.x >= region.minX && p.x <= region.maxX && p.z >= region.minZ && p.z <= region.maxZ;
    for (const feature of this.features) {
      if (feature?.type !== "tunnel") continue;
      const path = getTunnelPath(feature)?.path;
      if (!path || !(inside(path[0]) || inside(path[path.length - 1]))) continue;
      const b = this.getFeatureHeightBounds(feature);
      out = {
        minX: Math.min(out.minX, b.minX), maxX: Math.max(out.maxX, b.maxX),
        minZ: Math.min(out.minZ, b.minZ), maxZ: Math.max(out.maxZ, b.maxZ),
      };
    }
    return out;
  }

  // World-space AABB of a feature's height contribution, matching the
  // getHeightAt early-out bounds. Returns { minX, maxX, minZ, maxZ }, or null
  // when the feature's reach can't be bounded (legacy full-track meshGrids,
  // non-height feature types) — callers must treat null as "everywhere".
  getFeatureHeightBounds(feature) {
    return TERRAIN_FEATURES[feature?.type]?.heightBounds(feature) ?? null;
  }

  // Serialize track to JSON string
  toJSON() {
    // Deep clone features, convert terrainType objects to names, and emit
    // drive surfaces first so runtime reconstruction sees their surfaces before
    // walls/curbs that may sample them while building.
    const serializedFeatures = this.features
      .map((feature, index) => ({ feature, index }))
      .sort((a, b) => {
        const priorityDiff = getFeatureSerializationPriority(a.feature) - getFeatureSerializationPriority(b.feature);
        return priorityDiff !== 0 ? priorityDiff : a.index - b.index;
      })
      .map(({ feature }) => {
        const serialized = { ...feature };
        if (feature.terrainType && typeof feature.terrainType === 'object') {
          // Convert terrainType object to just the name
          serialized.terrainType = feature.terrainType.name;
        }
        return serialized;
      });

    return JSON.stringify({
      schemaVersion: this.schemaVersion ?? TRACK_SCHEMA_VERSION,
      id: this.id,
      packId: this.packId,
      hidden: this.hidden,
      dirtChunks: this.dirtChunks,
      grassBlades: this.grassBlades,
      oobDeadSpace: this.oobDeadSpace,
      allowReverse: this.allowReverse,
      stadiumLighting: this.stadiumLighting,
      borderWall: { ...DEFAULT_BORDER_WALL, ...(this.borderWall ?? {}) },
      name: this.name,
      image: this.image ?? undefined,
      width: this.width,
      depth: this.depth,
      defaultTerrainType: this.defaultTerrainType?.name ?? 'packed_dirt',
      borderTerrainType: this.borderTerrainType?.name ?? this.defaultTerrainType?.name ?? 'packed_dirt',
      wear: this.wear ?? undefined,
      paint: this.paint,
      features: serializedFeatures,
    }, null, 2);
  }

  // Load track from JSON string
  static fromJSON(jsonString) {
    const data = JSON.parse(jsonString);
    const track = new Track(data.name, data.width ?? 160, data.depth ?? 160);
    track.schemaVersion = Number.isFinite(data.schemaVersion)
      ? data.schemaVersion
      : 1;
    track.image = data.image ?? null;
    track.id = data.id ?? track.id;
    track.packId = data.packId ?? track.packId;
    track.hidden = data.hidden ?? track.hidden;
    track.dirtChunks = data.dirtChunks ?? track.dirtChunks;
    track.grassBlades = data.grassBlades ?? track.grassBlades;
    track.oobDeadSpace = data.oobDeadSpace ?? track.oobDeadSpace;
    // Tracks saved before reverse existed had no way to opt out, and were all
    // driven forward-only anyway, so defaulting missing data to true (via the
    // constructor's default) reproduces that with no behaviour change.
    track.allowReverse = data.allowReverse ?? track.allowReverse;
    // Tracks saved before stadiumLighting existed default to false (sun), the
    // new default day lighting; arena tracks that actually want the old
    // corner-floodlight look need to opt in explicitly via the editor.
    track.stadiumLighting = data.stadiumLighting ?? track.stadiumLighting;
    // Tracks saved before the perimeter-wall options existed fall back to the
    // defaults, which reproduce the original grey wall.
    track.borderWall = { ...DEFAULT_BORDER_WALL, ...(data.borderWall ?? {}) };
    if (data.defaultTerrainType) {
      const key = Object.keys(TERRAIN_TYPES).find(
        k => TERRAIN_TYPES[k].name === data.defaultTerrainType
      );
      if (key) track.defaultTerrainType = TERRAIN_TYPES[key];
    }

    const borderKey = Object.keys(TERRAIN_TYPES).find(
      k => TERRAIN_TYPES[k].name === data.borderTerrainType
    );
    if (borderKey) {
      track.borderTerrainType = TERRAIN_TYPES[borderKey];
    } else {
      track.borderTerrainType = track.defaultTerrainType;
    }

    // Convert features and map terrainType names to TERRAIN_TYPES objects
    if (data.wear && typeof data.wear === 'object') {
      track.wear = { ...data.wear };
    }

    track.paint = TrackPaint.fromJSON(data.paint);

    // v3: squareHill's transition band moved from outside the rect to inside it,
    // so `width`/`depth` now mean the whole footprint instead of just the flat
    // top. Folding the old skirt into the size reproduces the previous shape
    // exactly — same footprint, same flat top, same band — so tracks authored
    // before the change render identically.
    const foldSquareHillSkirt = track.schemaVersion < 3;

    const features = (data.features || []).filter(f => !isBuriedInBorderWall(f, track));
    track.features = features.map(feature => {
      const loaded = { ...feature };

      if (foldSquareHillSkirt && loaded.type === 'squareHill') {
        const t = loaded.transition ?? 4;
        const priorWidth = loaded.width;
        loaded.width = priorWidth + t * 2;
        loaded.depth = (loaded.depth ?? priorWidth) + t * 2;
      }

      // Migrate legacy terrainRect / terrainCircle to unified terrain+shape format
      if (loaded.type === 'terrainRect') {
        loaded.type  = 'terrain';
        loaded.shape = 'rect';
      } else if (loaded.type === 'terrainCircle') {
        loaded.type  = 'terrain';
        loaded.shape = 'circle';
      }

      // Backwards compat for terrain shapes using 'radius' instead of width/depth.
      // Action zones legitimately use 'radius' as their circular size, so they
      // are excluded — otherwise their radius would be stripped on load.
      if (loaded.type !== 'actionZone' && loaded.shape === 'circle' && loaded.radius !== undefined) {
        loaded.width = loaded.radius * 2;
        loaded.depth = loaded.radius * 2;
        loaded.rotation = 0;
        delete loaded.radius;
      }

      if (feature.terrainType && typeof feature.terrainType === 'string') {
        // Convert terrainType name string to TERRAIN_TYPES object
        const terrainKey = Object.keys(TERRAIN_TYPES).find(
          key => TERRAIN_TYPES[key].name === feature.terrainType
        );
        loaded.terrainType = terrainKey ? TERRAIN_TYPES[terrainKey] : null;
      }
      return loaded;
    });

    // Drop degenerate point-list features left behind with zero points — e.g.
    // picking a placement tool (Terrain Path / Poly Wall / Poly Curb) from the
    // Add menu then pressing Esc before dropping any point. They build and
    // render nothing (every builder guards on points.length), so they are pure
    // litter in the saved JSON. Stripping on load heals existing tracks; the
    // cleaned set is persisted on the next save.
    track.features = track.features.filter(f =>
      !(EMPTY_STRIP_TYPES.has(f.type) && Array.isArray(f.points) && f.points.length === 0)
    );

    // v4: out of bounds, slow and speed boost zones became paint.
    convertZonesToPaint(track);

    // Migrations above have brought the in-memory track up to date, so the next
    // save records the current schema rather than re-running them on reload.
    track.schemaVersion = TRACK_SCHEMA_VERSION;

    return track;
  }

  // Clone this track
  clone() {
    return Track.fromJSON(this.toJSON());
  }
}
