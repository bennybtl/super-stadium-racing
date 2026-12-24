import { describe, it, expect } from "vitest";
import { AIPathPlanner } from "../src/ai/controllers/AIPathPlanner.js";

/** A straight line up +Z at x = 0 over the given ground, after the ramp-edge pass. */
function avoid(heightAt, blockedAt = () => false) {
  const path = Array.from({ length: 41 }, (_, i) => ({ x: 0, z: i * 3 }));
  const layers = { sample: (x, z) => ({ y: heightAt(x, z) }) };
  const planner = new AIPathPlanner({
    path,
    track: { getHeightAt: heightAt },
    scene: { metadata: { driveSurfaceManager: { layers } } },
    worldToGrid: (x, z) => ({ x, z }),
    isBlocked: blockedAt,
  });
  planner._avoidRampEdges();
  return path;
}

/** A 1.5 m high ramp from z = 57 to 66, reaching x = 0.5 from the left. */
const ramp = (x, z) => (x > -9 && x < 0.5 && z >= 57 && z <= 66 ? 1.5 : 0);

describe("AI line along a ramp edge", () => {
  it("moves over far enough for both wheels, and comes back", () => {
    const path = avoid(ramp);
    const beside = path.filter((p) => p.z >= 57 && p.z <= 66);
    for (const p of beside) expect(ramp(p.x - 1.2, p.z)).toBe(ramp(p.x + 1.2, p.z));
    expect(Math.abs(beside[0].x)).toBeLessThanOrEqual(5);
    expect(path[0].x).toBe(0);
    expect(path.at(-1).x).toBe(0);
  });

  it("takes the other side when a wall is in the way", () => {
    const open = avoid(ramp).find((p) => p.z === 60).x;
    const walled = avoid(ramp, (x) => x * Math.sign(open) > 0.1).find((p) => p.z === 60).x;
    expect(Math.sign(walled)).toBe(-Math.sign(open));
  });

  it("leaves the line alone on flat ground and on a wide hillside", () => {
    for (const ground of [() => 0, (x) => x * 0.8]) {
      expect(avoid(ground).every((p) => p.x === 0)).toBe(true);
    }
  });
});
