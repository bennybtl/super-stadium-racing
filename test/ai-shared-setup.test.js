import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { AIDriver } from "../src/ai/AIDriver.js";
import { rngStream } from "../src/sim/rng.js";

const gate = (n, x, z, heading) => ({ type: "checkpoint", checkpointNumber: n, centerX: x, centerZ: z, heading, width: 12 });
const track = {
  width: 80,
  depth: 80,
  features: [gate(1, -20, -20, 0), gate(2, -20, 20, Math.PI / 2), gate(3, 20, 20, Math.PI), gate(4, 20, -20, -Math.PI / 2)],
  getHeightAt: () => 0,
};

describe("AI field setup", () => {
  let walls;
  beforeEach(() => {
    vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
    vi.spyOn(console, "debug").mockImplementation(() => {});
    setActivePinia(createPinia());
    walls = {
      getWallSegments: vi.fn(() => [{ x: 0, z: 0, heading: 0, halfLength: 5, halfDepth: 1 }]),
      getCurbSegments: vi.fn(() => []),
      blockedGrid: null,
    };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const drive = (seed) => {
    const driver = new AIDriver(track, null, walls, null);
    if (seed != null) driver.random = rngStream(seed, "ai:0");
    return driver;
  };

  it("builds the wall map once for every driver", () => {
    const drivers = [drive(1), drive(2), drive(3)];
    for (const d of drivers) d.calculateFullPath({ x: -20, z: -20, heading: 0 });
    expect(walls.getWallSegments).toHaveBeenCalledOnce();
    for (const d of drivers) {
      const inWall = d.worldToGrid(0, 0);
      const inOpen = d.worldToGrid(-20, -20);
      expect(d.isBlocked(inWall.x, inWall.z)).toBe(true);
      expect(d.isBlocked(inOpen.x, inOpen.z)).toBe(false);
    }
  });

  it("draws a driver's line from its race seed", () => {
    const line = (seed) => {
      const d = drive(seed);
      d.calculateFullPath({ x: -20, z: -20, heading: 0 });
      return d.path;
    };
    expect(line(7)).toEqual(line(7));
    expect(line(7)).not.toEqual(line(8));
  });
});
