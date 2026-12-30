import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { Track } from "../src/world/track.js";
import { TerrainManager, TERRAIN_TYPES } from "../src/world/terrain.js";
import { bakeOutskirts, placeOutskirtsPlants } from "../src/world/outskirts-map.js";

const GRASS = TERRAIN_TYPES.GRASS;

/** A 160 m track of dirt with `paint(x, z)` laid over it, and the map of what's around it. */
function setup(paint = () => null, models = []) {
  const track = new Track("Test");
  track.features = models;
  const { width, depth } = track.getGroundLattice();
  const terrain = new TerrainManager(width, 1, width, depth);
  for (let row = 0; row < width; row++) {
    for (let col = 0; col < width; col++) {
      const type = paint(col + 0.5 - width / 2, row + 0.5 - depth / 2);
      if (type) terrain.setTerrainCell(col, row, type);
    }
  }
  return { track, half: width / 2, map: bakeOutskirts(terrain, track) };
}

/** Share of `name` among the spots from `near` to `far` metres past the edge. */
function shareOf(name, { map, half }, near, far) {
  let hits = 0, total = 0;
  for (let z = -half - far; z < half + far; z += 2) {
    for (let x = -half - far; x < half + far; x += 2) {
      const past = Math.max(Math.abs(x), Math.abs(z)) - half;
      if (past < near || past > far) continue;
      total++;
      if (map.terrainNameAt(x, z) === name) hits++;
    }
  }
  return hits / total;
}

describe("the ground beyond the track", () => {
  it("is all border terrain round a plain track", () => {
    expect(shareOf("packed_dirt", setup(), 0, 230)).toBe(1);
  });

  it("repeats the track's terrain in about the same proportion", () => {
    const share = shareOf("grass", setup((x) => (x > 20 && x < 60 ? GRASS : null)), 20, 160);
    expect(share).toBeGreaterThan(0.15);
    expect(share).toBeLessThan(0.45);
  });

  it("ends a patch that crosses the edge instead of drawing it out", () => {
    const scene = setup((x, z) => (x > 60 && Math.abs(z) < 10 ? TERRAIN_TYPES.MUD : null));
    expect(scene.map.terrainNameAt(scene.half + 1, 0)).toBe("mud");
    expect(shareOf("mud", scene, 17, 230)).toBe(0);
  });

  it("leaves roads and water on the track", () => {
    const scene = setup((x) => (x < 0 ? TERRAIN_TYPES.ASPHALT : TERRAIN_TYPES.WATER));
    expect(shareOf("packed_dirt", scene, 17, 230)).toBe(1);
  });

  it("grows the track's plants off the track only, the same every time", () => {
    const trees = Array.from({ length: 30 }, (_, i) => (
      { type: "model", model: "tree", preset: "oak_small", x: (i % 6) * 20 - 50, z: Math.floor(i / 6) * 20 - 40 }
    ));
    const { track, map, half } = setup(undefined, trees);
    const plants = placeOutskirtsPlants(track, map);
    expect(plants.length).toBeGreaterThan(20);
    expect(plants.every((p) => p.kind === "tree" && p.preset === "oak_small")).toBe(true);
    expect(plants.every((p) => Math.max(Math.abs(p.x), Math.abs(p.z)) > half)).toBe(true);
    expect(placeOutskirtsPlants(track, map)).toEqual(plants);
    expect(placeOutskirtsPlants(setup().track, map)).toEqual([]);
  });

  it("keeps trees clear of the camera behind a wall, and leaves a floodlit arena's outside bare", () => {
    const trees = Array.from({ length: 30 }, (_, i) => ({ type: "model", model: "tree", x: (i % 6) * 20 - 50, z: i * 4 - 60 }));
    const { track, map, half } = setup(undefined, trees);
    const nearest = () => Math.min(...placeOutskirtsPlants(track, map)
      .map((p) => Math.hypot(Math.max(0, Math.abs(p.x) - half), Math.max(0, Math.abs(p.z) - half))));
    expect(nearest()).toBeGreaterThanOrEqual(36);
    track.borderWall.enabled = false;
    expect(nearest()).toBeLessThan(36);
    track.borderWall.enabled = true;
    track.stadiumLighting = true;
    expect(placeOutskirtsPlants(track, map)).toEqual([]);
  });

  it("plants the outskirts of every track within the limit", () => {
    const track = Track.fromJSON(readFileSync(new URL("../src/tracks/rattlesnake_ridge.json", import.meta.url), "utf8"));
    const { width, depth } = track.getGroundLattice();
    const map = bakeOutskirts(new TerrainManager(220, 2, width, depth), track);
    expect(placeOutskirtsPlants(track, map).length).toBeLessThanOrEqual(220);
  });
});
