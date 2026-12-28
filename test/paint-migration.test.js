import { describe, it, expect } from "vitest";
import { Track } from "../src/world/track.js";
import { roughnessNoise, ROUGHNESS_JITTER_AMPLITUDE } from "../src/world/terrain-features.js";
import { paintTerrainShapes } from "../src/world/paint-migration.js";
import { isTerrainShape } from "../src/world/terrain-features.js";
import { getActionZones, zoneAt } from "../src/sim/race-rules.js";

const rect = (extra) => ({ type: "terrain", shape: "rect", centerX: 0, centerZ: 0, width: 40, depth: 40, terrainType: "mud", ...extra });
const hill = { type: "hill", centerX: 0, centerZ: 0, radiusX: 8, radiusZ: 8, height: 3, terrainType: "grass" };
const path = { type: "terrainPath", points: [{ x: -60, z: 0 }, { x: 60, z: 0 }], width: 10, terrainType: "asphalt" };
const zone = (zoneType, x, extra) => ({ type: "actionZone", zoneType, shape: "circle", x, z: 50, radius: 8, ...extra });

const load = (features) => Track.fromJSON(JSON.stringify({ schemaVersion: 4, name: "T", width: 160, depth: 160, features }));
/** Loaded, with every terrain shape and path turned into paint. */
const convert = (features) => {
  const track = load(features);
  paintTerrainShapes(track, track.features.filter(isTerrainShape));
  return track;
};
const types = (track) => track.features.map((f) => f.type);
const nameAt = (track, x, z) => track.getTerrainTypeAt(x, z).name;
const bump = (x, z) => roughnessNoise(x, z) * ROUGHNESS_JITTER_AMPLITUDE;

describe("converting to paint", () => {
  it("gives every cell the type that was on top, whichever of shapes and hills wins", () => {
    // In the middle of all three, on the hill off the path, on the rectangle, on the path alone.
    const spots = [[0.5, 0.5], [0.5, 6.5], [15.5, 15.5], [50.5, 0.5], [50.5, 20.5]];
    for (const [features, expected] of [
      [[rect(), path, hill], ["grass", "grass", "mud", "asphalt", "packed_dirt"]],
      [[hill, rect(), path], ["asphalt", "mud", "mud", "asphalt", "packed_dirt"]],
      [[path, hill, rect()], ["mud", "mud", "mud", "asphalt", "packed_dirt"]],
    ]) {
      const track = convert(features);
      expect(types(track)).toEqual(["hill"]);
      expect(spots.map(([x, z]) => nameAt(track, x, z))).toEqual(expected);
    }
  });

  it.each([
    ["rotated rectangle", rect({ width: 40, depth: 10, rotation: 90 }), [[0.5, 18.5], [4.5, 0.5]], [[0.5, 20.5], [5.5, 0.5]]],
    ["ellipse", rect({ shape: "circle", width: 40, depth: 10 }), [[19.5, 0.5], [0.5, 4.5]], [[18.5, 4.5], [0.5, 5.5]]],
    ["polygon", rect({ shape: "polygon", points: [{ x: 0, z: 0 }, { x: 30, z: 0 }, { x: 0, z: 30 }] }), [[1.5, 1.5], [14.5, 14.5]], [[16.5, 16.5], [-0.5, 5.5]]],
    ["path with a bend", { ...path, points: [{ x: 0, z: 0 }, { x: 30, z: 0 }, { x: 30, z: 30 }] }, [[15.5, 4.5], [34.5, 25.5]], [[15.5, 5.5], [15.5, 15.5]]],
    ["closed path", { ...path, closed: true, points: [{ x: 0, z: 0 }, { x: 30, z: 0 }, { x: 0, z: 30 }] }, [[0.5, 15.5]], [[8.5, 8.5]]],
  ])("paints a %s where it was", (_name, shape, inside, outside) => {
    const track = convert([shape]);
    for (const [x, z] of inside) expect(nameAt(track, x, z)).toBe(shape.terrainType);
    for (const [x, z] of outside) expect(nameAt(track, x, z)).toBe("packed_dirt");
  });

  it("keeps the bumps of rough shapes, added up where they overlap", () => {
    const track = convert([rect({ roughness: 0.3 }), rect({ width: 20, depth: 60, roughness: 0.2 })]);
    for (let x = -8; x <= 8; x += 0.7) {
      for (let z = -18; z <= 18; z += 0.7) expect(track.getHeightAt(x, z)).toBeCloseTo(bump(x, z) * 0.5, 5);
    }
    expect(track.getHeightAt(0, 25)).toBeCloseTo(bump(0, 25) * 0.2, 5);
    expect(track.getHeightAt(30, 0)).toBe(0);
  });

  it("keeps a shape that was made smoother than its terrain type", () => {
    expect(convert([rect({ roughness: 0 })]).getTerrainTypeAt(0, 0)).toMatchObject({ name: "mud", roughness: 0 });
  });

  it("paints area zones with their settings, and leaves pickups and fireworks placed", () => {
    const after = load([
      zone("outOfBounds", -60), zone("slowZone", -30, { slowStrength: 5 }), zone("slowZone", 0),
      zone("speedBoost", 30, { boostStrength: 2 }), zone("pickupSpawn", 60), zone("fireworks", 60),
    ]);
    expect(after.features.map((f) => f.zoneType)).toEqual(["pickupSpawn", "fireworks"]);
    const at = (type, x) => zoneAt(getActionZones(after, type), x, 50);
    expect(at("outOfBounds", -60)).toEqual({});
    expect(at("slowZone", -30)).toEqual({ slowStrength: 5 });
    expect(at("slowZone", 0)).toEqual({ slowStrength: 3 });
    expect(at("speedBoost", 30)).toEqual({ boostStrength: 2, boostDuration: 1.5 });
    expect(at("outOfBounds", 0)).toBeUndefined();
  });

  it("changes nothing once a track is converted", () => {
    const track = convert([rect({ roughness: 0.4 }), path, zone("outOfBounds", 0)]);
    expect(track.features).toEqual([]);
    expect(Track.fromJSON(track.toJSON()).toJSON()).toBe(track.toJSON());
  });

  it("turns water shapes into puddles on the ground beneath them", () => {
    const after = convert([path, rect({ width: 20, depth: 20, terrainType: "water", blendWidth: 3 })]);
    expect(after.getTerrainTypeAt(0, 0).name).toBe("asphalt");
    expect(after.getTerrainTypeAt(0, 8).name).toBe("packed_dirt");
    expect([[0, 0], [9.5, 9.5], [10.5, 0]].map(([x, z]) => !!after.paint.water.at(x, z))).toEqual([true, true, false]);
  });

  it("moves water painted as a terrain type into puddles", () => {
    const track = load([]);
    const dab = { x: 0, z: 0 };
    track.paint.terrain.stroke(dab, dab, { value: "water", radius: 4 });
    const after = Track.fromJSON(track.toJSON());
    expect(after.paint.water.at(0, 0)).toBe(true);
    expect(after.getTerrainTypeAt(0, 0).name).toBe("packed_dirt");
  });

  it("leaves brushed cells alone", () => {
    const track = load([rect()]);
    const dab = { x: 0, z: 0 };
    track.paint.terrain.stroke(dab, dab, { value: "asphalt", radius: 4 });
    paintTerrainShapes(track, track.features);
    expect([nameAt(track, 0, 0), nameAt(track, 10, 0)]).toEqual(["asphalt", "mud"]);
  });

  it("keeps shapes and paths as they are when a track loads", () => {
    const track = load([rect(), path, hill]);
    expect(types(Track.fromJSON(track.toJSON()))).toEqual(types(track));
    expect(types(track).filter((t) => t.startsWith("terrain"))).toHaveLength(2);
    expect(track.paint.toJSON()).toBeUndefined();
  });

  it("changes nothing you can see when one shape of several is converted", () => {
    const water = rect({ centerX: 20, width: 12, depth: 12, terrainType: "water" });
    const features = [rect({ roughness: 0.3 }), water, path, hill, rect({ centerX: -20, width: 20, terrainType: "grass", roughness: 0.2 })];
    const look = (track) => {
      const out = [];
      for (let x = -39.5; x < 40; x += 2) {
        for (let z = -29.5; z < 30; z += 2) out.push([nameAt(track, x, z), track.hasPuddleAt(x, z), +track.getHeightAt(x, z).toFixed(2)].join());
      }
      return out;
    };
    const before = look(load(features));
    expect(before.some((cell) => cell.includes("true"))).toBe(true);
    const names = (cells) => cells.map((cell) => cell.slice(0, cell.lastIndexOf(",")));
    const heights = (cells) => cells.map((cell) => +cell.slice(cell.lastIndexOf(",") + 1));
    features.forEach((_, i) => {
      const track = load(features);
      const shape = track.features[i];
      if (!isTerrainShape(shape)) return;
      paintTerrainShapes(track, [shape]);
      expect(track.features).toHaveLength(features.length - 1);
      const after = look(track);
      expect(names(after)).toEqual(names(before));
      const old = heights(before);
      const far = heights(after).filter((h, k) => Math.abs(h - old[k]) > 0.03);
      expect(far.length / after.length).toBeLessThan(0.03); // edges fade over a metre of paint
    });
  });

  it("lets painted roughness smooth a rough shape", () => {
    const track = load([rect({ roughness: 0.5 })]);
    expect(track.getHeightAt(3.3, 2.2)).not.toBe(0);
    const dab = { x: 3, z: 2 };
    track.paint.roughness.stroke(dab, dab, { value: 0, radius: 4 });
    expect(track.getHeightAt(3.3, 2.2)).toBeCloseTo(0);
    expect(track.getHeightAt(-12.3, 2.2)).not.toBe(0);
  });
});
