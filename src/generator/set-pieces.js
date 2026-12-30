import { STEP, findCorners, findRuns, samplesApart, round } from "./layout.js";
import { wrap } from "./line-utils.js";

/**
 * What the lap is made of: jumps, whoops, pits and mounds on the straights, berms and
 * holes in the corners. Sizes and spacing follow the hand-made tracks, where a kicker is
 * about 18 × 18 m and 3–4.5 m high and has 20–50 m of clear track after it.
 */

const deg = (rad) => (rad * 180) / Math.PI;

/** A point on the lap: `along` metres past sample i, `side` metres right of the centre. */
export function placeOn({ line, heading }, i, side = 0) {
  const k = wrap(Math.round(i), line.length);
  const h = heading[k];
  return { x: line[k].x + Math.cos(h) * side, z: line[k].z - Math.sin(h) * side, heading: h, k };
}

/** Degrees that turn a feature's local X axis to point along `heading`. */
const alongX = (heading) => round(deg(Math.PI / 2 - heading), 1);

/**
 * The pieces a straight can hold. `build(ctx, at)` gets the sample its middle sits on and
 * returns features; `length` is what it takes up, `runout` the clear track it needs after.
 */
const PIECES = {
  // One big ramp and a drop.
  kicker: {
    length: 18, runout: 26,
    build: ({ slab, rng }, at) => [slab(at, 0, 18, 0.72, { ramp: 3 + rng() * 1.3 })],
  },
  // Up, a gap, and a landing slope.
  gap: {
    length: 46, runout: 18,
    build: ({ slab, rng }, at) => {
      const height = 2.6 + rng() * 0.9;
      const half = 14 + rng() * 2;
      return [
        slab(at - half / STEP, 0, 17, 0.76, { ramp: height }),
        slab(at + half / STEP, 0, 17, 0.76, { ramp: -height }),
      ];
    },
  },
  // Up onto a wide flat top and off again.
  tabletop: {
    length: 28, runout: 20,
    build: ({ slab, rng }, at) => [slab(at, 0, 27, 0.9, { height: 1.8 + rng() * 1.2, transition: 7.5 })],
  },
  // Two for a short straight: a low table, and a hump on one side to take or steer round.
  hop: {
    length: 13, runout: 9, most: 2,
    build: ({ slab, rng }, at) => [slab(at, 0, 13, 0.8, { height: 1.4 + rng() * 0.8, transition: 5 })],
  },
  shoulder: {
    length: 14, runout: 8, most: 2,
    build: ({ mound, rng }, at) =>
      [mound(at, rng() < 0.5 ? -7 : 7, 7, 1.8 + rng() * 1.2, { across: 6.5, terrainType: "loose_dirt" })],
  },
  whoops: {
    length: 26, runout: 8,
    build: ({ slab, rng }, at) => {
      const height = 0.9 + rng() * 0.4;
      const count = 4 + Math.floor(rng() * 2);
      return Array.from({ length: count }, (_, i) =>
        slab(at + ((i - (count - 1) / 2) * 5.8) / STEP, 0, 3.8, 0.84, { height, transition: 1.1, loose: true }));
    },
  },
  // Two or three round humps the full width of the lane.
  rollers: {
    length: 34, runout: 12,
    build: ({ mound, rng }, at) => {
      const height = 1.6 + rng() * 0.8;
      return [-1, 0, 1].map((k) => mound(at + (k * 12) / STEP, 0, 7, height * (k ? 1 : 1.15), { across: 11 }));
    },
  },
  // Small tables left and right: weave between them or hop over.
  stagger: {
    length: 34, runout: 10,
    build: ({ slab, rng }, at) => {
      const first = rng() < 0.5 ? -1 : 1;
      return [-1, 0, 1].map((k) =>
        slab(at + (k * 13) / STEP, first * (k ? 5.5 : -5.5), 9, 0.36, { height: 1.8 + rng() * 0.8, transition: 3.2 }));
    },
  },
  // A ramp over a pool. The pool covers most of the lane, so going round is slow and tight.
  waterJump: {
    length: 44, runout: 18, flat: true,
    build: ({ slab, rng }, at) => [
      slab(at - 14 / STEP, 0, 14, 0.7, { ramp: 2.4 + rng() * 0.8 }),
      slab(at + 6 / STEP, 0, 20, 0.86, { height: -2, transition: 5, terrainType: "water", waterLevelOffset: 0.8 }),
    ],
  },
  // Mud on one side of the lane, so there is a dry line and a short one.
  mudHole: {
    length: 22, runout: 6,
    build: ({ mound, rng }, at) => [
      mound(at, (rng() < 0.5 ? -1 : 1) * (4 + rng() * 2), 11, -1.4 - rng() * 0.6, { across: 8, terrainType: "mud", blendWidth: 3.5 }),
    ],
  },
  rockGarden: {
    length: 32, runout: 10,
    build: ({ mound, rng, patch }, at) => [
      patch(at, 0, 34, 21, "rocky", 0.55),
      ...[[-5, -6], [-1.5, 4.5], [2.5, -4], [5.5, 6]].map(([k, side]) =>
        mound(at + k, side + (rng() - 0.5) * 2, 4 + rng() * 2, 1 + rng() * 0.8, { terrainType: "rocky", blendWidth: 2, jitter: 0.25 })),
    ],
  },
};

/** How likely each piece is on each surface. */
const MENUS = {
  dirt: { hop: 0.25, shoulder: 0.25, kicker: 5, gap: 4, tabletop: 3, whoops: 4, rollers: 2.5, stagger: 2.5, waterJump: 1.6, mudHole: 0.7, rockGarden: 0.8 },
  woods: { hop: 0.25, shoulder: 0.25, kicker: 4, gap: 3, tabletop: 3, whoops: 2.5, rollers: 3, stagger: 1.5, waterJump: 1.6, mudHole: 1.6, rockGarden: 0.8 },
  quarry: { hop: 0.25, shoulder: 0.25, kicker: 5, gap: 4, tabletop: 4, whoops: 1.5, rollers: 1.5, stagger: 3, waterJump: 1.4, mudHole: 0.4, rockGarden: 4 },
  road: { tabletop: 1, hop: 1 },
};
const BIG = ["kicker", "gap", "waterJump"];

/**
 * @param {object} o.slopeAt  (x, z) → how steep the ground under the pieces is
 * @returns { features, placed: [{ kind, from, to }] } with sample indices
 */
export function makeSetPieces(rng, layout, { menu, density, slopeAt }) {
  const { line, halfWidth, curvature, crossings } = layout;
  const n = line.length;
  const features = [], placed = [];
  const ctx = makeBuilders(rng, layout);
  const weights = { ...MENUS[menu] };

  const nearCrossing = (i, metres) =>
    crossings.some(({ a, b }) => Math.min(samplesApart(i, a, n), samplesApart(i, b, n)) * STEP < metres);
  // Nothing on the grid or just past the line, and nothing cross traffic would hit side on.
  const isFree = (i) => wrap(i, n) * STEP > 22 && (n - wrap(i, n)) * STEP > 34 && !nearCrossing(i, 25);
  const straights = findRuns(n, (i) => Math.abs(curvature[i]) < 1 / 48 && isFree(i))
    .map((run) => ({ ...run, clear: clearAfter(run.from + run.count, curvature) }))
    .sort((a, b) => b.count - a.count);

  let big = 0;
  for (const { from, count, clear } of straights) {
    let at = from + 2;
    const end = from + count;
    while (at < end) {
      const room = (end - at) * STEP;
      const options = Object.entries(weights).filter(([kind, weight]) => {
        const piece = PIECES[kind];
        const middle = placeOn(layout, at + piece.length / 2 / STEP);
        return weight > 0 && piece.length <= room && piece.length + piece.runout <= room + clear + 8
          && !(piece.flat && slopeAt(middle.x, middle.z) > 0.07);
      });
      if (!options.length) break;
      // The first big straight always gets a real jump.
      const jumps = big === 0 && menu !== "road" ? options.filter(([kind]) => BIG.includes(kind)) : [];
      const kind = pick(rng, jumps.length ? jumps : options);
      const { length, runout, build } = PIECES[kind];
      if (rng() < density || jumps.length) {
        features.push(...build(ctx, at + length / 2 / STEP));
        placed.push({ kind, from: at, to: at + length / STEP });
        const used = placed.filter((piece) => piece.kind === kind).length;
        weights[kind] = used === PIECES[kind].most ? 0 : weights[kind] * 0.45; // keep the lap varied
        if (BIG.includes(kind)) big++;
        at += Math.round((length + runout * (0.55 + rng() * 0.35)) / STEP);
      } else {
        at += Math.round((14 + rng() * 12) / STEP);
      }
    }
  }

  for (const corner of findCorners(layout)) {
    if (!isFree(corner.middle)) continue;
    features.push(...dressCorner(rng, ctx, layout, corner, menu));
  }
  for (const { x, z, a } of crossings) features.push(...dressCrossing(rng, ctx, menu, { x, z, a }, slopeAt));
  return { features, placed, halfWidth };
}

/** Metres of gentle track after a sample. */
function clearAfter(i, curvature) {
  let k = 0;
  while (k < 40 && Math.abs(curvature[wrap(i + k, curvature.length)]) < 1 / 38) k++;
  return k * STEP;
}

function pick(rng, entries) {
  let roll = rng() * entries.reduce((sum, [, weight]) => sum + weight, 0);
  return (entries.find(([, weight]) => (roll -= weight) <= 0) ?? entries[entries.length - 1])[0];
}

function makeBuilders(rng, layout) {
  const seed = () => Math.floor(rng() * 9000) + 1;
  /** A squareHill across the lane: `length` m along it, `cover` of its width. */
  const slab = (at, side, length, cover, { ramp, height, transition = 4, terrainType = null, loose, ...more }) => {
    const { x, z, heading, k } = placeOn(layout, at, side);
    const angle = alongX(heading);
    const feature = {
      type: "squareHill", centerX: round(x), centerZ: round(z),
      width: length, depth: round(layout.halfWidth[k] * 2 * cover, 1), angle,
      waterLevelOffset: 0, transition: Math.min(transition, length / 2),
      terrainType: loose ? "loose_dirt" : terrainType, edgeShape: 0.8, ...more,
    };
    if (loose || terrainType) feature.blendWidth = 2.5;
    if (ramp === undefined) return { ...feature, height: round(height) };
    // Reverse races climb it from the other end.
    return {
      ...feature, heightAtMin: round(Math.max(0, -ramp)), heightAtMax: round(Math.max(0, ramp)),
      reverseOverride: { angle: round(angle + 180, 1) },
    };
  };
  /** A round hill or hole, `radius` along the lane and `across` it. */
  const mound = (at, side, radius, height, { across = radius, terrainType = null, blendWidth = 3, jitter = 0.12 } = {}) => {
    const { x, z, heading } = placeOn(layout, at, side);
    return {
      type: "hill", centerX: round(x), centerZ: round(z), radiusX: round(radius, 1), radiusZ: round(across, 1),
      angle: alongX(heading), height: round(height), waterLevelOffset: 0, terrainType, blendWidth,
      edgeShape: 0.8, jitter, jitterSeed: seed(),
    };
  };
  const patch = (at, side, length, across, terrainType, roughness) => {
    const { x, z, heading } = placeOn(layout, at, side);
    return {
      type: "terrain", shape: "circle", centerX: round(x), centerZ: round(z), width: round(length, 1),
      depth: round(across, 1), rotation: alongX(heading), terrainType, roughness, blendWidth: 4,
    };
  };
  return { rng, slab, mound, patch };
}

/** A corner is bermed, rutted, mounded or left alone. */
function dressCorner(rng, { mound, patch }, layout, corner, menu) {
  if (menu === "road") return [];
  const { from, count, middle, angle } = corner;
  const outer = angle > 0 ? -1 : 1; // right turns run wide to the left
  const wide = layout.halfWidth[middle];
  const roll = rng();

  if (Math.abs(angle) > 1.1 && roll < 0.38) {
    const points = [];
    const steps = Math.max(3, Math.round((count * STEP) / 16));
    for (let k = 0; k <= steps; k++) {
      const { x, z } = placeOn(layout, from - 3 + ((count + 6) * k) / steps, outer * (wide - 1));
      points.push({ x: round(x), z: round(z), radius: 10 });
    }
    return [{
      type: "polyHill", points, height: round(2.4 + rng() * 1.2), width: round(12 + rng() * 3, 1),
      terrainType: null, closed: false, filled: false, edgeShape: 1, endTaper: true,
    }];
  }
  if (roll < 0.62) {
    const mud = rng() < (menu === "woods" ? 0.6 : 0.35);
    return [mound(middle, -outer * wide * 0.35, 11 + rng() * 2, mud ? -1.7 : -1.3, {
      across: 8.5, terrainType: mud ? "mud" : "loose_dirt", blendWidth: 4,
    })];
  }
  if (roll < 0.82) {
    const spread = Math.min(count / 3, 6);
    return [-1, 1].map((k) => mound(middle + k * spread, outer * wide * 0.45, 7.5 + rng(), 2 + rng() * 1.2, {
      terrainType: "loose_dirt", blendWidth: 3.5,
    }));
  }
  return [patch(middle, 0, 26, wide * 1.7, menu === "quarry" ? "rocky" : "loamy_dirt", 0.3)];
}

/** Where the lap crosses itself, both directions meet the same thing from any side. */
function dressCrossing(rng, _ctx, menu, { x, z }, slopeAt) {
  if (menu === "road") return [];
  const base = { centerX: round(x), centerZ: round(z), angle: Math.round(rng() * 45), waterLevelOffset: 0 };
  const roll = rng();
  if (roll < 0.35 && slopeAt(x, z) < 0.07) {
    return [{ type: "hill", ...base, radiusX: 12, radiusZ: 12, height: -1.6, waterLevelOffset: 0.7, terrainType: "water", blendWidth: 2, edgeShape: 0.8, jitter: 0.2, jitterSeed: 7 }];
  }
  if (roll < 0.75) {
    return [{ type: "squareHill", ...base, width: 24, depth: 24, height: round(1.6 + rng()), transition: 8, terrainType: null, edgeShape: 0.8 }];
  }
  return [];
}

