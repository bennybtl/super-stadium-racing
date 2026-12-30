import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { Track } from "../src/world/track.js";
import { TERRAIN_TYPES, TerrainManager, snowTerrain, wetTerrain } from "../src/world/terrain.js";
import { applySnow, SNOW_EDGE } from "../src/world/snow.js";
import { cornerGripFactor } from "../src/ai/controllers/AIPathPlanner.js";
import { applyPaintedPuddles, applyRain } from "../src/world/puddles.js";
import { bakeShoreMask } from "../src/world/shoreline.js";
import { createWaterDepthSampler } from "../src/objects/water-field.js";
import { hotLapTrackKey, parseHotLapTrackKey } from "../src/managers/HotLapStorage.js";

const pond = () => {
  const track = new Track("Pond");
  track.features.push({
    type: "hill", centerX: 0, centerZ: 0, radiusX: 20, radiusZ: 20, height: -4,
    terrainType: TERRAIN_TYPES.WATER,
  });
  return track;
};

describe("winter", () => {
  it("freezes a pond into a flat drivable sheet, and thaws again", () => {
    const track = pond();
    const bed = track.getHeightAt(0, 0);
    track.setWeather("winter");
    const ice = track.getHeightAt(0, 0);
    expect(ice).toBeGreaterThan(bed + 1);
    expect(track.getHeightAt(3, -2)).toBe(ice);
    expect(track.getTerrainTypeAt(0, 0)).toBe(TERRAIN_TYPES.ICE);
    expect(track.getHeightAt(50, 50)).toBeCloseTo(0);
    track.setWeather("clear");
    expect(track.getHeightAt(0, 0)).toBe(bed);
    expect(track.getTerrainTypeAt(0, 0)).toBe(TERRAIN_TYPES.WATER);
  });

  it("slows rivals' corners on ice", () => {
    expect(cornerGripFactor(TERRAIN_TYPES.ICE)).toBeLessThan(0.5);
    expect(cornerGripFactor(TERRAIN_TYPES.PACKED_DIRT)).toBe(1);
  });

  it("leaves no water on any shipped track, and never lowers the ground", () => {
    const dir = new URL("../src/tracks/", import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const track = Track.fromJSON(readFileSync(new URL(file, dir), "utf8"));
      track.setWeather("winter");
      for (let x = -track.width / 2; x <= track.width / 2; x += 4) {
        for (let z = -track.depth / 2; z <= track.depth / 2; z += 4) {
          expect(track.getTerrainTypeAt(x, z)?.name, file).not.toBe("water");
          expect(track.getHeightAt(x, z)).toBeGreaterThanOrEqual(track.getBedHeightAt(x, z));
        }
      }
    }
  }, 30000); // builds every track

  it("puts no ice ledge across a racing line", () => {
    const dir = new URL("../src/tracks/", import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const track = Track.fromJSON(readFileSync(new URL(file, dir), "utf8")).setWeather("winter");
      const points = track.features.find((f) => f.type === "aiPath")?.points ?? [];
      points.forEach((a, i) => {
        const b = points[(i + 1) % points.length];
        const length = Math.hypot(b.x - a.x, b.z - a.z);
        let prev = null;
        for (let d = 0; d < length; d += 0.5) {
          const x = a.x + ((b.x - a.x) * d) / length, z = a.z + ((b.z - a.z) * d) / length;
          const here = { y: track.getHeightAt(x, z), bed: track.getBedHeightAt(x, z) };
          // Only steps the ice adds: the ground may be steep in its own right.
          if (prev) {
            const added = Math.abs(here.y - prev.y) - Math.abs(here.bed - prev.bed);
            expect(added, `${file} at ${x.toFixed(1)}, ${z.toFixed(1)}`).toBeLessThan(0.25);
          }
          prev = here;
        }
      });
    }
  });

  const snowOn = (track, type) => {
    const terrain = new TerrainManager(180, 1, 180, 180);
    terrain.grid.fill(type);
    applySnow(terrain, track.setWeather("winter"));
    return terrain;
  };
  const loop = () => {
    const track = new Track("Loop");
    track.features.push({ type: "aiPath", points: [{ x: -40, z: -40 }, { x: 40, z: -40 }, { x: 40, z: 40 }, { x: -40, z: 40 }] });
    return track;
  };

  it("lies thin on the racing line, including its closing segment, deep away from it and deepest by walls", () => {
    const track = loop();
    track.features.push({ type: "polyWall", points: [{ x: -15, z: 0 }, { x: 15, z: 0 }] });
    const { snow } = snowOn(track, TERRAIN_TYPES.PACKED_DIRT);
    const mean = (at) => {
      let sum = 0;
      for (let d = -14; d <= 14; d++) sum += snow.depthAt(...at(d)) / 29;
      return sum;
    };
    const line = mean((d) => [d, -40]), closing = mean((d) => [-40, d]);
    const open = mean((d) => [d, 14]), wall = mean((d) => [d, 1]);
    for (const depth of [line, closing]) {
      expect(depth).toBeGreaterThan(0.02);
      expect(depth).toBeLessThan(0.15);
    }
    expect(open).toBeGreaterThan(line * 2);
    expect(wall).toBeGreaterThan(open * 1.4);
  });

  it("packs flat under a tire and nowhere else", () => {
    const { snow } = snowOn(loop(), TERRAIN_TYPES.GRASS);
    expect(snow.powderAt(0, 0)).toBeGreaterThan(0.2);
    snow.pack(0, 0);
    expect(snow.powderAt(0, 0)).toBe(0);
    expect(snow.powderAt(0.45, 0)).toBe(0); // a wheel slightly off the old track
    expect(snow.powderAt(1, 0)).toBeGreaterThan(0.2);
  });

  it("blankets grass, racing line and all, and agrees with what is drawn", () => {
    expect(snowOn(loop(), TERRAIN_TYPES.GRASS).grid.every((t) => t.snow)).toBe(true);
    const dirt = snowOn(loop(), TERRAIN_TYPES.PACKED_DIRT);
    dirt.grid.forEach((t, k) => expect(!!t.snow).toBe(dirt.weatherMask[k] >= SNOW_EDGE * 255));
  });

  it("makes snow slicker and slower than the ground, and rivals slow for it", () => {
    for (const type of [TERRAIN_TYPES.PACKED_DIRT, TERRAIN_TYPES.ASPHALT, TERRAIN_TYPES.GRASS]) {
      const snowy = snowTerrain(type);
      expect(snowy.gripMultiplier).toBeLessThan(type.gripMultiplier);
      expect(snowy.dragMultiplier).toBeGreaterThan(type.dragMultiplier);
      expect(cornerGripFactor(snowy)).toBeLessThan(cornerGripFactor(type));
    }
    expect(snowTerrain(TERRAIN_TYPES.ICE)).toBe(TERRAIN_TYPES.ICE);
  });

  it("files winter laps apart from summer ones", () => {
    expect(hotLapTrackKey("pig_bog", "winter")).not.toBe(hotLapTrackKey("pig_bog"));
    expect(parseHotLapTrackKey(hotLapTrackKey("pig_bog", "winter"))).toEqual({ trackKey: "pig_bog", weather: "winter" });
  });
});

const gridOf = (track) => {
  const terrain = new TerrainManager(180, 1, 180, 180);
  for (let i = 0; i < terrain.grid.length; i++) {
    const x = (i % 180) - 89.5, z = Math.floor(i / 180) - 89.5;
    terrain.grid[i] = track.getTerrainTypeAt(x, z);
  }
  return terrain;
};

describe("rain", () => {
  const rainOn = (track, seed) => {
    const terrain = gridOf(track.setWeather("rain", seed));
    applyRain(terrain, track);
    return terrain;
  };
  const puddles = (terrain) => terrain.grid.filter((t) => t.puddle).length;

  it("makes ground slicker, puddles slicker still, and leaves the originals alone", () => {
    const dry = TERRAIN_TYPES.PACKED_DIRT;
    const before = dry.gripMultiplier;
    expect(wetTerrain(dry).gripMultiplier).toBeLessThan(before);
    expect(wetTerrain(dry, true).gripMultiplier).toBeLessThan(wetTerrain(dry).gripMultiplier);
    expect(wetTerrain(dry).name).toBe(dry.name);
    expect(dry.gripMultiplier).toBe(before);
    expect(wetTerrain(TERRAIN_TYPES.WATER)).toBe(TERRAIN_TYPES.WATER);
  });

  it("slows rivals' corners on every surface", () => {
    for (const type of [TERRAIN_TYPES.PACKED_DIRT, TERRAIN_TYPES.ASPHALT, TERRAIN_TYPES.GRASS]) {
      expect(cornerGripFactor(wetTerrain(type))).toBeLessThan(cornerGripFactor(type));
    }
  });

  it("scatters the same puddles for a seed and different ones for another", () => {
    const a = rainOn(pond(), 1);
    expect(puddles(a)).toBeGreaterThan(50);
    expect(rainOn(pond(), 1).weatherMask).toEqual(a.weatherMask);
    expect(rainOn(pond(), 2).weatherMask).not.toEqual(a.weatherMask);
  });

  it("keeps puddles out of standing water and off slopes", () => {
    const terrain = rainOn(pond(), 1);
    expect(terrain.getTerrainAt({ x: 0, z: 0 })).toBe(TERRAIN_TYPES.WATER);
    const ramp = new Track("Ramp");
    ramp.getHeightAt = (x) => x * 0.3;
    expect(puddles(rainOn(ramp, 1))).toBe(0);
  });
});

describe("painted water", () => {
  const painted = () => {
    const track = new Track("Painted");
    track.paint.water.stroke({ x: 0, z: 0 }, { x: 0, z: 0 }, { value: true, radius: 6 });
    return track;
  };

  it("is a rain puddle on the ground it was painted on, with dry ground round it", () => {
    const track = painted();
    const terrain = gridOf(track);
    applyPaintedPuddles(terrain, track);
    expect(terrain.getTerrainAt({ x: 0, z: 0 })).toBe(wetTerrain(TERRAIN_TYPES.PACKED_DIRT, true));
    expect(terrain.getTerrainAt({ x: 20, z: 0 })).toBe(TERRAIN_TYPES.PACKED_DIRT);
    terrain.grid.forEach((t, k) => expect(!!t.puddle).toBe(terrain.weatherMask[k] >= 127));
  });

  it("stays put in rain, which adds more", () => {
    const track = painted().setWeather("rain", 3);
    const terrain = gridOf(track);
    applyRain(terrain, track);
    expect(terrain.getTerrainAt({ x: 0, z: 0 }).puddle).toBe(true);
    expect(terrain.grid.filter((t) => t.puddle).length).toBeGreaterThan(200); // the painted one is about 113
  });

  it("freezes in winter", () => {
    const track = painted().setWeather("winter");
    expect(track.getTerrainTypeAt(0, 0)).toBe(TERRAIN_TYPES.ICE);
    expect(track.getTerrainTypeAt(20, 0)).toBe(TERRAIN_TYPES.PACKED_DIRT);
  });

  it("comes from terrain shapes of water too, unless terrain is painted over them", () => {
    const track = new Track("Shape");
    track.features = [{ type: "terrain", shape: "circle", centerX: 0, centerZ: 0, width: 12, depth: 12, terrainType: TERRAIN_TYPES.WATER }];
    const puddles = () => {
      const terrain = gridOf(track);
      applyPaintedPuddles(terrain, track);
      return terrain.grid.filter((t) => t.puddle).length;
    };
    expect(puddles()).toBeGreaterThan(90);
    track.setWeather("winter");
    expect(track.getTerrainTypeAt(0, 0)).toBe(TERRAIN_TYPES.ICE);
    track.setWeather("clear");
    track.paint.terrain.stroke({ x: 0, z: 0 }, { x: 0, z: 0 }, { value: "asphalt", radius: 8 });
    expect(puddles()).toBe(0);
  });

  it("leaves the grid alone on a track without any", () => {
    const terrain = gridOf(new Track("Dry"));
    applyPaintedPuddles(terrain, new Track("Dry"));
    expect(terrain.weatherMask).toBeUndefined();
  });
});

describe("soaked edges", () => {
  const maskOf = (track, terrain = new TerrainManager(180, 1, 180, 180)) => {
    bakeShoreMask(terrain, track);
    return (x, z) => terrain.shoreMask[Math.floor(z + 90) * 180 + Math.floor(x + 90)];
  };

  it("rings a pool at its waterline, and not once frozen", () => {
    const track = pond();
    const depthAt = createWaterDepthSampler(track);
    let shore = 0;
    while (depthAt(shore, 0) > 0) shore += 0.1;
    const at = maskOf(track);
    expect(at(shore, 0)).toBeGreaterThan(150);
    expect(at(shore + 5, 0)).toBe(0);
    expect(at(0, 0)).toBe(0);
    expect(maskOf(track.setWeather("winter"))(shore, 0)).toBe(0);
  });

  it("rings mud painted on flat ground", () => {
    const terrain = new TerrainManager(180, 1, 180, 180);
    for (let r = 80; r < 100; r++) for (let c = 80; c < 100; c++) terrain.setTerrainCell(c, r, TERRAIN_TYPES.MUD);
    const at = maskOf(new Track("Flat"), terrain);
    expect(at(10.5, 0)).toBeGreaterThan(150);
    expect(at(9.5, 0)).toBeGreaterThan(150);
    expect(at(0, 0)).toBe(0);
    expect(at(15, 0)).toBe(0);
  });
});
