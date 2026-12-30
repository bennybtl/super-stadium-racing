import { describe, it, expect } from "vitest";
import { SteepSlopeColliderManager } from "../src/managers/SteepSlopeColliderManager.js";

// A 5 m cliff across the whole track at z = 0, high side to the north.
const cliff = (features) => ({
  width: 80,
  depth: 80,
  features,
  getHeightAt: (x, z) => 5 * Math.min(1, Math.max(0, z / 2)),
});
const wallXs = (features) =>
  new SteepSlopeColliderManager(null, cliff(features)).traceWalls().flatMap((w) => w.points.map((p) => p.x));
const nearRoute = (xs) => xs.filter((x) => Math.abs(x) < 9);
const route = { type: "aiPath", points: [{ x: 0, z: -30 }, { x: 0, z: 30 }] };

describe("steep slope walls and the racing line", () => {
  it("walls off a cliff, except where the racing line climbs it", () => {
    expect(new SteepSlopeColliderManager(null, cliff([])).traceWalls().length).toBeGreaterThan(0);
    const xs = wallXs([route]);
    expect(nearRoute(xs)).toEqual([]);
    expect(Math.min(...xs)).toBeLessThan(-20);
    expect(Math.max(...xs)).toBeGreaterThan(20);
  });

  it("keeps the wall whole beside a racing line that runs along the cliff", () => {
    const along = { type: "aiPath", points: [{ x: -30, z: -2 }, { x: 30, z: -2 }] };
    expect(wallXs([along])).toEqual(wallXs([]));
  });

  it("keeps the wall whole under a bridge", () => {
    const bridge = { type: "bridgeMesh", centerX: 0, centerZ: 0, width: 12, depth: 40, rotation: 0 };
    expect(wallXs([route, bridge])).toEqual(wallXs([]));
  });
});
