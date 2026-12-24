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
  const { crooked } = state;
  for (let t = 0; t < 1.5; t += DT) physics._updateTilt(DT, FORWARD, 20, 0.1);
  return { crooked, speed: state.velocity.length(), roll: state.terrainRoll, after: state };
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
});

/** Land leaning `roll` rad on flat ground while sliding `slide` m/s sideways (+ is right), until any flip ends. */
function tip(roll, slide) {
  const state = {
    heading: 0, velocity: new Vector3(slide, 0, 15), surfaceNormal: new Vector3(0, 1, 0),
    flightPitch: 0, terrainRoll: roll, pitchRate: 0, rollRate: 0, airTime: 1, crooked: 0, flipping: 0,
  };
  const physics = new TerrainPhysics(state, 0.4, null);
  physics._lastFloorNormal.set(0, 1, 0);
  const rates = [];
  let turned = 0;
  do {
    physics._updateTilt(DT, FORWARD, 15, 0.1);
    if (state.flipping) rates.push(state.rollRate);
    turned += state.rollRate * DT;
  } while (state.flipping && rates.length < 600);
  return { rates, turned, state };
}

describe("flips", () => {
  // Positive roll lifts the right side, so a truck leaning that way has its left side low.
  it("roll the way the truck slides, all the way round to its wheels", () => {
    const left = tip(1.1, -12);
    const right = tip(-1.1, 12);
    expect(left.turned).toBeGreaterThan(Math.PI);
    expect(right.turned).toBeCloseTo(-left.turned, 6);
    expect(left.rates.every((r) => r > 0)).toBe(true);
    expect(Math.abs(left.state.terrainRoll)).toBeLessThan(0.7);
  });

  it("roll slower when sliding slower, and slow down with the truck", () => {
    const fast = tip(1.1, -14).rates;
    const slow = tip(1.1, -7).rates;
    expect(slow[0]).toBeLessThan(fast[0]);
    expect(slow.at(-1)).toBeLessThan(slow[0]);
  });

  it("don't start when the slide is slow or away from the low side", () => {
    for (const slide of [0, -1, 12]) {
      const { rates, state } = tip(1.1, slide);
      expect(rates).toHaveLength(0);
      expect(state.crooked).toBeGreaterThan(0.9);
    }
  });

  it("always finish from past the truck's side, with the slide if there is one", () => {
    expect(tip(2, 0).rates[0]).toBeGreaterThan(0);
    expect(tip(2, 12).rates[0]).toBeLessThan(0);
    for (const slide of [0, 12, -12]) expect(tip(2, slide).state.flipping).toBe(0);
  });

  it("fall back if the slide stops before the truck is on its side", () => {
    const state = {
      heading: 0, velocity: new Vector3(-10, 0, 0), surfaceNormal: new Vector3(0, 1, 0),
      flightPitch: 0, terrainRoll: 1.1, pitchRate: 0, rollRate: 0, airTime: 1, crooked: 0, flipping: 0,
    };
    const physics = new TerrainPhysics(state, 0.4, null);
    physics._lastFloorNormal.set(0, 1, 0);
    physics._updateTilt(DT, FORWARD, 0, 0.1);
    expect(state.flipping).toBe(1);
    state.velocity.set(0, 0, 0);
    for (let t = 0; t < 1.5; t += DT) physics._updateTilt(DT, FORWARD, 0, 0.1);
    expect(state.flipping).toBe(0);
    expect(Math.abs(state.terrainRoll)).toBeLessThan(0.1);
  });
});
