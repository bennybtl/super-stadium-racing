import { snowTerrain } from "./terrain.js";
import { deriveTunnel, rasterizeBores, sampleBore } from "./tunnel-geometry.js";
import { distToPolyline } from "../utils/polyline-utils.js";
import { clamp, lerp, smoothstep } from "../utils/math-utils.js";

/**
 * Winter snow on the terrain grid. `terrainManager.weatherMask` holds each cell's
 * snow depth, 0–255. Snow lies wherever that is SNOW_EDGE or more: there the
 * truck physics gets snowy terrain and the ground shader draws snow.
 */

export const SNOW_EDGE = 0.5;

// Metres from the racing line's centre that are fully clear of patchy snow, and
// where it is back to full strength.
const CLEAR_INNER = 3;
const CLEAR_OUTER = 7.5;
const PATCHES_PER_METER = 0.22;

/** Smooth 0–1 value noise. */
function noise(x, z) {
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
function snowDepth(amount, x, z) {
  if (amount <= 0) return 0;
  const px = x * PATCHES_PER_METER, pz = z * PATCHES_PER_METER;
  const n = noise(px, pz) * 0.65 + noise(px * 3.7 + 50, pz * 3.7) * 0.35;
  return clamp(SNOW_EDGE + (n - lerp(1.12, -0.12, amount)) * 2.5, 0, 1);
}

/** (x, z) => how clear the racing line and its branches keep a spot, 0–1. */
function raceLineClearing(track) {
  const aiPath = track.features.find((f) => f?.type === "aiPath");
  const lines = [aiPath?.points, ...(aiPath?.branches ?? []).map((b) => b?.points)]
    .map((points, i) => ({ points, closed: i === 0 }))
    .filter(({ points }) => points?.length >= 2);
  const tunnels = track.features.filter((f) => f?.type === "tunnel")
    .map((f) => deriveTunnel(f, (x, z) => track.getHeightAt(x, z)));
  const bores = tunnels.length > 0 ? rasterizeBores(tunnels) : null;

  return (x, z) => {
    let dist = Infinity;
    for (const { points, closed } of lines) dist = Math.min(dist, distToPolyline(x, z, points, closed));
    // A line inside a tunnel leaves the hill above alone.
    if (dist >= CLEAR_OUTER || (bores && sampleBore(bores, x, z))) return 0;
    return 1 - smoothstep(CLEAR_INNER, CLEAR_OUTER, dist);
  };
}

export function applySnow(terrainManager, track) {
  const { cellsPerSide: n, grid, worldWidth, worldDepth } = terrainManager;
  const clearingAt = raceLineClearing(track);
  const mask = terrainManager.weatherMask = new Uint8Array(n * n);
  for (let k = 0; k < grid.length; k++) {
    const cover = grid[k]?.snowCover ?? 0;
    if (cover <= 0) continue;
    const x = ((k % n + 0.5) / n - 0.5) * worldWidth;
    const z = ((Math.floor(k / n) + 0.5) / n - 0.5) * worldDepth;
    // Nothing clears a full blanket.
    const depth = snowDepth(cover < 1 ? cover * (1 - clearingAt(x, z)) : 1, x, z);
    mask[k] = Math.round(depth * 255);
    if (depth >= SNOW_EDGE) grid[k] = snowTerrain(grid[k]);
  }
}
