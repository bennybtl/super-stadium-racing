import { TrackPaint } from "../world/paint-grid.js";
import { STEP, findCorners, round, samplesApart } from "./layout.js";
import { placeOn } from "./set-pieces.js";
import { wrap } from "./line-utils.js";

/** Everything beside the track: signs, tires, flags, lights, arrows, pickups and plants. */

const BRANDS = [
  "energizer-racing", "power-lube", "rocket-gasoline", "phoenix-auto", "rally-master", "roll-fast",
  "sonic-speed", "turbo-king", "ultra-grip", "turbo-blend", "top-boost", "speedhawk",
];
const CLUTTER_COLORS = ["yellow", "red", "white"];

export function dressTrack(rng, layout, { name, theme, placed }) {
  return [
    ...signs(rng, layout, name),
    ...startLine(rng, layout),
    ...tires(rng, layout),
    ...jumpFlags(rng, layout, placed),
    ...lights(rng, layout),
    ...arrows(layout, placed),
    ...pickups(rng, layout),
    ...(theme.curbs ? curbs(layout, theme.curbs) : []),
  ];
}

/** Banners stand on the dividers and along the far wall, facing the camera like the hand-placed ones. */
function signs(rng, { outside, width, depth }, name) {
  const spots = [];
  for (let z = -depth / 2 + 6; z <= depth / 2 - 3; z += 2) {
    for (let x = -width / 2 + 12; x <= width / 2 - 12; x += 2) {
      for (const turn of [0, 0.15, -0.15, 0.35, -0.35]) {
        // A positive rotation swings the right-hand end towards the camera.
        let room = Infinity;
        for (let t = -9; t <= 9; t += 3) room = Math.min(room, outside.at(x + Math.cos(turn) * t, z - Math.sin(turn) * t));
        if (room > 1.3) spots.push({ x, z, turn, rate: Math.min(room, 4) + rng() * 3 - Math.abs(turn) * 2 });
      }
    }
  }
  spots.sort((a, b) => b.rate - a.rate);
  const taken = [];
  for (const spot of spots) {
    if (taken.length >= 7) break;
    if (taken.every((t) => Math.hypot(t.x - spot.x, (t.z - spot.z) * 1.4) > 34)) taken.push(spot);
  }
  // The track's own name goes on the sign nearest the start.
  taken.sort((a, b) => a.z - b.z);
  const brands = shuffle(rng, BRANDS);
  return taken.map(({ x, z, turn }, i) => ({
    type: "trackSign", x, z, name, rotation: round(turn, 3), contentType: i === 0 ? "text" : "brand",
    brandImage: `${brands[i]}.png`, background: i === 0 || rng() < 0.7 ? "black" : pickOne(rng, ["white", "yellow"]),
    primaryColor: "red", scale: 1.6, heightOffset: round(0.6 + rng(), 1), width: 10, logoScale: 1.2,
  }));
}

function startLine(rng, layout) {
  const { x, z, heading } = placeOn(layout, 0);
  const wide = layout.halfWidth[0];
  const out = [{
    type: "startPosition", ...xz(placeOn(layout, -4 / STEP)), heading: round(heading, 4),
    mode: "grid", poleIndex: 0, columns: 4, colSpacing: 4, rowSpacing: 7,
  }];
  if (rng() < 0.6) {
    out.push({ type: "model", model: "bannerString", x: round(x), z: round(z), heading: round(heading, 3), width: round(wide * 2 + 1.5, 1), poleHeight: 10 });
  }
  const stand = [1, -1].map((side) => placeOn(layout, 0, side * (wide + 2.6))).find((p) => layout.outside.at(p.x, p.z) > 1.8);
  if (stand) out.push({ type: "model", model: "flag_stand", ...xz(stand), color: "blue", scale: 1, heading: round(heading, 3) });
  return out;
}

const xz = ({ x, z }) => ({ x: round(x), z: round(z) });

/** Stacks against the wall at sharp apexes, and in a row where trucks run wide. */
function tires(rng, layout) {
  return findCorners(layout).filter(({ angle }) => Math.abs(angle) > 1.1).flatMap(({ middle, angle }) => {
    if (rng() < 0.25) return [];
    const inner = Math.sign(angle);
    const outside = rng() < 0.35;
    const count = outside ? 6 : 3;
    const side = (outside ? -inner : inner) * (layout.halfWidth[middle] - 1.7);
    const color = pickOne(rng, CLUTTER_COLORS);
    const spots = [];
    // Evenly spaced on the ground, however tight the corner is on that side.
    let last = null;
    for (let k = -14; k <= 14 && spots.length < count; k++) {
      const p = placeOn(layout, middle + k / 2 + (outside ? 0 : 3), side);
      if (layout.outside.at(p.x, p.z) > -0.8) continue;
      if (last && Math.hypot(p.x - last.x, p.z - last.z) < 2.4) continue;
      spots.push(last = p);
    }
    return spots.map((p, i) => ({
      type: "obstacle", obstacleType: "tireStack", ...xz(p), angle: 0, scale: 1, weight: 40,
      color: outside && i % 2 ? "white" : color, count: 4,
    }));
  });
}

/** A feather flag either side of the big jumps. */
function jumpFlags(rng, layout, placed) {
  return placed.filter(({ kind }) => ["kicker", "gap", "tabletop", "waterJump"].includes(kind)).flatMap(({ from }) => {
    const color = pickOne(rng, ["red", "blue", "yellow"]);
    return [-1, 1].map((side) => placeOn(layout, from, side * (layout.halfWidth[wrap(Math.round(from), layout.line.length)] + 1.4)))
      .filter(({ x, z }) => layout.outside.at(x, z) > 0.7)
      .map((p) => ({ type: "model", model: "flag", ...xz(p), color, scale: 1, height: 7.5, style: "feather", logo: "", heading: round(p.heading, 3) }));
  });
}

/** Floodlights outside the track, one towards each corner of the arena and one in the middle. */
function lights(rng, { outside, width, depth }) {
  const wanted = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) => ({ x: (sx * width) / 2.15, z: (sz * depth) / 2.15 }));
  wanted.push({ x: 0, z: 0 });
  return wanted.flatMap(({ x, z }) => {
    let best = null;
    for (let dz = -30; dz <= 30; dz += 2) {
      for (let dx = -30; dx <= 30; dx += 2) {
        const p = { x: Math.round(x + dx), z: Math.round(z + dz) };
        if (Math.abs(p.x) > width / 2 - 3 || Math.abs(p.z) > depth / 2 - 3 || outside.at(p.x, p.z) < 1.2) continue;
        const d = Math.hypot(dx, dz);
        if (!best || d < best.d) best = { ...p, d };
      }
    }
    if (!best) return [];
    const central = x === 0 && z === 0;
    return [{
      type: "trackLight", x: best.x, z: best.z, height: round(18 + rng() * 2.5, 1), spread: central ? 120 : 110,
      intensity: 13, color: "warm", tilt: central ? 90 : 25,
      rotation: central ? 0 : Math.round((Math.atan2(best.x, best.z) * 180) / Math.PI + 360) % 360,
    }];
  });
}

/** Chevrons on the ground ahead of the sharpest corners. */
function arrows(layout, placed) {
  const n = layout.line.length;
  return findCorners(layout)
    .sort((a, b) => Math.abs(b.angle) - Math.abs(a.angle))
    .slice(0, 4)
    .map(({ from }) => wrap(from - 5, n))
    .filter((i) => samplesApart(i, 0, n) > 12 && !isOnPiece(i, placed, n))
    .map((i) => {
      const { x, z, heading } = placeOn(layout, i);
      const rotation = Math.round(-90 - (heading * 180) / Math.PI);
      const signed = (r) => wrap(r + 180, 360) - 180;
      return {
        type: "decal", position: [round(x), 0, round(z)], normal: [0, 1, 0], rotation: signed(rotation), width: 5, height: 7,
        shape: "chevron", color: "white", count: 3, outline: false, opacity: 0.7,
        reverseOverride: { rotation: signed(rotation + 180) },
      };
    });
}

export const isOnPiece = (i, placed, n) =>
  placed.some(({ from, to }) => [i, i + n].some((k) => k > from - 4 && k < to + 4));

function pickups(rng, layout) {
  const n = layout.line.length;
  const first = 0.14 + rng() * 0.08;
  return [0, 1, 2, 3].map((k) => {
    const i = Math.round((first + k * 0.23) * n);
    return { type: "actionZone", zoneType: "pickupSpawn", shape: "circle", ...xz(placeOn(layout, i)), radius: round(layout.halfWidth[wrap(i, n)] - 1.5, 1) };
  });
}

/** Kerbs on the inside of each corner of a paved track. */
function curbs(layout, colors) {
  return findCorners(layout).map(({ from, count, angle, middle }) => {
    const steps = Math.max(2, Math.round((count * STEP) / 14));
    const side = Math.sign(angle) * (layout.halfWidth[middle] - 2.2);
    const points = Array.from({ length: steps + 1 }, (_, k) =>
      ({ ...xz(placeOn(layout, from - 2 + ((count + 4) * k) / steps, side)), radius: 10 }));
    return { type: "polyCurb", points, height: 0.2, width: 0.9, closed: false, colors };
  });
}

/** Plants on the ground between the legs, and a warning zone behind the walls. */
export function paintSurroundings(rng, { outside, width, depth }, plants) {
  const paint = new TrackPaint();
  const waves = [rng() * 9, rng() * 9, 0.05 + rng() * 0.03];
  const clump = (x, z) => Math.sin(x * waves[2] + waves[0]) + Math.sin(z * waves[2] * 1.2 + waves[1]) + 0.35 * Math.sin((x + z) * 0.17);
  for (const [kind, { from, spread, ...settings }] of Object.entries(plants)) {
    const shift = rng() * 60;
    paint[kind].fill((x, z) => (outside.at(x, z) > from && clump(x + shift, z - shift) > 1 - spread * 2 ? settings : undefined), width - 4, depth - 4);
  }
  paint.outOfBounds.fill((x, z) => (outside.at(x, z) > 2 ? {} : undefined), width, depth);
  return paint.toJSON();
}

export const pickOne = (rng, list) => list[Math.floor(rng() * list.length)];

function shuffle(rng, list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
