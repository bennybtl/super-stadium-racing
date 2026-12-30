import { collectAiPathPolylines, hashSeed, makeRng, minDistToPolylines } from "../objects/scatter-utils.js";
import { clamp, smoothstep } from "../utils/math-utils.js";
import { PAINT_PLANTS } from "./paint-grid.js";
import { placePlants, PLANT_VARIANTS } from "./paint-plants.js";
import { snowDepth, valueNoise } from "./snow.js";
import { TERRAIN_TYPES } from "./terrain.js";
import { TERRAIN_TYPE_INDEX } from "./terrain-utils.js";

/**
 * What lies beyond the ground mesh, past any perimeter wall: patches of the terrain found on the
 * track, in the same proportions, and the same plants, thinning out with distance. A backdrop, so all of it is coarse. Visual only.
 */

const REACH = 240;            // metres past the ground that are mapped; border terrain after that
const PATCH_SCALE = 1 / 42;   // terrain patches per metre
const MIN_SHARE = 0.02;       // terrain rarer than this on the track isn't repeated
const MAX_COVER = 0.8;        // a patch layer always leaves some of what's under it showing
const ROAD_CLEARANCE = 8;     // metres from the racing line that count as road, not land
const EDGE_RUN_MIN = 3;       // how far terrain crossing the edge carries on, metres
const EDGE_RUN_MAX = 16;
const SHORE_RUN = 5;          // metres for wet ground at the edge to dry out

/** Made or wet ground, which doesn't crop up again on the plain. */
const NOT_LAND = new Set(["asphalt", "water", "mud", "ice"]);
const TYPE_BY_NAME = new Map(Object.values(TERRAIN_TYPES).map((type) => [type.name, type]));

/**
 * The size of the map: the ground's own cells, carried on past it on every side so
 * the two line up at the join.
 */
export function outskirtsGrid({ cellsPerSide, worldWidth, worldDepth }) {
  const cellW = worldWidth / cellsPerSide;
  const cellD = worldDepth / cellsPerSide;
  const margin = Math.ceil(REACH / Math.min(cellW, cellD));
  const size = cellsPerSide + margin * 2;
  return { size, margin, cellW, cellD, halfWidth: (size * cellW) / 2, halfDepth: (size * cellD) / 2 };
}

/** Each kind of land on the track away from the road: [name, share of the total]. */
function landShares({ cellsPerSide: n, grid, worldWidth, worldDepth }, track) {
  const lines = collectAiPathPolylines(track);
  // Inside the band where the border terrain mixes in.
  const halfW = (track.width ?? 160) / 2 - 10;
  const halfD = (track.depth ?? 160) / 2 - 10;
  const counts = new Map();
  let total = 0;
  for (let row = 0; row < n; row += 2) {
    const z = ((row + 0.5) / n - 0.5) * worldDepth;
    if (Math.abs(z) > halfD) continue;
    for (let col = 0; col < n; col += 2) {
      const x = ((col + 0.5) / n - 0.5) * worldWidth;
      const name = grid[row * n + col]?.name;
      if (Math.abs(x) > halfW || !name || NOT_LAND.has(name)) continue;
      if (lines.length && minDistToPolylines(x, z, lines) < ROAD_CLEARANCE) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
      total++;
    }
  }
  return [...counts].map(([name, count]) => [name, count / total]).sort((a, b) => b[1] - a[1]);
}

const patchNoise = (x, z, offset) =>
  valueNoise(x * PATCH_SCALE + offset, z * PATCH_SCALE - offset) * 0.72 +
  valueNoise(x * PATCH_SCALE * 3.3 - offset, z * PATCH_SCALE * 3.3 + offset) * 0.28;

/**
 * Patches of every kind of land but `base`: [{ name, offset, threshold }], where a
 * spot belongs to the first one whose noise is over its threshold.
 */
function patchLayers(shares, base, rng) {
  const layers = [];
  let left = 1; // share of the land not taken by the layers before
  for (const [name, share] of shares) {
    if (name === base || share < MIN_SHARE) continue;
    const offset = 100 + rng() * 900;
    const samples = Array.from({ length: 2000 }, () => patchNoise(rng() * 9000, rng() * 9000, offset)).sort((a, b) => a - b);
    const cover = Math.min(MAX_COVER, share / left);
    layers.push({ name, offset, threshold: samples[Math.floor((1 - cover) * (samples.length - 1))] });
    left = Math.max(1e-6, left - share);
  }
  return layers;
}

/**
 * Map the ground beyond the track. Returns outskirtsGrid()'s size with `data`, the
 * pixels of a terrain id texture (see buildTerrainIdTexturePixelData), and
 * `terrainNameAt(x, z)`. The middle repeats the track's own cells, for the shader to
 * blend with across the join.
 */
export function bakeOutskirts(terrainManager, track) {
  const layout = outskirtsGrid(terrainManager);
  const { size, margin, cellW, cellD, halfWidth, halfDepth } = layout;
  const { cellsPerSide: n, grid, weatherMask, shoreMask, worldWidth, worldDepth } = terrainManager;
  // Far enough out that no feature reaches. Winter turns a border of water to ice.
  const baseType = track.getTerrainTypeAt(worldWidth * 10, worldDepth * 10) ?? TERRAIN_TYPES.PACKED_DIRT;
  const base = baseType.name;
  const layers = patchLayers(landShares(terrainManager, track), base, makeRng(hashSeed(track.id, "outskirts")));
  const names = new Array(size * size);
  const data = new Uint8Array(size * size * 4);

  // Whether terrain at the ground's edge is a real patch there, not a stray cell of
  // the border's dithering.
  const isPatchAt = (name, col, row) => {
    let same = 0;
    for (let r = row - 2; r <= row + 2; r++) {
      for (let c = col - 2; c <= col + 2; c++) {
        if (grid[clamp(r, 0, n - 1) * n + clamp(c, 0, n - 1)]?.name === name) same++;
      }
    }
    return same > 12;
  };

  // The same, for a patch that narrows as it leaves the ground.
  const narrowsTo = (name, dist, col, row) => {
    const alongX = row === 0 || row === n - 1;
    const step = Math.round((dist * 0.7) / (alongX ? cellW : cellD));
    return [-step, step].every((s) => isPatchAt(name, col + (alongX ? s : 0), row + (alongX ? 0 : s)));
  };

  const nameAt = (x, z, dist, col, row) => {
    // Let what crosses the edge come to a ragged end.
    if (dist < EDGE_RUN_MAX) {
      const edge = grid[row * n + col]?.name;
      if (edge && edge !== base
        && dist < EDGE_RUN_MIN + (EDGE_RUN_MAX - EDGE_RUN_MIN) * valueNoise(x / 7 + 31, z / 7)
        && narrowsTo(edge, dist, col, row)) return edge;
    }
    // The patches start small by the track, and die out before the map does.
    const bare = Math.max(1 - smoothstep(3, 16, dist), smoothstep(REACH * 0.7, REACH * 0.95, dist));
    if (bare >= 1) return base;
    for (const { name, offset, threshold } of layers) {
      if (patchNoise(x, z, offset) > threshold + bare * 0.6) return name;
    }
    return base;
  };

  for (let r = 0; r < size; r++) {
    const row = clamp(r - margin, 0, n - 1);
    const z = (r + 0.5) * cellD - halfDepth;
    const dz = Math.max(0, Math.abs(z) - worldDepth / 2);
    for (let c = 0; c < size; c++) {
      const col = clamp(c - margin, 0, n - 1);
      const x = (c + 0.5) * cellW - halfWidth;
      const dist = Math.hypot(Math.max(0, Math.abs(x) - worldWidth / 2), dz);
      const edge = row * n + col; // the ground's nearest cell, or the cell itself
      const k = r * size + c;
      const name = dist > 0 ? nameAt(x, z, dist, col, row) : grid[edge]?.name ?? base;
      names[k] = name;

      let weather = weatherMask?.[edge] ?? 0; // snow in winter, otherwise puddles
      if (dist > 0) {
        weather = track.isWinter
          ? Math.round(snowDepth(TYPE_BY_NAME.get(name)?.snowCover ?? 0, x, z) * 255)
          : weather * Math.max(0, 1 - dist / SHORE_RUN);
      }
      data[k * 4] = TERRAIN_TYPE_INDEX.get(name) ?? 0;
      data[k * 4 + 1] = weather;
      data[k * 4 + 2] = (shoreMask?.[edge] ?? 0) * Math.max(0, 1 - dist / SHORE_RUN);
      data[k * 4 + 3] = 255;
    }
  }

  const terrainNameAt = (x, z) => {
    const c = clamp(Math.floor((x + halfWidth) / cellW), 0, size - 1);
    const r = clamp(Math.floor((z + halfDepth) / cellD), 0, size - 1);
    return names[r * size + c];
  };
  return { ...layout, data, terrainNameAt };
}

/** Whether the land past the wall falls away into the dark, as round a floodlit arena. */
export const isOutsideDark = (track) => track.stadiumLighting && track.borderWall?.enabled !== false;

// ── Plants ───────────────────────────────────────────────────────────────────

const PLANT_REACH = 130;  // metres past the ground
const PLANT_LIMIT = 220;
const PLANT_SPOT = 4;     // metres between the spots tried
// Metres past the ground where each kind starts. Trees keep back, or they would
// stand between the chase camera and a truck at the track's edge.
// `weight` is the share repeated: small things hardly show from the track.
const PLANTS = {
  tree: { gap: 14, weight: 1, spacing: 5 },
  bush: { gap: 4, weight: 0.7, spacing: 2 },
  cactus: { gap: 4, weight: 0.7, spacing: 2 },
  rock: { gap: 4, weight: 0.3, spacing: 1.5 },
};
// Where trees start past a perimeter wall: beyond where the low chase camera gets to
// when the truck drives in from the wall.
const WALLED_TREE_GAP = 36;
const VARIANTS = Math.min(2, PLANT_VARIANTS); // shapes in use per look

/** Every plant and rock on the track, placed or painted: { kind, preset, color, scale, ground }. */
function trackPlants(track) {
  const plants = [];
  const add = (kind, x, z, { preset, color }, scale) => plants.push({
    kind, preset, color, scale: Number(scale) || 1, ground: track.getTerrainTypeAt(x, z)?.name,
  });
  for (const f of track.getFeatures()) {
    if (f.type === "model" && PLANTS[f.model]) add(f.model, f.x, f.z, f, f.scale);
  }
  for (const kind of PAINT_PLANTS) {
    if (!PLANTS[kind]) continue;
    for (const { x, z, entry, scale } of placePlants(track.paint[kind], kind)) add(kind, x, z, entry, scale);
  }
  return plants;
}

/**
 * Plants for the ground beyond the track, copied from those on it: about as many to
 * the hectare, and mostly on the terrain they stand on there. `map` is
 * bakeOutskirts()'s. Returns [{ kind, x, z, heading, scale, seed, preset, color }].
 */
export function placeOutskirtsPlants(track, map) {
  const walled = track.borderWall?.enabled !== false;
  if (isOutsideDark(track)) return [];
  const plants = trackPlants(track);
  if (plants.length === 0) return [];
  const { width: groundW, depth: groundD } = track.getGroundLattice();
  const rng = makeRng(hashSeed(track.id, "outskirts") ^ 0x51ab3e7d);

  // How thickly the plants stand on each terrain, by weight per square metre.
  const area = new Map();
  let totalArea = 0;
  for (let z = 2 - groundD / 2; z < groundD / 2; z += 4) {
    for (let x = 2 - groundW / 2; x < groundW / 2; x += 4) {
      const name = map.terrainNameAt(x, z);
      area.set(name, (area.get(name) ?? 0) + 16);
      totalArea += 16;
    }
  }
  const crowd = (list) => ({ list, weight: list.reduce((sum, p) => sum + PLANTS[p.kind].weight, 0) });
  const all = crowd(plants);
  const byGround = new Map([...area.keys()].map((name) => [name, crowd(plants.filter((p) => p.ground === name))]));
  const pick = ({ list, weight }) => {
    let roll = rng() * weight;
    return list.find((p) => (roll -= PLANTS[p.kind].weight) <= 0) ?? list[list.length - 1];
  };

  const spots = [];
  const halfW = groundW / 2 + PLANT_REACH;
  const halfD = groundD / 2 + PLANT_REACH;
  for (let gz = -halfD; gz < halfD; gz += PLANT_SPOT) {
    for (let gx = -halfW; gx < halfW; gx += PLANT_SPOT) {
      const x = gx + rng() * PLANT_SPOT;
      const z = gz + rng() * PLANT_SPOT;
      const roll = rng();
      const dist = Math.hypot(Math.max(0, Math.abs(x) - groundW / 2), Math.max(0, Math.abs(z) - groundD / 2));
      if (dist <= 0 || dist > PLANT_REACH) continue;
      const ground = map.terrainNameAt(x, z);
      if (NOT_LAND.has(ground)) continue;
      const here = byGround.get(ground);
      const onGround = here ? (here.weight / area.get(ground)) * 0.75 : 0;
      const anywhere = (all.weight / totalArea) * 0.25;
      const clump = 2 * smoothstep(0.3, 0.7, valueNoise(x / 24 + 71, z / 24)); // groves and clearings
      const chance = (onGround + anywhere) * PLANT_SPOT ** 2 * clump * (1 - 0.7 * dist / PLANT_REACH);
      if (roll >= chance) continue;
      const source = pick(rng() * (onGround + anywhere) < onGround ? here : all);
      if (dist < (walled && source.kind === "tree" ? WALLED_TREE_GAP : PLANTS[source.kind].gap)) continue;
      spots.push({ x, z, source, rank: rng() });
    }
  }

  // Over the limit, thin out evenly.
  spots.sort((a, b) => a.rank - b.rank);
  const placed = [];
  for (const { x, z, source } of spots) {
    if (placed.length >= PLANT_LIMIT) break;
    const { kind, preset, color } = source;
    const scale = source.scale * (0.85 + rng() * 0.3);
    const room = PLANTS[kind].spacing * scale;
    if (placed.some((p) => Math.hypot(p.x - x, p.z - z) < Math.max(room, p.room))) continue;
    placed.push({
      kind, x, z, preset, color, scale, room,
      heading: rng() * Math.PI * 2, seed: 1 + Math.floor(rng() * VARIANTS),
    });
  }
  return placed;
}
