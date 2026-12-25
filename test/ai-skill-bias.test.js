import { describe, it, expect } from "vitest";
import { Truck } from "../src/truck/truck.js";
import { AIDriver, AI_SKILL_PRESETS } from "../src/ai/AIDriver.js";

/** Sideways grip of a truck with `lateralBias` and `upgrades`, driven at `skill`. */
function sidewaysGrip(skill, lateralBias, upgrades = {}) {
  const truck = Object.assign(Object.create(Truck.prototype), {
    driver: null, vehicleDef: { handling: { lateralBias } }, upgrades,
  });
  truck.state = truck.createState();
  const driver = Object.create(AIDriver.prototype);
  driver.statMultipliers = AI_SKILL_PRESETS[skill].stats;
  driver.setTruck(truck);
  return truck.state.lateralRetention;
}

describe("AI skill and sideways grip", () => {
  for (const bias of [0.15, 0.05, -0.1]) {
    it(`better drivers hold more (vehicle bias ${bias})`, () => {
      expect(sidewaysGrip("good", bias)).toBeGreaterThan(sidewaysGrip("ok", bias));
      expect(sidewaysGrip("ok", bias)).toBeGreaterThan(sidewaysGrip("bad", bias));
    });

    it(`upgrades add grip at every skill (vehicle bias ${bias})`, () => {
      for (const skill of ["good", "ok", "bad"]) {
        const upgraded = sidewaysGrip(skill, bias, { tires: 5, suspension: 5 });
        expect(upgraded).toBeGreaterThan(sidewaysGrip(skill, bias));
      }
    });
  }
});
