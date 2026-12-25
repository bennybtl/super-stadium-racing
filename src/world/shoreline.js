import {
  createTerrainSampler, groupIntoBodies, isMudFeature, isWaterFeature, rasterizeBody, traceShorelines,
} from "../objects/water-field.js";
import { featureFootprint } from "./feature-geometry.js";
import { distToPolyline } from "../utils/polyline-utils.js";

/**
 * The soaked band around water and mud. `terrainManager.shoreMask` holds each
 * cell's nearness to a wet edge, 0–255 (255 on it), which the ground shader turns
 * into darker, shinier ground. Purely visual.
 *
 * A pool's edge is its waterline. Water or mud merely painted on the ground has
 * none, so its edge is where the paint stops.
 */

const BAND = 2.4;         // metres from the edge to nothing, either side
const DITHER_REACH = 2;   // metres the paint is smoothed over
const POOL_RIM = 4;       // paint this near a pool, metres, belongs to it

const isWet = (terrain) => terrain?.name === "water" || terrain?.name === "mud";

export function bakeShoreMask(terrainManager, track) {
  const { cellsPerSide: n, grid, worldWidth, worldDepth } = terrainManager;
  const cellW = worldWidth / n, cellD = worldDepth / n;
  // Coarse grids need a wider band to resolve it.
  const band = Math.max(BAND, Math.max(cellW, cellD) * 1.6);
  const mask = terrainManager.shoreMask = new Uint8Array(n * n);
  const colX = (col) => (col + 0.5 - n / 2) * cellW;
  const rowZ = (row) => (row + 0.5 - n / 2) * cellD;

  const stampEdge = (a, b) => {
    const col0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - band) / cellW + n / 2));
    const col1 = Math.min(n - 1, Math.floor((Math.max(a.x, b.x) + band) / cellW + n / 2));
    const row0 = Math.max(0, Math.floor((Math.min(a.z, b.z) - band) / cellD + n / 2));
    const row1 = Math.min(n - 1, Math.floor((Math.max(a.z, b.z) + band) / cellD + n / 2));
    for (let row = row0; row <= row1; row++) {
      for (let col = col0; col <= col1; col++) {
        const near = 1 - distToPolyline(colX(col), rowZ(row), [a, b]) / band;
        const k = row * n + col;
        mask[k] = Math.max(mask[k], Math.round(near * 255));
      }
    }
  };

  // Pools. Frozen water has no wet edge.
  const water = track.isWinter ? [] : track.features.filter(isWaterFeature);
  const mud = track.features.filter(isMudFeature);
  if (water.length + mud.length > 0) {
    const sample = createTerrainSampler(track);
    for (const body of [...groupIntoBodies(track, water), ...groupIntoBodies(track, mud)]) {
      for (const loop of traceShorelines(rasterizeBody(body, sample))) {
        loop.forEach((p, i) => stampEdge(p, loop[(i + 1) % loop.length]));
      }
    }
  }

  // Painted patches. Their edges are dithered over a few metres, so take the
  // outline of where most of the ground nearby is wet: one line, not a ring round
  // every stray cell. Paint round a pool is part of the pool.
  const pools = [...water, ...mud].map(featureFootprint);
  const byPool = (x, z) => pools.some((p) => p.contains(x, z) || p.distanceOutside(x, z) < POOL_RIM);
  const reach = Math.max(1, Math.round(DITHER_REACH / Math.max(cellW, cellD)));
  const mostlyWet = new Uint8Array(n * n);
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      let wet = 0, total = 0;
      for (let r = Math.max(0, row - reach); r <= Math.min(n - 1, row + reach); r++) {
        for (let c = Math.max(0, col - reach); c <= Math.min(n - 1, col + reach); c++) {
          total++;
          if (isWet(grid[r * n + c])) wet++;
        }
      }
      mostlyWet[row * n + col] = wet * 2 > total ? 1 : 0;
    }
  }
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const here = mostlyWet[row * n + col];
      // Each cell's right and far sides, so every edge is met once.
      for (const [dc, dr] of [[1, 0], [0, 1]]) {
        const c = col + dc, r = row + dr;
        if (c >= n || r >= n || mostlyWet[r * n + c] === here) continue;
        const x = colX(col) + (dc * cellW) / 2, z = rowZ(row) + (dr * cellD) / 2;
        if (byPool(x, z)) continue;
        const hx = (dr * cellW) / 2, hz = (dc * cellD) / 2;
        stampEdge({ x: x - hx, z: z - hz }, { x: x + hx, z: z + hz });
      }
    }
  }
}
