import { TERRAIN_FEATURES, boundsOf } from "./terrain-features.js";
import { rotateToLocal } from "./feature-geometry.js";
import { usePrimaryTerrainWithBlend } from "./terrain-blend-utils.js";
import { distToPolyline, expandPolyline, isPointInPolygon } from "../utils/polyline-utils.js";
import { clamp01 } from "../utils/math-utils.js";
import { PAINT_ZONES } from "./paint-grid.js";
import { isPointInActionZone } from "../sim/race-rules.js";

// The settings each zone type is read with, and what a feature without them gets.
const ZONE_SETTINGS = {
  outOfBounds: {},
  slowZone: { slowStrength: 3 },
  speedBoost: { boostStrength: 1.5, boostDuration: 1.5 },
};

const ROUGHNESS_STEPS = 50; // per 1.0: finer than you can feel, and keeps the palette short

const isShape = (f) => f.type === "terrain" || f.type === "terrainPath";
const isZone = (f) => f.type === "actionZone" && PAINT_ZONES.includes(f.zoneType);

/**
 * (x, z) => metres inside the edge of a terrain shape or path, negative outside.
 * -Infinity for one that covers nothing, and anywhere too far off to matter.
 */
function insideDistance(f) {
  const nowhere = () => -Infinity;
  const blend = Math.max(0, f.blendWidth ?? 0);
  // Skips the costly distance beyond the box round `points` grown by `reach`.
  const near = (points, reach, dist) => {
    const b = boundsOf(points);
    return (x, z) => (x < b.minX - reach || x > b.maxX + reach || z < b.minZ - reach || z > b.maxZ + reach
      ? -Infinity : dist(x, z));
  };

  if (f.type === "terrainPath") {
    if (!(f.points?.length >= 2)) return nowhere;
    const { closed = false, cornerRadius = 0 } = f;
    const line = expandPolyline(cornerRadius > 0.1 ? f.points.map((p) => ({ ...p, radius: cornerRadius })) : f.points, closed);
    const halfWidth = (f.width ?? 8) / 2;
    return near(line, halfWidth + blend, (x, z) => halfWidth - distToPolyline(x, z, line, closed));
  }
  if (f.shape === "polygon") {
    if (!(f.points?.length >= 3)) return nowhere;
    return near(f.points, blend, (x, z) => distToPolyline(x, z, f.points, true) * (isPointInPolygon(x, z, f.points) ? 1 : -1));
  }
  const hw = (f.width ?? 10) / 2, hd = (f.depth ?? 10) / 2;
  const angle = (f.rotation ?? 0) * Math.PI / 180;
  const local = (x, z) => rotateToLocal(x - f.centerX, z - f.centerZ, angle);
  if (f.shape === "circle") {
    return (x, z) => {
      const { lx, lz } = local(x, z);
      return (1 - Math.sqrt((lx * lx) / (hw * hw) + (lz * lz) / (hd * hd))) * Math.min(hw, hd);
    };
  }
  if (f.shape !== "rect") return nowhere;
  return (x, z) => {
    const { lx, lz } = local(x, z);
    const dx = hw - Math.abs(lx), dz = hd - Math.abs(lz);
    return dx >= 0 && dz >= 0 ? Math.min(dx, dz) : -Math.hypot(Math.min(dx, 0), Math.min(dz, 0));
  };
}

/**
 * Turn a track's terrain shapes, terrain paths and area zones into paint, and drop
 * them from `track.features`. Cells the brush has already painted are left alone.
 * Paint is the same in both directions, so anything set to change in reverse gets
 * its forward layout.
 *
 * A cell takes a shape's terrain only where that shape wins today: a typed hill
 * drawn over a path keeps showing. Water becomes puddles lying on whatever is
 * underneath it, with a clean edge even where the shape's was blended.
 */
export function convertShapesToPaint(track) {
  const { paint } = track;
  if (!track.features.some((f) => isShape(f) || isZone(f))) return track;

  const isWater = (f) => isShape(f) && f.terrainType?.name === "water";
  const features = track.features.filter((f) => !f.reverseOnly);
  const inside = new Map(features.filter(isShape).map((f) => [f, insideDistance(f)]));
  const covers = (f, x, z) => {
    if (!isShape(f)) return !!TERRAIN_FEATURES[f.type]?.terrainAt?.(f, x, z);
    const blend = isWater(f) ? 0 : Math.max(0, f.blendWidth ?? 0);
    return usePrimaryTerrainWithBlend(x, z, inside.get(f)(x, z), blend, blend);
  };
  const topAt = (list, x, z) => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].terrainType && covers(list[i], x, z)) return list[i];
    }
    return null;
  };
  const ground = features.filter((f) => !isWater(f));
  const winnerAt = (x, z) => topAt(ground, x, z);
  const shapes = features.filter(isShape);
  const bumpy = shapes.filter((f) => f.roughness);

  if (shapes.length) {
    const { width, depth } = track.getGroundLattice(); // there is no terrain beyond it
    paint.terrain.fill((x, z) => {
      const winner = winnerAt(x, z);
      return winner && isShape(winner) ? winner.terrainType.name : undefined;
    }, width, depth);
    if (features.some(isWater)) {
      paint.water.fill((x, z) => {
        const top = topAt(features, x, z);
        return top && isWater(top) ? true : undefined;
      }, width, depth);
    }
    paint.roughness.fill((x, z) => {
      // Bumps add up where shapes overlap, whichever terrain shows on top.
      let roughness = 0;
      for (const f of bumpy) roughness += f.roughness * clamp01(inside.get(f)(x, z) / Math.max(1, f.blendWidth ?? 0));
      if (roughness > 0) return Math.max(1, Math.round(roughness * ROUGHNESS_STEPS)) / ROUGHNESS_STEPS;
      // Flat, but set apart from what the terrain type does to a truck.
      const winner = winnerAt(x, z);
      if (winner?.type !== "terrain" || !isShape(winner) || typeof winner.roughness !== "number") return undefined;
      return winner.roughness === winner.terrainType.roughness ? undefined : winner.roughness;
    }, width, depth);
  }

  for (const zoneType of PAINT_ZONES) {
    const zones = features.filter((f) => isZone(f) && f.zoneType === zoneType);
    if (!zones.length) continue;
    const settings = new Map(zones.map((zone) => [zone, Object.fromEntries(
      Object.entries(ZONE_SETTINGS[zoneType]).map(([key, fallback]) => [key, zone[key] ?? fallback]),
    )]));
    paint[zoneType].fill((x, z) => settings.get(zones.find((zone) => isPointInActionZone(x, z, zone))));
  }

  track.features = track.features.filter((f) => !isShape(f) && !isZone(f));
  return track;
}
