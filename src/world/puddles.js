import { wetTerrain } from "./terrain.js";
import { createWaterDepthSampler } from "../objects/water-field.js";
import { deriveTunnel, rasterizeBores, sampleBore } from "./tunnel-geometry.js";
import { rngStream } from "../sim/rng.js";

/**
 * Puddles on the terrain grid: the ones painted on the track (`track.paint.water`),
 * and in rain, more scattered over the level ground, where every other cell gets
 * the wet version of its terrain too.
 *
 * `terrainManager.weatherMask` holds each cell's puddle strength, 0–255. It is
 * PUDDLE_EDGE at a puddle's outline, which is where the truck physics switches
 * to puddle terrain and where the ground shader draws the shore.
 */

export const PUDDLE_EDGE = 0.5;

// In rain, puddles are attempted along the racing line first, then thinly over the rest
// of the track. One too big for its bit of level ground shrinks to fit, or is
// skipped if even a small one won't.
const AREA_PER_ATTEMPT = 400;  // m² of track
const LINE_PER_ATTEMPT = 6;    // metres of racing line
const RACE_LINE_SPREAD = 4;    // ...landing within this far of it, metres
const RADIUS = [1.6, 4.4];
const MIN_GAP = 3;             // dry ground kept between puddles, metres
const SHRINK_STEPS = [1, 0.7, 0.5];
const MAX_RELIEF = 0.25;       // rim heights may differ this much from the centre

// How fast a painted puddle's strength changes across its edge, per metre: about
// that of a middling rain puddle.
const PAINTED_SLOPE = 0.17;

/** Puddle strength 0–1 per cell from the track's painted water, or null if it has none. */
function paintedStrength({ cellsPerSide: n, worldWidth, worldDepth }, track) {
  if (track.paint.water.isEmpty) return null;
  const cellW = worldWidth / n;
  const cellD = worldDepth / n;
  const wet = new Uint8Array(n * n);
  for (let k = 0; k < wet.length; k++) {
    wet[k] = track.paint.water.at(((k % n) + 0.5 - n / 2) * cellW, (Math.floor(k / n) + 0.5 - n / 2) * cellD) ? 1 : 0;
  }

  const strength = new Float32Array(n * n);
  const reach = (1 - PUDDLE_EDGE) / PAINTED_SLOPE;
  const reachC = Math.ceil(reach / cellW), reachR = Math.ceil(reach / cellD);
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const here = wet[row * n + col];
      let nearest = Infinity; // metres to a cell on the other side of the edge
      for (let r = Math.max(0, row - reachR); r <= Math.min(n - 1, row + reachR); r++) {
        for (let c = Math.max(0, col - reachC); c <= Math.min(n - 1, col + reachC); c++) {
          if (wet[r * n + c] !== here) nearest = Math.min(nearest, Math.hypot((c - col) * cellW, (r - row) * cellD));
        }
      }
      // The edge itself is half a cell nearer.
      const inside = (nearest - Math.min(cellW, cellD) / 2) * (here ? 1 : -1);
      strength[row * n + col] = Math.max(0, Math.min(1, PUDDLE_EDGE + inside * PAINTED_SLOPE));
    }
  }
  return strength;
}

const toMask = (strength) => Uint8Array.from(strength, (s) => Math.round(s * 255));

/** Just what the ground shader needs to draw the painted puddles. The editor's live update. */
export function bakePaintedPuddleMask(terrainManager, track) {
  const strength = paintedStrength(terrainManager, track);
  terrainManager.weatherMask = strength && toMask(strength);
}

/** The painted puddles in dry weather. */
export function applyPaintedPuddles(terrainManager, track) {
  const strength = paintedStrength(terrainManager, track);
  if (!strength) return;
  const { grid } = terrainManager;
  for (let k = 0; k < grid.length; k++) if (strength[k] >= PUDDLE_EDGE) grid[k] = wetTerrain(grid[k], true);
  terrainManager.weatherMask = toMask(strength);
}

export function applyRain(terrainManager, track) {
  const { cellsPerSide: n, grid, worldWidth, worldDepth } = terrainManager;
  const cellW = worldWidth / n;
  const cellD = worldDepth / n;
  const strength = paintedStrength(terrainManager, track) ?? new Float32Array(n * n);

  const rng = rngStream(track.weatherSeed, "puddles");
  const waterDepthAt = createWaterDepthSampler(track);
  const linePoints = track.features.find((f) => f?.type === "aiPath")?.points ?? [];
  const tunnels = track.features.filter((f) => f?.type === "tunnel")
    .map((f) => deriveTunnel(f, (x, z) => track.getHeightAt(x, z)));
  const bores = tunnels.length > 0 ? rasterizeBores(tunnels) : null;
  // Coarse grids can't resolve the smallest puddles.
  const radiusScale = Math.max(1, Math.max(cellW, cellD) * 0.75);

  const spots = [];
  for (let i = 0; i < linePoints.length; i++) {
    const a = linePoints[i], b = linePoints[(i + 1) % linePoints.length];
    const chance = Math.hypot(b.x - a.x, b.z - a.z) / LINE_PER_ATTEMPT;
    for (let count = Math.floor(chance + rng()); count > 0; count--) {
      const t = rng();
      spots.push({
        x: a.x + (b.x - a.x) * t + (rng() * 2 - 1) * RACE_LINE_SPREAD,
        z: a.z + (b.z - a.z) * t + (rng() * 2 - 1) * RACE_LINE_SPREAD,
      });
    }
  }
  for (let i = Math.round((track.width * track.depth) / AREA_PER_ATTEMPT); i > 0; i--) {
    spots.push({ x: (rng() - 0.5) * track.width, z: (rng() - 0.5) * track.depth });
  }

  const isLevelAndDry = (x, z, radius) => {
    if (bores && sampleBore(bores, x, z)) return false;
    const y = track.getHeightAt(x, z);
    for (let i = 0; i < 8; i++) {
      const px = x + Math.cos((i * Math.PI) / 4) * radius;
      const pz = z + Math.sin((i * Math.PI) / 4) * radius;
      if (Math.abs(px) > track.width / 2 || Math.abs(pz) > track.depth / 2) return false;
      if (Math.abs(track.getHeightAt(px, pz) - y) > MAX_RELIEF || waterDepthAt(px, pz) > 0) return false;
    }
    return waterDepthAt(x, z) <= 0;
  };

  const minRadius = RADIUS[0] * radiusScale;
  const placed = [];
  for (const { x, z } of spots) {
    const fullRadius = (RADIUS[0] + rng() * (RADIUS[1] - RADIUS[0])) * radiusScale;
    const phaseA = rng() * Math.PI * 2;
    const phaseB = rng() * Math.PI * 2;
    const radius = SHRINK_STEPS.map((k) => k * fullRadius).find((r) => r >= minRadius
      && placed.every((p) => Math.hypot(p.x - x, p.z - z) >= p.radius + r + MIN_GAP)
      && isLevelAndDry(x, z, r));
    if (!radius) continue;
    placed.push({ x, z, radius });

    // Strength falls from 1 at the centre through PUDDLE_EDGE at a wobbly rim.
    const reach = radius * 3;
    const col0 = Math.max(0, Math.floor((x - reach) / cellW + n / 2));
    const col1 = Math.min(n - 1, Math.ceil((x + reach) / cellW + n / 2));
    const row0 = Math.max(0, Math.floor((z - reach) / cellD + n / 2));
    const row1 = Math.min(n - 1, Math.ceil((z + reach) / cellD + n / 2));
    for (let row = row0; row <= row1; row++) {
      for (let col = col0; col <= col1; col++) {
        const dx = (col + 0.5 - n / 2) * cellW - x;
        const dz = (row + 0.5 - n / 2) * cellD - z;
        const angle = Math.atan2(dz, dx);
        const rim = radius * (1 + 0.25 * Math.sin(2 * angle + phaseA) + 0.15 * Math.sin(3 * angle + phaseB));
        const s = 1 - ((1 - PUDDLE_EDGE) * Math.hypot(dx, dz)) / rim;
        const k = row * n + col;
        if (s > strength[k]) strength[k] = s;
      }
    }
  }

  for (let k = 0; k < grid.length; k++) grid[k] = wetTerrain(grid[k], strength[k] >= PUDDLE_EDGE);
  terrainManager.weatherMask = toMask(strength);
}
