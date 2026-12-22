import { describe, it, expect } from "vitest";
import { TruckCollisionManager } from "../src/managers/TruckCollisionManager.js";

const truck = (z, vz, mass) => ({ truck: {
  mesh: { position: { x: 0, y: 0, z } },
  state: { heading: 0, velocity: { x: 0, y: 0, z: vz } },
  width: 2, depth: 4, halfHeight: 0.4, mass,
} });

const hit = (massA, massB, phase = "update") => {
  const a = truck(0, 10, massA), b = truck(3.8, -10, massB);
  new TruckCollisionManager()[phase]([a, b], 1 / 60);
  return { a: a.truck, b: b.truck,
    dA: a.truck.state.velocity.z - 10, dB: b.truck.state.velocity.z + 10 };
};

describe("truck collision mass", () => {
  it("splits evenly between equal masses, and when mass is missing", () => {
    for (const m of [1, undefined]) {
      const { dA, dB } = hit(m, m);
      expect(dA).toBeCloseTo(-13.5); // 0.5 × (1 + 0.35 restitution) × 20 m/s closing
      expect(dB).toBeCloseTo(13.5);
    }
  });

  it.each(["update", "preUpdate"])("moves the lighter truck more and conserves momentum (%s)", (phase) => {
    const { dA, dB } = hit(1.25, 0.8, phase);
    expect(Math.abs(dB / dA)).toBeCloseTo(1.25 / 0.8);
    expect(1.25 * dA + 0.8 * dB).toBeCloseTo(0);
  });

  it("pushes the lighter truck further out of the overlap", () => {
    const { a, b } = hit(1.25, 0.8);
    expect(b.mesh.position.z - 3.8).toBeGreaterThan(-a.mesh.position.z);
  });
});
