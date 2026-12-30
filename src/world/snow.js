import { snowTerrain, TERRAIN_TYPES } from "./terrain.js";
import { deriveTunnel, rasterizeBores, sampleBore } from "./tunnel-geometry.js";
import { distToPolyline } from "../utils/polyline-utils.js";
import { clamp, lerp, smoothstep } from "../utils/math-utils.js";

/**
 * Winter snow. `terrainManager.weatherMask` holds each grid cell's snow cover,
 * 0–255. Snow lies wherever that is SNOW_EDGE or more: there the truck physics
 * gets snowy terrain and the ground shader draws a white skin.
 *
 * `terrainManager.snow` (SnowField) is how deep it lies, in metres. SnowSurface.js
 * draws that as raised geometry, and trucks plough through it and pack it down.
 */

export const SNOW_EDGE = 0.5;

// Metres from the racing line's centre that ice is swept clear, and where its
// dusting is back to full strength. Elsewhere, where the snow starts to deepen.
const CLEAR_INNER = 3;
const CLEAR_OUTER = 7.5;
const PATCHES_PER_METER = 0.22;

// How far the racing line is from its terrain's patchy cover to a full blanket.
const LINE_COVER = 0.6;

// Depths in metres. The racing line has been driven, the rest has not, and wind
// piles more against the walls.
const LINE_DEPTH = 0.11;
const OPEN_DEPTH = 0.4;
const OPEN_DIST = 16;     // metres from the racing line where it is that deep
const WALL_DRIFT = 0.38;  // added at the foot of a wall
const WALL_REACH = 5;     // metres out from the wall the drift tapers over
const ICE_DEPTH = 0.04;
export const SNOW_MAX_DEPTH = 1; // a full texel

const FIELD_TEXELS_PER_METER = 2;
const FIELD_MAX_SIZE = 1024;
const PACK_CELL = 0.25;   // metres
// Cells packed either side of a tire: a strip a little wider than the drawn groove,
// so following a track doesn't take pinpoint steering.
const PACK_REACH = 2;

/** Smooth 0–1 value noise. */
export function valueNoise(x, z) {
  const hash = (i, j) => {
    let h = Math.imul(i, 374761393) ^ Math.imul(j, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const i = Math.floor(x), j = Math.floor(z);
  const u = smoothstep(0, 1, x - i), v = smoothstep(0, 1, z - j);
  return lerp(lerp(hash(i, j), hash(i + 1, j), u), lerp(hash(i, j + 1), hash(i + 1, j + 1), u), v);
}

/** Snow depth 0–1 for a cover amount: none at 0, patches between, a blanket at 1. */
export function snowDepth(amount, x, z) {
  if (amount <= 0) return 0;
  const px = x * PATCHES_PER_METER, pz = z * PATCHES_PER_METER;
  const n = valueNoise(px, pz) * 0.65 + valueNoise(px * 3.7 + 50, pz * 3.7) * 0.35;
  return clamp(SNOW_EDGE + (n - lerp(1.12, -0.12, amount)) * 2.5, 0, 1);
}

/** (x, z) => metres to the racing line or one of its branches. */
function raceLineDistance(track) {
  const aiPath = track.features.find((f) => f?.type === "aiPath");
  const lines = [aiPath?.points, ...(aiPath?.branches ?? []).map((b) => b?.points)]
    .map((points, i) => ({ points, closed: i === 0 }))
    .filter(({ points }) => points?.length >= 2);
  // No line to go by: a moderate depth everywhere.
  if (lines.length === 0) return () => CLEAR_OUTER;
  const tunnels = track.features.filter((f) => f?.type === "tunnel")
    .map((f) => deriveTunnel(f, (x, z) => track.getHeightAt(x, z)));
  const bores = tunnels.length > 0 ? rasterizeBores(tunnels) : null;

  return (x, z) => {
    // A line inside a tunnel leaves the hill above alone.
    if (bores && sampleBore(bores, x, z)) return Infinity;
    let dist = Infinity;
    for (const { points, closed } of lines) dist = Math.min(dist, distToPolyline(x, z, points, closed));
    return dist;
  };
}

/** (x, z) => how close the nearest wall is: 1 at its foot, 0 from WALL_REACH out. */
function wallNearness(track, worldWidth, worldDepth) {
  const walls = track.getFeatures()
    .filter((f) => f.type === "polyWall" && f.points?.length >= 2)
    .map(({ points, closed }) => {
      const xs = points.map((p) => p.x), zs = points.map((p) => p.z);
      return {
        points, closed: !!closed,
        minX: Math.min(...xs) - WALL_REACH, maxX: Math.max(...xs) + WALL_REACH,
        minZ: Math.min(...zs) - WALL_REACH, maxZ: Math.max(...zs) + WALL_REACH,
      };
    });
  const bordered = track.borderWall?.enabled !== false; // stands at the ground's edge
  return (x, z) => {
    let dist = bordered ? Math.min(worldWidth / 2 - Math.abs(x), worldDepth / 2 - Math.abs(z)) : Infinity;
    for (const w of walls) {
      if (x < w.minX || x > w.maxX || z < w.minZ || z > w.maxZ) continue;
      dist = Math.min(dist, distToPolyline(x, z, w.points, w.closed));
    }
    return 1 - smoothstep(0.5, WALL_REACH, dist);
  };
}

export function applySnow(terrainManager, track) {
  const { cellsPerSide: n, grid, worldWidth, worldDepth } = terrainManager;
  const lineDistance = raceLineDistance(track);
  const wallAt = wallNearness(track, worldWidth, worldDepth);
  const bordered = track.borderWall?.enabled !== false;
  const mask = terrainManager.weatherMask = new Uint8Array(n * n);
  const metres = new Float32Array(n * n);
  for (let k = 0; k < grid.length; k++) {
    const type = grid[k];
    const cover = type?.snowCover ?? 0;
    if (cover <= 0) continue;
    const x = ((k % n + 0.5) / n - 0.5) * worldWidth;
    const z = ((Math.floor(k / n) + 0.5) / n - 0.5) * worldDepth;
    const line = lineDistance(x, z);
    const clear = 1 - smoothstep(CLEAR_INNER, CLEAR_OUTER, line);
    const open = smoothstep(CLEAR_INNER, OPEN_DIST, line);
    const wall = wallAt(x, z);
    const isIce = type === TERRAIN_TYPES.ICE;

    // A thin, broken cover on the line closes up into a blanket away from it.
    // Ice only ever gets a dusting, blown off the line.
    const amount = isIce
      ? cover * (1 - clear)
      : lerp(cover, 1, Math.max(LINE_COVER, open, wall));
    const lying = snowDepth(amount, x, z);
    mask[k] = Math.round(lying * 255);
    if (lying < SNOW_EDGE) continue;
    grid[k] = snowTerrain(type);

    let depth = ICE_DEPTH;
    if (!isIce) {
      depth = lerp(LINE_DEPTH, OPEN_DEPTH, open) + WALL_DRIFT * wall * lerp(0.25, 1, open);
      depth *= lerp(0.4, 1, smoothstep(SNOW_EDGE, 1, lying)); // thin at a patch's rim
      // It slides off steep faces.
      const slope = Math.hypot(
        track.getHeightAt(x + 0.5, z) - track.getHeightAt(x - 0.5, z),
        track.getHeightAt(x, z + 0.5) - track.getHeightAt(x, z - 0.5));
      depth *= 1 - 0.75 * smoothstep(0.5, 1.3, slope);
      // With no wall there, meet the flat plain outside.
      if (!bordered) depth *= smoothstep(0, 4, Math.min(worldWidth / 2 - Math.abs(x), worldDepth / 2 - Math.abs(z)));
    }
    metres[k] = depth;
  }
  terrainManager.snow = new SnowField(metres, n, worldWidth, worldDepth);
}

/**
 * Snow depth over the ground, and where trucks have packed it flat. Part of the
 * simulation: the packing here is what slows trucks less in an old track. The
 * finer grooves that are drawn live in TireMarkField.
 */
export class SnowField {
  /** @param cells depth in metres per terrain-grid cell, `n` to a side */
  constructor(cells, n, worldWidth, worldDepth) {
    this.worldWidth = worldWidth;
    this.worldDepth = worldDepth;
    this.width = Math.min(FIELD_MAX_SIZE, Math.round(worldWidth * FIELD_TEXELS_PER_METER));
    this.height = Math.min(FIELD_MAX_SIZE, Math.round(worldDepth * FIELD_TEXELS_PER_METER));
    /** Undisturbed depth, 255 = SNOW_MAX_DEPTH. */
    this.data = new Uint8Array(this.width * this.height);
    this._fill(cells, n);

    this._packCols = Math.ceil(worldWidth / PACK_CELL);
    this._packRows = Math.ceil(worldDepth / PACK_CELL);
    this._packed = new Uint8Array(this._packCols * this._packRows);
  }

  // Smooth the cells with a B-spline, so they don't show, then roughen it.
  _fill(cells, n) {
    const axis = (size) => Array.from({ length: size }, (_, i) => {
      const at = ((i + 0.5) / size) * n - 0.5;
      const base = Math.floor(at), t = at - base;
      return {
        index: [-1, 0, 1, 2].map((o) => clamp(base + o, 0, n - 1)),
        weight: [(1 - t) ** 3 / 6, (3 * t ** 3 - 6 * t * t + 4) / 6, (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6, t ** 3 / 6],
      };
    });
    const cols = axis(this.width), rows = axis(this.height);
    const line = new Float32Array(n);
    for (let j = 0; j < this.height; j++) {
      const { index: ri, weight: rw } = rows[j];
      for (let c = 0; c < n; c++) {
        line[c] = cells[ri[0] * n + c] * rw[0] + cells[ri[1] * n + c] * rw[1]
          + cells[ri[2] * n + c] * rw[2] + cells[ri[3] * n + c] * rw[3];
      }
      const z = ((j + 0.5) / this.height - 0.5) * this.worldDepth;
      for (let i = 0; i < this.width; i++) {
        const { index: ci, weight: cw } = cols[i];
        const depth = line[ci[0]] * cw[0] + line[ci[1]] * cw[1] + line[ci[2]] * cw[2] + line[ci[3]] * cw[3];
        if (depth <= 0.002) continue;
        const x = ((i + 0.5) / this.width - 0.5) * this.worldWidth;
        const lumps = 0.72 + 0.4 * valueNoise(x * 0.3 + 90, z * 0.3) + 0.16 * valueNoise(x * 0.9, z * 0.9 + 70);
        this.data[j * this.width + i] = Math.round(clamp((depth * lumps) / SNOW_MAX_DEPTH, 0, 1) * 255);
      }
    }
  }

  /** Undisturbed depth in metres. */
  depthAt(x, z) {
    const u = clamp((x / this.worldWidth + 0.5) * this.width - 0.5, 0, this.width - 1);
    const v = clamp((z / this.worldDepth + 0.5) * this.height - 0.5, 0, this.height - 1);
    const i = Math.min(this.width - 2, Math.floor(u)), j = Math.min(this.height - 2, Math.floor(v));
    const k = j * this.width + i, d = this.data;
    return lerp(
      lerp(d[k], d[k + 1], u - i),
      lerp(d[k + this.width], d[k + this.width + 1], u - i), v - j) / 255 * SNOW_MAX_DEPTH;
  }

  _packIndex(x, z) {
    const c = Math.floor((x + this.worldWidth / 2) / PACK_CELL);
    const r = Math.floor((z + this.worldDepth / 2) / PACK_CELL);
    return c < 0 || r < 0 || c >= this._packCols || r >= this._packRows ? -1 : r * this._packCols + c;
  }

  /** Loose snow still to plough through, in metres: none where it is packed. */
  powderAt(x, z) {
    const k = this._packIndex(x, z);
    return k < 0 || this._packed[k] ? 0 : this.depthAt(x, z);
  }

  /** Pack the snow under one tire. */
  pack(x, z) {
    for (let dz = -PACK_REACH; dz <= PACK_REACH; dz++) {
      for (let dx = -PACK_REACH; dx <= PACK_REACH; dx++) {
        const k = this._packIndex(x + dx * PACK_CELL, z + dz * PACK_CELL);
        if (k >= 0) this._packed[k] = 1;
      }
    }
  }
}
