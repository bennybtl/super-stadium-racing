import { makeRng, hashSeed } from "../objects/scatter-utils.js";
import { STEP, makeLayout, round, samplesApart } from "./layout.js";
import { makeRelief } from "./relief.js";
import { makeSetPieces, placeOn } from "./set-pieces.js";
import { dressTrack, isOnPiece, paintSurroundings, pickOne } from "./dressing.js";
import { THEMES } from "./themes.js";
import { wrap } from "./line-utils.js";

/**
 * Random tracks in the style of the hand-made ones. See docs/TRACK_GENERATOR.md.
 *
 * The same seed and options always give the same track. Babylon-free, so the scripts
 * can run it in Node.
 */

const ATTEMPTS = 60;

/**
 * @param {string|number} seed
 * @param {object} [options]
 * @param {number} [options.width]  metres
 * @param {number} [options.depth]
 * @param {string} [options.theme]      a key of THEMES; random when left out
 * @param {boolean} [options.crossover] whether the lap crosses itself; random when left out
 * @param {number} [options.verticality]  0 (flat) to 1 (28 m of climb); random when left out
 * @param {boolean} [options.jumps=true]     jumps, whoops, pits, berms
 * @param {boolean} [options.scenery=true]   signs, plants, tires, lights
 * @returns {{ track: object, info: { length: number, pieces: string[], theme: string, crossover: boolean } }}
 *   `track` is the saved-track JSON that Track.fromJSON takes
 */
export function generateTrack(seed, options = {}) {
  const { width = 160, depth = 160, jumps = true, scenery = true } = options;
  // A stream per stage, so switching one off leaves the others as they were.
  const stream = (stage) => makeRng(hashSeed(`${seed}:${stage}`));

  const chance = stream("options");
  const rolledTheme = pickOne(chance, Object.keys(THEMES));
  const rolledCrossover = chance() < 0.3;
  const rolledVerticality = chance(); // the hand-made tracks are spread evenly from flat to 28 m
  const themeKey = THEMES[options.theme] ? options.theme : rolledTheme;
  const theme = THEMES[themeKey];

  const layout = rollLayout(stream("layout"), { width, depth, crossover: options.crossover ?? rolledCrossover, paved: theme.paved });
  const verticality = options.verticality ?? rolledVerticality;
  const relief = verticality > 0
    ? makeRelief(stream("relief"), layout, { verticality, ponds: theme.ponds })
    : { features: [], slopeAt: () => 0 };
  const pieces = jumps
    ? makeSetPieces(stream("pieces"), layout, { menu: theme.menu, density: theme.density, slopeAt: relief.slopeAt })
    : { features: [], placed: [] };

  const style = stream("style");
  const name = theme.names.map((words) => pickOne(style, words)).join(" ");
  const colors = pickOne(style, theme.walls);
  const surface = theme.altSurface && style() < 0.4 ? theme.altSurface : theme.surface;

  const features = [
    ...relief.features,
    ...(surface ? [surfacePath(layout, surface)] : []),
    ...pieces.features,
    ...layout.walls.map((points) => ({
      type: "polyWall", points, height: 2, thickness: 0.5, friction: 0.1, closed: true, collisionHeight: 6, colors,
    })),
    ...checkpoints(layout, pieces.placed),
    { type: "aiPath", points: layout.racingLine, branches: [] },
    ...(scenery ? dressTrack(stream("dressing"), layout, { name, theme, placed: pieces.placed }) : []),
  ];

  const track = {
    schemaVersion: 4, name, id: `${name} ${seed}`.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
    hidden: false, dirtChunks: !theme.paved, grassBlades: true, oobDeadSpace: false, allowReverse: true,
    stadiumLighting: false, width, depth, defaultTerrainType: theme.ground, borderTerrainType: theme.border,
    wear: {
      enabled: true, source: "aiPath", alphaBreakup: 0.28, width: 4, intensity: 0.8, laneSpacing: 2, pathWander: 0.8, edgeSoftness: 1,
      secondaryPathCount: 65, secondaryPathStrength: 0.8, secondaryPathSpacing: 0.04, seed: hashSeed(seed) % 10000,
    },
    paint: scenery ? paintSurroundings(stream("plants"), layout, theme.plants) : undefined,
    features,
  };
  return {
    track,
    info: { length: layout.length, pieces: pieces.placed.map(({ kind }) => kind), theme: themeKey, crossover: layout.crossings.length > 0 },
  };
}

function rollLayout(rng, { width, depth, crossover, paved }) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    // Paved tracks are faster and more open.
    const lengthPerArea = paved ? 20 + rng() * 5 : 24 + rng() * 5;
    const layout = makeLayout(rng, { width, depth, crossover, lengthPerArea });
    if (layout) return layout;
  }
  if (crossover) return rollLayout(rng, { width, depth, crossover: false, paved });
  throw new Error("No layout fits an arena this size");
}

function surfacePath({ line, halfWidth }, terrainType) {
  const mean = halfWidth.reduce((a, b) => a + b, 0) / halfWidth.length;
  const every = Math.round(12 / STEP);
  const points = line.filter((_, i) => i % every === 0).map(({ x, z }) => ({ x: round(x), z: round(z) }));
  return { type: "terrainPath", points, width: round(mean * 2 - 1, 1), blendWidth: 2, cornerRadius: 5, closed: true, terrainType };
}

/** Numbered gates round the lap, off the jumps and crossings. The last is the start/finish. */
function checkpoints(layout, placed) {
  const { line, halfWidth, curvature, crossings, length } = layout;
  const n = line.length;
  const count = Math.max(4, Math.min(7, Math.round(length / 125)));
  const cost = (i, middle) => {
    const crossing = Math.min(Infinity, ...crossings.map(({ a, b }) => Math.min(samplesApart(i, a, n), samplesApart(i, b, n))));
    return Math.abs(i - middle) / 20 + Math.abs(curvature[i]) * 20
      + (isOnPiece(i, placed, n) ? 3 : 0) + (crossing < 16 ? 6 : 0);
  };
  const gates = [];
  for (let k = 1; k < count; k++) {
    const middle = (k * n) / count, reach = (0.35 * n) / count;
    let best = Math.round(middle);
    for (let i = Math.ceil(middle - reach); i <= middle + reach; i++) {
      if (cost(i, middle) < cost(best, middle)) best = i;
    }
    gates.push(best);
  }
  return [...gates, 0].map((i, k) => {
    const { x, z, heading } = placeOn(layout, i);
    return {
      type: "checkpoint", centerX: round(x), centerZ: round(z), heading: round(heading, 4),
      width: round(halfWidth[wrap(i, n)] * 2 - 1.5, 1), checkpointNumber: k + 1,
    };
  });
}
