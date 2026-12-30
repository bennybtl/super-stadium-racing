import { describe, it, expect } from "vitest";
import { NullEngine, Scene, StandardMaterial } from "@babylonjs/core";
import { buildOutskirts } from "../src/objects/Outskirts.js";
import { Track } from "../src/world/track.js";

describe("the plain outside a walled track", () => {
  const build = (material) => {
    const scene = new Scene(new NullEngine());
    const surfaces = [];
    buildOutskirts(scene, new Track("Test"), { register: (mesh) => surfaces.push(mesh) }, material ? new StandardMaterial("m", scene) : null);
    return { scene, surfaces };
  };

  it("is left out of a headless race", () => {
    expect(build(false).scene.meshes).toHaveLength(0);
  });

  it("is scenery: nothing to drive on or hit", () => {
    const { scene, surfaces } = build(true);
    expect(scene.meshes).toHaveLength(5);
    expect(surfaces).toHaveLength(0);
    expect(scene.meshes.some((mesh) => mesh.physicsBody || mesh.isPickable)).toBe(false);
  });

  it("has a bank that faces up and out", () => {
    const bank = build(true).scene.getMeshByName("outskirtsBank");
    const p = bank.getVerticesData("position"), n = bank.getVerticesData("normal");
    for (let i = 0; i < n.length; i += 3) {
      expect(n[i + 1]).toBeGreaterThan(0);
      expect(n[i] * p[i] + n[i + 2] * p[i + 2]).toBeGreaterThan(0);
    }
  });
});
