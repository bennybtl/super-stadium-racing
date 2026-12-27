import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Vector3 } from "@babylonjs/core";
import { DriveMode } from "../src/modes/DriveMode.js";
import { TrackPaint } from "../src/world/paint-grid.js";

const profiler = { measure: (_label, fn) => fn(), addDuration() {}, beginFrame() {}, endFrame() {} };

const zone = (zoneType, x, extra) => ({ type: "actionZone", zoneType, shape: "circle", x, z: 0, radius: 5, ...extra });

/** One truck driving the shared loop; `frame()` renders 1/60 s. */
function startDrive({ features = [], paint, ...opts } = {}) {
  const frames = [];
  const truck = {
    mesh: { position: new Vector3(0, 0, 0), rotation: new Vector3(0, 0, 0) },
    state: { heading: 0, velocity: new Vector3(0, 0, 20), maxSpeed: 20 },
    update: vi.fn(),
  };
  const manager = () => ({ update: vi.fn() });
  const built = {
    scene: { onAfterRenderObservable: { add() {} }, onBeforeRenderObservable: { add: (fn) => frames.push(fn) } },
    currentTrack: { features, paint, width: 160, depth: 160 },
    terrainManager: {},
    cameraController: manager(), obstacleManager: manager(), decorationManager: manager(), pickupManager: manager(),
  };
  const mode = new DriveMode({ engine: { getDeltaTime: () => 1000 / 60 } });
  mode.frameProfiler = profiler;
  mode.debugManager = manager();
  const respawn = vi.fn();
  mode.installSoloDriveLoop({
    built, trucks: [{ truck }], respawn,
    inputManager: { getMovementInput: () => ({ forward: true }) },
    staticBodyCollisionManager: manager(),
    ...opts,
  });
  return { truck, built, respawn, frame: () => frames.forEach((fn) => fn()) };
}

describe("solo drive loop", () => {
  beforeEach(() => vi.stubGlobal("document", { hidden: false, addEventListener() {} }));
  afterEach(() => vi.unstubAllGlobals());

  it("slows the truck in a slow zone", () => {
    const { truck, frame } = startDrive({ features: [zone("slowZone", 0, { slowStrength: 5 })] });
    frame();
    expect(truck.state.velocity.length()).toBeCloseTo(10);
  });

  it("boosts the truck on a boost pad", () => {
    const { truck, frame } = startDrive({ features: [zone("speedBoost", 0, { boostStrength: 2 })] });
    frame();
    expect(truck.state.speedBoostActive).toBe(true);
    expect(truck.state.speedBoostSpeedMult).toBe(2);
  });

  it("treats painted zones like placed ones", () => {
    const paint = new TrackPaint();
    const dab = (layer, value) => paint[layer].stroke({ x: 0, z: 0 }, { x: 0, z: 0 }, { value, radius: 5 });
    dab("slowZone", { slowStrength: 5 });
    dab("speedBoost", { boostStrength: 2, boostDuration: 1 });
    dab("outOfBounds", {});
    const { truck, respawn, frame } = startDrive({ paint: TrackPaint.fromJSON(JSON.parse(JSON.stringify(paint))) });
    frame();
    expect(truck.state.velocity.length()).toBeCloseTo(10);
    expect(truck.state.speedBoostSpeedMult).toBe(2);
    for (let i = 0; i < 5.5 * 60; i++) frame();
    expect(respawn).toHaveBeenCalled();
  });

  it("respawns the truck after 5 s out of bounds, counting down on the HUD", () => {
    const uiManager = { showOutOfBoundsCountdown: vi.fn(), hideOutOfBoundsCountdown: vi.fn() };
    const { respawn, frame } = startDrive({ features: [zone("outOfBounds", 0)], uiManager });
    for (let i = 0; i < 4.5 * 60; i++) frame();
    expect(respawn).not.toHaveBeenCalled();
    expect(uiManager.showOutOfBoundsCountdown).toHaveBeenCalled();
    for (let i = 0; i < 60; i++) frame();
    expect(respawn).toHaveBeenCalled();
  });

  it("holds the truck while a menu is up", () => {
    let paused = true;
    const onStep = vi.fn();
    const { truck, frame } = startDrive({ isMenuUp: () => paused, onStep });
    frame();
    expect(truck.update).not.toHaveBeenCalled();
    paused = false;
    frame();
    expect(truck.update).toHaveBeenCalledTimes(1);
    expect(onStep).toHaveBeenCalledTimes(1);
  });
});
