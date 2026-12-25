import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { NullEngine, Scene, FreeCamera, Vector3, PointerEventTypes } from "@babylonjs/core";
import { EditorController } from "../src/editor/EditorController.js";
import { CheckpointManager } from "../src/managers/CheckpointManager.js";
import { DecorationLoader } from "../src/managers/DecorationLoader.js";
import { ObstacleLoader } from "../src/managers/ObstacleLoader.js";
import { Track } from "../src/world/track.js";

// Runs the real editor on a track with one of each feature type, and clicks each
// one's gizmo. A type left out of EditorController.featureEditors, or given the
// wrong columns there, fails here. Decals are not covered: their meshes come from
// the DecalManager, which needs a real ground to project onto.
const pts = [{ x: -20, z: 40 }, { x: 0, z: 45 }, { x: 20, z: 40 }];
const line = () => pts.map((p) => ({ ...p, radius: 5 }));
const grid = { centerX: 0, centerZ: 0, width: 20, depth: 20, cols: 2, rows: 2, heights: [1, 1, 1, 1] };

// [panel type, a gizmo's mesh name, the feature, what else it can do]
const CASES = [
  ["checkpoint", "checkpointHandle", { type: "checkpoint", centerX: 5, centerZ: 5, heading: 0, width: 20, checkpointNumber: 1 }, "rotate duplicate"],
  ["hill", "hillSphere", { type: "hill", centerX: 10, centerZ: 0, radiusX: 5, radiusZ: 5, height: 2 }, "rotate duplicate"],
  ["squareHill", "squareHillSphere", { type: "squareHill", centerX: 20, centerZ: 0, width: 8, depth: 8, height: 2 }, "rotate duplicate"],
  ["driveBox", "driveBoxSphere", { type: "driveBox", centerX: 30, centerZ: 0, width: 8, depth: 8, height: 2 }, "rotate duplicate"],
  ["terrainShape", "edGizmoHandle_terrain", { type: "terrain", shape: "circle", centerX: 40, centerZ: 0, width: 8, depth: 8, terrainType: "mud" }, "rotate duplicate"],
  ["obstacle", "obstacleSphere", { type: "obstacle", obstacleType: "barrel", x: 50, z: 0 }, "rotate duplicate"],
  ["decoration", "edGizmoHandle_decoration", { type: "bannerString", x: -10, z: 0, heading: 0, width: 10 }, "rotate duplicate"],
  ["trackSign", "edGizmoHandle_sign", { type: "trackSign", x: -20, z: 0, name: "Sign", rotation: 0 }, "rotate duplicate"],
  ["startPosition", "edGizmoHandle_start", { type: "startPosition", x: -30, z: 0, heading: 0 }, "rotate"],
  ["trackLight", "trackLightPole_", { type: "trackLight", x: -40, z: 0 }, "rotate duplicate"],
  ["actionZone", "azHandle", { type: "actionZone", zoneType: "slowZone", shape: "circle", x: -50, z: 0, radius: 5 }, "rotate duplicate"],
  ["aiPath", "aiWpt_main_", { type: "aiPath", points: pts }, ""],
  ["terrainPath", "tpWpt_", { type: "terrainPath", points: pts, width: 8, terrainType: "mud" }, ""],
  ["meshGrid", "mgPt_", { type: "meshGrid", ...grid }, ""],
  ["bridgeMesh", "bmCenter_", { type: "bridgeMesh", ...grid }, ""],
  ["polyWall", "pwPt_", { type: "polyWall", points: line() }, ""],
  ["polyHill", "phPt_", { type: "polyHill", points: line(), height: 2, width: 8 }, ""],
  ["polyCurb", "pcPt_", { type: "polyCurb", points: line() }, ""],
  ["tunnel", "tnPt_", { type: "tunnel", points: line() }, ""],
];

const target = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };

beforeAll(async () => {
  for (const method of ["log", "debug", "warn", "error"]) vi.spyOn(console, method).mockImplementation(() => {});
  const obstacleLoader = new ObstacleLoader();
  const decorationLoader = new DecorationLoader();
  await Promise.all([obstacleLoader.loadAllObstacles(), decorationLoader.loadAllDecorations()]);
  const ctx = new Proxy({}, {
    get: (_t, key) => (key === "measureText" ? () => ({ width: 1 }) : () => ({ addColorStop() {} })),
    set: () => true,
  });
  vi.stubGlobal("window", { ...target, obstacleLoader, decorationLoader });
  vi.stubGlobal("document", { ...target, createElement: () => ({ getContext: () => ctx, style: {} }) });
  vi.stubGlobal("Image", class {});
  vi.useFakeTimers();
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function openEditor() {
  setActivePinia(createPinia());
  const scene = new Scene(new NullEngine());
  const track = Track.fromJSON(JSON.stringify({ name: "T", id: "t", width: 160, depth: 160, features: CASES.map((c) => c[2]) }));
  const checkpoints = new CheckpointManager(scene, track);
  checkpoints.createCheckpoints();
  const editor = new EditorController(new FreeCamera("cam", new Vector3(0, 50, -30), scene), scene);
  editor._refreshPerimeter = () => {}; // border walls need physics
  const togglePause = vi.fn();
  editor.activate(track, checkpoints, { togglePause });

  const click = (prefix) => {
    const mesh = scene.meshes.find((m) => m.name.startsWith(prefix));
    expect(mesh, `gizmo ${prefix}`).toBeTruthy();
    scene.pick = (_x, _y, only) => (!only || only(mesh)
      ? { hit: true, pickedMesh: mesh, pickedPoint: mesh.position.clone() }
      : { hit: false, pickedMesh: null, pickedPoint: null });
    editor.handlePointerDown({ type: PointerEventTypes.POINTERDOWN, event: { button: 0 } });
  };
  const press = (key, mods = {}) => editor.handleKeyDown({
    key, target: {}, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...mods,
  });
  const saved = () => JSON.stringify(track.features);
  return { editor, track, click, press, saved, togglePause };
}

describe("editor feature table", () => {
  it.each(CASES)("%s: select, move, delete, undo, Esc", (type, gizmo, { type: featureType }, can) => {
    const { editor, track, click, press, saved, togglePause } = openEditor();
    const isIt = (f) => f.type === featureType;

    click(gizmo);
    expect(editor._editorStore.selectedType).toBe(type);
    expect(editor.getSelectedFeature()).toBe(track.features.find(isIt));
    expect(editor._isSelectedGizmoTarget(editor.scene.pick().pickedMesh)).toBe(true);

    const move = editor._getActiveSelectionInteraction();
    expect(!!move.rotateLeft).toBe(can.includes("rotate"));
    const start = saved();
    editor._moveSelectedByPointerDelta(3, 2);
    expect(saved()).not.toBe(start);
    vi.advanceTimersByTime(1000);

    const count = track.features.length;
    press("d", { ctrlKey: true });
    expect(track.features.length).toBe(count + (can.includes("duplicate") ? 1 : 0));

    const beforeDelete = saved();
    press("Delete");
    expect(saved()).not.toBe(beforeDelete);
    vi.advanceTimersByTime(1000);
    press("z", { ctrlKey: true });
    expect(saved()).toBe(beforeDelete);

    // Undo redrew the gizmos: the feature can be picked again, and Esc lets go.
    click(gizmo);
    expect(editor._editorStore.selectedType).toBe(type);
    press("Escape");
    expect(editor._getActiveSelectionInteraction()).toBeNull();
    expect(togglePause).not.toHaveBeenCalled();
    press("Escape");
    expect(togglePause).toHaveBeenCalledOnce();
  });

  it("keeps one feature selected when clicking from one to the next", () => {
    const { editor, click } = openEditor();
    for (const [type, gizmo] of CASES) {
      click(gizmo);
      expect(editor._editorStore.selectedType).toBe(type);
      const held = editor.featureEditors.filter(({ editor: e }) => e.selected || e.selectedPoint);
      expect(held.map((row) => row.type)).toEqual([type]);
    }
  });
});
