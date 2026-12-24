import { describe, it, expect } from "vitest";
import { AIPathPlanner } from "../src/ai/controllers/AIPathPlanner.js";

/** Path speeds over a long straight into a hairpin, for one terrain grip and brake stat. */
function bakeSpeeds({ grip = 2, braking = 1, tires = 0, slowAt = null }) {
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
    truck: { state: { braking }, upgrades: { tires } },
    _jumpMemory: { limitAt: (p) => (slowAt && Math.hypot(p.x - slowAt.x, p.z - slowAt.z) < 5 ? slowAt.speed : Infinity) },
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

describe("AI speed plan", () => {
  it("takes corners a little faster on upgraded tires", () => {
    const hairpin = (tires) => Math.min(...bakeSpeeds({ tires }).map((p) => p.cornerSpeed));
    expect(hairpin(6) / hairpin(0)).toBeCloseTo(1.06, 2);
  });

  it("slows for a remembered jump, brakes for it, and leaves the rest flat out", () => {
    const at = (path, z) => path.find((p) => p.x < 5 && p.z >= z).speed;
    const free = bakeSpeeds({});
    const slow = bakeSpeeds({ slowAt: { x: 0, z: 60, speed: 12 } });
    expect(at(slow, 60)).toBeCloseTo(12, 5);
    expect(at(slow, 50)).toBeGreaterThan(12);
    expect(at(slow, 50)).toBeLessThan(at(free, 50));
    expect(at(slow, 10)).toBe(at(free, 10));
    expect(at(slow, 90)).toBe(at(free, 90));
  });
});
