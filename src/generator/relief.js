import { STEP, round, samplesApart } from "./layout.js";
import { blur } from "./line-utils.js";

/**
 * The lie of the land. Height is planned along the lap, not across the arena: the lap
 * climbs from shelf to shelf and drops back, so two legs side by side can be a cliff
 * apart. One mesh is then fitted to the lanes, which leaves the steep ground to the
 * dividers between them, plus hills and ponds on the infield.
 */

const SPACING = 10;     // m between mesh points: fine enough to change height between two legs
const TALLEST = 28;     // m from the lowest shelf to the highest, at full verticality
const START_CLEAR = 36; // m either side of the start line kept level

/**
 * @param {number} o.verticality  0 (level) to 1 (as tall as the hand-made tracks get)
 * @returns {{ features, slopeAt(x, z) }}
 */
export function makeRelief(rng, layout, { verticality, ponds }) {
  const { width, depth } = layout;
  const cols = Math.round(width / SPACING) + 1, rows = Math.round(depth / SPACING) + 1;
  const heights = fitMesh(layout, planHeights(rng, layout, verticality), cols, rows);
  const mesh = {
    type: "meshGrid", regional: false, centerX: 0, centerZ: 0, angle: 0, width, depth, cols, rows,
    heights: heights.map((h) => round(h, 1)), smoothing: 0.6,
  };
  const heightAt = (x, z) => meshCell(x, z, width, depth, cols, rows).reduce((sum, [i, w]) => sum + heights[i] * w, 0);
  const slopeAt = (x, z) =>
    Math.hypot(heightAt(x + 3, z) - heightAt(x - 3, z), heightAt(x, z + 3) - heightAt(x, z - 3)) / 6;
  return { features: [mesh, ...fillInfield(rng, layout, { ponds, slopeAt })], slopeAt };
}

/** Height at every sample of the lap: level-ish shelves joined by short ramps, up to a summit and down. */
function planHeights(rng, { line, crossings }, verticality) {
  const n = line.length;
  const tallest = TALLEST * verticality;
  const grade = 0.12 + 0.26 * verticality; // steepest part of a ramp
  const clear = START_CLEAR / STEP;

  const shelves = 4 + Math.floor(rng() * 3);
  const summit = 1 + Math.floor(rng() * (shelves - 1));
  const levels = Array.from({ length: shelves }, (_, k) => {
    if (k === summit) return tallest;
    const climbed = k < summit ? k / summit : (shelves - k) / (shelves - summit);
    return tallest * Math.max(0, Math.min(1, climbed * 0.85 + (rng() - 0.5) * 0.45)) * (k ? 1 : 0.5);
  });
  // Shelf 0 holds the start line; the others share the rest of the lap.
  const edges = levels.map((_, k) => {
    const at = k / (shelves - 1);
    const jitter = k === 0 || k === shelves - 1 ? 0 : (rng() - 0.5) * 0.5 / (shelves - 1);
    return clear + (n - 2 * clear) * (0.08 + 0.84 * (at + jitter));
  });
  let plan = line.map((_, i) => {
    let h = levels[0];
    edges.forEach((edge, k) => {
      const rise = levels[(k + 1) % shelves] - levels[k];
      // A smooth ramp is 1.5 times steeper in the middle than on average.
      const length = Math.max(8, (1.5 * Math.abs(rise)) / grade / STEP);
      const t = Math.max(0, Math.min(1, (i - edge) / length + 0.5));
      h += rise * t * t * (3 - 2 * t);
    });
    return h;
  });
  // Both ways through a crossing meet at one height.
  for (const { a, b } of crossings) {
    const gap = plan[b] - plan[a];
    const reach = Math.max(14, Math.abs(gap) / grade / STEP);
    const near = (i, at) => Math.exp(-((samplesApart(i, at, n) / reach) ** 2));
    const overlap = near(a, b);
    plan = plan.map((h, i) => h + (gap / 2 / (1 - overlap)) * (near(i, a) - near(i, b)));
  }
  // Ramps that run together can come out too steep: ease them until they aren't.
  for (let pass = 0; pass < 60; pass++) {
    const steepest = Math.max(...plan.map((h, i) => Math.abs(plan[(i + 1) % n] - h))) / STEP;
    if (steepest <= grade * 1.1) break;
    plan = blur(plan, 3);
  }
  return blur(plan, 2);
}

/** The four mesh points round a spot, as [index, weight]. */
function meshCell(x, z, width, depth, cols, rows) {
  const u = Math.max(0, Math.min(cols - 1.001, ((x + width / 2) / width) * (cols - 1)));
  const v = Math.max(0, Math.min(rows - 1.001, ((z + depth / 2) / depth) * (rows - 1)));
  const c = Math.floor(u), r = Math.floor(v), s = u - c, t = v - r;
  return [
    [r * cols + c, (1 - s) * (1 - t)], [r * cols + c + 1, s * (1 - t)],
    [(r + 1) * cols + c, (1 - s) * t], [(r + 1) * cols + c + 1, s * t],
  ];
}

/** Mesh heights that put every lane at its planned height, level from side to side. */
function fitMesh({ line, heading, halfWidth, width, depth }, plan, cols, rows) {
  const spots = line.flatMap((p, i) => [-0.65, 0, 0.65].map((side) => {
    const across = side * halfWidth[i];
    return {
      cell: meshCell(p.x + Math.cos(heading[i]) * across, p.z - Math.sin(heading[i]) * across, width, depth, cols, rows),
      h: plan[i],
    };
  }));
  const mean = plan.reduce((a, b) => a + b, 0) / plan.length;
  let heights = new Array(cols * rows).fill(mean);
  for (let pass = 0; pass < 200; pass++) {
    // Relax toward the neighbours, which carries the lanes' heights out over open ground...
    heights = heights.map((h, i) => {
      const c = i % cols, r = (i - c) / cols;
      const around = [];
      if (c > 0) around.push(heights[i - 1]);
      if (c < cols - 1) around.push(heights[i + 1]);
      if (r > 0) around.push(heights[i - cols]);
      if (r < rows - 1) around.push(heights[i + cols]);
      return h + (around.reduce((a, b) => a + b, 0) / around.length - h) * 0.25;
    });
    // ...then pull the points under the lanes back to the plan.
    for (let fit = 0; fit < 3; fit++) {
      const pull = new Array(heights.length).fill(0), weight = new Array(heights.length).fill(0);
      for (const { cell, h } of spots) {
        const off = h - cell.reduce((sum, [i, w]) => sum + heights[i] * w, 0);
        for (const [i, w] of cell) { pull[i] += off * w; weight[i] += w; }
      }
      heights = heights.map((h, i) => (weight[i] ? h + pull[i] / weight[i] : h));
    }
  }
  const lowest = Math.min(...heights);
  return heights.map((h) => h - lowest);
}

/** Hills and ponds in the middle of ground wide enough to hold one clear of the walls. */
function fillInfield(rng, { outside, width, depth }, { ponds, slopeAt }) {
  const { field, cols } = outside;
  const spots = [];
  for (let z = -depth / 2 + 10; z <= depth / 2 - 10; z += 2) {
    for (let x = -width / 2 + 10; x <= width / 2 - 10; x += 2) {
      const room = field[(z + depth / 2) * cols + x + width / 2];
      if (room > 7) spots.push({ x, z, room });
    }
  }
  spots.sort((a, b) => b.room - a.room);
  const taken = [];
  for (const spot of spots) {
    if (taken.length >= 6) break;
    if (taken.every((t) => Math.hypot(t.x - spot.x, t.z - spot.z) > t.room + spot.room)) taken.push(spot);
  }
  let left = 2; // ponds
  return taken.flatMap(({ x, z, room }) => {
    const pond = left > 0 && rng() < ponds && slopeAt(x, z) < 0.09;
    if (pond) left--;
    else if (rng() < 0.2) return [];
    const radius = Math.min(room - 1.5, 14);
    return [{
      type: "hill", centerX: x, centerZ: z, radiusX: round(radius, 1), radiusZ: round(radius * (0.8 + rng() * 0.2), 1),
      angle: Math.round(rng() * 90), height: pond ? -3 : round(2.5 + rng() * Math.min(4, radius / 3), 1),
      waterLevelOffset: pond ? 1 : 0, terrainType: pond ? "water" : null, blendWidth: 3,
      jitter: round(0.15 + rng() * 0.15), jitterSeed: Math.floor(rng() * 9000) + 1,
    }];
  });
}
