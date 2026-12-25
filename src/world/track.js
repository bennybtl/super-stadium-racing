import { TERRAIN_TYPES } from "./terrain.js";
import { expandPolyline, isPointInPolygon, distToPolyline, polylineEndTaper } from "../utils/polyline-utils.js";
import {
  getHillEllipseParams,
  hillRadiusScale,
  toSquareHillLocal,
  getPolyHillWarp,
  warpPolyHillPoint,
  getSquareHillParams,
  getPolyHillHalfWidth,
  toFeatureLocal as getHillLocalCoords,
  rotateToLocal,
  edgeFalloff,
  getEdgeShape,
} from "./feature-geometry.js";
import { usePrimaryTerrainWithBlend } from "./terrain-blend-utils.js";
import { tunnelPath, tunnelCutReach, cutTunnelHeight } from "./tunnel-geometry.js";
import { createIceSampler } from "../objects/water-field.js";
import { DEFAULT_BORDER_WALL } from "../objects/BorderWall.js";

const TRACK_SCHEMA_VERSION = 3;

// How far the ground extends past the editable area on each side. Height fades to
// flat across exactly this strip (see HEIGHT_BLEND_OUTER in getHeightAt), so the
// two are the same number by definition, not by coincidence.
const GROUND_BORDER = 10;

// Max vertical breakup a fully-rough (roughness = 1) area adds to the ground
// mesh, in metres. Shared by the outside-border breakup and terrain-region
// roughness (see ROUGHNESS_NOISE below) so both read as the same kind of
// "rough ground" at the same knob value.
const ROUGHNESS_JITTER_AMPLITUDE = 1.0;

// Outside-border strip between the track edge and the perimeter wall: the
// breakup there is a fraction of full roughness, and the ground rises into a
// berm against the wall. BERM_START is the fraction of the strip (0 = track
// edge, 1 = wall) where the rise begins.
const BORDER_JITTER_SCALE = 0.35;
const BORDER_BERM_HEIGHT = 1.5;
const BORDER_BERM_START = 0.3;

// Deterministic pseudo-noise in [-1, 1], world-space so it holds still under
// re-bakes. Two offset sine lattices avoid the axis-aligned banding a single
// one shows.
function ROUGHNESS_NOISE(x, z) {
  const n1 = Math.sin((x + 31.7) * 0.37 + (z - 17.3) * 0.53) * 43758.5453;
  const n2 = Math.sin((x - 11.1) * 0.91 - (z + 23.9) * 0.41) * 24634.6345;
  return ((n1 - Math.floor(n1)) * 2 - 1) * 0.65 + ((n2 - Math.floor(n2)) * 2 - 1) * 0.35;
}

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

// Inverse of a bilinear map: given a point (px,pz) and the four corners of a
// (possibly non-rectangular) quad in order a=(u0,v0), b=(u1,v0), c=(u1,v1),
// d=(u0,v1), return the {u,v} in [0,1]² that the bilinear patch maps to the
// point, or null if the quad is degenerate. Used to sample warped mesh-grid
// quads once control points carry per-point x/z offsets — the regular
// divide-to-invert shortcut only works on an axis-aligned lattice.
// Ref: Inigo Quilez, "inverse bilinear interpolation".
function invBilinear(px, pz, ax, az, bx, bz, cx, cz, dx, dz) {
  const ex = bx - ax, ez = bz - az;   // edge a→b  (u direction at v=0)
  const fx = dx - ax, fz = dz - az;   // edge a→d  (v direction at u=0)
  const gx = ax - bx + cx - dx, gz = az - bz + cz - dz; // bilinear twist
  const hx = px - ax, hz = pz - az;
  const cross = (ux, uz, vx, vz) => ux * vz - uz * vx;
  const k2 = cross(gx, gz, fx, fz);
  const k1 = cross(ex, ez, fx, fz) + cross(hx, hz, gx, gz);
  const k0 = cross(hx, hz, ex, ez);

  // Given v, recover u from h = u(e + v·g) + v·f, using whichever component has
  // the larger denominator for numerical stability.
  const solveU = (vv) => {
    const denX = ex + gx * vv, denZ = ez + gz * vv;
    if (Math.abs(denX) >= Math.abs(denZ)) {
      return Math.abs(denX) < 1e-12 ? null : (hx - fx * vv) / denX;
    }
    return Math.abs(denZ) < 1e-12 ? null : (hz - fz * vv) / denZ;
  };

  let u, v;
  if (Math.abs(k2) < 1e-9) {
    // Parallel edges → the twist term vanishes, leaving a linear equation.
    if (Math.abs(k1) < 1e-12) return null;
    v = -k0 / k1;
    u = solveU(v);
    if (u === null) return null;
  } else {
    let disc = k1 * k1 - 4 * k0 * k2;
    if (disc < 0) return null;
    disc = Math.sqrt(disc);
    const ik2 = 0.5 / k2;
    v = (-k1 - disc) * ik2;
    u = solveU(v);
    if (u === null || u < -1e-4 || u > 1 + 1e-4 || v < -1e-4 || v > 1 + 1e-4) {
      v = (-k1 + disc) * ik2;
      u = solveU(v);
      if (u === null) return null;
    }
  }
  return { u, v };
}

// Per-feature cache of expanded (rounded-corner) polylines + their bounding box.
// getHeightAt/getTerrainTypeAt run this thousands of times per editor drag; the
// WeakMap key is the feature object, so entries are dropped automatically when a
// track is discarded and nothing leaks into toJSON (unlike a property on the
// feature). See _getExpandedPolyline.
const _polylineExpansionCache = new WeakMap();
// Same, for a tunnel's centreline path (tunnelPath) and its bounding box.
const _tunnelPathCache = new WeakMap();

// Cheap fingerprint of a control-point list. Changes whenever any coordinate,
// per-point radius, uniform radius, point count, or closed-ness changes, so the
// cached expansion self-invalidates the moment an editor drags a point.
function _polylineFingerprint(points, closed, extra = 0) {
  let h = points.length * 131.071 + (closed ? 0.5 : 0) + (extra ?? 0) * 7.31;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    h += (p.x ?? 0) * (12.9898 + i * 0.017)
       + (p.z ?? 0) * (78.233 + i * 0.029)
       + (p.radius ?? 0) * 3.71;
  }
  return h;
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
      const tp = this._getTunnelPath(feature);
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

  // Cached tunnelPath + its bounding box, keyed on the feature and invalidated
  // by a fingerprint of its points (including their pinned floor heights).
  _getTunnelPath(feature) {
    const points = feature.points ?? [];
    let pinned = 0;
    for (let i = 0; i < points.length; i++) {
      if (Number.isFinite(points[i].floorY)) pinned += (points[i].floorY + 1000) * (1.37 + i * 0.011);
    }
    const key = _polylineFingerprint(points, false, pinned);
    const cached = _tunnelPathCache.get(feature);
    if (cached && cached.key === key) return cached.tp;
    const tp = tunnelPath(feature);
    if (tp) {
      tp.minX = Math.min(...tp.path.map((p) => p.x)); tp.maxX = Math.max(...tp.path.map((p) => p.x));
      tp.minZ = Math.min(...tp.path.map((p) => p.z)); tp.maxZ = Math.max(...tp.path.map((p) => p.z));
    }
    _tunnelPathCache.set(feature, { key, tp });
    return tp;
  }

  _uncutHeightAt(x, z, skip = null) {
    let totalHeight = 0;

    for (const raw of this.features) {
      const feature = this._resolveFeature(raw);
      if (!feature) continue;
      if (skip !== null && skip(feature)) continue;
      switch (feature.type) {
        case "hill": {
          const { radiusX, radiusZ, flatTop, jitter } = getHillEllipseParams(feature);
          // AABB early-out: the (jittered) ellipse fits inside a circle of
          // radius max(rX,rZ)·(1+jitter).
          const dhx = x - feature.centerX;
          const dhz = z - feature.centerZ;
          const rMax = Math.max(radiusX, radiusZ) * (1 + jitter);
          if (dhx * dhx + dhz * dhz > rMax * rMax) break;
          const { lx, lz } = getHillLocalCoords(feature, x, z);
          const nx = lx / radiusX;
          const nz = lz / radiusZ;
          const t = Math.sqrt(nx * nx + nz * nz)
            / hillRadiusScale(jitter, feature.jitterSeed ?? 0, nx, nz);
          if (t < 1) {
            // Falloff spans the radius outside the flat top; flatTop = 0 (the
            // default) makes that the whole radius, i.e. a plain dome.
            const u = Math.max(0, (t - flatTop) / (1 - flatTop));
            totalHeight += feature.height * edgeFalloff(u, getEdgeShape(feature));
          }
          break;
        }

        case "squareHill": {
          const { halfWidth: hw, halfDepth: hd, band, innerHalfWidth, innerHalfDepth, jitter } =
            getSquareHillParams(feature);
          const wx = x - feature.centerX;
          const wz = z - feature.centerZ;
          // AABB early-out: the feature stops at the rect (the band is inset), so
          // the rotation-invariant circumscribed circle, grown by jitter, bounds it.
          const jr = (1 + jitter) ** 2;
          if (wx * wx + wz * wz > (hw * hw + hd * hd) * jr) break;
          const { lx, lz } = toSquareHillLocal(feature, x, z);
          // Distance out from the flat top; the band runs from there to the rect
          // edge, so a point past the rect is already beyond the band.
          const edgeDx = Math.max(0, Math.abs(lx) - innerHalfWidth);
          const edgeDz = Math.max(0, Math.abs(lz) - innerHalfDepth);
          const dist = Math.sqrt(edgeDx * edgeDx + edgeDz * edgeDz);
          let falloff;
          if (band <= 0) {
            // No band to fall off across — a bare slab that ends at its edge.
            if (Math.abs(lx) > hw || Math.abs(lz) > hd) break;
            falloff = 1;
          } else {
            if (dist >= band) break;
            falloff = edgeFalloff(dist / band, getEdgeShape(feature));
          }
          if (feature.heightAtMin !== undefined) {
            // Slope runs along local X (the rotated width axis)
            const t = (Math.max(-hw, Math.min(hw, lx)) + hw) / feature.width;
            const innerHeight = feature.heightAtMin + (feature.heightAtMax - feature.heightAtMin) * t;
            totalHeight += innerHeight * falloff;
          } else {
            totalHeight += feature.height * falloff;
          }
          break;
        }

        case "meshGrid": {
          const { centerX: cx, centerZ: cz, width, depth, cols, rows, heights } = feature;
          if (!heights || cols < 2 || rows < 2) break;
          const halfW = width / 2;
          const halfD = depth / 2;

          // Rotate the world point into the mesh's local (axis-aligned) frame so
          // the grid can carry an arbitrary `angle` (degrees), like squareHill.
          const dwx = x - cx;
          const dwz = z - cz;
          // AABB early-out for regional meshes only (legacy full-track meshes
          // clamp-to-edge and spread everywhere, so they cannot be skipped).
          if (feature.regional) {
            const falloff = feature.falloff ?? 0;
            let mgBoundX = halfW + falloff;
            let mgBoundZ = halfD + falloff;
            // Warped meshes can push edge points up to ~half a cell past the rect.
            if (feature.offsetsX) {
              mgBoundX += halfW / Math.max(1, cols - 1);
              mgBoundZ += halfD / Math.max(1, rows - 1);
            }
            if (dwx * dwx + dwz * dwz > mgBoundX * mgBoundX + mgBoundZ * mgBoundZ) break;
          }
          const { lx, lz } = getHillLocalCoords(feature, x, z);

          // Regional meshes (falloff band defined) contribute only inside their
          // bounds and ease to zero across the falloff band, so several small
          // meshes can stack without bleeding edge heights across the whole map.
          // Legacy full-track meshes (regional !== true) keep the original
          // clamp-to-edge spread so existing tracks render unchanged.
          let weight = 1;
          if (feature.regional) {
            const edgeDx = Math.max(0, Math.abs(lx) - halfW);
            const edgeDz = Math.max(0, Math.abs(lz) - halfD);
            const dist = Math.sqrt(edgeDx * edgeDx + edgeDz * edgeDz);
            const falloff = feature.falloff ?? 0;
            if (falloff <= 0) {
              if (dist > 0) break;            // hard bounds — nothing outside
            } else {
              if (dist >= falloff) break;     // beyond the blend band
              weight = edgeFalloff(dist / falloff, getEdgeShape(feature));
            }
          }

          // Clamp the sample to mesh bounds (local space) so border heights hold
          // out to the edge before the falloff weight blends them away.
          const sampleLx = Math.max(-halfW, Math.min(halfW, lx));
          const sampleLz = Math.max(-halfD, Math.min(halfD, lz));

          // Locate the grid cell (c0,r0) containing the sample and the fractional
          // position (tc,tr) within it. Heights live on a topological (r,c) grid,
          // so the blend below is identical regardless of how the cell is found —
          // only this world→cell inversion differs between regular and warped.
          const offX = feature.offsetsX, offZ = feature.offsetsZ;
          let c0, r0, tc, tr;
          if (!offX || !offZ) {
            // Regular lattice: invert by division (fast path, exact, unchanged).
            const fc = (sampleLx + halfW) * (cols - 1) / Math.max(width, 1e-6);
            const fr = (sampleLz + halfD) * (rows - 1) / Math.max(depth, 1e-6);
            c0 = Math.max(0, Math.min(Math.floor(fc), cols - 2));
            r0 = Math.max(0, Math.min(Math.floor(fr), rows - 2));
            tc = fc - c0;
            tr = fr - r0;
          } else {
            // Warped lattice: control points carry per-point x/z offsets, so the
            // grid is irregular. Find the (warped) quad containing the sample and
            // solve inverse-bilinear for (u,v). Offsets are clamped under half a
            // cell, so the containing quad is within ±1 of the regular guess.
            const stepX = width / (cols - 1);
            const stepZ = depth / (rows - 1);
            const gc = Math.max(0, Math.min(Math.floor((sampleLx + halfW) / stepX), cols - 2));
            const gr = Math.max(0, Math.min(Math.floor((sampleLz + halfD) / stepZ), rows - 2));
            const cornerLx = (rr, cc) => -halfW + cc * stepX + (offX[rr * cols + cc] ?? 0);
            const cornerLz = (rr, cc) => -halfD + rr * stepZ + (offZ[rr * cols + cc] ?? 0);
            const quadUV = (rr, cc) => invBilinear(
              sampleLx, sampleLz,
              cornerLx(rr,     cc),     cornerLz(rr,     cc),      // a (u0,v0)
              cornerLx(rr,     cc + 1), cornerLz(rr,     cc + 1),  // b (u1,v0)
              cornerLx(rr + 1, cc + 1), cornerLz(rr + 1, cc + 1),  // c (u1,v1)
              cornerLx(rr + 1, cc),     cornerLz(rr + 1, cc),      // d (u0,v1)
            );

            let found = false;
            for (let rr = gr - 1; rr <= gr + 1 && !found; rr++) {
              if (rr < 0 || rr > rows - 2) continue;
              for (let cc = gc - 1; cc <= gc + 1 && !found; cc++) {
                if (cc < 0 || cc > cols - 2) continue;
                const uv = quadUV(rr, cc);
                if (uv && uv.u >= -1e-4 && uv.u <= 1 + 1e-4 &&
                          uv.v >= -1e-4 && uv.v <= 1 + 1e-4) {
                  c0 = cc; r0 = rr;
                  tc = Math.max(0, Math.min(1, uv.u));
                  tr = Math.max(0, Math.min(1, uv.v));
                  found = true;
                }
              }
            }
            if (!found) {
              // Heavily warped edge: fall back to the regular guess, clamped.
              const uv = quadUV(gr, gc);
              c0 = gc; r0 = gr;
              tc = uv ? Math.max(0, Math.min(1, uv.u)) : 0.5;
              tr = uv ? Math.max(0, Math.min(1, uv.v)) : 0.5;
            }
          }
          const c1 = c0 + 1, r1 = r0 + 1;

          // Clamped grid sample helper
          const H = (r, c) => heights[
            Math.max(0, Math.min(rows - 1, r)) * cols +
            Math.max(0, Math.min(cols - 1, c))
          ] ?? 0;

          const bilinear =
            H(r0, c0) * (1 - tc) * (1 - tr) +
            H(r0, c1) *      tc  * (1 - tr) +
            H(r1, c0) * (1 - tc) *      tr  +
            H(r1, c1) *      tc  *      tr;

          const s = feature.smoothing ?? 0;
          if (s <= 0) {
            totalHeight += bilinear * weight;
            break;
          }

          // Catmull-Rom 1D: interpolates p1→p2 with tangents derived from neighbours.
          // Unlike smoothstep, tangents match the actual grid slope so there are no
          // artificial flat spots or S-curve artifacts on steep sections.
          const cr = (p0, p1, p2, p3, t) => {
            const t2 = t * t, t3 = t2 * t;
            return 0.5 * (
              2 * p1 +
              (-p0 + p2) * t +
              (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
              (-p0 + 3 * p1 - 3 * p2 + p3) * t3
            );
          };

          // Bicubic: interpolate 4 rows along columns, then interpolate the results.
          const row0 = cr(H(r0-1,c0-1), H(r0-1,c0), H(r0-1,c1), H(r0-1,c1+1), tc);
          const row1 = cr(H(r0,  c0-1), H(r0,  c0), H(r0,  c1), H(r0,  c1+1), tc);
          const row2 = cr(H(r1,  c0-1), H(r1,  c0), H(r1,  c1), H(r1,  c1+1), tc);
          const row3 = cr(H(r1+1,c0-1), H(r1+1,c0), H(r1+1,c1), H(r1+1,c1+1), tc);
          const bicubic = cr(row0, row1, row2, row3, tr);

          totalHeight += (bilinear + (bicubic - bilinear) * s) * weight;
          break;
        }

        case "polyHill": {
          const { points, height = 3, slope = 5, closed = false, filled = false } = feature;
          if (!points || points.length < 2) break;

          const halfWidth = getPolyHillHalfWidth(feature);
          const exp = this._getExpandedPolyline(feature, points, closed);
          const expandedPoints = exp.points;
          const warp = getPolyHillWarp(feature, exp.minX, exp.maxX, exp.minZ, exp.maxZ);
          // AABB early-out: contribution stays within halfWidth (+ the jitter
          // warp's reach) of the polyline; filled interiors sit inside the box.
          const reach = halfWidth + (warp ? warp.amp : 0);
          if (x < exp.minX - reach || x > exp.maxX + reach ||
              z < exp.minZ - reach || z > exp.maxZ + reach) break;
          // Shape tests use the warped point; x/z stay put for later features.
          const wp = warpPolyHillPoint(warp, x, z);
          const px = wp.x, pz = wp.z;

          // Filled mode: uniform height inside polygon, falloff at edges
          if (filled && closed) {
            if (isPointInPolygon(px, pz, expandedPoints)) {
              totalHeight += height;
            } else {
              // Falloff zone outside polygon boundary
              const minDist = distToPolyline(px, pz, expandedPoints, true);
              if (minDist < halfWidth) {
                totalHeight += height * edgeFalloff(minDist / halfWidth, getEdgeShape(feature));
              }
            }
          } else {
            // Original behavior: distance-based falloff from centerline
            const minDist = distToPolyline(px, pz, expandedPoints, closed);
            if (minDist < halfWidth) {
              let contribution = edgeFalloff(minDist / halfWidth, getEdgeShape(feature));
              // Open + endTaper: fade to the ground toward each end node, with
              // the ramp starting at the midpoint of the end segments — so a
              // two-node poly hill reads as a mound, not a flat-topped ridge.
              if (feature.endTaper && !closed) {
                contribution *= edgeFalloff(polylineEndTaper(px, pz, points), getEdgeShape(feature));
              }
              totalHeight += height * contribution;
            }
          }
          break;
        }

        case "terrainPath": {
          // Roughness breaks up the painted corridor the same way a `terrain`
          // region does (see below): procedural jitter that fades in from the
          // strip edge over `blendWidth` so it never creases against the
          // surrounding ground. Flat paint (no roughness) adds no height.
          const roughness = feature.roughness;
          if (!roughness) break;
          const pts = feature.points;
          if (!pts || pts.length < 2) break;
          const halfWidth = (feature.width ?? 8) / 2;
          const margin = Math.max(1, feature.blendWidth ?? 0);
          const closed = feature.closed ?? false;
          const cornerRadius = feature.cornerRadius ?? 0;
          const exp = this._getExpandedPolyline(
            feature, pts, closed, cornerRadius > 0.1 ? cornerRadius : null
          );
          if (x < exp.minX - halfWidth || x > exp.maxX + halfWidth ||
              z < exp.minZ - halfWidth || z > exp.maxZ + halfWidth) break;
          const minDist = distToPolyline(x, z, exp.points, closed);
          if (!Number.isFinite(minDist) || minDist >= halfWidth) break;
          const mask = Math.max(0, Math.min(1, (halfWidth - minDist) / margin));
          totalHeight += ROUGHNESS_NOISE(x, z) * ROUGHNESS_JITTER_AMPLITUDE * roughness * mask;
          break;
        }

        case "terrain": {
          // Roughness adds the same procedural breakup as the outside border
          // (see ROUGHNESS_NOISE below), fading in from the shape's edge so it
          // never creases against neighbouring terrain. blendWidth doubles as
          // that fade-in margin; unset/zero roughness costs nothing.
          const roughness = feature.roughness;
          if (!roughness) break;
          const margin = Math.max(1, feature.blendWidth ?? 0);
          let insideDist;
          if (feature.shape === 'rect') {
            const halfWidth = feature.width / 2;
            const halfDepth = feature.depth / 2;
            const wx = x - feature.centerX;
            const wz = z - feature.centerZ;
            const rBound = Math.sqrt(halfWidth * halfWidth + halfDepth * halfDepth);
            if (wx * wx + wz * wz > rBound * rBound) break;
            const { lx, lz } = rotateToLocal(wx, wz, (feature.rotation ?? 0) * Math.PI / 180);
            if (Math.abs(lx) > halfWidth || Math.abs(lz) > halfDepth) break;
            insideDist = Math.min(halfWidth - Math.abs(lx), halfDepth - Math.abs(lz));
          } else if (feature.shape === 'circle') {
            const dx = x - feature.centerX;
            const dz = z - feature.centerZ;
            const hw = (feature.width ?? 10) / 2;
            const hd = (feature.depth ?? 10) / 2;
            const rBound = Math.max(hw, hd);
            if (dx * dx + dz * dz > rBound * rBound) break;
            const { lx: localX, lz: localZ } = rotateToLocal(dx, dz, (feature.rotation ?? 0) * Math.PI / 180);
            const ellipseDist = Math.sqrt((localX * localX) / (hw * hw) + (localZ * localZ) / (hd * hd));
            if (ellipseDist >= 1) break;
            insideDist = (1 - ellipseDist) * Math.min(hw, hd);
          } else if (feature.shape === 'polygon') {
            const points = feature.points;
            if (!points || points.length < 3) break;
            let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
            for (const p of points) {
              if (p.x < minX) minX = p.x;
              if (p.x > maxX) maxX = p.x;
              if (p.z < minZ) minZ = p.z;
              if (p.z > maxZ) maxZ = p.z;
            }
            if (x < minX || x > maxX || z < minZ || z > maxZ) break;
            if (!isPointInPolygon(x, z, points)) break;
            insideDist = distToPolyline(x, z, points, true);
          } else {
            break;
          }
          const mask = Math.max(0, Math.min(1, insideDist / margin));
          totalHeight += ROUGHNESS_NOISE(x, z) * ROUGHNESS_JITTER_AMPLITUDE * roughness * mask;
          break;
        }
      }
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
      blendedHeight += ROUGHNESS_NOISE(x, z) * ROUGHNESS_JITTER_AMPLITUDE * BORDER_JITTER_SCALE * jitterMask;
      // Dirt piled against the wall: flat at the track edge, curving up to
      // BORDER_BERM_HEIGHT where the ground meets the wall.
      const bermT = Math.max(0, Math.min(1, (borderT - BORDER_BERM_START) / (1 - BORDER_BERM_START)));
      blendedHeight += BORDER_BERM_HEIGHT * bermT * bermT;
    }

    return blendedHeight;
  }

  // Get the terrain type at a world position (returns null if not specified)
  // Terrain-region features (`type: "terrain"`) may carry a `roughness`
  // override independent of their terrainType's baked-in value, so the same
  // visual terrain (say, packed dirt) can be made rougher or smoother in a
  // specific area. Returns the feature's terrainType as-is when no override
  // is set, or a shallow clone with `roughness` replaced when one is.
  _resolveTerrainType(feature) {
    const terrainType = feature.terrainType;
    if (typeof feature.roughness !== 'number' || !terrainType) return terrainType;
    return { ...terrainType, roughness: feature.roughness };
  }

  getTerrainTypeAt(x, z) {
    const painted = this._paintedTerrainTypeAt(x, z);
    if (!this._ice) return painted;
    if (this._ice.heightAt(x, z) > this.getBedHeightAt(x, z)) return TERRAIN_TYPES.ICE;
    if ((painted?.name ?? painted) !== "water") return painted;
    // Water paint: a pool's dry banks are bare ground; anywhere else it's
    // standing in for water, so it freezes.
    return this._ice.covers(x, z) ? TERRAIN_TYPES.PACKED_DIRT : TERRAIN_TYPES.ICE;
  }

  _paintedTerrainTypeAt(x, z) {
    // Check features in reverse order so later additions take priority
    for (let i = this.features.length - 1; i >= 0; i--) {
      const feature = this._resolveFeature(this.features[i]);
      if (!feature) continue;

      if (!feature.terrainType) continue;

      switch (feature.type) {
        case "hill": {
          const { radiusX, radiusZ, jitter } = getHillEllipseParams(feature);
          const blendWidth = Math.max(0, feature.blendWidth ?? 0);
          // AABB early-out: the dithered band reaches ellipse-scale
          // (1 + jitter + blendWidth/minR); bound its circumscribed circle.
          const dhx = x - feature.centerX;
          const dhz = z - feature.centerZ;
          const rBound = Math.max(radiusX, radiusZ)
            * (1 + jitter + blendWidth / Math.max(1e-6, Math.min(radiusX, radiusZ)));
          if (dhx * dhx + dhz * dhz > rBound * rBound) break;
          const { lx, lz } = getHillLocalCoords(feature, x, z);
          const nx = lx / radiusX;
          const nz = lz / radiusZ;
          const t = Math.sqrt(nx * nx + nz * nz)
            / hillRadiusScale(jitter, feature.jitterSeed ?? 0, nx, nz);
          if (blendWidth <= 0) {
            if (t < 1) return feature.terrainType;
            break;
          }
          // Dither the terrain boundary across the blend band straddling the
          // ellipse edge. signedDistToEdge > 0 inside, < 0 outside.
          const signedDistToEdge = (1 - t) * Math.min(radiusX, radiusZ);
          if (usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth)) {
            return feature.terrainType;
          }
          break;
        }

        case "terrain": {
          const blendWidth = Math.max(0, feature.blendWidth ?? 0);
          if (feature.shape === 'rect') {
            const halfWidth = feature.width / 2;
            const halfDepth = feature.depth / 2;
            const wx = x - feature.centerX;
            const wz = z - feature.centerZ;
            // AABB early-out: dithered band reaches blendWidth past the rect.
            const tBoundX = halfWidth + blendWidth;
            const tBoundZ = halfDepth + blendWidth;
            if (wx * wx + wz * wz > tBoundX * tBoundX + tBoundZ * tBoundZ) break;
            const { lx, lz } = rotateToLocal(wx, wz, (feature.rotation ?? 0) * Math.PI / 180);
            const edgeDx = Math.max(0, Math.abs(lx) - halfWidth);
            const edgeDz = Math.max(0, Math.abs(lz) - halfDepth);
            const insideDist = Math.min(halfWidth - Math.abs(lx), halfDepth - Math.abs(lz));
            const signedDistToEdge = insideDist >= 0
              ? insideDist
              : -Math.sqrt(edgeDx * edgeDx + edgeDz * edgeDz);
            if (usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth)) {
              return this._resolveTerrainType(feature);
            }
          } else if (feature.shape === 'circle') {
            const dx = x - feature.centerX;
            const dz = z - feature.centerZ;
            const { lx: localX, lz: localZ } =
              rotateToLocal(dx, dz, (feature.rotation ?? 0) * Math.PI / 180);

            const hw = (feature.width ?? 10) / 2;
            const hd = (feature.depth ?? 10) / 2;

            // AABB early-out: dithered band reaches ellipse-scale
            // (1 + blendWidth/min(hw,hd)); bound its circumscribed circle.
            const rBound = Math.max(hw, hd)
              * (1 + blendWidth / Math.max(1e-6, Math.min(hw, hd)));
            if (dx * dx + dz * dz > rBound * rBound) break;

            // Standard ellipse formula inside bounds check
            const ellipseDist = Math.sqrt((localX * localX) / (hw * hw) + (localZ * localZ) / (hd * hd));
            const signedDistToEdge = (1 - ellipseDist) * Math.min(hw, hd);
            if (usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth)) {
              return this._resolveTerrainType(feature);
            }
          } else if (feature.shape === 'polygon') {
            const points = feature.points;
            if (!points || points.length < 3) break;
            let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
            for (const p of points) {
              if (p.x < minX) minX = p.x;
              if (p.x > maxX) maxX = p.x;
              if (p.z < minZ) minZ = p.z;
              if (p.z > maxZ) maxZ = p.z;
            }
            // AABB early-out: dithered band reaches blendWidth past the polygon.
            if (x < minX - blendWidth || x > maxX + blendWidth ||
                z < minZ - blendWidth || z > maxZ + blendWidth) break;
            const minDist = distToPolyline(x, z, points, true);
            const inside = isPointInPolygon(x, z, points);
            const signedDistToEdge = inside ? minDist : -minDist;
            if (usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth)) {
              return this._resolveTerrainType(feature);
            }
          }
          break;
        }

        case "squareHill": {
          const { halfWidth: hw, halfDepth: hd, jitter } = getSquareHillParams(feature);
          const blendWidth = Math.max(0, feature.blendWidth ?? 0);
          const wx = x - feature.centerX;
          const wz = z - feature.centerZ;
          // AABB early-out: the dithered band reaches blendWidth past the
          // (jittered) rect (the height falloff is inset and adds nothing);
          // bound its rotation-invariant circumscribed circle.
          const shBoundX = hw * (1 + jitter) + blendWidth;
          const shBoundZ = hd * (1 + jitter) + blendWidth;
          if (wx * wx + wz * wz > shBoundX * shBoundX + shBoundZ * shBoundZ) break;
          const { lx, lz } = toSquareHillLocal(feature, x, z);
          const outDx = Math.max(0, Math.abs(lx) - hw);
          const outDz = Math.max(0, Math.abs(lz) - hd);
          const outside = Math.sqrt(outDx * outDx + outDz * outDz);
          if (blendWidth <= 0) {
            if (outside === 0) return feature.terrainType;
            break;
          }
          // The terrain region fills the footprint, so the dither straddles the
          // rect edge: positive inside, negative out.
          const signedDistToEdge = outside > 0
            ? -outside
            : Math.min(hw - Math.abs(lx), hd - Math.abs(lz));
          if (usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth)) {
            return feature.terrainType;
          }
          break;
        }

        case "terrainPath": {
          const pts = feature.points;
          if (!pts || pts.length < 2) break;
          const halfWidth = (feature.width ?? 8) / 2;
          const blendWidth = Math.max(0, feature.blendWidth ?? 0);
          const cornerRadius = feature.cornerRadius ?? 0;
          const closed = feature.closed ?? false;
          const exp = this._getExpandedPolyline(
            feature, pts, closed, cornerRadius > 0.1 ? cornerRadius : null
          );
          const expanded = exp.points;
          // AABB early-out: dithered band reaches halfWidth + blendWidth from the path.
          const reach = halfWidth + blendWidth;
          if (x < exp.minX - reach || x > exp.maxX + reach ||
              z < exp.minZ - reach || z > exp.maxZ + reach) break;
          const minDist = distToPolyline(x, z, expanded, closed);
          if (!Number.isFinite(minDist)) break;
          const signedDistToEdge = halfWidth - minDist;
          if (usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth)) {
            return feature.terrainType;
          }
          break;
        }

        case "polyHill": {
          const points = feature.points;
          if (!points || points.length < 2) break;
          const closed = feature.closed ?? false;
          const filled = feature.filled ?? false;
          const halfWidth = getPolyHillHalfWidth(feature);
          const blendWidth = Math.max(0, feature.blendWidth ?? 0);
          const exp = this._getExpandedPolyline(feature, points, closed);
          const expandedPoints = exp.points;
          const warp = getPolyHillWarp(feature, exp.minX, exp.maxX, exp.minZ, exp.maxZ);
          // AABB early-out: contribution/dither reaches halfWidth + blendWidth
          // (+ the jitter warp's reach) of the polyline.
          const reach = halfWidth + blendWidth + (warp ? warp.amp : 0);
          if (x < exp.minX - reach || x > exp.maxX + reach ||
              z < exp.minZ - reach || z > exp.maxZ + reach) break;
          // Dither noise keeps the real point; only the shape tests are warped.
          const wp = warpPolyHillPoint(warp, x, z);
          const px = wp.x, pz = wp.z;

          // Distance to the polyline boundary.
          const minDist = distToPolyline(px, pz, expandedPoints, closed);
          if (!Number.isFinite(minDist)) break;

          // Signed distance to the terrain edge (>0 inside the terrain region).
          //   Filled + closed: solid interior, extending halfWidth past the
          //     boundary; the dithered edge sits at that outer rim.
          //   Otherwise: a centreline strip of total width `width`.
          let signedDistToEdge;
          if (filled && closed) {
            const inside = isPointInPolygon(px, pz, expandedPoints);
            signedDistToEdge = (inside ? minDist : -minDist) + halfWidth;
          } else {
            signedDistToEdge = halfWidth - minDist;
          }

          if (usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth)) {
            return feature.terrainType;
          }
          break;
        }
      }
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

  // Expand a polyline with optional rounded corners at each point

  // Cached polyline expansion + bounding box, keyed on the feature. Returns
  // { points, minX, maxX, minZ, maxZ }. `uniformRadius` (terrainPath) applies a
  // single corner radius to every point; pass null when points already carry
  // their own `radius` (polyHill). On a cache hit nothing is expanded or
  // allocated — only the O(n) fingerprint runs.
  _getExpandedPolyline(feature, points, closed, uniformRadius = null) {
    const key = _polylineFingerprint(points, closed, uniformRadius ?? 0);
    const cached = _polylineExpansionCache.get(feature);
    if (cached && cached.key === key) return cached;

    const input = uniformRadius == null
      ? points
      : points.map(p => ({ ...p, radius: uniformRadius }));
    const pts = expandPolyline(input, closed);

    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }

    const entry = { key, points: pts, minX, maxX, minZ, maxZ };
    _polylineExpansionCache.set(feature, entry);
    return entry;
  }

  // World-space AABB of a feature's height contribution, matching the
  // getHeightAt early-out bounds. Returns { minX, maxX, minZ, maxZ }, or null
  // when the feature's reach can't be bounded (legacy full-track meshGrids,
  // non-height feature types) — callers must treat null as "everywhere".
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
      const path = this._getTunnelPath(feature)?.path;
      if (!path || !(inside(path[0]) || inside(path[path.length - 1]))) continue;
      const b = this.getFeatureHeightBounds(feature);
      out = {
        minX: Math.min(out.minX, b.minX), maxX: Math.max(out.maxX, b.maxX),
        minZ: Math.min(out.minZ, b.minZ), maxZ: Math.max(out.maxZ, b.maxZ),
      };
    }
    return out;
  }

  getFeatureHeightBounds(feature) {
    switch (feature?.type) {
      case "tunnel": {
        const tp = this._getTunnelPath(feature);
        if (!tp) return null;
        const r = tunnelCutReach(feature);
        return { minX: tp.minX - r, maxX: tp.maxX + r, minZ: tp.minZ - r, maxZ: tp.maxZ + r };
      }
      case "hill": {
        const { radiusX, radiusZ, jitter } = getHillEllipseParams(feature);
        const r = Math.max(radiusX, radiusZ) * (1 + jitter);
        return {
          minX: feature.centerX - r, maxX: feature.centerX + r,
          minZ: feature.centerZ - r, maxZ: feature.centerZ + r,
        };
      }
      case "squareHill": {
        const { halfWidth: hw, halfDepth: hd, jitter } = getSquareHillParams(feature);
        // Rotation-invariant circumscribed circle of the (jittered) rect. The
        // falloff band is inset, so the rect is the whole reach; blendWidth only
        // tints terrain type and never moves height.
        const r = Math.sqrt(hw ** 2 + hd ** 2) * (1 + jitter);
        return {
          minX: feature.centerX - r, maxX: feature.centerX + r,
          minZ: feature.centerZ - r, maxZ: feature.centerZ + r,
        };
      }
      case "meshGrid": {
        if (!feature.regional) return null; // legacy meshes spread everywhere
        const halfW = feature.width / 2;
        const halfD = feature.depth / 2;
        const falloff = feature.falloff ?? 0;
        // Warped meshes can push edge points up to ~half a cell past the rect.
        const extraX = feature.offsetsX ? halfW / Math.max(1, feature.cols - 1) : 0;
        const extraZ = feature.offsetsZ ? halfD / Math.max(1, feature.rows - 1) : 0;
        const r = Math.sqrt((halfW + falloff + extraX) ** 2 + (halfD + falloff + extraZ) ** 2);
        return {
          minX: feature.centerX - r, maxX: feature.centerX + r,
          minZ: feature.centerZ - r, maxZ: feature.centerZ + r,
        };
      }
      case "polyHill": {
        const { points, closed = false } = feature;
        if (!points || points.length < 2) {
          return { minX: 0, maxX: 0, minZ: 0, maxZ: 0 }; // contributes nothing
        }
        const exp = this._getExpandedPolyline(feature, points, closed);
        const warp = getPolyHillWarp(feature, exp.minX, exp.maxX, exp.minZ, exp.maxZ);
        const reach = getPolyHillHalfWidth(feature) + (warp ? warp.amp : 0);
        return {
          minX: exp.minX - reach, maxX: exp.maxX + reach,
          minZ: exp.minZ - reach, maxZ: exp.maxZ + reach,
        };
      }
      case "terrain": {
        if (!feature.roughness) return { minX: 0, maxX: 0, minZ: 0, maxZ: 0 }; // flat — no height contribution
        const hw = (feature.width ?? 10) / 2;
        const hd = (feature.depth ?? 10) / 2;
        const r = Math.sqrt(hw * hw + hd * hd); // rotation-invariant circumscribed circle
        return {
          minX: feature.centerX - r, maxX: feature.centerX + r,
          minZ: feature.centerZ - r, maxZ: feature.centerZ + r,
        };
      }
      case "terrainPath": {
        if (!feature.roughness) return { minX: 0, maxX: 0, minZ: 0, maxZ: 0 }; // flat paint — no height
        const { points, closed = false } = feature;
        if (!points || points.length < 2) return { minX: 0, maxX: 0, minZ: 0, maxZ: 0 };
        const halfWidth = (feature.width ?? 8) / 2;
        const cornerRadius = feature.cornerRadius ?? 0;
        const exp = this._getExpandedPolyline(
          feature, points, closed, cornerRadius > 0.1 ? cornerRadius : null
        );
        return {
          minX: exp.minX - halfWidth, maxX: exp.maxX + halfWidth,
          minZ: exp.minZ - halfWidth, maxZ: exp.maxZ + halfWidth,
        };
      }
      default:
        return null;
    }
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

    // v3: squareHill's transition band moved from outside the rect to inside it,
    // so `width`/`depth` now mean the whole footprint instead of just the flat
    // top. Folding the old skirt into the size reproduces the previous shape
    // exactly — same footprint, same flat top, same band — so tracks authored
    // before the change render identically.
    const foldSquareHillSkirt = track.schemaVersion < 3;

    track.features = (data.features || []).map(feature => {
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
