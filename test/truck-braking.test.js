import { describe, it, expect } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { Controls } from "../src/truck/Controls.js";
import { TERRAIN_TYPES } from "../src/world/terrain.js";

const speedAfterBraking = (terrain) => {
  const state = { velocity: new Vector3(0, 0, 20), braking: 1.5 };
  const controls = new Controls(state);
  controls.handleBackwardInput(new Vector3(0, 0, 1), 1 / 60, 1, terrain.gripMultiplier);
  return state.velocity.z;
};

describe("braking", () => {
  it("bites harder on grippier ground", () => {
    const asphalt = speedAfterBraking(TERRAIN_TYPES.ASPHALT);
    const dirt = speedAfterBraking(TERRAIN_TYPES.PACKED_DIRT);
    const rock = speedAfterBraking(TERRAIN_TYPES.ROCKY);
    expect(asphalt).toBeLessThan(dirt);
    expect(dirt).toBeLessThan(rock);
  });
});
