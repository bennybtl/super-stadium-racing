import { TERRAIN_FEATURES, isTerrainShape, terrainShapeRoughness } from "./terrain-features.js";
import { PAINT_ZONES } from "./paint-grid.js";
import { isPointInActionZone } from "../sim/race-rules.js";

// The settings each zone type is read with, and what a feature without them gets.
const ZONE_SETTINGS = {
  outOfBounds: {},
  slowZone: { slowStrength: 3 },
  speedBoost: { boostStrength: 1.5, boostDuration: 1.5 },
};

const ROUGHNESS_STEPS = 50; // per 1.0: finer than you can feel, and keeps the palette short

const isZone = (f) => f.type === "actionZone" && PAINT_ZONES.includes(f.zoneType);

/**
 * Turn some of a track's terrain shapes and paths into paint, and drop them from
 * `track.features`. Nothing changes to look at: a shape is painted only where it
 * shows, not under a hill or shape laid over it, and cells the brush has already
 * painted are left alone.
 */
export function paintTerrainShapes(track, shapes) {
  const { paint } = track;
  const chosen = new Set(shapes);
  const features = track.features.filter((f) => !f.reverseOnly);
  const bumpy = features.filter((f) => isTerrainShape(f) && f.roughness);
  const winnerAt = (x, z) => features.findLast((f) => f.terrainType && TERRAIN_FEATURES[f.type]?.terrainAt?.(f, x, z));
  const { width, depth } = track.getGroundLattice(); // there is no terrain beyond it

  // Terrain goes last: the other two depend on what the brush had covered already.
  // Painted terrain hides water shapes, so any lying on these are painted as well.
  paint.water.fill((x, z) => {
    const water = track.waterShapeAt(x, z);
    return water && (chosen.has(water) || chosen.has(winnerAt(x, z))) ? true : undefined;
  }, width, depth);

  paint.roughness.fill((x, z) => {
    // Painted roughness replaces the shapes' own, so it has to add up all of them.
    const roughness = bumpy.reduce((sum, f) => sum + terrainShapeRoughness(f, x, z), 0);
    if (roughness > 0) {
      if (!bumpy.some((f) => chosen.has(f) && terrainShapeRoughness(f, x, z) > 0)) return undefined;
      return Math.max(1, Math.round(roughness * ROUGHNESS_STEPS)) / ROUGHNESS_STEPS;
    }
    // Flat, but set apart from what the terrain type does to a truck.
    if (paint.terrain.at(x, z)) return undefined;
    const winner = winnerAt(x, z);
    if (!chosen.has(winner) || winner.type !== "terrain" || winner.roughness !== 0) return undefined;
    return winner.terrainType.roughness ? 0 : undefined;
  }, width, depth);

  paint.terrain.fill((x, z) => {
    const winner = winnerAt(x, z);
    return chosen.has(winner) ? winner.terrainType.name : undefined;
  }, width, depth);

  track.features = track.features.filter((f) => !chosen.has(f));
}

/**
 * Turn the area zones of older tracks into paint, and drop them from
 * `track.features`. Paint is the same in both directions, so a zone set to change in
 * reverse gets its forward layout.
 */
export function convertZonesToPaint(track) {
  for (const zoneType of PAINT_ZONES) {
    const zones = track.features.filter((f) => isZone(f) && f.zoneType === zoneType && !f.reverseOnly);
    if (!zones.length) continue;
    const settings = new Map(zones.map((zone) => [zone, Object.fromEntries(
      Object.entries(ZONE_SETTINGS[zoneType]).map(([key, fallback]) => [key, zone[key] ?? fallback]),
    )]));
    track.paint[zoneType].fill((x, z) => settings.get(zones.find((zone) => isPointInActionZone(x, z, zone))));
  }
  track.features = track.features.filter((f) => !isZone(f));
}
