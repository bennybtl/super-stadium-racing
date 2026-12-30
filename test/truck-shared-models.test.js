import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Color3, MeshBuilder, NullEngine, Scene, SceneLoader } from "@babylonjs/core";
import { TruckBody } from "../src/truck/TruckBody.js";

const def = { modelUrl: "/vehicles/baja.obj", colorableMeshes: ["paint"], meshDefaultColors: { trim: "#00ff00" } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function buildTrucks(scene, count, vehicle = def) {
  return Array.from({ length: count }, (_, i) =>
    new TruckBody(MeshBuilder.CreateBox("truck", {}, scene), scene, null, { body: new Color3(i / 10, 0, 0) }, vehicle));
}

describe("truck models", () => {
  let scene, load;

  beforeEach(() => {
    vi.spyOn(TruckBody.prototype, "_createContactShadow").mockImplementation(() => {}); // needs a canvas
    scene = new Scene(new NullEngine());
    load = vi.spyOn(SceneLoader, "ImportMeshAsync").mockImplementation(async (_names, _root, file, into) => ({
      meshes: (file === "baja.obj" ? ["paint", "trim"] : ["tyre", "rim"]).map((name) => MeshBuilder.CreateBox(name, {}, into)),
    }));
  });
  afterEach(() => vi.restoreAllMocks());

  it("loads each model once for the whole field", async () => {
    const trucks = buildTrucks(scene, 10);
    await settle();
    expect(load.mock.calls.map((c) => c[2]).sort()).toEqual(["baja.obj", expect.stringContaining("truck-tire")]);

    for (const [i, truck] of trucks.entries()) {
      expect(truck._parts).toHaveLength(2 + 4 * 2);
      expect(truck._parts.every((m) => m.isEnabled() && m.isVisible)).toBe(true);
      expect(truck._wheels.every((w) => w.mesh)).toBe(true);
      const part = (name) => truck._parts.find((m) => m.name === name);
      expect(part("paint").material.diffuseColor.r).toBeCloseTo(i / 10); // its own colour
      expect(part("trim").material.diffuseColor.g).toBe(1);
      expect(part("paint").geometry).toBe(trucks[0]._parts.find((m) => m.name === "paint").geometry);
    }
    // The hidden originals never draw.
    const shown = scene.meshes.filter((m) => ["paint", "trim", "tyre", "rim"].includes(m.name) && m.isEnabled());
    expect(shown).toHaveLength(100);
  });

  it("uses a vehicle's own tire when it names one", async () => {
    const [truck] = buildTrucks(scene, 1, { ...def, wheels: { modelUrl: "/vehicles/own-tire.obj" } });
    await settle();
    expect(load.mock.calls.map((c) => c[2]).sort()).toEqual(["baja.obj", "own-tire.obj"]);
    expect(truck._wheels.every((w) => w.mesh)).toBe(true);
  });

  it("darkens only itself in a tunnel, not the shared palette colour", async () => {
    const paint = new Color3(0.8, 0.8, 0.8); // as basicColors.white: props use the same object
    const truck = new TruckBody(MeshBuilder.CreateBox("truck", {}, scene), scene, null, { body: paint }, def);
    await settle();
    truck.setTunnelDepth(50);
    expect(truck._parts.find((m) => m.name === "paint").material.diffuseColor.r).toBeLessThan(0.8);
    expect(paint.r).toBe(0.8);
  });

  it("keeps the other trucks whole when one is removed", async () => {
    const [first, second] = buildTrucks(scene, 2);
    await settle();
    first.dispose();
    expect(second._parts.every((m) => !m.isDisposed() && m.getTotalVertices() > 0)).toBe(true);
    const [late] = buildTrucks(scene, 1);
    await settle();
    expect(late._parts.every((m) => m.getTotalVertices() > 0)).toBe(true);
  });

  it("falls back to boxes on a failed load and tries again for the next truck", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const working = load.getMockImplementation();
    load.mockRejectedValue(new Error("offline"));
    const [broken] = buildTrucks(scene, 1);
    await settle();
    expect(broken._parts.map((m) => m.name)).toContain("chassis");
    load.mockImplementation(working);
    const [fine] = buildTrucks(scene, 1);
    await settle();
    expect(fine._parts.map((m) => m.name)).toContain("paint");
  });
});
