import { describe, it, expect } from "vitest";
import { AIJumpMemory } from "../src/ai/controllers/AIJumpMemory.js";

const DT = 1 / 60;
const TAKEOFF = { x: 0, z: 0, heading: 0 };

/** A rival whose truck can be flown over the same jump again and again. */
function rival() {
  const truck = { state: { velocity: { x: 0, z: 0 } }, simFrame: { penetration: 0 } };
  let replans = 0;
  const memory = new AIJumpMemory({ truck, planSpeeds: () => replans++ });
  let z = 0;
  const step = (speed, gap = 0) => {
    truck.state.velocity.z = speed;
    truck.simFrame.penetration = -gap;
    memory.update({ x: 0, z: (z += speed * DT) }, DT);
  };
  /** Take off at z = 0, and optionally lose `loss` m/s some time after landing. */
  const jump = ({ speed = 24, air = 0.6, touchdownLoss = 0, loss = 0, after = 0.4 } = {}) => {
    memory._last = null;
    z = -speed * DT;
    step(speed);
    for (let t = 0; t < air; t += DT) step(speed, 1);
    step(speed);
    step(speed - touchdownLoss);
    for (let t = 0; t < after; t += DT) step(speed - touchdownLoss);
    for (let t = 0; t < 2; t += DT) step(speed - touchdownLoss - loss);
  };
  return { memory, jump, step, limit: () => memory.limitAt(TAKEOFF), replans: () => replans };
}

describe("AI jump memory", () => {
  it("keeps taking a clean jump flat out, however hard the landing", () => {
    const r = rival();
    r.jump();
    r.jump({ touchdownLoss: 6 });
    expect(r.limit()).toBe(Infinity);
    expect(r.replans()).toBe(0);
  });

  it("slows for a jump that ended in a crash, and only for that one", () => {
    const r = rival();
    r.jump({ speed: 24, loss: 12 });
    expect(r.limit()).toBeCloseTo(18, 5);
    expect(r.replans()).toBe(1);
    expect(r.memory.limitAt({ x: 0, z: 30, heading: 0 })).toBe(Infinity);
    expect(r.memory.limitAt({ x: 0, z: 0, heading: Math.PI })).toBe(Infinity);
  });

  it("doesn't blame the jump for a later crash, or for one without a jump", () => {
    const r = rival();
    r.jump({ loss: 12, after: 1.5 });
    r.jump({ loss: 12, air: 0.1 });
    expect(r.limit()).toBe(Infinity);
  });

  it("goes flat out again, for good, if slowing down doesn't cure it", () => {
    const r = rival();
    r.jump({ speed: 24, loss: 12 });
    r.jump({ speed: 18, loss: 12 });
    expect(r.limit()).toBeCloseTo(13.5, 5);
    r.jump({ speed: 13.5, loss: 12 });
    expect(r.limit()).toBe(Infinity);
    r.jump({ speed: 24, loss: 12 });
    expect(r.limit()).toBe(Infinity);
  });

  it("forgets everything when the race restarts", () => {
    const r = rival();
    r.jump({ loss: 12 });
    r.memory.reset();
    expect(r.limit()).toBe(Infinity);
  });
});
