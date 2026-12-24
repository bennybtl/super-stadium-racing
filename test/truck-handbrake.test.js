import { describe, it, expect } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { Controls } from "../src/truck/Controls.js";
import { DriftPhysics } from "../src/truck/DriftPhysics.js";
import { resolveHandling } from "../src/truck/DriftTuning.js";

const DT = 1 / 60;
const DIRT_GRIP = 2;

/** Steer right on flat dirt for `seconds`, starting at `speed` m/s along the heading. */
function turn({ handbrake, back = false, speed = 25, seconds = 0.6 }) {
  const state = {
    heading: 0, velocity: new Vector3(0, 0, speed), surfaceNormal: new Vector3(0, 1, 0),
    maxSpeed: 32, acceleration: 23, turnSpeed: 4, grip: 0.24, braking: 1.1, weightTransfer: 1.2,
    rampSpeed: 0.3, topSpeedAuthority: 0.7, steerRampScale: 1, plantedness: 1, rubberBandSpeedMult: 1,
    ...resolveHandling(),
  };
  const controls = new Controls(state);
  const drift = new DriftPhysics(state);
  const forward = new Vector3();
  const input = { right: true, handbrake, back };
  for (let t = 0; t < seconds; t += DT) {
    forward.set(Math.sin(state.heading), 0, Math.cos(state.heading));
    const f = controls.calculateSpeedFactors(state.velocity.length(), DIRT_GRIP, 1, input, DT);
    controls.updateSteering(input, f.effectiveTurnSpeed, 1, DT);
    controls.updateAcceleration(input, forward, 1, DT, DIRT_GRIP);
    drift.applyGripAndDrift(forward, f.effectiveGrip, f.rearTractionFactor, DT);
  }
  return state;
}

describe("handbrake", () => {
  it("swings the truck further round and into a bigger slide, and costs speed", () => {
    const plain = turn({ handbrake: false });
    const pulled = turn({ handbrake: true });
    expect(pulled.heading).toBeGreaterThan(plain.heading * 1.2);
    expect(pulled.slipAngle).toBeGreaterThan(plain.slipAngle * 1.5);
    expect(pulled.velocity.length()).toBeLessThan(plain.velocity.length());
  });

  it("does nothing at a crawl or when rolling backward", () => {
    expect(turn({ handbrake: true, speed: 2 }).handbrake).toBe(0);
    expect(turn({ handbrake: true, speed: -15 }).handbrake).toBe(0);
  });

  it("stops the truck when held with the brake, never throwing it into reverse mid-spin", () => {
    let previous = 28;
    for (let seconds = 0.1; seconds < 2; seconds += 0.1) {
      const speed = turn({ handbrake: true, back: true, speed: 28, seconds }).velocity.length();
      expect(speed).toBeLessThanOrEqual(previous + 0.01);
      previous = speed;
    }
  });
});
