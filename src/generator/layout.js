import { traceContours, simplifyPolyline } from "../world/contours.js";
import { distToPolyline, expandPolyline } from "../utils/polyline-utils.js";
import {
  blur, curvatures, distance, headings, lerp, resample, simplifyClosed, smoothLine, wrap,
} from "./line-utils.js";

/**
 * Where a generated track goes: its centre line, how wide it is, its walls and the
 * racing line. Numbers here are measured from the hand-made tracks (docs/TRACK_GENERATOR.md).
 *
 * The lap is a loop on a coarse lattice that fills the arena, so neighbouring legs are a
 * lane apart and share one divider. The walls are then the outline of what is left over,
 * which is what makes the islands and peninsulas.
 */

export const STEP = 2; // m between samples of the centre line
const EDGE = 16; // m from the arena's edge to the outermost centre line
const CUT_CORNERS = 1.17; // a lattice loop is this much longer than the lap that rounds it off
const LANE = { min: 30, max: 43 }; // m between neighbouring legs
const HALF_WIDTH = { min: 9.5, max: 14 }; // m from the centre line to a wall
const DIVIDER = 4.5; // least thickness of the ground between two legs, m
const MIN_ISLAND = 90; // m²; anything smaller is left open
const WALL_ROOM = 6; // m the racing line keeps from the walls
const FIELD_REACH = 16; // m past the walls that `outside` still measures

/** @returns a layout, or null when this roll didn't work out. */
export function makeLayout(rng, { width, depth, crossover, lengthPerArea }) {
  const lattice = makeLattice(rng, width, depth);
  const loop = pickLoop(rng, lattice, { crossover, target: ((lengthPerArea * width * depth) / 1000) * CUT_CORNERS });
  if (!loop) return null;

  const corners = bendLoop(rng, lattice, loop);
  let line = smoothLine(resample(roundCorners(rng, corners), STEP), 2.2);
  line = resample(line, STEP);
  if (line.some((p) => Math.abs(p.x) > width / 2 - 13 || Math.abs(p.z) > depth / 2 - 13)) return null;

  line = startOnMainStraight(line);
  if (!line) return null;
  const crossings = findCrossings(line);
  if (crossings.length !== loop.crossings) return null;

  const heading = headings(line);
  const curvature = curvatures(line, heading, STEP);
  if (curvature.some((k) => Math.abs(k) > 1 / 9)) return null;
  const halfWidth = fitWidths(rng, line, curvature, crossings);
  if (!halfWidth) return null;

  const outside = measureOutside(line, halfWidth, width, depth);
  const { walls, islands } = traceWalls(outside);
  if (islands.length < 1 + crossings.length) return null; // a lobe with nothing to drive round
  const layout = {
    width, depth, line, heading, curvature, halfWidth, crossings, outside, walls, islands,
    length: line.length * STEP,
  };
  layout.racingLine = makeRacingLine(layout);
  return layout;
}

// ── The loop ─────────────────────────────────────────────────────────────────

/** Columns and rows of possible corner points, unevenly spaced. */
function makeLattice(rng, width, depth) {
  const axis = (size) => {
    const span = size - 2 * EDGE;
    const fewest = Math.max(1, Math.ceil(span / LANE.max));
    const most = Math.max(fewest, Math.floor(span / LANE.min));
    const lanes = fewest + Math.round(rng() ** 0.35 * (most - fewest)); // more often tight than roomy
    const slack = Math.max(0, span / lanes - LANE.min) * 0.6;
    return Array.from({ length: lanes + 1 }, (_, i) => {
      const loose = i > 0 && i < lanes ? (rng() - 0.5) * slack : 0;
      return -span / 2 + (i * span) / lanes + loose;
    });
  };
  return { xs: axis(width), zs: axis(depth) };
}

const HEADINGS = [[1, 0], [0, 1], [-1, 0], [0, -1]];

/**
 * The outline of a random blob of lattice faces is a random loop. Two faces that only
 * touch at a corner make the outline cross itself there, which is a figure eight.
 */
function pickLoop(rng, { xs, zs }, { crossover, target }) {
  const cols = xs.length - 1, rows = zs.length - 1;
  const rate = (faces) => {
    const loop = traceOutline(faces, cols, rows);
    if (!loop || loop.crossings !== (crossover ? 1 : 0)) return null;
    return { faces, loop, score: scoreLoop(loop, xs, zs, target) };
  };
  let best = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    const rated = rate(growBlob(rng, cols, rows, crossover));
    if (rated && !(best?.score >= rated.score)) best = rated;
  }
  // Then nudge it a face or two at a time.
  for (let attempt = 0; best && attempt < 120; attempt++) {
    const faces = best.faces.slice();
    for (let k = rng() < 0.5 ? 1 : 2; k > 0; k--) faces[Math.floor(rng() * faces.length)] ^= 1;
    const rated = rate(faces);
    if (rated && rated.score > best.score) best = rated;
  }
  return best?.score > 0 ? best.loop : null;
}

function growBlob(rng, cols, rows, crossover) {
  const faces = new Uint8Array(cols * rows);
  const inside = (c, r) => c >= 0 && r >= 0 && c < cols && r < rows;
  const wanted = Math.max(2, Math.round(cols * rows * (0.35 + rng() * 0.35)));
  const list = [[Math.floor(rng() * cols), Math.floor(rng() * rows)]];
  faces[list[0][1] * cols + list[0][0]] = 1;
  let diagonal = crossover;
  for (let guard = 0; list.length < wanted && guard < 200; guard++) {
    const [c, r] = list[Math.floor(rng() * list.length)];
    let [dc, dr] = HEADINGS[Math.floor(rng() * 4)];
    if (diagonal && list.length >= wanted * 0.35) {
      [dc, dr] = [rng() < 0.5 ? 1 : -1, rng() < 0.5 ? 1 : -1];
      if (inside(c + dc, r + dr)) diagonal = false;
    }
    if (!inside(c + dc, r + dr) || faces[(r + dr) * cols + c + dc]) continue;
    faces[(r + dr) * cols + c + dc] = 1;
    list.push([c + dc, r + dr]);
  }
  return faces;
}

/** Follow a blob's outline, straight on where it crosses. Null unless that is one loop. */
function traceOutline(faces, cols, rows) {
  const face = (c, r) => (c >= 0 && r >= 0 && c < cols && r < rows ? faces[r * cols + c] : 0);
  // Is there an outline edge from node (c, r) in direction d?
  const hasEdge = (c, r, d) => [
    face(c, r) !== face(c, r - 1), face(c, r) !== face(c - 1, r),
    face(c - 1, r) !== face(c - 1, r - 1), face(c, r - 1) !== face(c - 1, r - 1),
  ][d];

  let edges = 0, crossings = 0, start = null;
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const dirs = [0, 1, 2, 3].filter((d) => hasEdge(c, r, d));
      edges += dirs.length / 2;
      if (dirs.length === 4) crossings++;
      else if (dirs.length && !start) start = { c, r, d: dirs[0] };
    }
  }
  if (!start) return null;

  const nodes = [];
  let { c, r, d } = start;
  do {
    nodes.push({ c, r, d });
    c += HEADINGS[d][0];
    r += HEADINGS[d][1];
    if (!hasEdge(c, r, d)) d = [(d + 1) % 4, (d + 3) % 4].find((turn) => hasEdge(c, r, turn));
  } while ((c !== start.c || r !== start.r || d !== start.d) && nodes.length <= edges);
  return nodes.length === edges ? { nodes, crossings } : null;
}

/** Straights of a lattice loop: { from, edges, length, turn } with `turn` (±1) at its end. */
function loopLegs(nodes, xs, zs) {
  const n = nodes.length;
  const starts = nodes.map((_, i) => i).filter((i) => nodes[i].d !== nodes[wrap(i - 1, n)].d);
  return starts.map((from, k) => {
    const to = starts[(k + 1) % starts.length];
    const a = nodes[from], b = nodes[to];
    return {
      from,
      edges: wrap(to - from, n) || n,
      length: Math.abs(xs[a.c] - xs[b.c]) + Math.abs(zs[a.r] - zs[b.r]),
      turn: wrap(b.d - a.d, 4) === 1 ? 1 : -1,
    };
  });
}

/** How much a loop is like the hand-made ones. Not wanted at all below zero. */
function scoreLoop({ nodes }, xs, zs, target) {
  const legs = loopLegs(nodes, xs, zs);
  const length = legs.reduce((sum, leg) => sum + leg.length, 0);
  const n = legs.length;
  if (n < 6) return -1; // a plain rectangle

  const longest = Math.max(...legs.map((leg) => leg.length));
  const left = legs.filter((leg) => leg.turn > 0).length;
  const stairs = legs.filter((leg, i) => leg.edges === 1 && leg.turn !== legs[wrap(i - 1, n)].turn).length;
  const hairpins = legs.filter((leg, i) => leg.edges === 1 && leg.turn === legs[wrap(i - 1, n)].turn).length;
  const kinds = new Set(legs.map((leg) => leg.edges)).size;

  // A side of the arena left empty.
  const reach = (key, last) => (nodes.some((p) => p[key] === 0) ? 0 : 1) + (nodes.some((p) => p[key] === last) ? 0 : 1);
  const unused = reach("c", xs.length - 1) + reach("r", zs.length - 1);

  let score = 3 - unused * 1.5;
  score -= Math.abs(length - target) / (target * 0.07);
  score -= longest < 75 ? 2 : longest > 150 ? 1 : 0;
  score -= Math.max(0, n - 14) * 0.5;
  score -= Math.max(0, stairs - 2) * 0.6;
  score += Math.min(hairpins, 3) * 0.45;
  score += Math.min(kinds, 3) * 0.4;
  score += Math.min(left, n - left, 4) * 0.3; // turning both ways
  return score;
}

/** The loop's corners in metres, with its jogs opened into diagonals and its legs askew. */
function bendLoop(rng, { xs, zs }, { nodes }) {
  const legs = loopLegs(nodes, xs, zs);
  const n = legs.length;
  const gap = (list, i) => Math.min(list[i] - (list[i - 1] ?? -Infinity), (list[i + 1] ?? Infinity) - list[i]);
  const corners = legs.map((leg) => {
    const { c, r } = nodes[leg.from];
    const loose = (list, i) => (rng() - 0.5) * Math.max(0, gap(list, i) - LANE.min) * 0.7;
    return { x: xs[c] + loose(xs, c), z: zs[r] + loose(zs, r) };
  });

  // A jog is a one-lane leg with a turn each way: B → C between A → B and C → D.
  const out = corners.map((p) => ({ ...p }));
  legs.forEach((leg, i) => {
    if (leg.edges !== 1 || leg.turn === legs[wrap(i - 1, n)].turn || rng() < 0.3) return;
    const slant = 0.15 + rng() * 0.25;
    out[i] = lerp(corners[i], corners[wrap(i - 1, n)], slant);
    out[(i + 1) % n] = lerp(corners[(i + 1) % n], corners[(i + 2) % n], slant);
  });
  return out;
}

/** Corners as quadratic curves; some tight, some using all the room there is. */
function roundCorners(rng, corners) {
  const n = corners.length;
  const out = [];
  corners.forEach((p, i) => {
    const a = corners[wrap(i - 1, n)], b = corners[(i + 1) % n];
    const reach = 17 + rng() * 14;
    const back = lerp(p, a, Math.min(0.5, reach / distance(p, a)));
    const on = lerp(p, b, Math.min(0.5, reach / distance(p, b)));
    for (let k = 0; k <= 12; k++) out.push(lerp(lerp(back, p, k / 12), lerp(p, on, k / 12), k / 12));
  });
  return out.filter((p, i) => distance(p, out[wrap(i - 1, out.length)]) > 0.01);
}

/** Runs of samples that satisfy `test`, as { from, count }, joined across the seam. */
export function findRuns(n, test) {
  const first = Array.from({ length: n }, (_, i) => i).find((i) => !test(i));
  if (first === undefined) return [{ from: 0, count: n }];
  const runs = [];
  let count = 0;
  for (let k = 1; k <= n; k++) {
    if (test(wrap(first + k, n))) count++;
    else if (count) { runs.push({ from: wrap(first + k - count, n), count }); count = 0; }
  }
  return runs;
}

/**
 * Turn the line so sample 0 is the start/finish: on the longest straight, for choice a
 * level one, mirrored to the bottom of the screen and run right to left.
 */
function startOnMainStraight(line) {
  const n = line.length;
  const heading = headings(line);
  const curvature = curvatures(line, heading, STEP);
  const crossings = findCrossings(line);
  const nearCrossing = (i) => crossings.some(({ a, b }) => Math.min(samplesApart(i, a, n), samplesApart(i, b, n)) < 9);
  const straights = findRuns(n, (i) => Math.abs(curvature[i]) < 1 / 90 && !nearCrossing(i))
    .filter((run) => run.count * STEP >= 40);
  if (!straights.length) return null;

  const middleOf = (run) => wrap(run.from + (run.count >> 1), n);
  const rate = (run) => {
    const level = Math.abs(Math.sin(heading[middleOf(run)]));
    return Math.min(run.count * STEP, 90) / 90 + level * 1.2 + Math.abs(line[middleOf(run)].z) / 90;
  };
  const at = middleOf(straights.reduce((a, b) => (rate(b) > rate(a) ? b : a)));
  const flip = line[at].z > 0 ? -1 : 1;
  const pts = [...line.slice(at), ...line.slice(0, at)].map((p) => ({ x: p.x, z: p.z * flip }));
  // Sample 0 stays put when the direction flips.
  return Math.sin(heading[at]) > 0 ? [pts[0], ...pts.slice(1).reverse()] : pts;
}

/** Where the line crosses itself: [{ x, z, a, b }] with the two sample indices. */
function findCrossings(line) {
  const n = line.length;
  const found = [];
  for (let a = 0; a < n; a++) {
    const p = line[a], p2 = line[(a + 1) % n];
    const ux = p2.x - p.x, uz = p2.z - p.z;
    for (let b = a + 5; b < n; b++) {
      if (wrap(a - b, n) < 5) continue;
      const q = line[b], q2 = line[(b + 1) % n];
      const vx = q2.x - q.x, vz = q2.z - q.z;
      const cross = ux * vz - uz * vx;
      if (Math.abs(cross) < 1e-9) continue;
      const s = ((q.x - p.x) * vz - (q.z - p.z) * vx) / cross;
      const t = ((q.x - p.x) * uz - (q.z - p.z) * ux) / cross;
      if (s >= 0 && s < 1 && t >= 0 && t < 1) found.push({ x: p.x + ux * s, z: p.z + uz * s, a, b });
    }
  }
  return found;
}

/** Samples between two indices the short way round. */
export const samplesApart = (a, b, n) => Math.min(wrap(a - b, n), wrap(b - a, n));

// ── Width and walls ──────────────────────────────────────────────────────────

/** Half the track's width at every sample, or null where two legs leave no room. */
function fitWidths(rng, line, curvature, crossings) {
  const n = line.length;
  const phase = [rng() * 7, rng() * 7];
  const base = 12 + rng() * 1.2;
  const wanted = line.map((_, i) => {
    const t = (i / n) * Math.PI * 2;
    const wander = Math.sin(3 * t + phase[0]) * 0.6 + Math.sin(5 * t + phase[1]) * 0.6;
    const corner = Math.min(1, Math.abs(curvature[i]) * 22); // room to run wide
    return Math.min(HALF_WIDTH.max, base + wander + corner);
  });

  const nearCrossing = (i, j) => crossings.some(({ a, b }) =>
    (samplesApart(i, a, n) < 24 && samplesApart(j, b, n) < 24)
    || (samplesApart(i, b, n) < 24 && samplesApart(j, a, n) < 24));
  const room = line.map((p, i) => {
    let nearest = Infinity;
    for (let j = 0; j < n; j++) {
      if (samplesApart(i, j, n) * STEP < 46 || nearCrossing(i, j)) continue;
      nearest = Math.min(nearest, distance(p, line[j]));
    }
    return (nearest - DIVIDER) / 2;
  });
  if (Math.min(...room) < HALF_WIDTH.min) return null;

  const fitted = wanted.map((w, i) => {
    let most = w;
    for (let k = -4; k <= 4; k++) most = Math.min(most, room[wrap(i + k, n)]);
    return most;
  });
  return blur(fitted, 2);
}

/**
 * How far every metre of the arena is outside the track, negative on it.
 * { at(x, z), field, cols, rows }
 */
function measureOutside(line, halfWidth, width, depth) {
  const cols = width + 1, rows = depth + 1;
  const field = new Float32Array(cols * rows).fill(FIELD_REACH);
  line.forEach((p, i) => {
    const reach = halfWidth[i] + FIELD_REACH;
    const px = p.x + width / 2, pz = p.z + depth / 2;
    for (let r = Math.max(0, Math.ceil(pz - reach)); r <= Math.min(rows - 1, pz + reach); r++) {
      for (let c = Math.max(0, Math.ceil(px - reach)); c <= Math.min(cols - 1, px + reach); c++) {
        const d = Math.hypot(c - px, r - pz) - halfWidth[i];
        if (d < field[r * cols + c]) field[r * cols + c] = d;
      }
    }
  });
  const at = (x, z) => {
    const c = Math.round(x + width / 2), r = Math.round(z + depth / 2);
    return c < 0 || r < 0 || c >= cols || r >= rows ? FIELD_REACH : field[r * cols + c];
  };
  return { at, field, cols, rows };
}

const signedArea = (pts) => pts.reduce((sum, p, i) => {
  const q = pts[(i + 1) % pts.length];
  return sum + (p.x * q.z - q.x * p.z) / 2;
}, 0);

/**
 * The outline of the track. `walls` are point lists for polyWalls, the outer one first;
 * `islands` describe what the others enclose: { points, area }.
 */
function traceWalls({ field, cols, rows }) {
  const loops = traceContours(field.map((v) => -v), cols, rows, 0)
    .map((loop) => loop.map((p) => ({ x: p.x - (cols - 1) / 2, z: p.z - (rows - 1) / 2 })))
    .map((points) => ({ points, area: Math.abs(signedArea(points)) }))
    .filter(({ area }) => area >= MIN_ISLAND)
    .sort((a, b) => b.area - a.area);
  const walls = loops.map(({ points }) => fitWall(smoothLine(resample(points, 1), 1.5)));
  return { walls, islands: loops.slice(1) };
}

/** An outline as few rounded corners, the way walls are drawn by hand. */
function fitWall(outline) {
  let points;
  for (const tolerance of [5, 4, 3, 2.2, 1.6, 1.1, 0.7]) {
    points = simplifyClosed(outline, tolerance, simplifyPolyline).map((p) => ({ ...p }));
    // Rounding cuts a corner off, so push each one out until its curve meets the outline.
    for (let pass = 0; pass < 14; pass++) {
      const n = points.length;
      points.forEach((p, i) => {
        const a = points[wrap(i - 1, n)], b = points[(i + 1) % n];
        const la = distance(p, a), lb = distance(p, b);
        const ax = (a.x - p.x) / la, az = (a.z - p.z) / la, bx = (b.x - p.x) / lb, bz = (b.z - p.z) / lb;
        const half = Math.acos(Math.max(-1, Math.min(1, ax * bx + az * bz))) / 2; // of the corner's inside angle
        const depth = 1 / Math.cos(half) - Math.tan(half); // corner to curve, per metre of radius
        // The tip of a thin island is a sharp corner, and rounds off a lot for a little radius.
        p.radius = Math.min(28, la * 0.45, lb * 0.45, half < 0.6 ? 3 / depth : Infinity);
        const cut = p.radius * depth;
        const bis = Math.hypot(ax + bx, az + bz);
        if (bis < 0.02) return;
        const ux = (ax + bx) / bis, uz = (az + bz) / bis;
        const apex = { x: p.x + ux * cut, z: p.z + uz * cut };
        const near = outline.reduce((m, q) => (distance(q, apex) < distance(m, apex) ? q : m));
        const push = Math.max(-1, Math.min(1, ((near.x - apex.x) * ux + (near.z - apex.z) * uz) * 0.6));
        p.x += ux * push;
        p.z += uz * push;
      });
    }
    const curve = expandPolyline(points, true);
    if (outline.every((q, i) => i % 3 || distToPolyline(q.x, q.z, curve, true) < 2)) break;
  }
  return points.map(({ x, z, radius }) => ({ x: round(x), z: round(z), radius: round(radius, 1) }));
}

export const round = (v, digits = 2) => Number(v.toFixed(digits));

// ── Racing line ──────────────────────────────────────────────────────────────

/** The centre line pulled tight like a string between the walls, so it clips the apexes. */
function makeRacingLine({ line, walls, outside }) {
  const edges = walls.flatMap((wall) => resample(expandPolyline(wall, true), 2));
  const stepClear = (p) => {
    if (outside.at(p.x, p.z) < -WALL_ROOM - 2) return p;
    let near = null, room = WALL_ROOM;
    for (const q of edges) {
      const dx = q.x - p.x, dz = q.z - p.z;
      if (dx > room || dx < -room || dz > room || dz < -room) continue;
      const d = Math.hypot(dx, dz);
      if (d < room) { room = d; near = q; }
    }
    return near && room > 0.1 ? lerp(near, p, WALL_ROOM / room) : p;
  };
  // Short pulls only: a long one drags the line right through a thin island.
  let tight = line;
  for (const [pull, passes] of [[2, 220], [1, 40]]) {
    for (let k = 0; k < passes; k++) tight = resample(smoothLine(tight, pull).map(stepClear), STEP);
  }
  return simplifyClosed(tight, 0.5, simplifyPolyline).map(({ x, z }) => ({ x: round(x), z: round(z) }));
}

/** Corners of a layout: { from, count, angle (rad, + right), radius, middle }. */
export function findCorners({ line, curvature }) {
  const n = line.length;
  return findRuns(n, (i) => Math.abs(curvature[i]) > 1 / 60)
    .flatMap((run) => splitByDirection(run, curvature))
    .map(({ from, count }) => {
      let angle = 0;
      for (let k = 0; k < count; k++) angle += curvature[wrap(from + k, n)] * STEP;
      return { from, count, angle, radius: (count * STEP) / Math.max(0.01, Math.abs(angle)), middle: wrap(from + (count >> 1), n) };
    })
    .filter(({ angle }) => Math.abs(angle) > 0.6);
}

function splitByDirection({ from, count }, curvature) {
  const parts = [];
  for (let k = 0; k < count; k++) {
    const side = Math.sign(curvature[wrap(from + k, curvature.length)]);
    if (parts.length && parts[parts.length - 1].side === side) parts[parts.length - 1].count++;
    else parts.push({ from: wrap(from + k, curvature.length), count: 1, side });
  }
  return parts;
}
