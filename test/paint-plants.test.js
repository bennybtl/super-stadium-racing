import { describe, it, expect } from "vitest";
import { PaintLayer, PAINT_PLANTS, TrackPaint } from "../src/world/paint-grid.js";
import { placePlants, PLANT_KINDS } from "../src/world/paint-plants.js";

const settings = (density = 0.5, scale = [1, 1]) => ({ preset: "oak_medium", color: "green", density, scale });
const paint = (layer, x, z, radius, value = settings()) => layer.stroke({ x, z }, { x, z }, { value, radius });
const spots = (layer, kind = "tree") => placePlants(layer, kind).map(({ id, x, z, heading, scale, variant }) => ({ id, x, z, heading, scale, variant }));

describe("painted plants", () => {
  it("stand in the same places however the area was painted, and after a reload", () => {
    const once = new PaintLayer();
    once.stroke({ x: -20, z: 0 }, { x: 20, z: 0 }, { value: settings(), radius: 10 });
    const twice = new PaintLayer();
    twice.stroke({ x: 20, z: 0 }, { x: 0, z: 0 }, { value: settings(), radius: 10 });
    twice.stroke({ x: 0, z: 0 }, { x: -20, z: 0 }, { value: settings(), radius: 10 });
    expect(spots(once).length).toBeGreaterThan(5);
    expect(spots(twice)).toEqual(spots(once));
    expect(spots(PaintLayer.fromJSON(JSON.parse(JSON.stringify(once))))).toEqual(spots(once));
  });

  it("keep their spacing, and stay inside the paint", () => {
    for (const kind of PAINT_PLANTS.filter((k) => PLANT_KINDS[k].spacing)) {
      const layer = new PaintLayer();
      paint(layer, 0, 0, 20, settings(1));
      const all = placePlants(layer, kind);
      expect(all.length).toBeGreaterThan(5);
      for (const a of all) {
        expect(layer.at(a.x, a.z)).toBeTruthy();
        for (const b of all) {
          if (a !== b) expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThanOrEqual(PLANT_KINDS[kind].spacing);
        }
      }
    }
  });

  it("don't move when painting elsewhere", () => {
    const layer = new PaintLayer();
    paint(layer, -60, 0, 20);
    const before = spots(layer);
    paint(layer, 60, 0, 20, settings(1, [2, 2]));
    expect(spots(layer)).toEqual(expect.arrayContaining(before));
  });

  it("only gain neighbors when the density goes up", () => {
    const layer = new PaintLayer();
    let last = [];
    for (const density of [0.1, 0.4, 0.7, 1]) {
      paint(layer, 0, 0, 30, settings(density));
      const now = spots(layer).map((p) => p.id);
      expect(now.length).toBeGreaterThan(last.length);
      expect(now).toEqual(expect.arrayContaining(last));
      last = now;
    }
  });

  it("thin out evenly past the limit", () => {
    const layer = new PaintLayer();
    paint(layer, 0, 0, 170, settings(1));
    const all = placePlants(layer, "tree");
    expect(all).toHaveLength(PLANT_KINDS.tree.limit);
    const east = all.filter((p) => p.x > 0).length / all.length;
    expect(east).toBeGreaterThan(0.35);
    expect(east).toBeLessThan(0.65);
  });

  it("saves each kind, and reuses palette entries nothing is painted with", () => {
    const track = new TrackPaint();
    for (let i = 0; i < 400; i++) paint(track.bush, 0, 0, 5, settings(0.5, [1, 1 + i]));
    paint(track.bush, 40, 0, 5, settings(0.9));
    const loaded = TrackPaint.fromJSON(JSON.parse(JSON.stringify(track)));
    expect(loaded.bush.palette.length).toBeLessThanOrEqual(255);
    expect(loaded.bush.at(0, 0).scale).toEqual([1, 400]);
    expect(loaded.bush.at(40, 0).density).toBe(0.9);
    expect(loaded.tree.isEmpty).toBe(true);
  });
});
