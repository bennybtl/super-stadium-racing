import { describe, it, expect } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { TerrainPhysics } from "../src/truck/TerrainPhysics.js";
import { StaticBodyCollisionManager } from "../src/managers/StaticBodyCollisionManager.js";
import { TruckCollisionManager } from "../src/managers/TruckCollisionManager.js";
import { flippingFromFlags, tippingFromFlags } from "../src/sim/snapshot-wire.js";

const DT = 1 / 60;
const FORWARD = new Vector3(0, 0, 1);

const makeTruck = (x = 0, vx = 0, mass = 1) => {
  const state = {
    heading: 0, velocity: new Vector3(vx, 0, 15), surfaceNormal: new Vector3(0, 1, 0),
    flightPitch: 0, terrainRoll: 0, pitchRate: 0, rollRate: 0, airTime: 0, crooked: 0, flipping: 0, tipping: 0,
  };
  const terrainPhysics = new TerrainPhysics(state, 0.4, null);
  terrainPhysics._lastFloorNormal.set(0, 1, 0);
  return { state, terrainPhysics, mass, mesh: { position: new Vector3(x, 0, 0) }, width: 2, depth: 4, halfHeight: 0.4 };
};

/** Shove a truck sideways by `side` m/s (+ is right) and `along` m/s, then let it settle on flat ground. */
function shove(side, along = 0) {
  const { state, terrainPhysics } = makeTruck();
  state.velocity.x += side;
  state.velocity.z += along;
  terrainPhysics.knock(side, along);
  let peak = 0, flipped = 0;
  for (let t = 0; t < 4; t += DT) {
    terrainPhysics._updateTilt(DT, FORWARD, 15, 0.1);
    if (Math.abs(state.terrainRoll) > Math.abs(peak)) peak = state.terrainRoll;
    flipped ||= state.flipping;
  }
  return { peak, flipped, state };
}

describe("side hits", () => {
  it("leave the truck flat when light or from the front", () => {
    expect(shove(3).peak).toBe(0);
    expect(shove(0, -20).peak).toBe(0);
  });

  it("rock it up away from the hit, then drop it back", () => {
    const right = shove(7), left = shove(-7);
    expect(right.peak).toBeLessThan(-0.2); // positive roll lifts the right side
    expect(left.peak).toBeCloseTo(-right.peak, 9);
    for (const { flipped, state } of [right, left]) {
      expect(flipped).toBe(0);
      expect(state.tipping).toBe(0);
      expect(Math.abs(state.terrainRoll)).toBeLessThan(0.05);
    }
  });

  it("flip it the way it was shoved when hard, and it lands on its wheels", () => {
    const right = shove(11), left = shove(-11);
    expect(right.flipped).toBe(-1);
    expect(left.flipped).toBe(1);
    for (const { state } of [right, left]) {
      expect(state.flipping).toBe(0);
      expect(Math.abs(state.terrainRoll)).toBeLessThan(0.05);
    }
  });

  it("tip both trucks apart, the lighter one more", () => {
    const a = makeTruck(0, 7, 1.25), b = makeTruck(1.9, -7, 0.8);
    new TruckCollisionManager().update([{ truck: a }, { truck: b }], DT);
    expect(a.state.tipping).toBe(1); // hit from its right, shoved left
    expect(b.state.tipping).toBe(-1);
    expect(-b.state.rollRate).toBeGreaterThan(a.state.rollRate);
  });

  it("against a wall count too, but not driving along it, nosing in or landing on top", () => {
    const hitWall = (vx, vz, normal = new Vector3(-1, 0, 0), heading = 0) => {
      const truck = makeTruck(0, vx);
      truck.state.velocity.z = vz;
      truck.state.heading = heading;
      new StaticBodyCollisionManager(null)._applyContactResponse(truck, normal, DT, {}, { allowBounce: true, retain: 0.95 });
      return truck.state.rollRate;
    };
    expect(hitWall(9, 3)).toBeGreaterThan(3); // slid right into it: rolls left, away from it
    expect(hitWall(2, 25)).toBe(0);
    expect(hitWall(15, 0, undefined, Math.PI / 2)).toBe(0);
    expect(hitWall(10, 10, undefined, Math.PI / 4)).toBe(0); // nose first, at 45°
    expect(hitWall(0, 0, new Vector3(0, 1, 0))).toBe(0);
  });

  it("against a wall bounce the truck back upright when it drives in nose first, even at an angle", () => {
    for (const offStraight of [0, 20, 38]) {
      const truck = makeTruck();
      const angle = (offStraight * Math.PI) / 180;
      truck.state.heading = Math.PI / 2 - angle;
      truck.state.velocity.set(30 * Math.cos(angle), 0, 30 * Math.sin(angle));
      new StaticBodyCollisionManager(null)._applyContactResponse(truck, new Vector3(-1, 0, 0), DT, {}, { allowBounce: true, retain: 0.95 });
      expect(truck.state.velocity.x).toBeLessThan(-5);
      expect(truck.state.tipping).toBe(0);
    }
  });

  it("are told apart from flips in snapshots", () => {
    expect([64, 128, 16, 0].map(tippingFromFlags)).toEqual([1, -1, 0, 0]);
    expect([64, 128].map(flippingFromFlags)).toEqual([0, 0]);
  });
});
