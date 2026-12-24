import { describe, it, expect } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { TerrainPhysics } from "../src/truck/TerrainPhysics.js";

const DT = 1 / 60;
const FORWARD = new Vector3(0, 0, 1);

function makePhysics() {
  const state = {
    heading: 0, velocity: new Vector3(0, 0, 20), surfaceNormal: new Vector3(0, 1, 0),
    flightPitch: 0, terrainRoll: 0, pitchRate: 0, rollRate: 0, airTime: 0, crooked: 0, flipping: 0,
  };
  return { state, physics: new TerrainPhysics(state, 0.4, null) };
}

/** Step the tilt with the ground `gap` metres below and leaning `slope` rad to the side. */
const step = (physics, seconds, gap, slope = 0) => {
  physics._lastFloorNormal.set(-Math.sin(slope), Math.cos(slope), 0);
  for (let t = 0; t < seconds; t += DT) physics._updateTilt(DT, FORWARD, 20, -gap);
};

describe("rotation in the air", () => {
  it("keeps rolling after leaving uneven ground, and slows down", () => {
    const { state, physics } = makePhysics();
    step(physics, 0.1, 0, 0.5);
    const takeoff = { roll: state.terrainRoll, rate: state.rollRate };
    expect(Math.abs(takeoff.rate)).toBeGreaterThan(0.2);
    step(physics, 0.5, 2);
    expect(Math.abs(state.terrainRoll)).toBeGreaterThan(Math.abs(takeoff.roll) + 0.1);
    expect(Math.abs(state.rollRate)).toBeLessThan(Math.abs(takeoff.rate));
  });

  it("flies level off level ground", () => {
    const { state, physics } = makePhysics();
    step(physics, 0.5, 0);
    step(physics, 1, 2);
    expect(state.terrainRoll).toBeCloseTo(0, 9);
    expect(state.flightPitch).toBeCloseTo(0, 9);
  });

  it("follows the ground while floating just above a descent", () => {
    const { state, physics } = makePhysics();
    step(physics, 1, 0.3, 0.3);
    expect(Math.abs(state.terrainRoll)).toBeCloseTo(0.3, 2);
  });
});
