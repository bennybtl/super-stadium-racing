import { describe, it, expect } from "vitest";
import { AIPathPlanner } from "../src/ai/controllers/AIPathPlanner.js";

/** Path speeds over a long straight into a hairpin, for one terrain grip and brake stat. */
function bakeSpeeds({ grip, braking }) {
  const points = [
    { x: 0, z: 0 }, { x: 0, z: 200 }, { x: 10, z: 200 }, { x: 10, z: 0 },
  ];
  const driver = {
    pace: 1,
    random: () => 0.5,
    track: {
      features: [
        { type: "aiPath", points },
        { type: "checkpoint", checkpointNumber: 1, centerX: 0, centerZ: 100, heading: 0 },
      ],
    },
    terrainManager: { getTerrainAt: () => ({ gripMultiplier: grip }) },
    truck: { state: { braking } },
    worldToGrid: () => ({ x: 0, z: 0 }),
    isBlocked: () => false,
  };
  new AIPathPlanner(driver).calculateFullPath({ x: 0, z: 0, heading: 0 });
  return driver.path;
}

/** Points held below the top planned speed: a longer braking zone has more of them. */
const slowed = (path) => {
  const top = Math.max(...path.map((p) => p.speed));
  return path.filter((p) => p.speed < top - 0.01).length;
};

describe("AI braking plan", () => {
  it("starts braking earlier on slippery ground", () => {
    expect(slowed(bakeSpeeds({ grip: 0.3, braking: 1.4 })))
      .toBeGreaterThan(slowed(bakeSpeeds({ grip: 2, braking: 1.4 })));
  });

  it("starts braking earlier with weaker brakes", () => {
    expect(slowed(bakeSpeeds({ grip: 1, braking: 0.7 })))
      .toBeGreaterThan(slowed(bakeSpeeds({ grip: 1, braking: 1.6 })));
  });
});
