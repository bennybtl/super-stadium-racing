import { describe, it, expect } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { TerrainPhysics } from "../src/truck/TerrainPhysics.js";

const DAMPING = 7;
const DT = 1 / 60;

/** Fraction of vertical speed one damper step removes, relative to full damping. */
const dampingShare = (slopeDeg, velocity) => {
  const a = (slopeDeg * Math.PI) / 180;
  const state = { heading: 0, velocity: velocity.clone(), springStrength: 0, damping: DAMPING, climbDamping: DAMPING };
  const physics = new TerrainPhysics(state, 0.4, null);
  physics._lastFloorNormal.set(0, Math.cos(a), -Math.sin(a)); // rises toward +z
  physics._applySpring({ position: new Vector3() }, DT, null, 0.1, 0);
  return (velocity.y - state.velocity.y) / (velocity.y * DAMPING * DT);
};

const along = (deg, speed) => {
  const a = (deg * Math.PI) / 180;
  return new Vector3(0, speed * Math.sin(a), speed * Math.cos(a));
};

describe("suspension damping on hills", () => {
  it("drags less on a truck climbing along the slope", () => {
    expect(dampingShare(20, along(20, 15))).toBeLessThan(0.9);
  });

  it("still fully damps bounces and descents", () => {
    expect(dampingShare(0, new Vector3(0, 3, 15))).toBeCloseTo(1, 9);
    expect(dampingShare(20, along(-20, -15).scale(-1))).toBeCloseTo(1, 9);
  });
});
