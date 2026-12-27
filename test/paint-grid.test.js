import { describe, it, expect } from "vitest";
import { PaintLayer } from "../src/world/paint-grid.js";
import { Track } from "../src/world/track.js";
import { TERRAIN_TYPES } from "../src/world/terrain.js";

const at = (x, z) => ({ x, z });
const mud = { value: "mud", radius: 4 };
const asphalt = { value: "asphalt", radius: 4 };

describe("PaintLayer", () => {
  it("paints a round dab", () => {
    const layer = new PaintLayer();
    expect(layer.at(0, 0)).toBeUndefined();
    layer.stroke(at(10, -20), at(10, -20), mud);
    expect(layer.at(10, -20)).toBe("mud");
    expect(layer.at(13.2, -20)).toBe("mud");
    expect(layer.at(14.5, -20)).toBeUndefined();
    expect(layer.at(13.5, -16.5)).toBeUndefined(); // the corner of the box
  });

  it("leaves no gaps on a fast drag", () => {
    const layer = new PaintLayer();
    layer.stroke(at(-60, -30), at(60, 40), { value: "mud", radius: 1 });
    for (let t = 0; t <= 1; t += 0.005) expect(layer.at(-60 + 120 * t, -30 + 70 * t)).toBe("mud");
  });

  it("erases only the chosen type", () => {
    const layer = new PaintLayer();
    layer.stroke(at(0, 0), at(0, 0), mud);
    layer.stroke(at(6, 0), at(6, 0), asphalt);
    layer.stroke(at(-20, 0), at(20, 0), { value: "mud", radius: 10, erase: true });
    expect(layer.at(0, 0)).toBeUndefined();
    expect(layer.at(6, 0)).toBe("asphalt");
    expect(layer.stroke(at(0, 0), at(9, 0), { value: "grass", radius: 9, erase: true })).toBeNull();
  });

  it("does not build up over repeated soft strokes", () => {
    const layer = new PaintLayer();
    const soft = { value: "mud", radius: 10, softness: 1 };
    expect(layer.stroke(at(0, 0), at(0, 0), soft)).not.toBeNull();
    expect(layer.stroke(at(0, 0), at(0, 0), soft)).toBeNull();
    let painted = 0;
    for (let x = -9.5; x < 10; x++) for (let z = -9.5; z < 10; z++) if (layer.at(x, z)) painted++;
    expect(painted).toBeGreaterThan(40);
    expect(painted).toBeLessThan(200); // a hard dab covers about 314
  });

  it("ignores paint and queries off the grid", () => {
    const layer = new PaintLayer();
    layer.stroke(at(500, 500), at(500, 500), mud);
    expect(layer.at(500, 500)).toBeUndefined();
    expect(layer.at(-500, 0)).toBeUndefined();
  });
});

describe("painted tracks", () => {
  const hill = { type: "hill", centerX: 0, centerZ: 0, radiusX: 20, radiusZ: 20, height: 3, terrainType: "grass" };
  const trackWith = (features = []) =>
    Track.fromJSON(JSON.stringify({ schemaVersion: 4, name: "T", width: 160, depth: 160, features }));

  it("covers a hill's terrain, and uncovers it when erased", () => {
    const track = trackWith([hill]);
    track.paint.terrain.stroke(at(0, 0), at(0, 0), mud);
    expect(track.getTerrainTypeAt(0, 0)).toBe(TERRAIN_TYPES.MUD);
    expect(track.getTerrainTypeAt(8, 0)).toBe(TERRAIN_TYPES.GRASS);
    track.paint.terrain.stroke(at(0, 0), at(0, 0), { ...mud, erase: true });
    expect(track.getTerrainTypeAt(0, 0)).toBe(TERRAIN_TYPES.GRASS);
  });

  it("survives a save, and a second save is identical", () => {
    const track = trackWith();
    track.paint.terrain.stroke(at(-30, 5), at(40, 25), { value: "asphalt", radius: 6, softness: 0.4 });
    const json = track.toJSON();
    const copy = Track.fromJSON(json);
    for (let x = -79.5; x < 80; x += 3) {
      for (let z = -79.5; z < 80; z += 3) expect(copy.getTerrainTypeAt(x, z)).toBe(track.getTerrainTypeAt(x, z));
    }
    expect(copy.toJSON()).toBe(json);
  });

  it("saves nothing extra when unpainted or fully erased", () => {
    const track = trackWith();
    expect(JSON.parse(track.toJSON())).not.toHaveProperty("paint");
    track.paint.terrain.stroke(at(0, 0), at(0, 0), mud);
    track.paint.terrain.stroke(at(0, 0), at(0, 0), { ...mud, erase: true });
    expect(JSON.parse(track.toJSON())).not.toHaveProperty("paint");
  });

  describe("roughness", () => {
    const dab = (track, value, radius = 6) => track.paint.roughness.stroke(at(0, 0), at(0, 0), { value, radius });
    const everywhere = (visit) => { for (let x = -30; x <= 30; x += 0.5) for (let z = -30; z <= 30; z += 0.5) visit(x, z); };

    it("bumps the ground without changing its type, and stays within a metre of the brush", () => {
      const track = trackWith();
      const b = dab(track, 0.5);
      let peak = 0;
      everywhere((x, z) => {
        const h = Math.abs(track.getHeightAt(x, z));
        peak = Math.max(peak, h);
        if (h) expect(x >= b.minX - 1 && x <= b.maxX + 1 && z >= b.minZ - 1 && z <= b.maxZ + 1).toBe(true);
      });
      expect(peak).toBeGreaterThan(0.3);
      expect(peak).toBeLessThanOrEqual(0.5);
      expect(track.getTerrainTypeAt(0, 0)).toMatchObject({ name: "packed_dirt", roughness: 0.5 });
      expect(track.getTerrainTypeAt(0, 0)).toBe(track.getTerrainTypeAt(2, 0)); // one shared copy
      expect(track.getTerrainTypeAt(20, 0)).toBe(TERRAIN_TYPES.PACKED_DIRT);
    });

    it("survives a save", () => {
      const track = trackWith();
      dab(track, 0.35);
      const copy = Track.fromJSON(track.toJSON());
      everywhere((x, z) => expect(copy.getHeightAt(x, z)).toBe(track.getHeightAt(x, z)));
    });
  });
});
