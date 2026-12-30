import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AIDriver } from "../src/ai/AIDriver.js";

const gate = (n, x, z, heading, extra) =>
  ({ type: "checkpoint", checkpointNumber: n, centerX: x, centerZ: z, heading, width: 12, ...extra });

// A square loop with a branch that cuts up its middle, each with its own gate 1.
const track = {
  width: 160,
  depth: 160,
  features: [
    gate(1, -60, -40, 0),
    gate(1, 0, 0, 0, { alternative: true }),
    gate(2, 60, 0, Math.PI),
    {
      type: "aiPath",
      points: [{ x: 50, z: -60 }, { x: -60, z: -60 }, { x: -60, z: 60 }, { x: 60, z: 60 }, { x: 60, z: -50 }],
      branches: [{
        id: "cut", fromMainIndex: 0, toMainIndex: 3, weight: 1,
        points: [{ x: 50, z: -60 }, { x: 0, z: -60 }, { x: 0, z: 60 }, { x: 60, z: 60 }],
      }],
    },
  ],
  getHeightAt: () => 0,
};

describe("AI on a branch with its own gate", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
    vi.spyOn(console, "debug").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const driverOn = (takeBranch) => {
    const driver = new AIDriver(track, null, null, null);
    driver.random = () => (takeBranch ? 0.99 : 0);
    driver.calculateFullPath({ x: 50, z: -60, heading: -Math.PI / 2 });
    return driver;
  };

  it("aims for the gate on the route it took", () => {
    expect(driverOn(true).checkpoints[0].x).toBe(0);
    expect(driverOn(false).checkpoints[0].x).toBe(-60);
  });

  it("follows the branch past the split up to that gate", () => {
    const driver = driverOn(true);
    for (const z of [-55, -45, -35, -25, -15, -5]) driver.findLookAheadPoint({ x: 0, z });
    expect(driver.path[driver.currentPathIndex].z).toBeGreaterThan(-10);
  });
});
