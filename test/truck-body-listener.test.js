import { describe, it, expect, vi, afterEach } from "vitest";
import { MeshBuilder, NullEngine, Scene } from "@babylonjs/core";
import { TruckBody } from "../src/truck/TruckBody.js";

afterEach(() => vi.unstubAllGlobals());

describe("TruckBody", () => {
  it("lets go of its settings listener when the scene is disposed", () => {
    const listeners = new Set();
    vi.stubGlobal("window", {
      addEventListener: (_type, fn) => listeners.add(fn),
      removeEventListener: (_type, fn) => listeners.delete(fn),
    });
    // Only the listener is under test: skip loading models and drawing textures.
    for (const m of Object.getOwnPropertyNames(TruckBody.prototype)) {
      if (/^_(load|build|create)/.test(m)) vi.spyOn(TruckBody.prototype, m).mockImplementation(() => {});
    }
    const scene = new Scene(new NullEngine());
    new TruckBody(MeshBuilder.CreateBox("truck", {}, scene), scene, null, {}, null, { aiTruck: true });
    expect(listeners.size).toBe(1);
    scene.dispose();
    expect(listeners.size).toBe(0);
  });
});
