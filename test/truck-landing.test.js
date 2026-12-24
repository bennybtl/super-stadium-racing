import { describe, it, expect } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { TerrainPhysics } from "../src/truck/TerrainPhysics.js";

const DT = 1 / 60;
const FORWARD = new Vector3(0, 0, 1);

/** Fly for `airTime`, touch down leaning `roll` rad on flat ground, then drive 1.5 s. */
function land(roll, airTime = 0.6) {
  const state = {
    heading: 0, velocity: new Vector3(0, 0, 20), surfaceNormal: new Vector3(0, 1, 0),
    flightPitch: 0, terrainRoll: roll, pitchRate: 0, rollRate: 0, airTime: 0, crooked: 0, flipping: 0,
  };
  const physics = new TerrainPhysics(state, 0.4, null);
  physics._lastFloorNormal.set(0, 1, 0);
  for (let t = 0; t < airTime; t += DT) physics._updateTilt(DT, FORWARD, 20, -2);
  physics._updateTilt(DT, FORWARD, 20, 0.1);
  const { crooked, flipping } = state;
  let farthest = 0;
  for (let t = 0; t < 1.5; t += DT) {
    physics._updateTilt(DT, FORWARD, 20, 0.1);
    farthest = Math.max(farthest, Math.abs(state.terrainRoll));
  }
  return { crooked, flipping, farthest, speed: state.velocity.length(), roll: state.terrainRoll, after: state };
}

describe("crooked landings", () => {
  it("cost nothing within the slack", () => {
    const clean = land(0.3);
    expect(clean.crooked).toBe(0);
    expect(clean.speed).toBeCloseTo(20, 9);
  });

  it("cost more the worse the angle, and wear off", () => {
    const mild = land(0.6);
    const bad = land(0.85);
    expect(mild.speed).toBeLessThan(20);
    expect(bad.speed).toBeLessThan(mild.speed);
    expect(bad.after.crooked).toBeLessThan(bad.crooked * 0.2);
    expect(Math.abs(bad.roll)).toBeLessThan(0.1);
  });

  it("ignore short hops", () => {
    expect(land(1.0, 0.1).crooked).toBe(0);
  });
  it("tip the truck over past the flip angle, all the way round to its wheels", () => {
    for (const side of [1, -1]) {
      const flip = land(side * 1.1);
      expect(flip.flipping).toBe(side);
      expect(flip.farthest).toBeGreaterThan(3);
      expect(flip.after.flipping).toBe(0);
      expect(Math.abs(flip.roll)).toBeLessThan(0.1);
    }
  });
});
