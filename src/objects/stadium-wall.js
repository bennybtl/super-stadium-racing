/**
 * stadium-wall — geometry for the "stadium" perimeter wall style: a crash
 * barrier, painted panels of varied height, some leaning outward, pillars and
 * (sealed) gates, plus where the chain-link fences on the low runs go.
 *
 * Engine-free: plain math and arrays, so it runs headless. BorderWall.js wraps
 * the buffers in a mesh and keeps its plain box as the invisible collider.
 *
 * Wall-local axes, matching the mesh BorderWall places:
 *   x  along the wall, centred on 0
 *   y  up, world height
 *   z  depth: 0 is the inner (track-side) face, `thickness` the outer one
 * Everything stays at z >= 0, so nothing sticks out past the collider — except
 * the corner towers, which step inward by TOWER_STEP where no truck fits.
 */

const SKIRT_Y = -3;           // bottom of the wall, below the ground mesh
const GROUND_Y = 1.5;         // the border berm meets the wall at about this height
const SECTION_LENGTH = 13;    // target; stretched so an odd number fits the wall
const LEVELS = { low: 0.65, mid: 0.8, tall: 1 }; // × the wall's height setting
// Sides with wall decals hold this level: decals project onto the collider box,
// which is the full height setting, so anything lower would leave them hanging.
const DECAL_LEVEL = 'tall';
const PILLAR_WIDTH = 0.9;
const PILLAR_RISE = 0.5;      // above the taller neighbour
const CAP_HEIGHT = 0.35;
const TOWER_STEP = 0.6;
const LONG_WALL = 220;        // walls past this get a gate in each half as well
const STRIPE_WIDTH = 0.25;    // third-colour stripe on a slope, × its width
const LEAN = 0.3;             // outward run per metre of leaning panel (~17°)
const FENCE_RISE = 0.25;      // fence above a low run, × the height setting…
const FENCE_LIMITS = [1.5, 3]; // …kept between these, in metres, and never past the setting
const GATE_MIN_HEIGHT = 3.5;  // wall above ground needed to fit a door
const TEXTURE_TILE_METERS = 6;

// Multiplied with the concrete texture, which BorderWall brightens to average 1.
const CONCRETE = [0.5, 0.5, 0.49];
const CONCRETE_DARK = [0.34, 0.34, 0.34];
const STEEL = [0.42, 0.44, 0.47];
const STEEL_DARK = [0.2, 0.21, 0.23];
const HAZARD = [[0.82, 0.62, 0.08], [0.05, 0.05, 0.05]];

// A height holds for at least this many sections before a slope to the next one.
const MIN_RUN = 3;
// Heights of successive runs, from each corner in to the centre, repeating. A
// track uses one motif on all four sides.
const MOTIFS = [
  ['tall', 'low'],
  ['tall', 'mid', 'low', 'mid'],
  ['low', 'tall'],
];

const lerp = (a, b, t) => a + (b - a) * t;

/** Collects flat-shaded quads. */
class QuadBuilder {
  positions = []; normals = []; uvs = []; colors = []; indices = [];

  /** Four corners in ring order; `facing` picks which side is the front. */
  quad(corners, facing, color) {
    const [a, b, c, d] = corners;
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2 = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    let n = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    const len = Math.hypot(...n);
    if (len < 1e-6) return;
    const along = n[0] * facing[0] + n[1] * facing[1] + n[2] * facing[2];
    // Babylon's front faces wind against the right-handed cross product.
    const ring = along > 0 ? [a, d, c, b] : [a, b, c, d];
    n = n.map(v => (v / len) * Math.sign(along));

    const base = this.positions.length / 3;
    for (const p of ring) {
      this.positions.push(...p);
      this.normals.push(...n);
      this.colors.push(...color, 1);
      const uv = Math.abs(n[1]) > 0.7 ? [p[0], p[2]]
        : Math.abs(n[0]) > 0.7 ? [p[2], p[1]]
        : [p[0], p[1]];
      this.uvs.push(uv[0] / TEXTURE_TILE_METERS, uv[1] / TEXTURE_TILE_METERS);
    }
    this.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /** Upright quad at depth z, facing the track (or outward with `facing` 1). Heights are [x0, x1] pairs. */
  face(x0, x1, bottom, top, z, color, facing = -1) {
    this.quad([[x0, bottom[0], z], [x1, bottom[1], z], [x1, top[1], z], [x0, top[0], z]], [0, 0, facing], color);
  }

  /** Box whose top and bottom may slope along x. Heights are [left, right]. */
  block(x0, x1, bottom, top, z0, z1, color) {
    const [b0, b1] = bottom, [t0, t1] = top;
    this.face(x0, x1, bottom, top, z0, color);
    this.quad([[x0, b0, z1], [x1, b1, z1], [x1, t1, z1], [x0, t0, z1]], [0, 0, 1], color);
    this.quad([[x0, b0, z0], [x0, t0, z0], [x0, t0, z1], [x0, b0, z1]], [-1, 0, 0], color);
    this.quad([[x1, b1, z0], [x1, t1, z0], [x1, t1, z1], [x1, b1, z1]], [1, 0, 0], color);
    this.quad([[x0, t0, z0], [x1, t1, z0], [x1, t1, z1], [x0, t0, z1]], [0, 1, 0], color);
    this.quad([[x0, b0, z0], [x1, b1, z0], [x1, b1, z1], [x0, b0, z1]], [0, -1, 0], color);
  }

  box(x0, x1, y0, y1, z0, z1, color) {
    this.block(x0, x1, [y0, y0], [y1, y1], z0, z1, color);
  }
}

const pickMotif = (rng) => MOTIFS[Math.floor(rng() * MOTIFS.length)];

/**
 * The height level where two sides meet. `flats` are their decal stretches: a
 * side with decals is held at DECAL_LEVEL, so the other comes to it.
 */
export function cornerLevel(flats, rng) {
  return flats.some(f => f.length) ? DECAL_LEVEL : pickMotif(rng)[0];
}

/**
 * Lay the wall out as equal sections, mirrored about the middle: runs of one
 * height joined by single slopes, with a gate in the centre run.
 * `rng` only picks the track's motif and door, so sides sharing a seed match.
 *
 * `flat` lists [x0, x1] stretches that carry wall decals. Sections touching one
 * stay flush and unpainted so the decal has a clean backing, and that whole side
 * keeps to DECAL_LEVEL: runs wouldn't fit around the decals.
 *
 * `corners` is the level to meet at each end (see cornerLevel). Where that isn't
 * the height the runs start at, the end section is a slope between the two.
 */
export function layoutSections({ x0, x1, height, colors, flat = [], corners = [], rng }) {
  const motif = pickMotif(rng);
  const door = rng() < 0.5 ? 'rollup' : 'double';

  const half = Math.max(0, Math.round(((x1 - x0) / SECTION_LENGTH - 1) / 2));
  const count = half * 2 + 1;

  // Runs from the corner (step 0) to the centre (step half); both halves read
  // this. The centre run is mirrored too, so 2 steps of it make 3 sections, and
  // it takes whatever is left over.
  const stride = MIN_RUN + 1;
  const firstLevel = flat.length ? DECAL_LEVEL : motif[0];
  // Sections each end spends sloping from its corner before the first run.
  const leads = [0, 1].map(end => (corners[end] && corners[end] !== firstLevel ? 1 : 0));
  const runs = flat.length ? 1 : Math.max(1, Math.floor((half - Math.max(...leads) - 1) / stride) + 1);

  const bayAt = (i) => {
    const step = Math.min(i, count - 1 - i) - leads[i <= half ? 0 : 1];
    if (step < 0) return { type: 'slope', level: firstLevel, run: 0 };
    const run = Math.min(runs - 1, Math.floor(step / stride));
    const level = flat.length ? DECAL_LEVEL : motif[run % motif.length];
    if (run < runs - 1 && step % stride === MIN_RUN) return { type: 'slope', level, run };
    // Gates sit inside a run and share its height: the centre one, and on long
    // walls the middle of the second run too.
    const gateSpot = i === half || (x1 - x0 > LONG_WALL && runs > 2 && step === stride + 1);
    const gateFits = height * LEVELS[level] - GROUND_Y >= GATE_MIN_HEIGHT;
    return { type: gateSpot && gateFits ? 'gate' : 'panel', level, run };
  };

  const paint = ({ level, run }) => {
    if (level === 'low') return colors[1] ?? CONCRETE;
    if (level === 'mid') return colors[2] ?? CONCRETE;
    // Tall runs take turns between the first and third colours.
    return Math.floor(run / motif.length) % 2 ? colors[2] ?? colors[0] : colors[0];
  };

  const sections = Array.from({ length: count }, (_, i) => {
    const start = lerp(x0, x1, i / count), end = lerp(x0, x1, (i + 1) / count);
    const bay = bayAt(i);
    const isFlat = flat.some(([a, b]) => a < end && b > start);
    const h = height * LEVELS[bay.level];
    const upright = isFlat || bay.type === 'slope';
    return {
      x0: start, x1: end, h0: h, h1: h, door,
      // Low runs carry a fence. Higher ones lean outward like a grandstand
      // front, except at the corners, where they'd leave a notch.
      fence: !upright && bay.level === 'low',
      lean: !upright && bay.level !== 'low' && bay.run > 0,
      type: isFlat ? 'flat' : bay.type,
      color: isFlat ? CONCRETE : paint(bay),
    };
  });

  const cornerEnd = (level) => ({
    h0: height * LEVELS[level],
    h1: height * LEVELS[level],
    color: paint({ level, run: 0 }),
  });

  // Slopes run from one neighbour's height and colour to the other's, with a
  // diagonal stripe between them in whichever colour neither one uses.
  sections.forEach((s, i) => {
    if (s.type !== 'slope') return;
    const before = sections[i - 1] ?? cornerEnd(corners[0]);
    const after = sections[i + 1] ?? cornerEnd(corners[1]);
    s.h0 = before.h1;
    s.h1 = after.h0;
    s.color = before.color;
    s.slashColor = after.color;
    s.stripeColor = colors.find(c => c !== before.color && c !== after.color);
    s.slashLean = i < half ? 1 : -1;
  });
  return sections;
}

/**
 * Buffers for one side of the perimeter, plus `fences`: the { x0, x1, bottom,
 * top } spans for BorderWall to fill with chain-link.
 *
 * @param {object} opts
 * @param {number} opts.length     full wall length
 * @param {number} opts.thickness
 * @param {number} opts.height     the wall's height setting: the tallest level
 * @param {number[][]} opts.colors 1–3 RGB triples
 * @param {number[][]} [opts.flat] [x0, x1] stretches to keep flat for decals
 * @param {string[]} opts.corners  height level to meet at each end, [-x, +x]
 * @param {boolean} opts.towers    this side builds the corner towers it shares
 * @param {() => number} opts.rng  seeded per track, so its sides match and never change
 */
export function buildStadiumWall({ length, thickness, height, colors, flat, corners, towers, rng }) {
  const out = new QuadBuilder();
  const half = length / 2;
  const recess = Math.min(0.35, thickness * 0.3);
  const barrierTop = GROUND_Y + Math.max(0.4, Math.min(1.2, (height - GROUND_Y) * 0.4));
  // Low levels of a short wall still have to clear the barrier.
  const topOf = (h) => Math.max(h, barrierTop + CAP_HEIGHT + 0.3);

  const lowTop = topOf(height * LEVELS.low);
  const fenceRise = Math.min(FENCE_LIMITS[1], Math.max(FENCE_LIMITS[0], height * FENCE_RISE));
  const fenceTop = Math.min(lowTop + fenceRise, Math.max(height, lowTop));

  const margin = TOWER_STEP + (towers ? thickness : 0);
  if (towers) {
    for (const [a, b, level] of [[-half, -half + margin, corners[0]], [half - margin, half, corners[1]]]) {
      // Clear the fences too where two of them meet.
      const top = Math.max(topOf(height * LEVELS[level]) + PILLAR_RISE * 2, level === 'low' ? fenceTop + PILLAR_RISE : 0);
      out.box(a, b, SKIRT_Y, top - CAP_HEIGHT, -TOWER_STEP, thickness, CONCRETE);
      out.box(a, b, top - CAP_HEIGHT, top, -TOWER_STEP, thickness, colors[2] ?? colors[0]);
    }
  }

  const sections = layoutSections({ x0: -half + margin, x1: half - margin, height, colors, flat, corners, rng });
  const barrierColors = [colors[0], colors[1] ?? CONCRETE];
  let barrierPaint = 0; // carries the alternation across joints with no pillar

  /** Crash barrier: sloped foot against the ground, ledge back to the panel. */
  const barrier = (x0, x1, depth) => {
    const profile = depth > 0
      ? [[SKIRT_Y, 0], [lerp(GROUND_Y, barrierTop, 0.25), 0], [lerp(GROUND_Y, barrierTop, 0.6), depth * 0.6],
        [barrierTop, depth * 0.75], [barrierTop, depth]]
      : [[SKIRT_Y, 0], [barrierTop, 0]];
    // Odd, so a mirrored wall gets mirrored paint.
    const blocks = Math.floor((x1 - x0) / 5) * 2 + 1;
    for (let i = 0; i < blocks; i++) {
      const a = lerp(x0, x1, i / blocks), b = lerp(x0, x1, (i + 1) / blocks);
      const color = barrierColors[barrierPaint++ % 2];
      for (let k = 1; k < profile.length; k++) {
        const [y0, z0] = profile[k - 1], [y1, z1] = profile[k];
        out.quad([[a, y0, z0], [b, y0, z0], [b, y1, z1], [a, y1, z1]], [0, z1 - z0, y0 - y1], color);
      }
    }
  };

  const gate = (s, x0, x1, panelTop) => {
    const mid = (x0 + x1) / 2;
    const doorHalf = Math.min(3.5, (x1 - x0) / 2 - 1.2);
    // Doors grow with the section, up to half its height once that passes 5 m.
    const doorTop = Math.min(GROUND_Y + Math.max(5, (panelTop - GROUND_Y) * 0.5), panelTop - 0.8);
    const jamb = 0.5;
    const left = mid - doorHalf, right = mid + doorHalf;
    const doorZ = recess + Math.min(0.6, (thickness - recess) * 0.5);

    barrier(x0, left - jamb, recess);
    barrierPaint--; // both sides of the door match
    barrier(right + jamb, x1, recess);
    out.face(x0, left - jamb, [barrierTop, barrierTop], [panelTop, panelTop], recess, s.color);
    out.face(right + jamb, x1, [barrierTop, barrierTop], [panelTop, panelTop], recess, s.color);
    out.face(left - jamb, right + jamb, [doorTop + jamb, doorTop + jamb], [panelTop, panelTop], recess, s.color);

    // Hazard-striped frame: both jambs, then the lintel across the top.
    const rows = Math.max(2, Math.round((doorTop - GROUND_Y) / 0.6));
    for (let i = 0; i < rows; i++) {
      const y0 = i === 0 ? SKIRT_Y : lerp(GROUND_Y, doorTop, i / rows);
      const y1 = lerp(GROUND_Y, doorTop, (i + 1) / rows);
      out.box(left - jamb, left, y0, y1, 0, doorZ, HAZARD[i % 2]);
      out.box(right, right + jamb, y0, y1, 0, doorZ, HAZARD[i % 2]);
    }
    const columns = Math.max(3, Math.round((right - left + jamb * 2) / 0.8));
    for (let i = 0; i < columns; i++) {
      out.box(lerp(left - jamb, right + jamb, i / columns), lerp(left - jamb, right + jamb, (i + 1) / columns),
        doorTop, doorTop + jamb, 0, doorZ, HAZARD[(i + rows) % 2]);
    }

    if (s.door === 'rollup') {
      const slats = Math.max(4, Math.round((doorTop - GROUND_Y) / 0.4));
      out.face(left, right, [SKIRT_Y, SKIRT_Y], [GROUND_Y, GROUND_Y], doorZ, STEEL_DARK);
      for (let i = 0; i < slats; i++) {
        const y0 = lerp(GROUND_Y, doorTop, i / slats), y1 = lerp(GROUND_Y, doorTop, (i + 1) / slats);
        // Each slat leans out toward its top, so it catches light like a shutter.
        out.quad([[left, y0, doorZ], [right, y0, doorZ], [right, y1, doorZ - 0.1], [left, y1, doorZ - 0.1]],
          [0, 0, -1], i % 2 ? STEEL : CONCRETE);
      }
    } else {
      out.face(left, right, [SKIRT_Y, SKIRT_Y], [doorTop, doorTop], doorZ, STEEL_DARK);
      const z0 = doorZ - 0.12, bar = 0.25;
      for (const [a, b] of [[left, mid - 0.04], [mid + 0.04, right]]) {
        out.box(a, a + bar, SKIRT_Y, doorTop, z0, doorZ, STEEL);
        out.box(b - bar, b, SKIRT_Y, doorTop, z0, doorZ, STEEL);
        for (const t of [0.12, 0.5, 1]) {
          const y = lerp(GROUND_Y, doorTop, t);
          out.box(a + bar, b - bar, y - bar, y, z0, doorZ, STEEL);
        }
      }
    }
  };

  // How far a leaning section's top sits behind its foot.
  const leanOf = (s) => (s?.lean ? (topOf(s.h0) - CAP_HEIGHT - barrierTop) * LEAN : 0);
  const fences = [];

  sections.forEach((s, i) => {
    const next = sections[i + 1];
    // Pillars only mark where the height changes, at either end of a slope.
    const pillarAfter = !!next && (s.type === 'slope' || next.type === 'slope');
    if (pillarAfter) {
      const top = topOf(Math.max(s.h1, next.h0)) + PILLAR_RISE;
      const a = s.x1 - PILLAR_WIDTH / 2, b = s.x1 + PILLAR_WIDTH / 2;
      // Deep enough to close the end of a leaning run.
      const back = thickness + Math.max(leanOf(s), leanOf(next));
      out.box(a, b, SKIRT_Y, top - CAP_HEIGHT, 0, back, CONCRETE);
      out.box(a, b, top - CAP_HEIGHT, top, 0, back, CONCRETE_DARK);
    }

    // Stop at the pillars' sides, so the two never share a plane.
    const x0 = s.x0 + (s.pillarBefore ? PILLAR_WIDTH / 2 : 0);
    const x1 = s.x1 - (pillarAfter ? PILLAR_WIDTH / 2 : 0);
    if (next) next.pillarBefore = pillarAfter;
    if (s.pillarBefore) barrierPaint = 0;

    const top = [topOf(s.h0), topOf(s.h1)];
    const panelTop = top.map(h => h - CAP_HEIGHT);
    const depth = s.type === 'flat' ? 0 : recess;
    const lean = leanOf(s);
    const back = thickness + lean;

    if (s.fence) {
      if (sections[i - 1]?.fence) fences[fences.length - 1].x1 = x1;
      else fences.push({ x0, x1, bottom: lowTop, top: fenceTop });
    }

    if (s.type === 'gate') {
      gate(s, x0, x1, panelTop[0]);
      // The door stays upright, so in a leaning run its section juts out.
      if (lean) {
        for (const [x, facing] of [[x0, -1], [x1, 1]]) {
          out.quad([[x, SKIRT_Y, recess], [x, SKIRT_Y, back], [x, panelTop[0], back], [x, panelTop[0], recess]], [facing, 0, 0], s.color);
        }
      }
    } else {
      barrier(x0, x1, depth);
      if (s.slashColor) {
        const width = x1 - x0, mid = (x0 + x1) / 2;
        const slant = s.slashLean * width * 0.18;
        const stripe = s.stripeColor ? width * STRIPE_WIDTH / 2 : 0;
        // Panel between two diagonal cuts, each given as [x at the foot, x at the top].
        const cut = (x) => [x - slant, x + slant];
        const topAt = (x) => lerp(panelTop[0], panelTop[1], (x - x0) / width);
        const piece = ([a0, a1], [b0, b1], color) => out.quad(
          [[a0, barrierTop, depth], [b0, barrierTop, depth], [b1, topAt(b1), depth], [a1, topAt(a1), depth]], [0, 0, -1], color);
        piece([x0, x0], cut(mid - stripe), s.color);
        if (stripe) piece(cut(mid - stripe), cut(mid + stripe), s.stripeColor);
        piece(cut(mid + stripe), [x1, x1], s.slashColor);
      } else {
        out.quad([[x0, barrierTop, depth], [x1, barrierTop, depth], [x1, panelTop[1], depth + lean], [x0, panelTop[0], depth + lean]],
          [0, 0, -1], s.color);
      }
    }

    // A flush section stands proud of the recessed ones it runs into.
    if (s.type === 'flat') {
      const before = sections[i - 1];
      const side = (x, facing) => out.quad(
        [[x, SKIRT_Y, 0], [x, SKIRT_Y, recess], [x, panelTop[0], recess], [x, panelTop[0], 0]], [facing, 0, 0], s.color);
      if (before && before.type !== 'flat') side(x0, -1);
      if (next && next.type !== 'flat') side(x1, 1);
    }

    // Cap rail, then the outer face: upright behind a gate, else leaning along.
    const capFront = Math.max(0, depth - 0.12) + (s.type === 'gate' ? 0 : lean);
    const backFoot = s.type === 'gate' ? back : thickness;
    out.block(x0, x1, panelTop, top, capFront, back, CONCRETE_DARK);
    out.face(x1, x0, [SKIRT_Y, SKIRT_Y], [barrierTop, barrierTop], backFoot, CONCRETE, 1);
    out.quad([[x0, barrierTop, backFoot], [x1, barrierTop, backFoot], [x1, panelTop[1], back], [x0, panelTop[0], back]], [0, 0, 1], CONCRETE);
  });

  const { positions, normals, uvs, colors: vertexColors, indices } = out;
  return { positions, normals, uvs, colors: vertexColors, indices, sections, fences };
}
