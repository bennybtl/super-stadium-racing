import { describe, it, expect, vi } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { Truck } from "../src/truck/truck.js";

const DIRT = { name: "packed_dirt", gripMultiplier: 2 };
const MUD = { name: "mud", gripMultiplier: 0.15 };

/** A Truck with stubbed visuals, over a 1 m deep mud pool. */
function makeTruck(surfaceKind) {
  const t = Object.create(Truck.prototype);
  const stub = () => ({ update: vi.fn() });
  Object.assign(t, {
    headless: false, driver: null, halfHeight: 0.4,
    scene: { metadata: { waterDepthAt: () => 0, mudDepthAt: () => 1 } },
    mesh: { position: new Vector3(0, 4, 0), rotation: { x: 0, y: 0, z: 0 } },
    state: { velocity: new Vector3(0, 0, 10), slipAngle: 0, driftThreshold: 0.2, maxSpeed: 30 },
    terrainPhysics: { lastFloorY: 3.6, tunnelBore: () => null },
    driftPhysics: { updateRoll() {} },
    syncPhysicsBody() {},
    _driveSurfaceManager: { layers: { sample: () => ({ y: 3.6, surface: { kind: surfaceKind } }) } },
    _forward: new Vector3(0, 0, 1), _simFrame: {},
    _bodyUpdateInterval: 0, _bodyUpdateAccumulator: 0,
    _particleUpdateInterval: 0, _particleUpdateAccumulator: 0,
    body: stub(), particles: stub(), tireMarks: stub(), wakeRibbon: stub(),
  });
  return t;
}

const wading = (t) => {
  t.updatePresentation(1 / 60);
  return t.wakeRibbon.update.mock.calls[0][0].wading;
};

describe("wake over water", () => {
  it.each([["ground", true], ["deck", false]])("simulated truck on %s: wake %s", (kind, expected) => {
    const t = makeTruck(kind);
    const natural = kind === "ground";
    // As updateSim() leaves it: a deck reads as packed dirt, never null.
    Object.assign(t._simFrame, {
      input: {}, speed: 10, hSpeed: 10, groundedness: 1, penetration: 0, isGrounded: true,
      onNaturalGround: natural, terrain: natural ? MUD : DIRT, effectsTerrain: natural ? MUD : null,
    });
    expect(wading(t)).toBe(expected);
  });

  it.each([["ground", true], ["deck", false]])("online truck on %s: wake %s", (kind, expected) => {
    const t = makeTruck(kind);
    t.applyNetState({ x: 0, y: 4, z: 0, h: 0, vx: 0, vy: 0, vz: 10, flags: 1, th: 1, st: 0 }, { getTerrainAt: () => MUD });
    expect(wading(t)).toBe(expected);
  });
});
