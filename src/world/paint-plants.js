import { PAINT_SIZE } from "./paint-grid.js";
import { makeRng, hashSeed } from "../objects/scatter-utils.js";

/**
 * Where the plants in a painted area stand (docs/PAINT_BRUSH.md, phase 6). Only the
 * area is saved. Everything about a plant comes from a hash of its cell, so painting
 * in one place never moves the plants in another.
 */

const HALF = PAINT_SIZE / 2;

/** Seeds in use per kind and preset. Each one is geometry of its own. */
export const PLANT_VARIANTS = 4;

// spacing: metres between two plants at 1x size. limit: the most a track can have.
// perCell: how many can share a cell, for kinds without spacing.
export const PLANT_KINDS = {
  tree: { spacing: 5.5, limit: 200 },
  bush: { spacing: 2.2, limit: 250 },
  cactus: { spacing: 2, limit: 300 },
  rock: { spacing: 1.3, limit: 400 },
  mushroom: { spacing: 1.5, limit: 400 },
  grass: { spacing: 0, limit: 8000, perCell: 4 },
};
const PRESET_SIZE = { small: 0.65, large: 1.5 }; // of trees, by the end of their name

/** How far apart plants with these settings stand. */
function spacingOf(kind, { preset, scale }) {
  const size = kind === "tree" ? PRESET_SIZE[preset?.split("_").pop()] ?? 1 : 1;
  return PLANT_KINDS[kind].spacing * size * (scale[0] + scale[1]) / 2;
}

/**
 * The share of spots to try for a density of 0..1. Each spot loses to a better one
 * nearby, so it takes ever more of them to fill the gaps; this makes the density
 * slider even, and stops at 95% of what would fit.
 */
function shareToTry(density, spacing) {
  if (!spacing) return density;
  return Math.min(1, -Math.log(1 - 0.95 * density) / (Math.PI * spacing * spacing));
}

/**
 * Every plant of `kind` painted in `layer`:
 * { id, x, z, heading, scale, variant, entry, rng }, where `id` names the spot,
 * `entry` is the palette entry it was painted with, and `rng` rolls anything more.
 */
export function placePlants(layer, kind) {
  if (layer.isEmpty) return [];
  const { limit, perCell = 1 } = PLANT_KINDS[kind];
  const settings = new Map(layer.palette.map((entry) => {
    const spacing = spacingOf(kind, entry);
    return [entry, { spacing, share: shareToTry(entry.density, spacing) }];
  }));

  const kindSeed = hashSeed(kind);
  const spots = [];
  const spotAt = new Array(PAINT_SIZE * PAINT_SIZE); // cell → spot, for kinds with spacing
  let reach = 0;
  for (let k = 0; k < PAINT_SIZE * PAINT_SIZE; k++) {
    const entry = layer.cell(k);
    if (!entry) continue;
    const { spacing, share } = settings.get(entry);
    for (let i = 0; i < perCell; i++) {
      const id = k * perCell + i;
      const rng = makeRng(kindSeed ^ Math.imul(id + 1, 0x9e3779b1));
      const rank = rng();
      if (rank >= share) continue;
      const col = k % PAINT_SIZE;
      const row = (k - col) / PAINT_SIZE;
      const spot = { id, k, rank, spacing, entry, rng, x: col - HALF + rng(), z: row - HALF + rng() };
      spots.push(spot);
      if (spacing) spotAt[k] = spot;
      reach = Math.max(reach, spacing);
    }
  }

  // The best-ranked spot within the spacing wins. A denser setting only adds
  // worse-ranked spots, so it never takes away a plant.
  const cells = Math.ceil(reach);
  const isCrowded = (spot) => {
    const col = spot.k % PAINT_SIZE;
    for (let dRow = -cells; dRow <= cells; dRow++) {
      for (let dCol = -cells; dCol <= cells; dCol++) {
        if (col + dCol < 0 || col + dCol >= PAINT_SIZE) continue;
        const other = spotAt[spot.k + dRow * PAINT_SIZE + dCol];
        if (!other || other.rank >= spot.rank) continue;
        const apart = Math.max(spot.spacing, other.spacing);
        if (Math.hypot(other.x - spot.x, other.z - spot.z) < apart) return true;
      }
    }
    return false;
  };
  let plants = cells ? spots.filter((spot) => !isCrowded(spot)) : spots;
  // Over the limit, thin out evenly rather than leaving one end bare.
  if (plants.length > limit) plants = plants.sort((a, b) => a.rank - b.rank).slice(0, limit);

  return plants.map(({ id, x, z, entry, rng }) => ({
    id, x, z, entry, rng,
    heading: rng() * Math.PI * 2,
    scale: entry.scale[0] + (entry.scale[1] - entry.scale[0]) * rng(),
    variant: 1 + Math.floor(rng() * PLANT_VARIANTS),
  }));
}
