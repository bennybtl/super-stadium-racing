import { describe, it, expect } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { TerrainPhysics } from "../src/truck/TerrainPhysics.js";
import { TERRAIN_TYPES } from "../src/world/terrain.js";

const DT = 1 / 60;

describe("roughness bumps", () => {
  it("doesn't save up kicks on smooth ground and fire them together on rough", () => {
    for (let warmup = 0; warmup < 200; warmup++) {
      const state = { velocity: new Vector3(0, 0, 20), heading: 0 };
      const physics = new TerrainPhysics(state, 0.4, null, {});
      physics.random = () => 0.5;
      const step = (type) => {
        const before = state.velocity.y;
        physics.applyRoughnessBumps(type.roughness, 20, 1, DT);
        return state.velocity.y > before;
      };
      for (let i = 0; i < warmup; i++) step(TERRAIN_TYPES.PACKED_DIRT);
      // Rocky ground kicks every 20 steps; one more may land on the way in.
      let kicks = 0;
      for (let i = 0; i < 15; i++) kicks += step(TERRAIN_TYPES.ROCKY);
      expect(kicks).toBeLessThanOrEqual(2);
    }
  });
});
