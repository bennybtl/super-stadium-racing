import { describe, it, expect, vi, beforeEach } from "vitest";
import { NullEngine, Scene } from "@babylonjs/core";
import { TireMarkField, markResponseForTerrain } from "../src/managers/TireMarkField.js";
import { SharedTireMarksManager } from "../src/managers/SharedTireMarksManager.js";
import { TireMarkWriter } from "../src/truck/TireMarks.js";

let saved = [];
vi.mock("../src/managers/TireMarksStorage.js", () => ({
  TIRE_MARKS_MAX_STREAKS: 600,
  loadTireMarkStreaks: async () => saved,
  saveTireMarkStreaks: () => {},
}));

const HALF = 0.33;
let scene;
beforeEach(() => {
  saved = [];
  const engine = new NullEngine();
  engine.updateTextureData = () => {}; // needs a real GL context
  scene = new Scene(engine);
});

function texel(field, x, z) {
  const i = Math.floor((x / (field._halfW * 2) + 0.5) * field.width);
  const j = Math.floor((z / (field._halfD * 2) + 0.5) * field.height);
  const k = (j * field.width + i) * 4;
  return [...field.data.subarray(k, k + 4)];
}
const end = (x, z, terrain, strength = 1) => ({ x, z, strength, response: markResponseForTerrain({ name: terrain }) });

describe("TireMarkField", () => {
  it("presses a groove with a lip either side, on a non-square track", () => {
    const field = new TireMarkField(scene, 60, 40);
    field.stampSegment(end(10, -5, "loamy_dirt"), end(14, -5, "loamy_dirt"), HALF);
    expect(texel(field, 12, -5)[0]).toBe(255);
    for (const side of [-1, 1]) {
      const [groove, lip] = texel(field, 12, -5 + side * HALF * 1.15);
      expect(groove).toBeLessThan(20);
      expect(lip).toBeGreaterThan(150);
    }
    expect(texel(field, 12, -3)).toEqual([0, 0, 0, 0]);
    expect(texel(field, -12, 5)).toEqual([0, 0, 0, 0]);
  });

  it("stays unbroken across nodes and does not build up when repeated", () => {
    const field = new TireMarkField(scene, 40, 40);
    const lap = () => {
      for (let x = 0; x < 4; x += 0.5) {
        field.stampSegment(end(x, 0, "loamy_dirt", 0.4), end(x + 0.5, 0, "loamy_dirt", 0.4), HALF);
      }
    };
    lap();
    const once = texel(field, 2, 0);
    for (let x = 0.5; x < 3.5; x += 0.1) {
      expect(texel(field, x, 0)[0]).toBeCloseTo(102, -1);
      expect(texel(field, x, 0)[1]).toBeLessThan(5);
    }
    lap();
    expect(texel(field, 2, 0)[0]).toBe(once[0]);
  });

  it("stains asphalt without a groove", () => {
    const field = new TireMarkField(scene, 40, 40);
    field.stampSegment(end(0, 0, "asphalt"), end(2, 0, "asphalt"), HALF);
    const [groove, lip, dark, gloss] = texel(field, 1, 0);
    expect([groove, lip]).toEqual([0, 0]);
    expect(dark).toBeGreaterThan(150);
    expect(gloss).toBeGreaterThan(100);
  });
});

describe("SharedTireMarksManager", () => {
  // Ground everywhere, with a deck at y = 5 over x >= 5 seen only from above it.
  const surfaces = {
    layers: {
      sample: (x, z, fromY) => (x >= 5 && fromY >= 5
        ? { y: 5, surface: { kind: "deck" } }
        : { y: 0, surface: { kind: "ground" } }),
    },
  };
  const track = { id: "t", getHeightAt: () => 0 };
  const terrain = { getTerrainAt: () => ({ name: "loamy_dirt" }) };
  const make = async () => {
    scene.metadata = { driveSurfaceManager: surfaces };
    const marks = new SharedTireMarksManager(scene, track, terrain, { worldWidth: 40, worldDepth: 40 });
    await marks.ready;
    return marks;
  };
  const drive = (marks, y) => {
    const writer = new TireMarkWriter({ halfTrack: 1, rearOffset: 0 });
    const step = (x, strength) =>
      writer.update(marks, { position: { x, y, z: 0 }, heading: Math.PI / 2, strength });
    for (let x = 0; x <= 10; x += 0.5) step(x, 1);
    step(10.5, 0);
  };

  it("marks the ground under a deck, not the deck", async () => {
    const marks = await make();
    drive(marks, 1);
    expect(texel(marks.field, 8, 1)[0]).toBeGreaterThan(200);
    expect(marks.ring.mesh.isEnabled()).toBe(false);
  });

  it("marks the deck with ribbons, not the ground below", async () => {
    const marks = await make();
    drive(marks, 6);
    expect(texel(marks.field, 3, 1)[0]).toBeGreaterThan(200);
    expect(texel(marks.field, 8, 1)[0]).toBe(0);
    expect(marks.ring.mesh.isEnabled()).toBe(true);
  });

  it("replays saved streaks the same as they were drawn", async () => {
    const live = await make();
    drive(live, 6);
    const drawn = live.field.data.slice();
    saved = live._streaks;
    const replayed = await make();
    expect(Buffer.compare(Buffer.from(replayed.field.data), Buffer.from(drawn))).toBe(0);
    expect(replayed.ring.mesh.isEnabled()).toBe(true);
  });
});
