import { Vector3, PointerEventTypes, Tools } from "@babylonjs/core";
import rebuild, { REBUILD_DEBOUNCE_MS } from './editor-rebuild.js';
import { buildFeatureOrderRows, flattenFeatureOrderRows, layeredOrderChanged } from './featureOrderRows.js';
import { EditorHistory } from './EditorHistory.js';
import { TerrainQuery } from "../managers/TerrainQuery.js";
import { MeshGridEditor } from "./MeshGridEditor.js";
import { PolyWallEditor } from "./PolyWallEditor.js";
import { PolyHillEditor } from "./PolyHillEditor.js";
import { HillEditor } from "./HillEditor.js";
import { CheckpointEditor } from "./CheckpointEditor.js";
import { SquareHillEditor } from "./SquareHillEditor.js";
import { DriveBoxEditor } from "./DriveBoxEditor.js";
import { TerrainShapeEditor } from "./TerrainShapeEditor.js";
import { ObstacleEditor } from "./ObstacleEditor.js";
import { DecorationsEditor } from "./DecorationsEditor.js";
import { TrackSignEditor } from "./TrackSignEditor.js";
import { StartPositionEditor } from "./StartPositionEditor.js";
import { TrackLightEditor } from "./TrackLightEditor.js";
import { ActionZoneEditor } from './ActionZoneEditor.js';
import { PolyCurbEditor } from './PolyCurbEditor.js';
import { TunnelEditor } from './TunnelEditor.js';
import { BridgeMeshEditor } from './BridgeMeshEditor.js';
import { AiPathEditor } from './AiPathEditor.js';
import { TerrainPathEditor } from './TerrainPathEditor.js';
import { DecalEditor } from './DecalEditor.js';
import { scatterDirtChunks } from '../objects/DirtChunks.js';
import { scatterGrassBlades } from '../objects/GrassBlades.js';
import { buildBorderWalls, resolveBorderWall } from '../objects/BorderWall.js';
import { buildOutskirts, OUTSKIRTS_MATERIAL_NAME } from '../objects/Outskirts.js';
import { applyNightMode } from '../modes/SceneBuilder.js';
import { useEditorStore } from '../vue/store.js';
import { TERRAIN_TYPES } from '../world/terrain.js';
import { DEFAULT_TERRAIN_WEAR_CONFIG } from '../world/terrain-utils.js';
import { loadControlsSettings, loadDisplaySettings } from '../settingsStorage.js';
import { storeTrackImage } from '../managers/TrackPackLoader.js';
import { getTrackJson, setTrackJson } from '../managers/TrackStore.js';

/**
 * EditorController - Handles track editing mode
 */
// Plain track settings that travel in undo snapshots as they are.
const SNAPSHOT_SETTINGS = [
  'packId', 'hidden', 'dirtChunks', 'grassBlades', 'oobDeadSpace', 'allowReverse', 'stadiumLighting',
];

export class EditorController {
  constructor(camera, scene) {
    this.camera = camera;
    this.scene = scene;
    this.isActive = false;
    // Shadow generator from the built scene; set via setShadows so sub-editors
    // (e.g. tents) can register their meshes as shadow casters in the editor.
    this._shadows = null;
    // Shared raycast-based terrain height service used by all sub-editors.
    this.terrainQuery = new TerrainQuery(scene);
    this._featureOrderRebuildTimer = null;

    // Camera movement state
    this.moveSpeed = 0.5;
    this.fastSpeed = 1.5;
    this.rotationSpeed = 0.05; // Radians per frame
    this.keyRepeatDelayMs = 220;
    this.keyRepeatIntervalMs = 80;
    this.keys = {
      forward: false,
      back: false,
      left: false,
      right: false,
      up: false,
      down: false,
      fast: false,
      rotateLeft: false,
      rotateRight: false
    };
    this._repeatingKeyState = {
      forward: { pressed: false, hasFired: false, nextRepeatAt: 0 },
      back: { pressed: false, hasFired: false, nextRepeatAt: 0 },
      left: { pressed: false, hasFired: false, nextRepeatAt: 0 },
      right: { pressed: false, hasFired: false, nextRepeatAt: 0 },
      up: { pressed: false, hasFired: false, nextRepeatAt: 0 },
      down: { pressed: false, hasFired: false, nextRepeatAt: 0 },
      rotateLeft: { pressed: false, hasFired: false, nextRepeatAt: 0 },
      rotateRight: { pressed: false, hasFired: false, nextRepeatAt: 0 }
    };
    
    // Selection state
    this.checkpointEditor = new CheckpointEditor(this);
    this.checkpointManager = null;
    this.menuManager = null;

    // Feature sub-editors. Each is also listed in subEditors below, which
    // drives the shared lifecycle (activate / deselect / dispose-or-deactivate)
    // — adding a new editor means constructing it here and appending it there.
    this.hillEditor = new HillEditor(this);
    this.squareHillEditor = new SquareHillEditor(this);
    this.driveBoxEditor = new DriveBoxEditor(this);              // drivable box/wedge
    this.terrainShapeEditor = new TerrainShapeEditor(this);      // terrain rect + circle
    this.obstacleEditor = new ObstacleEditor(this);              // tire stacks
    this.decorationsEditor = new DecorationsEditor(this);        // flags + banner strings
    this.trackSignEditor = new TrackSignEditor(this);
    this.startPositionEditor = new StartPositionEditor(this);  // starting-grid marker
    this.trackLightEditor = new TrackLightEditor(this);
    this.actionZoneEditor = new ActionZoneEditor(this);
    this.meshGridEditor = new MeshGridEditor(this);
    this.polyWallEditor = new PolyWallEditor(this);
    this.polyHillEditor = new PolyHillEditor(this);
    this.polyCurbEditor = new PolyCurbEditor(this);
    this.tunnelEditor = new TunnelEditor(this);
    this.bridgeMeshEditor = new BridgeMeshEditor(this);          // elevated mesh grid
    this.aiPathEditor = new AiPathEditor(this);
    this.terrainPathEditor = new TerrainPathEditor(this);        // terrain-painted paths
    this.decalEditor = new DecalEditor(this);

    // Uniform-lifecycle list (activation order). checkpointEditor stays
    // outside: its gizmos belong to CheckpointManager, so it has no activate.
    this.subEditors = [
      this.hillEditor,
      this.squareHillEditor,
      this.driveBoxEditor,
      this.terrainShapeEditor,
      this.obstacleEditor,
      this.decorationsEditor,
      this.trackSignEditor,
      this.startPositionEditor,
      this.trackLightEditor,
      this.actionZoneEditor,
      this.meshGridEditor,
      this.polyWallEditor,
      this.polyHillEditor,
      this.polyCurbEditor,
      this.tunnelEditor,
      this.bridgeMeshEditor,
      this.aiPathEditor,
      this.terrainPathEditor,
      this.decalEditor,
    ];

    this._rawDragPos = null;
    this._aiPathMouseDownSelectedWaypoint = null;
    this._aiPathMouseDownMoved = false;
    // Debounce for the post-terrain-rebuild gizmo height sweep (see
    // scheduleGizmoHeightRefresh) — a slider drag fires rebuilds every tick.
    this._gizmoHeightRefreshTimer = null;

    // Undo / redo — the stacks + debounce live in EditorHistory; this controller
    // still owns what a snapshot is (_serializeSnapshot) and how one is restored
    // (_applySnapshot, which rebuilds every gizmo).
    this._history = new EditorHistory({
      serialize: () => this._serializeSnapshot(),
      restore: (snap) => this._applySnapshot(snap),
    });

    // Bind event handlers
    this.boundKeyDown = this.handleKeyDown.bind(this);
    this.boundKeyUp = this.handleKeyUp.bind(this);
    this.boundPointerEvent = this.handlePointerEvent.bind(this);
    this._mouseDrag = null;
    this._dragHoldTimer = null;
    this._dragHoldTarget = null;
    this._dragHoldStart = null;
    this._dragHoldDelayMs = 180;
    // Begin a gizmo drag once the pointer moves this many px from the press
    // point, so a quick click-and-drag engages without waiting out the hold
    // delay. Squared to compare against squared pixel distance.
    this._dragStartThresholdSq = 16;

    // Mouse-drag camera pan (empty terrain) + wheel zoom.
    this._panState = null;        // { anchor:{x,z}, startX, startY, active }
    this._panPlaneY = 0;          // ground plane the grab point is projected onto
    // Middle-mouse orbit: hold + drag to rotate the camera about its focus.
    this._orbitState = null;      // { startX, startY, target, radius, azimuth, polar }
    this._orbitSensitivity = 0.006; // radians per pixel dragged
    // Default editor camera framing, reused by activate() and resetCamera().
    this._defaultCamPos = new Vector3(0, 50, -30);
    this._defaultCamTarget = new Vector3(0, 0, 0);
    this._wheelZoomStep = 0.12;   // fraction of view distance per wheel notch
    this._minCamHeight = 8;
    this._maxCamHeight = 400;
    // Wheel-zoom direction preference (Settings > Controls > Editor). Cached from
    // storage and kept fresh via the controls-settings-changed event.
    this._invertZoomScroll = false;
    this.boundControlsChanged = (e) => {
      this._invertZoomScroll = !!e.detail?.editorOptions?.invertZoomScroll;
    };

    // Track being edited
    this.currentTrack = null;
    this.gizmosVisible = true;

    // Vue editor store bridge
    this._editorStore = useEditorStore();
  }

  /**
   * Activate editor mode
   */
  activate(track, checkpointManager, menuManager) {
    this.isActive = true;
    this.currentTrack = track;
    this.checkpointManager = checkpointManager;
    this.menuManager = menuManager;
    
    // Position camera for top-down editing view
    this.camera.position.copyFrom(this._defaultCamPos);
    this.camera.setTarget(this._defaultCamTarget.clone());
    
    // Add event listeners
    window.addEventListener('keydown', this.boundKeyDown, true); // Use capture phase
    window.addEventListener('keyup', this.boundKeyUp);
    window.addEventListener('offroad:controls-settings-changed', this.boundControlsChanged);
    this._invertZoomScroll = !!loadControlsSettings().editorOptions?.invertZoomScroll;
    this.scene.onPointerObservable.add(this.boundPointerEvent);
    
    // Activate every sub-editor (creates materials + initial gizmo visuals)
    for (const editor of this.subEditors) {
      editor.activate(this.scene, track);
    }

    // Wire Vue editor panels
    this._editorStore.setBridge(this);
    this.setGizmosVisible(true);
    this._syncTrackSettingsPanel();
    this._syncAiPathPanel();
  }

  /**
   * Deactivate editor mode
   */
  deactivate() {
    this.isActive = false;
    this.currentTrack = null;
    this.checkpointEditor.deselect();
    
    // Remove event listeners
    window.removeEventListener('keydown', this.boundKeyDown, true);
    window.removeEventListener('keyup', this.boundKeyUp);
    window.removeEventListener('offroad:controls-settings-changed', this.boundControlsChanged);
    this.scene.onPointerObservable.removeCallback(this.boundPointerEvent);
    this._clearDragHoldTimer();
    this._mouseDrag = null;
    clearTimeout(this._gizmoHeightRefreshTimer);
    this._gizmoHeightRefreshTimer = null;
    this._history.reset();

    // Reset key states
    Object.keys(this.keys).forEach(key => this.keys[key] = false);
    Object.values(this._repeatingKeyState).forEach(state => {
      state.pressed = false;
      state.hasFired = false;
      state.nextRepeatAt = 0;
    });

    // Tear down every sub-editor. Some expose dispose() (destroys materials),
    // the rest deactivate() (releases scene refs); both fully release visuals.
    // References intentionally stay set — the controller itself is discarded
    // right after deactivation (EditorMode.teardown), so nulling them only
    // hid the uniform lifecycle behind optional-chaining noise.
    for (const editor of this.subEditors) {
      if (editor.dispose) editor.dispose();
      else editor.deactivate();
    }

    // Hide all editor panels via Vue store
    if (this._editorStore) {
      this._editorStore.addMenuOpen = false;
      this._editorStore.selectedType = null;
      this._editorStore.trackSettingsOpen = false;
      this._editorStore.setBridge(null);
    }
  }

  // ─── Undo / Redo ──────────────────────────────────────────────────────────

  /**
  * Save the current editable track state as an undo snapshot.
   * Call it BEFORE changing the track — undo restores exactly this state.
   * Pass debounce=true for continuous operations (slider drags, WASD movement)
   * so we don't flood the stack — calls less than 400ms apart share one snapshot.
   */
  saveSnapshot(debounce = false) {
    this._history.save(debounce);
  }

  _serializeSnapshot() {
    return JSON.stringify({
      name: this.currentTrack.name,
      id: this.currentTrack.id,
      width: this.currentTrack.width,
      depth: this.currentTrack.depth,
      defaultTerrainType: this.currentTrack.defaultTerrainType?.name ?? 'packed_dirt',
      borderTerrainType: this.currentTrack.borderTerrainType?.name ?? this.currentTrack.defaultTerrainType?.name ?? 'packed_dirt',
      borderWall: resolveBorderWall(this.currentTrack),
      features: this.currentTrack.features,
      wear: this.currentTrack.wear ?? null,
      ...Object.fromEntries(SNAPSHOT_SETTINGS.map((key) => [key, this.currentTrack[key]])),
    });
  }

  /** Put a snapshot's track settings back, refreshing only the visuals of the
   *  ones that changed. */
  _restoreSnapshotSettings(parsed) {
    const track = this.currentTrack;
    const changed = SNAPSHOT_SETTINGS.filter((key) => key in parsed && parsed[key] !== track[key]);
    for (const key of changed) track[key] = parsed[key];
    if (changed.includes('dirtChunks')) this._refreshDirtChunks();
    if (changed.includes('grassBlades')) this._refreshGrassBlades();
    if (changed.includes('stadiumLighting')) this._refreshStadiumLighting();
  }

  // ── Reorder Features panel ────────────────────────────────────────────────

  /** Rebuild the panel's display rows from the current track (called on open). */
  refreshFeatureOrderRows() {
    if (!this._editorStore || !this.currentTrack) return;
    this._editorStore.featureOrderRows = buildFeatureOrderRows(this.currentTrack.features);
    this._syncReorderSelection();
  }

  /**
   * The feature object behind whichever gizmo is currently selected (any
   * type), or null — every sub-editor's selection tracks back to a `.feature`
   * (or, for the terrain-path/mesh-grid/bridge-mesh point editors, an
   * `.activeFeature` that already IS the feature). Keyed off `selectedType`,
   * which every sub-editor's own select()/showProperties() already sets.
   */
  getSelectedFeature() {
    const type = this._editorStore?.selectedType;
    switch (type) {
      case 'terrainShape': return this.terrainShapeEditor.selected?.feature ?? null;
      case 'terrainPath':  return this.terrainPathEditor.activeFeature ?? null;
      case 'hill':          return this.hillEditor.selected?.feature ?? null;
      case 'squareHill':    return this.squareHillEditor.selected?.feature ?? null;
      case 'polyHill':      return this.polyHillEditor._active?.feature ?? null;
      case 'checkpoint':    return this.checkpointEditor.selected?.feature ?? null;
      case 'obstacle':      return this.obstacleEditor.selected?.feature ?? null;
      case 'decoration':    return this.decorationsEditor._selected?.feature ?? null;
      case 'driveBox':      return this.driveBoxEditor.selected?.feature ?? null;
      case 'trackSign':     return this.trackSignEditor._selected?.feature ?? null;
      case 'trackLight':    return this.trackLightEditor._selected?.feature ?? null;
      case 'startPosition': return this.startPositionEditor._selected?.feature ?? null;
      case 'actionZone':    return this.actionZoneEditor._selected?.feature ?? null;
      case 'polyWall':      return this.polyWallEditor._active?.feature ?? null;
      case 'polyCurb':      return this.polyCurbEditor._active?.feature ?? null;
      case 'tunnel':        return this.tunnelEditor._active?.feature ?? null;
      case 'meshGrid':      return this.meshGridEditor.activeFeature ?? null;
      case 'bridgeMesh':    return this.bridgeMeshEditor.activeFeature ?? null;
      case 'decal':
      case 'decalEdit':     return this.decalEditor.selected?.feature ?? null;
      default: return null;
    }
  }

  /** Keep the Reorder Features panel's highlighted row in sync with the live editor selection. */
  _syncReorderSelection() {
    if (!this._editorStore?.reorderFeaturesOpen) return;
    this._editorStore.selectedFeatureRef = this.getSelectedFeature();
  }

  /**
   * Apply a drag-reorder immediately (so the list and the 3D view stay in
   * sync) and debounce the terrain rebuild — but only when the drag actually
   * changed a layered (terrain/hill-overlap) feature's relative order; moving
   * checkpoints, decorations, obstacles, etc. around needs no rebuild at all.
   * Mirrors the continuous-slider convention: saveSnapshot(true) coalesces
   * the whole drag into one undo entry.
   */
  previewReorderFeatures(rows) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    const prevFeatures = this.currentTrack.features;
    const nextFeatures = flattenFeatureOrderRows(rows);
    this.currentTrack.features = nextFeatures;
    if (this._editorStore) this._editorStore.featureOrderRows = rows;
    if (layeredOrderChanged(prevFeatures, nextFeatures)) {
      this._scheduleFeatureOrderRebuild();
    }
  }

  _scheduleFeatureOrderRebuild() {
    clearTimeout(this._featureOrderRebuildTimer);
    this._featureOrderRebuildTimer = setTimeout(() => {
      this._featureOrderRebuildTimer = null;
      rebuild.terrainGrid?.();
      rebuild.terrain?.();
      rebuild.terrainTexture?.(false, { wear: false, normals: false });
      rebuild.normalMap?.();
    }, REBUILD_DEBOUNCE_MS);
  }

  /** Settle any pending debounced rebuild right away (called when the panel closes). */
  flushFeatureOrderRebuild() {
    if (!this._featureOrderRebuildTimer) return;
    clearTimeout(this._featureOrderRebuildTimer);
    this._featureOrderRebuildTimer = null;
    rebuild.terrainGrid?.();
    rebuild.terrain?.();
    rebuild.terrainTexture?.(false, { wear: false, normals: false });
    rebuild.normalMap?.();
  }

  _syncTrackSettingsPanel() {
    if (!this._editorStore || !this.currentTrack) return;
    this._editorStore.trackSettings.name = this.currentTrack.name ?? 'Untitled Track';
    this._editorStore.trackSettings.id = this.currentTrack.id ?? 'untitled-track';
    this._editorStore.trackSettings.width = this.currentTrack.width ?? 160;
    this._editorStore.trackSettings.depth = this.currentTrack.depth ?? 160;
    this._editorStore.trackSettings.hidden = this.currentTrack.hidden ?? true;
    this._editorStore.trackSettings.packId = this.currentTrack.packId ?? '';
    this._editorStore.trackSettings.dirtChunks = this.currentTrack.dirtChunks ?? true;
    this._editorStore.trackSettings.grassBlades = this.currentTrack.grassBlades ?? true;
    this._editorStore.trackSettings.oobDeadSpace = this.currentTrack.oobDeadSpace ?? false;
    this._editorStore.trackSettings.allowReverse = this.currentTrack.allowReverse ?? true;
    this._editorStore.trackSettings.stadiumLighting = this.currentTrack.stadiumLighting ?? false;
    Object.assign(this._editorStore.trackBorderWall, resolveBorderWall(this.currentTrack));
    this._editorStore.trackDefaultTerrain = this.currentTrack.defaultTerrainType?.name ?? 'packed_dirt';
    this._editorStore.trackBorderTerrain = this.currentTrack.borderTerrainType?.name ?? this._editorStore.trackDefaultTerrain;
  }

  _getWearConfig() {
    if (!this.currentTrack) return { ...DEFAULT_TERRAIN_WEAR_CONFIG };
    this.currentTrack.wear = {
      ...DEFAULT_TERRAIN_WEAR_CONFIG,
      ...(this.currentTrack.wear ?? {}),
    };
    return this.currentTrack.wear;
  }

  _syncAiPathPanel() {
    if (!this._editorStore) return;
    const wear = this._getWearConfig();
    this._editorStore.aiPathWear.enabled = !!wear.enabled;
    this._editorStore.aiPathWear.width = wear.width;
    this._editorStore.aiPathWear.intensity = wear.intensity;
    this._editorStore.aiPathWear.laneSpacing = wear.laneSpacing;
    this._editorStore.aiPathWear.pathWander = wear.pathWander;
    this._editorStore.aiPathWear.edgeSoftness = wear.edgeSoftness;
    this._editorStore.aiPathWear.secondaryPathCount = wear.secondaryPathCount;
    this._editorStore.aiPathWear.secondaryPathStrength = wear.secondaryPathStrength;
    this._editorStore.aiPathWear.secondaryPathSpacing = wear.secondaryPathSpacing;

    const branchState = this.aiPathEditor?.getPanelState?.() ?? {
      editingMainPath: true,
      activeBranchId: null,
      activeBranchWeight: 1,
      branches: [],
    };
    this._editorStore.aiPathBranch.editingMainPath = !!branchState.editingMainPath;
    this._editorStore.aiPathBranch.activeBranchId = branchState.activeBranchId;
    this._editorStore.aiPathBranch.activeBranchWeight = branchState.activeBranchWeight ?? 1;
    this._editorStore.aiPathBranch.activeBranchJoker = !!branchState.activeBranchJoker;
    this._editorStore.aiPathBranch.activeBranchFromMainIndex = branchState.activeBranchFromMainIndex ?? null;
    this._editorStore.aiPathBranch.activeBranchToMainIndex = branchState.activeBranchToMainIndex ?? null;
    this._editorStore.aiPathBranch.mainWaypointCount = branchState.mainWaypointCount ?? 0;
    this._editorStore.aiPathBranches = branchState.branches;
  }

  _updateAiPathWear(updates, debounce = true) {
    if (!this.currentTrack) return;
    this.saveSnapshot(debounce);
    Object.assign(this._getWearConfig(), updates);
    this._syncAiPathPanel();
    rebuild.terrainTexture?.(false, { grid: false, overlays: false });
  }

  _setRepeatingKeyPressed(key) {
    const state = this._repeatingKeyState[key];
    if (!state) return;
    if (state.pressed) return;
    state.pressed = true;
    state.hasFired = false;
    state.nextRepeatAt = 0;
  }

  _clearRepeatingKeyPressed(key) {
    const state = this._repeatingKeyState[key];
    if (!state) return;
    state.pressed = false;
    state.hasFired = false;
    state.nextRepeatAt = 0;
  }

  _shouldConsumeRepeatingKey(key, now) {
    const state = this._repeatingKeyState[key];
    if (!state || !state.pressed || now < state.nextRepeatAt) return false;

    const delay = state.hasFired ? this.keyRepeatIntervalMs : this.keyRepeatDelayMs;
    state.hasFired = true;
    state.nextRepeatAt = now + delay;
    return true;
  }

  _setMovementKeyState(key, pressed) {
    const keyMap = {
      w: 'forward',
      s: 'back',
      d: 'left',
      a: 'right',
      q: 'rotateLeft',
      e: 'rotateRight',
      '=': 'down',
      '+': 'down',
      '-': 'up',
      '_': 'up',
    };

    const stateKey = keyMap[key];
    if (!stateKey) return false;

    this.keys[stateKey] = pressed;
    if (pressed) this._setRepeatingKeyPressed(stateKey);
    else this._clearRepeatingKeyPressed(stateKey);
    return true;
  }

  _createVectorSelectionInteraction(editor, rotateStepFn = null) {
    const interaction = {
      move: (movement) => editor.move(movement),
      moveByPointerDelta: (dx, dz) => editor.move(new Vector3(dx, 0, dz)),
    };

    if (rotateStepFn) {
      interaction.rotateLeft = (fast) => editor.rotate(rotateStepFn(fast));
      interaction.rotateRight = (fast) => editor.rotate(-rotateStepFn(fast));
    }

    return interaction;
  }

  _createPointSelectionInteraction(editor, moveMethodName) {
    const movePoint = (movement) => {
      const delta = editor[moveMethodName](movement.x, movement.z);
      return new Vector3(delta.x, movement.y, delta.z);
    };

    return {
      move: movePoint,
      moveByPointerDelta: (dx, dz) => editor[moveMethodName](dx, dz),
    };
  }

  _getActiveSelectionInteraction() {
    if (this.checkpointEditor.selected) {
      return this._createVectorSelectionInteraction(this.checkpointEditor, () => this.rotationSpeed);
    }

    if (this.hillEditor.selected) {
      return this._createVectorSelectionInteraction(this.hillEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.squareHillEditor.selected) {
      return this._createVectorSelectionInteraction(this.squareHillEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.driveBoxEditor.selected) {
      return this._createVectorSelectionInteraction(this.driveBoxEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.terrainShapeEditor.selected) {
      return this._createVectorSelectionInteraction(this.terrainShapeEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.obstacleEditor.selected) {
      return this._createVectorSelectionInteraction(this.obstacleEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.decorationsEditor.selected) {
      return this._createVectorSelectionInteraction(this.decorationsEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.trackSignEditor.selected) {
      return this._createVectorSelectionInteraction(this.trackSignEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.startPositionEditor.selected) {
      return this._createVectorSelectionInteraction(this.startPositionEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.trackLightEditor.selected) {
      return this._createVectorSelectionInteraction(this.trackLightEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.decalEditor.selected) {
      return this._createVectorSelectionInteraction(this.decalEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.actionZoneEditor.selected) {
      // Q/E turns a firework zone's mortar cans; other zone types ignore it.
      return this._createVectorSelectionInteraction(this.actionZoneEditor, (fast) => (fast ? 5 : 1) * (Math.PI / 180));
    }

    if (this.bridgeMeshEditor?.selected) {
      return this._createVectorSelectionInteraction(this.bridgeMeshEditor);
    }

    if (this.aiPathEditor?.selected) {
      return this._createVectorSelectionInteraction(this.aiPathEditor);
    }

    if (this.terrainPathEditor?.selected) {
      return this._createVectorSelectionInteraction(this.terrainPathEditor);
    }

    if (this.polyWallEditor?.selectedPoint) {
      return this._createPointSelectionInteraction(this.polyWallEditor, 'moveSelectedPoint');
    }

    if (this.polyHillEditor?.selectedPoint) {
      return this._createPointSelectionInteraction(this.polyHillEditor, 'moveSelectedPoint');
    }

    if (this.polyCurbEditor?.selectedPoint) {
      return this._createPointSelectionInteraction(this.polyCurbEditor, 'moveSelectedPoint');
    }

    if (this.tunnelEditor?.selectedPoint) {
      return this._createPointSelectionInteraction(this.tunnelEditor, 'moveSelectedPoint');
    }

    if (this.meshGridEditor?.selectedPoint) {
      return this._createPointSelectionInteraction(this.meshGridEditor, 'moveSelectedPoint');
    }

    // A selected bridge control point drags in the XZ plane; the center handle is
    // covered by the `bridgeMeshEditor?.selected` (selectedCenter) branch above.
    if (this.bridgeMeshEditor?.selectedPoint) {
      return this._createPointSelectionInteraction(this.bridgeMeshEditor, 'moveSelectedPoint');
    }

    return null;
  }

  /** True when the properties panel for `type` is the one currently showing. */
  _panelOpenFor(type) {
    return this._editorStore?.selectedType === type;
  }

  _getSelectedFeatureActions() {
    const featureActions = [
      { selected: () => this.checkpointEditor.selected, duplicate: () => this.checkpointEditor.duplicateSelected(), delete: () => this.checkpointEditor.deleteSelected() },
      { selected: () => this.hillEditor.selected, duplicate: () => this.hillEditor.duplicateSelected(), delete: () => this.hillEditor.deleteSelected() },
      { selected: () => this.squareHillEditor.selected, duplicate: () => this.squareHillEditor.duplicateSelected(), delete: () => this.squareHillEditor.deleteSelected() },
      { selected: () => this.driveBoxEditor.selected, duplicate: () => this.driveBoxEditor.duplicateSelected(), delete: () => this.driveBoxEditor.deleteSelected() },
      { selected: () => this.terrainShapeEditor.selected, duplicate: () => this.terrainShapeEditor.duplicateSelected(), delete: () => this.terrainShapeEditor.deleteSelected() },
      { selected: () => this.obstacleEditor.selected, duplicate: () => this.obstacleEditor.duplicateSelected(), delete: () => this.obstacleEditor.deleteSelected() },
      { selected: () => this.decorationsEditor.selected, duplicate: () => this.decorationsEditor.duplicateSelected(), delete: () => this.decorationsEditor.deleteSelected() },
      { selected: () => this.trackSignEditor.selected, duplicate: () => this.trackSignEditor.duplicateSelected(), delete: () => this.trackSignEditor.deleteSelected() },
      { selected: () => this.startPositionEditor.selected, delete: () => this.startPositionEditor.deleteSelected() },
      { selected: () => this.trackLightEditor.selected, duplicate: () => this.trackLightEditor.duplicateSelected(), delete: () => this.trackLightEditor.deleteSelected() },
      { selected: () => this.decalEditor.selected, duplicate: () => this.decalEditor.duplicateSelected(), delete: () => this.decalEditor.deleteSelected() },
      { selected: () => this.actionZoneEditor.selected, duplicate: () => this.actionZoneEditor.duplicateSelected(), delete: () => this.actionZoneEditor.deleteSelected() },
      { selected: () => this.aiPathEditor?.selected, delete: () => this.aiPathEditor?.deleteSelected?.() },
      { selected: () => this.terrainPathEditor?.selected, delete: () => this.terrainPathEditor?.deleteSelected?.() },
      // meshGrid / bridgeMesh gate on their panel being open, not on
      // `activeFeature`. That field means "which one subsequent edits apply to"
      // and MeshGridEditor.activate() points it at the track's first mesh grid
      // the moment the editor opens — so keying Delete off it armed the key to
      // wipe the whole terrain mesh with nothing selected and no panel showing.
      { selected: () => this._panelOpenFor('meshGrid') && this.meshGridEditor?.activeFeature,
        delete: () => this.meshGridEditor?.deleteMeshGrid?.() },
      { selected: () => this._panelOpenFor('bridgeMesh') && this.bridgeMeshEditor?.activeFeature,
        delete: () => this.bridgeMeshEditor?.deleteBridgeMesh?.() },
      { selected: () => this.polyWallEditor?.selectedPoint, delete: () => this.polyWallEditor?.deleteSelectedPoint?.() },
      { selected: () => this.polyHillEditor?.selectedPoint, delete: () => this.polyHillEditor?.deleteSelectedPoint?.() },
      { selected: () => this.polyCurbEditor?.selectedPoint, delete: () => this.polyCurbEditor?.deletePolyCurbPoint?.() },
      { selected: () => this.tunnelEditor?.selectedPoint, delete: () => this.tunnelEditor?.deleteTunnelPoint?.() },
    ];

    return featureActions.find(action => action.selected()) ?? null;
  }

  /**
   * Replace each feature's `terrainType` (a plain object after JSON round-trip,
   * or a legacy name string) with the canonical TERRAIN_TYPES reference by name,
   * so identity-keyed lookups (e.g. TERRAIN_TYPE_INDEX in the terrain bake) match.
   */
  _canonicalizeFeatureTerrainTypes(features) {
    if (!Array.isArray(features)) return;
    for (const f of features) {
      const tt = f?.terrainType;
      if (!tt) continue;
      const name = typeof tt === 'string' ? tt : tt.name;
      const key = Object.keys(TERRAIN_TYPES).find(k => TERRAIN_TYPES[k].name === name);
      if (key) f.terrainType = TERRAIN_TYPES[key];
    }
  }

  _applySnapshot(snap) {
    // Deselect everything, then clear gizmo meshes (materials stay alive for
    // re-use). Editors without clearMeshes rebuild via onSnapshotRestored
    // below; aiPath/terrainPath have both and clear again there — harmless.
    this.deselectAll();
    for (const editor of this.subEditors) {
      editor.clearMeshes?.();
    }
    // Decal meshes are owned by the DecalManager, not a sub-editor.
    this.decalManager?.clearAll();

    // Restore editable track state
    const parsed = JSON.parse(snap);
    if (Array.isArray(parsed)) {
      this.currentTrack.features = parsed;
      this.currentTrack.wear = { ...DEFAULT_TERRAIN_WEAR_CONFIG };
    } else {
      this.currentTrack.name = parsed.name ?? this.currentTrack.name ?? 'Untitled Track';
      this.currentTrack.id = parsed.id ?? this.currentTrack.id ?? 'untitled-track';
      this.currentTrack.width = parsed.width ?? this.currentTrack.width ?? 160;
      this.currentTrack.depth = parsed.depth ?? this.currentTrack.depth ?? 160;
      if (parsed.defaultTerrainType) {
        const defaultKey = Object.keys(TERRAIN_TYPES).find(k => TERRAIN_TYPES[k].name === parsed.defaultTerrainType);
        if (defaultKey) this.currentTrack.defaultTerrainType = TERRAIN_TYPES[defaultKey];
      }
      if (parsed.borderTerrainType) {
        const borderKey = Object.keys(TERRAIN_TYPES).find(k => TERRAIN_TYPES[k].name === parsed.borderTerrainType);
        if (borderKey) this.currentTrack.borderTerrainType = TERRAIN_TYPES[borderKey];
      }
      this.currentTrack.borderWall = { ...resolveBorderWall({ borderWall: parsed.borderWall }) };
      this.currentTrack.features = parsed.features ?? [];
      this.currentTrack.wear = {
        ...DEFAULT_TERRAIN_WEAR_CONFIG,
        ...(parsed.wear ?? {}),
      };
      this._restoreSnapshotSettings(parsed);
    }
      // JSON.parse gives each feature a fresh terrainType object copy. The terrain
      // bake keys TERRAIN_TYPE_INDEX by object identity, so a copy misses the map
      // and falls back to index 0 (asphalt/grey) — features paint grey until a
      // reload re-canonicalizes them. Re-map each back to the shared TERRAIN_TYPES
      // reference by name, mirroring Track.fromJSON.
      this._canonicalizeFeatureTerrainTypes(this.currentTrack.features);
      this._syncTrackSettingsPanel();

      // Rebuild terrain first so terrain-sampled visuals land at correct heights.
      rebuild.terrain?.();
      rebuild.terrainGrid?.();
      rebuild.terrainTexture?.();

      // Recreate gizmos + rebuild visuals.
      for (const feature of this.currentTrack.features) {
        if (feature.type === 'hill') this.hillEditor.createVisual(feature);
        else if (feature.type === 'squareHill') this.squareHillEditor.createVisual(feature);
        else if (feature.type === 'driveBox') this.driveBoxEditor.createVisual(feature);
        else if (feature.type === 'terrain') this.terrainShapeEditor.createVisual(feature);
        else if (feature.type === 'obstacle') this.obstacleEditor.createVisual(feature);
        else if (this.decorationsEditor.isModelFeature(feature)) this.decorationsEditor.createVisual(feature);
        else if (feature.type === 'trackSign') this.trackSignEditor.createVisual(feature);
        else if (feature.type === 'startPosition') this.startPositionEditor.createVisual(feature);
        else if (feature.type === 'trackLight') this.trackLightEditor.createVisual(feature);
        else if (feature.type === 'actionZone') this.actionZoneEditor.createVisual(feature);
        else if (feature.type === 'decal') this.decalManager?.createDecal(feature);
      }
      // Restore AI path waypoint gizmos
      this.aiPathEditor.onSnapshotRestored(this.currentTrack);
      // Restore terrain path gizmos
      this.terrainPathEditor.onSnapshotRestored(this.currentTrack);
      this._syncAiPathPanel();

      // Restore mesh grid gizmos
      this.meshGridEditor?.onSnapshotRestored();
      // Restore bridge mesh gizmos
      this.bridgeMeshEditor?.onSnapshotRestored();
      rebuild.bridgeMesh?.(null);
      // Restore poly wall gizmos
      this.polyWallEditor?.onSnapshotRestored();
      // Restore poly hill gizmos
      this.polyHillEditor?.onSnapshotRestored();
      rebuild.polyHill?.(null);
      // Restore poly curb gizmos
      this.polyCurbEditor?.onSnapshotRestored();
      rebuild.polyCurb?.(null);
      // Restore tunnel gizmos
      this.tunnelEditor?.onSnapshotRestored();
      rebuild.tunnel?.(null);
      // Checkpoints are managed by CheckpointManager — rebuild from features
      this.checkpointEditor.rebuildFromFeatures();

    rebuild.terrain?.();
    rebuild.terrainGrid?.();
    rebuild.terrainTexture?.();
    rebuild.polyWall?.(null);
    // Perimeter walls follow both the restored size and the restored wall settings.
    this._refreshPerimeter();
  }

  undo() {
    this._history.undo();
    console.debug('[Undo] stack remaining:', this._history.undoDepth);
  }

  redo() {
    this._history.redo();
    console.debug('[Redo] stack remaining:', this._history.undoDepth);
  }

  handleKeyDown(event) {
    if (!this.isActive) return;

    // Don't intercept keypresses while the user is typing in a text field
    const tag = event.target?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;

    // Handle ESC key — deselect first, open menu if nothing selected
    if (event.key === 'Escape') {
      if (this._editorStore?.selectedType === 'decal') {
        this.closeDecalStamp();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (this._editorStore?.selectedType === 'aiPath') {
        this.closeAiPath();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (this._editorStore?.selectedType === 'terrainPath') {
        this.closeTerrainPath();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (this._editorStore?.selectedType === 'polyWall') {
        this.closePolyWall();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (this._editorStore?.selectedType === 'polyCurb') {
        this.closePolyCurb();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (this._editorStore?.selectedType === 'tunnel') {
        this.closeTunnel();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (this._editorStore?.selectedType === 'polyHill') {
        this.closePolyHill();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (this._editorStore?.selectedType === 'obstacle') {
        this.closeObstacle();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // Any actually-selected feature (of any type) → deselect it; only open
      // the pause menu when nothing is selected. Previously only hills, square
      // hills, and checkpoints were handled here, so pressing Esc with e.g. a
      // poly-wall point, obstacle, or decoration selected left it selected — and
      // its gizmo could then no longer be re-clicked, since handlePointerDown
      // treats an already-selected gizmo target as a no-op.
      //
      // NB: test live selections only (_getActiveSelectionInteraction +
      // meshGrid.selectedPoint), NOT _getSelectedFeatureActions — that counts
      // the sticky meshGrid/bridgeMesh `activeFeature`, which is set on load and
      // never cleared, so it would swallow Esc on any track containing one.
      if (this._getActiveSelectionInteraction() || this.meshGridEditor?.selectedPoint) {
        this.deselectAll();
      } else if (this.menuManager) {
        this.menuManager.togglePause();
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      return;
    }

    // Handle Undo / Redo (Ctrl+Z / Ctrl+Shift+Z, also Cmd on Mac)
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      if (event.shiftKey) {
        this.redo();
      } else {
        this.undo();
      }
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // Handle Duplicate (Ctrl+D / Cmd+D)
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
      this._getSelectedFeatureActions()?.duplicate?.();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    
    // Handle Delete key
    if (event.key === 'Delete' || event.key === 'Backspace') {
      this._getSelectedFeatureActions()?.delete?.();
      event.preventDefault();
      return;
    }
    
    // Handle Space key for add menu
    if (event.key === ' ') {
      this.toggleAddMenu();
      event.preventDefault();
      return;
    }

    // Handle P key — open AI path editor
    if (event.key.toLowerCase() === 'p' && !event.ctrlKey && !event.metaKey) {
      this.openAiPath();
      event.preventDefault();
      return;
    }

    // Handle G / Shift+G for grid snap
    if (event.key.toLowerCase() === 'g' && !event.ctrlKey && !event.metaKey) {
      if (event.shiftKey) {
        this._editorStore.cycleSnapSize();
      } else {
        this._editorStore.toggleSnap();
      }
      event.preventDefault();
      return;
    }

    // Intercept Q/E for decal rotation before camera rotation
    if (this.decalEditor?.onKeyDown(event)) {
      event.preventDefault();
      return;
    }

    // Delegate [ / ] to mesh grid editor for height adjustment
    if (this.meshGridEditor?.onKeyDown(event)) {
      event.preventDefault();
      return;
    }

    // Delegate [ / ] to bridge mesh editor for height adjustment
    if (this.bridgeMeshEditor?.onKeyDown(event)) {
      event.preventDefault();
      return;
    }

    const key = event.key.toLowerCase();
    if (this._setMovementKeyState(key, true)) {
      event.preventDefault();
      return;
    }

    if (key === 'shift') {
      this.keys.fast = true;
      event.preventDefault();
      return;
    }
  }

  handleKeyUp(event) {
    if (!this.isActive) return;
    
    const key = event.key.toLowerCase();
    if (this._setMovementKeyState(key, false)) {
      return;
    }

    if (key === 'shift') {
      this.keys.fast = false;
    }

    // Flush any deferred poly wall rebuild when a movement key is released
    const movKeys = ['w','s','a','d'];
    if (movKeys.includes(event.key.toLowerCase()) && this.polyWallEditor?.selectedPoint) {
      this.polyWallEditor.endDrag();
    }
    if (movKeys.includes(event.key.toLowerCase()) && this.polyHillEditor?.selectedPoint) {
      this.polyHillEditor.endDrag();
    }
    if (movKeys.includes(event.key.toLowerCase()) && this.polyCurbEditor?.selectedPoint) {
      this.polyCurbEditor.endDrag();
    }
    if (movKeys.includes(event.key.toLowerCase()) && this.tunnelEditor?.selectedPoint) {
      this.tunnelEditor.endDrag();
    }
  }

  /**
   * Update camera position or selected checkpoint based on input
   */
  update() {
    if (!this.isActive) return;
    const now = performance.now();
    const selection = this._getActiveSelectionInteraction();
    const hasSelection = !!selection;

    const speed = this.keys.fast ? this.fastSpeed : this.moveSpeed;
    const movement = new Vector3(0, 0, 0);
    
    // Calculate forward and right vectors from camera
    const forward = this.camera.getTarget().subtract(this.camera.position);
    forward.y = 0;
    forward.normalize();
    
    const right = Vector3.Cross(forward, Vector3.Up());
    right.normalize();

    const moveKeyActive = (key) => hasSelection ? this._shouldConsumeRepeatingKey(key, now) : this.keys[key];
    
    // Apply movement
    if (moveKeyActive('forward')) {
      movement.addInPlace(forward.scale(speed));
    }
    if (moveKeyActive('back')) {
      movement.addInPlace(forward.scale(-speed));
    }
    if (moveKeyActive('left')) {
      movement.addInPlace(right.scale(-speed));
    }
    if (moveKeyActive('right')) {
      movement.addInPlace(right.scale(speed));
    }
    if (moveKeyActive('up')) {
      movement.y += speed;
    }
    if (moveKeyActive('down')) {
      movement.y -= speed;
    }

    const currentTarget = this.camera.getTarget();
    let delta
    if (selection) {
      if (selection.rotateLeft && moveKeyActive('rotateLeft')) {
        this.saveSnapshot(true);
        selection.rotateLeft(this.keys.fast);
      }
      if (selection.rotateRight && moveKeyActive('rotateRight')) {
        this.saveSnapshot(true);
        selection.rotateRight(this.keys.fast);
      }

      // Only forward real movement to the tool: move(0,0,0) is not a no-op —
      // point editors re-snap gizmos and reset their debounced rebuild timer on
      // every call, so invoking it each frame starves the deferred rebuild
      // (slider changes never rebuilt terrain while a point was selected).
      delta = (movement.x !== 0 || movement.y !== 0 || movement.z !== 0)
        ? selection.move(movement)
        : movement;
    } else {
      // Move camera and target together
      delta = movement;
    }
    delta.y = movement.y;
    this.camera.position.addInPlace(delta);
    this.camera.setTarget(currentTarget.add(delta));
  }

  handlePointerEvent(pointerInfo) {
    if (!this.isActive) return;

    if (pointerInfo.type === PointerEventTypes.POINTERDOWN) {
      // Middle-mouse orbit: rotate the camera about its focus. Handled before
      // any selection/pan logic so it never disturbs the current selection.
      if (pointerInfo.event.button === 1) {
        pointerInfo.event.preventDefault?.();
        this._beginOrbit();
        return;
      }

      const pickResult = this.scene.pick(this.scene.pointerX, this.scene.pointerY);
      const clickedMesh = pickResult?.pickedMesh ?? null;
      // Captured BEFORE handlePointerDown runs, since that call may itself
      // select clickedMesh (e.g. a fresh click on a not-yet-selected decal) —
      // only a click that landed on what was ALREADY selected arms a drag.
      const wasSelectedTarget = this._isSelectedGizmoTarget(clickedMesh);

      this._clearDragHoldTimer();
      this._panState = null;
      this.handlePointerDown(pointerInfo);
      this._syncReorderSelection();

      if (wasSelectedTarget && this._hasDraggableSelection()) {
        this._dragHoldTarget = clickedMesh;
        this._dragHoldStart = { x: this.scene.pointerX, y: this.scene.pointerY };
        this._dragHoldTimer = setTimeout(() => {
          if (!this.isActive || this._dragHoldTarget !== clickedMesh) return;
          if (!this._beginSelectedGizmoDrag()) {
            this._clearDragHoldTimer();
            return;
          }
          this._clearDragHoldTimer();
        }, this._dragHoldDelayMs);
      } else if (pointerInfo.event.button === 0) {
        // Anything else — empty terrain, a different object, or an object this
        // click just selected for the first time — treats hold/drag as a
        // camera pan. Only dragging the gizmo you already had selected moves
        // it; a plain click (no movement past the threshold) still just
        // selects.
        const anchor = this._groundXZUnderPointer();
        if (anchor) {
          this._panState = { anchor, startX: this.scene.pointerX, startY: this.scene.pointerY, active: false };
        }
      }
      return;
    }

    if (pointerInfo.type === PointerEventTypes.POINTERWHEEL) {
      this._handleWheelZoom(pointerInfo.event);
      return;
    }

    if (pointerInfo.type === PointerEventTypes.POINTERMOVE) {
      // Middle-mouse orbit takes precedence over every other drag gesture.
      if (this._orbitState) {
        this._updateOrbit();
        return;
      }

      // Camera pan: dragging empty terrain scrolls the view, keeping the grabbed
      // ground point locked under the cursor. Suppressed while a gizmo drag is
      // active so the two never fight.
      if (this._panState && !this._mouseDrag) {
        if (!this._panState.active) {
          const pdx = this.scene.pointerX - this._panState.startX;
          const pdy = this.scene.pointerY - this._panState.startY;
          if (pdx * pdx + pdy * pdy >= this._dragStartThresholdSq) this._panState.active = true;
        }
        if (this._panState.active) {
          this._lockGroundPointUnderCursor(this._panState.anchor);
          return;
        }
      }

      // A drag hold is pending but not yet active: engage it as soon as the
      // pointer moves past the threshold, so click-and-drag works without
      // holding still for the full delay.
      if (!this._mouseDrag && this._dragHoldTarget && this._dragHoldStart) {
        const mdx = this.scene.pointerX - this._dragHoldStart.x;
        const mdy = this.scene.pointerY - this._dragHoldStart.y;
        if (mdx * mdx + mdy * mdy >= this._dragStartThresholdSq && this._beginSelectedGizmoDrag()) {
          this._clearDragHoldTimer();
        }
      }
      if (!this._mouseDrag || !this._hasDraggableSelection()) return;
      const world = this._pointerWorldXZ();
      if (!world) return;

      const dx = world.x - this._mouseDrag.x;
      const dz = world.z - this._mouseDrag.z;
      this._mouseDrag = world;

      if (this._aiPathMouseDownSelectedWaypoint) {
        this._aiPathMouseDownMoved = true;
      }

      if (Math.abs(dx) < 1e-6 && Math.abs(dz) < 1e-6) return;
      this._moveSelectedByPointerDelta(dx, dz);
      return;
    }

    if (pointerInfo.type === PointerEventTypes.POINTERUP) {
      // End any in-progress middle-mouse orbit.
      this._orbitState = null;

      this._clearDragHoldTimer();

      // Resolve a pan gesture. Clicking empty terrain neither pans (unless
      // dragged) nor deselects — the active feature stays selected so a stray
      // ground click can't drop it. Deselect is explicit (Esc / another feature).
      this._panState = null;

      if (this._aiPathMouseDownSelectedWaypoint && !this._aiPathMouseDownMoved) {
        if (this._aiPathMouseDownType === 'terrainPath') {
          this.closeTerrainPath();
        } else {
          this.closeAiPath();
        }
      }
      this._aiPathMouseDownSelectedWaypoint = null;
      this._aiPathMouseDownMoved = false;
      this._aiPathMouseDownType = null;
      // Only flush a point-drag rebuild if a gizmo drag actually happened.
      // A plain click or a camera pan (which keeps the selection now) must not
      // trigger endDrag — some point editors re-bake the terrain unconditionally
      // there, which chugged the pan and rebuilt for no change.
      const didGizmoDrag = !!this._mouseDrag;
      this._mouseDrag = null;
      if (didGizmoDrag) {
        this.polyWallEditor?.endDrag?.();
        this.polyHillEditor?.endDrag?.();
        this.polyCurbEditor?.endDrag?.();
        this.tunnelEditor?.endDrag?.();
        this.meshGridEditor?.endDrag?.();
      }
    }
  }

  _pointerWorldXZ() {
    const pick = this.scene.pick(this.scene.pointerX, this.scene.pointerY);
    if (pick?.hit && pick.pickedPoint) {
      return { x: pick.pickedPoint.x, z: pick.pickedPoint.z };
    }

    const ray = this.scene.createPickingRay(
      this.scene.pointerX,
      this.scene.pointerY,
      undefined,
      this.camera
    );
    const dirY = ray.direction.y;
    if (Math.abs(dirY) < 1e-6) return null;
    const t = -ray.origin.y / dirY;
    if (t < 0) return null;
    return {
      x: ray.origin.x + ray.direction.x * t,
      z: ray.origin.z + ray.direction.z * t,
    };
  }

  _hasDraggableSelection() {
    return !!this._getActiveSelectionInteraction();
  }

  /** Ground point under a screen position, projected onto the y=planeY plane. */
  _groundXZAtScreen(screenX, screenY, planeY = this._panPlaneY) {
    const ray = this.scene.createPickingRay(screenX, screenY, undefined, this.camera);
    const dirY = ray.direction.y;
    if (Math.abs(dirY) < 1e-6) return null;
    const t = (planeY - ray.origin.y) / dirY;
    if (t < 0) return null;
    return {
      x: ray.origin.x + ray.direction.x * t,
      z: ray.origin.z + ray.direction.z * t,
    };
  }

  /** Ground point under the cursor, projected onto the y=planeY plane. */
  _groundXZUnderPointer(planeY = this._panPlaneY) {
    return this._groundXZAtScreen(this.scene.pointerX, this.scene.pointerY, planeY);
  }

  /**
   * Ground point at the center of the viewport — where every "add" that places a
   * feature immediately (no click) should drop it.
   *
   * camera.getTarget() is NOT that point: a FreeCamera reports a point at the
   * focal distance captured by the last setTarget(), so zooming (which dollies
   * the position without re-targeting) leaves it short of / past the ground, and
   * new features land low on the screen. Ray-cast through the canvas center
   * instead, same as the drag-pan anchor.
   */
  viewCenterXZ() {
    const rect = this.scene.getEngine().getRenderingCanvasClientRect?.();
    if (rect) {
      const center = this._groundXZAtScreen(rect.width / 2, rect.height / 2);
      if (center) return center;
    }
    const target = this.camera.getTarget();
    return { x: target.x, z: target.z };
  }

  /**
   * Shift the camera (position + target together, XZ only) so the given world
   * point sits back under the cursor. Shared by drag-pan and wheel-zoom so both
   * feel like grabbing/zooming toward the point under the mouse.
   */
  _lockGroundPointUnderCursor(anchor) {
    const current = this._groundXZUnderPointer();
    if (!current) return;
    const dx = anchor.x - current.x;
    const dz = anchor.z - current.z;
    if (dx === 0 && dz === 0) return;
    const shift = new Vector3(dx, 0, dz);
    const target = this.camera.getTarget();
    this.camera.position.addInPlace(shift);
    this.camera.setTarget(target.add(shift));
  }

  /**
   * Begin a middle-mouse orbit. Captures the camera's current offset from its
   * focus as spherical coordinates; the drag then rotates that offset in place.
   */
  _beginOrbit() {
    const target = this.camera.getTarget().clone();
    const offset = this.camera.position.subtract(target);
    const radius = offset.length();
    if (radius < 1e-3) return;
    this._orbitState = {
      startX: this.scene.pointerX,
      startY: this.scene.pointerY,
      target,
      radius,
      azimuth: Math.atan2(offset.x, offset.z),
      polar: Math.acos(Math.max(-1, Math.min(1, offset.y / radius))),
    };
  }

  /** Rotate the camera about its focus from the current orbit drag delta. */
  _updateOrbit() {
    const s = this._orbitState;
    const dx = this.scene.pointerX - s.startX;
    const dy = this.scene.pointerY - s.startY;
    const azimuth = s.azimuth - dx * this._orbitSensitivity;
    // Clamp polar (angle from vertical) so the camera stays above the ground
    // plane and never flips over the top of the focus.
    const minPolar = 0.05;
    const maxPolar = Math.PI / 2 - 0.05;
    const polar = Math.max(minPolar, Math.min(maxPolar, s.polar - dy * this._orbitSensitivity));
    const sinP = Math.sin(polar);
    const offset = new Vector3(
      s.radius * sinP * Math.sin(azimuth),
      s.radius * Math.cos(polar),
      s.radius * sinP * Math.cos(azimuth),
    );
    this.camera.position.copyFrom(s.target.add(offset));
    this.camera.setTarget(s.target);
  }

  /** Restore the default top-down editor camera framing. */
  resetCamera() {
    this._orbitState = null;
    this._panState = null;
    this.camera.position.copyFrom(this._defaultCamPos);
    this.camera.setTarget(this._defaultCamTarget.clone());
  }

  /** Mouse-wheel zoom: dolly along the view axis toward the cursor's ground point. */
  _handleWheelZoom(event) {
    const delta = event?.deltaY ?? 0;
    if (!delta) return;
    event.preventDefault?.();

    const anchor = this._groundXZUnderPointer();
    const target = this.camera.getTarget();
    const toTarget = target.subtract(this.camera.position);
    const dist = toTarget.length();
    if (dist < 1e-3) return;
    const forward = toTarget.scaleInPlace(1 / dist);

    // deltaY < 0 = wheel up = zoom in (move toward target). The invert-scroll
    // preference flips that direction.
    const invert = this._invertZoomScroll ? -1 : 1;
    const step = -Math.sign(delta) * invert * this._wheelZoomStep * dist;
    const newPos = this.camera.position.add(forward.scale(step));
    if (newPos.y >= this._minCamHeight && newPos.y <= this._maxCamHeight) {
      this.camera.position.copyFrom(newPos);
    }
    // Re-lock the grabbed point so zoom homes in on the cursor, not screen center.
    if (anchor) this._lockGroundPointUnderCursor(anchor);
  }

  _clearDragHoldTimer() {
    if (this._dragHoldTimer) {
      clearTimeout(this._dragHoldTimer);
      this._dragHoldTimer = null;
    }
    this._dragHoldTarget = null;
    this._dragHoldStart = null;
  }

  _beginSelectedGizmoDrag() {
    const world = this._pointerWorldXZ();
    if (!world || !this._hasDraggableSelection()) return false;

    this._mouseDrag = { x: world.x, z: world.z };
    this.polyWallEditor?.beginDrag?.();
    this.polyHillEditor?.beginDrag?.();
    this.polyCurbEditor?.beginDrag?.();
    this.tunnelEditor?.beginDrag?.();
    return true;
  }

  _isSelectedGizmoTarget(clickedMesh) {
    if (!clickedMesh) return false;

    const meshMatches = (mesh) => {
      if (!mesh) return false;
      if (mesh === clickedMesh) return true;
      if (typeof clickedMesh.isDescendantOf === 'function' && clickedMesh.isDescendantOf(mesh)) return true;
      if (typeof mesh.isDescendantOf === 'function' && mesh.isDescendantOf(clickedMesh)) return true;
      return false;
    };

    const selectedObjectMatches = (selected) => {
      if (!selected) return false;
      if (typeof selected.containsMesh === 'function' && selected.containsMesh(clickedMesh)) return true;
      return meshMatches(selected.mesh)
        || meshMatches(selected.node)
        || meshMatches(selected.sphere)
        || meshMatches(selected.handle)
        || meshMatches(selected.flag);
    };

    const selectedEditors = [
      [this.checkpointEditor, 'selected'],
      [this.hillEditor, 'selected'],
      [this.squareHillEditor, 'selected'],
      [this.driveBoxEditor, 'selected'],
      [this.obstacleEditor, 'selected'],
      [this.trackSignEditor, 'selected'],
      [this.trackLightEditor, 'selected'],
      [this.decorationsEditor, '_selected'],
      [this.aiPathEditor, 'selected'],
      [this.terrainPathEditor, 'selected'],
    ];

    for (const [editor, selectedKey] of selectedEditors) {
      const selected = editor?.[selectedKey];
      if (selected && (editor?.findByMesh?.(clickedMesh) === selected || selectedObjectMatches(selected))) {
        return true;
      }
    }

    if (selectedObjectMatches(this.meshGridEditor?.selectedPoint)) return true;
    if (selectedObjectMatches(this.polyWallEditor?.selectedPoint)) return true;
    if (selectedObjectMatches(this.polyHillEditor?.selectedPoint)) return true;
    if (selectedObjectMatches(this.polyCurbEditor?.selectedPoint)) return true;
    if (selectedObjectMatches(this.tunnelEditor?.selectedPoint)) return true;
    if (selectedObjectMatches(this.bridgeMeshEditor?.selectedCenter)) return true;
    if (selectedObjectMatches(this.bridgeMeshEditor?.selectedPoint)) return true;

    // Start-position marker: like the action zone below, only the sub-target
    // that is actually selected counts. findByMesh maps every one of its grid
    // pads to the marker, so matching on that would read a click on a DIFFERENT
    // pad as "already selected" and swallow it before the selection dispatch.
    const startMarker = this.startPositionEditor?.selected;
    if (startMarker) {
      const slot = this.startPositionEditor.selectedSlot;
      if (slot < 0 && meshMatches(startMarker.handle?.mesh)) return true;
      if (slot >= 0 && meshMatches(startMarker.slots?.[slot])) return true;
    }

    const zoneData = this.actionZoneEditor?._selected;
    if (zoneData) {
      if (meshMatches(zoneData.handle)) return true;
      if (zoneData.feature.shape === 'polygon' && this.actionZoneEditor._selectedPointIndex >= 0) {
        if (meshMatches(zoneData.pointHandles?.[this.actionZoneEditor._selectedPointIndex])) return true;
      }
    }

    // Terrain shape: like the action zone above, a polygon's point handles are
    // only "already selected" for the specific vertex currently active — any
    // other point on the same polygon must fall through so clicking it can
    // switch the active vertex instead of being swallowed as a no-op.
    const tsData = this.terrainShapeEditor?.selected;
    if (tsData) {
      if (meshMatches(tsData.handle?.mesh)) return true;
      if (tsData.feature.shape === 'polygon' && this.terrainShapeEditor._selectedPointIndex >= 0) {
        if (meshMatches(tsData.pointHandles?.[this.terrainShapeEditor._selectedPointIndex])) return true;
      }
    }

    // Decal: same "only the active vertex counts" rule, plus clicking the baked
    // decal mesh itself (not just its gizmo handles) also counts.
    const dEntry = this.decalEditor?.selected;
    if (dEntry) {
      if (meshMatches(dEntry.mesh)) return true;
      const dHandles = this.decalEditor._handles.get(dEntry);
      if (dHandles) {
        if (meshMatches(dHandles.handle?.mesh)) return true;
        if (dEntry.feature.shape === 'polyline' && this.decalEditor._selectedPointIndex >= 0) {
          if (meshMatches(dHandles.pointHandles?.[this.decalEditor._selectedPointIndex])) return true;
        }
      }
    }

    return false;
  }

  _moveSelectedByPointerDelta(dx, dz) {
    this._getActiveSelectionInteraction()?.moveByPointerDelta?.(dx, dz);
  }

  /**
   * Diagnostic snapshot of everything that could stop a gizmo click from
   * selecting: which editors still hold a selection, the active panel mode,
   * and leftover pointer-drag state. Used by _logGizmoDiag.
   */
  _selectionStateSnapshot() {
    const held = [];
    const note = (label, val) => { if (val) held.push(label); };
    note('checkpoint',   this.checkpointEditor?.selected);
    note('hill',         this.hillEditor?.selected);
    note('squareHill',   this.squareHillEditor?.selected);
    note('driveBox',     this.driveBoxEditor?.selected);
    note('terrainShape', this.terrainShapeEditor?.selected);
    note('obstacle',     this.obstacleEditor?.selected);
    note('decal', this.decalEditor?.selected);
    note('decoration',   this.decorationsEditor?._selected);
    note('trackSign',    this.trackSignEditor?.selected);
    note('startPosition', this.startPositionEditor?.selected);
    note('trackLight',   this.trackLightEditor?.selected);
    note('actionZone',   this.actionZoneEditor?._selected);
    note('aiPath',       this.aiPathEditor?.selected);
    note('terrainPath',  this.terrainPathEditor?.selected);
    note('meshGridPoint',   this.meshGridEditor?.selectedPoint);
    note('meshGridActive',  this.meshGridEditor?.activeFeature);
    note('bridgeMeshActive', this.bridgeMeshEditor?.activeFeature);
    note('polyWallPoint',   this.polyWallEditor?.selectedPoint);
    note('polyHillPoint',   this.polyHillEditor?.selectedPoint);
    note('polyCurbPoint',   this.polyCurbEditor?.selectedPoint);
    note('tunnelPoint',     this.tunnelEditor?.selectedPoint);
    return {
      selectedType:  this._editorStore?.selectedType ?? null,
      heldSelections: held,
      mouseDragActive: !!this._mouseDrag,
      dragHoldTarget: this._dragHoldTarget?.name ?? null,
    };
  }

  /**
   * Log why a pointer-down did not (re)select a gizmo. Filter the browser
   * console for "[gizmo-diag]" to see these. Set `window.__gizmoDiag = false`
   * to silence.
   */
  _logGizmoDiag(reason, pickedMesh) {
    if (typeof window !== 'undefined' && window.__gizmoDiag === false) return;
    console.debug('[gizmo-diag]', reason, {
      picked: pickedMesh?.name ?? null,
      ...this._selectionStateSnapshot(),
    });
  }

  /**
   * Select through a point-editor's onPointerDown (poly wall/hill/curb, mesh
   * grid, bridge mesh, action zone). Unlike the mesh editors routed through
   * _handleMeshSelection — which deselect everything before selecting — these
   * handlers set their own selection but leave other editors' selections intact,
   * so switching between features used to leave the previous gizmo highlighted
   * (heldSelections > 1). When the handler claims the click, clear every other
   * editor so exactly one feature stays selected.
   *
   * onPointerDown has already established the new selection, so snapshot and
   * restore the shared state it wrote before sweeping: several editors' deselect()
   * clear selectedType and _rawDragPos unconditionally (PolyHillEditor,
   * TrackSignEditor, DecorationsEditor) and would otherwise clobber the selection
   * we just made. Losing _rawDragPos left the next drag dereferencing null.
   */
  _selectViaPointEditor(editor, pickedMesh) {
    if (!editor?.onPointerDown(pickedMesh)) return false;
    const newType = this._editorStore?.selectedType ?? null;
    const newDragPos = this._rawDragPos;
    this._deselectOthers(editor);
    if (this._editorStore) this._editorStore.selectedType = newType;
    this._rawDragPos = newDragPos;
    return true;
  }

  /**
   * Re-sample every gizmo's height. Gizmo Y is a pure function of the feature +
   * the terrain under it (see gizmo-height.js), so after a terrain rebuild moves
   * the ground, replaying it lifts handles back out of whatever now covers them.
   */
  refreshGizmoHeights() {
    if (!this.isActive) return;
    this.checkpointEditor?.refreshGizmoHeights?.();
    for (const editor of this.subEditors) editor.refreshGizmoHeights?.();
  }

  /** Debounced refreshGizmoHeights — terrain rebuilds fire on every slider tick. */
  scheduleGizmoHeightRefresh(delayMs = 120) {
    if (!this.isActive) return;
    clearTimeout(this._gizmoHeightRefreshTimer);
    this._gizmoHeightRefreshTimer = setTimeout(() => {
      this._gizmoHeightRefreshTimer = null;
      this.refreshGizmoHeights();
    }, delayMs);
  }

  /** Deselect every sub-editor except `keep`. `keep === null` clears all — deselectAll delegates here. */
  _deselectOthers(keep) {
    if (this.checkpointEditor !== keep) this.checkpointEditor.deselect();
    for (const editor of this.subEditors) {
      if (editor !== keep) editor.deselect?.();
    }
  }

  _handleMeshSelection(clickedMesh, editor, selectFn = null) {
    const featureData = editor.findByMesh(clickedMesh);
    if (!featureData) return false;
    const wasSelected = editor.selected === featureData;
    if (!wasSelected) {
      this.deselectAll();
      (selectFn ?? ((data) => editor.select(data)))(featureData);
    }
    return true;
  }

  _handleWaypointSelection(clickedMesh, pickedPoint, editor, selectedType, addPointButton = null, pointerButton = null) {
    if (clickedMesh) {
      const waypoint = editor.findByMesh(clickedMesh);
      if (waypoint) {
        if (editor.selected === waypoint) {
          this._aiPathMouseDownSelectedWaypoint = clickedMesh;
          this._aiPathMouseDownMoved = false;
          this._aiPathMouseDownType = selectedType;
          if (this._editorStore) this._editorStore.selectedType = selectedType;
          return true;
        }

        this.deselectAll();
        editor.select(waypoint);
        if (this._editorStore) this._editorStore.selectedType = selectedType;
        return true;
      }
    }

    if (pickedPoint && (addPointButton == null || pointerButton === addPointButton)) {
      editor.addPoint(pickedPoint.x, pickedPoint.z);
      return true;
    }

    return false;
  }

  /**
   * Poly wall / poly curb placement-mode click handling. Right-click drops a new
   * control point at the terrain location; left-click selects an existing point.
   * Returns true if the click was consumed. Mirrors _handleWaypointSelection but
   * uses the poly editors' point-selection interface (onPointerDown / addPoint).
   */
  _handlePolyPlacement(pickResult, button, editor) {
    if (button === 2) {
      const p = pickResult.pickedPoint ?? this._pointerWorldXZ();
      if (p) {
        editor.addPoint(p.x, p.z);
        return true;
      }
      return false;
    }
    return editor.onPointerDown(pickResult.pickedMesh ?? null);
  }

  handlePointerDown(pointerInfo) {
    if (!this.isActive) return;
    
    if (pointerInfo.type === PointerEventTypes.POINTERDOWN) {
      const pickResult = this.scene.pick(this.scene.pointerX, this.scene.pointerY);
      const wasSelectedTarget = this._isSelectedGizmoTarget(pickResult?.pickedMesh ?? null);

      if (wasSelectedTarget) {
        // Click landed on the already-selected gizmo → kept for dragging. If
        // this fires when you believe nothing is selected, an editor is holding
        // a stale selection (see heldSelections in the log).
        this._logGizmoDiag('click on already-selected gizmo → kept selection (no-op)', pickResult?.pickedMesh);
        return;
      }

      // Decal stamp mode: click to stamp on the surface under the cursor —
      // unless the click landed on an already-placed decal (or its handle), in
      // which case select it for editing instead (otherwise stamp mode swallows
      // every click before selection logic ever runs).
      if (this._editorStore?.selectedType === 'decal') {
        const existing = this.decalEditor.findByMesh(pickResult.pickedMesh ?? null);
        if (existing) {
          this.decalEditor.select(existing);
          return;
        }
        this.decalEditor.stamp();
        return;
      }

      // Panel-open editing modes (aiPath / terrainPath / polyWall / polyCurb).
      // Each consumes its own gestures: right-click terrain adds a point/waypoint,
      // clicking one of its own handles (re)selects it. Anything the mode does NOT
      // claim — another object's gizmo, or empty terrain — falls through to the
      // generic dispatch below so the click can switch selection (gizmo) or arm a
      // camera pan while keeping the current selection (terrain). This keeps mode
      // clicks behaving identically to non-mode clicks instead of getting stuck.
      if (this._editorStore?.selectedType === 'aiPath') {
        if (this._handleWaypointSelection(pickResult.pickedMesh, pickResult.pickedPoint, this.aiPathEditor, 'aiPath', 2, pointerInfo.event.button)) return;
      } else if (this._editorStore?.selectedType === 'terrainPath') {
        if (this._handleWaypointSelection(pickResult.pickedMesh, pickResult.pickedPoint, this.terrainPathEditor, 'terrainPath', 2, pointerInfo.event.button)) return;
      } else if (this._editorStore?.selectedType === 'polyWall') {
        if (this._handlePolyPlacement(pickResult, pointerInfo.event.button, this.polyWallEditor)) return;
      } else if (this._editorStore?.selectedType === 'polyCurb') {
        if (this._handlePolyPlacement(pickResult, pointerInfo.event.button, this.polyCurbEditor)) return;
      } else if (this._editorStore?.selectedType === 'tunnel') {
        if (this._handlePolyPlacement(pickResult, pointerInfo.event.button, this.tunnelEditor)) return;
      }

      if (pickResult.hit && pickResult.pickedMesh) {
        const clickedMesh = pickResult.pickedMesh;

        // Mesh grid control points take priority. Use a dedicated pick limited
        // to the grid's own spheres so the pickable ground mesh can't occlude
        // the handles; fall back to the generic pick (which also deselects when
        // clicking away from any sphere).
        if (this.meshGridEditor) {
          const mgSphere = this.meshGridEditor.pickControlPoint();
          if (this._selectViaPointEditor(this.meshGridEditor, mgSphere ?? clickedMesh)) return;
        }

        // Bridge mesh control points
        if (this.bridgeMeshEditor) {
          const bmSphere = this.bridgeMeshEditor.pickControlPoint();
          if (this._selectViaPointEditor(this.bridgeMeshEditor, bmSphere ?? clickedMesh)) return;
        }

        // Poly wall / hill / curb control points. Each uses a dedicated pick
        // limited to its own spheres so the pickable ground mesh can't occlude
        // a half-buried handle.
        for (const ed of [this.polyWallEditor, this.polyHillEditor, this.polyCurbEditor, this.tunnelEditor]) {
          if (!ed) continue;
          if (this._selectViaPointEditor(ed, ed.pickControlPoint() ?? clickedMesh)) return;
        }

        // Action zone center/point handles
        if (this._selectViaPointEditor(this.actionZoneEditor, clickedMesh)) return;

        // Terrain shape center/point handles
        if (this._selectViaPointEditor(this.terrainShapeEditor, clickedMesh)) return;

        // Decal center/point handles (+ clicking the baked decal itself)
        if (this._selectViaPointEditor(this.decalEditor, clickedMesh)) return;

        // Start-position marker handle + its grid slot pads
        if (this._selectViaPointEditor(this.startPositionEditor, clickedMesh)) return;

        const clickHandlers = [
          { editor: this.checkpointEditor },
          { editor: this.hillEditor },
          { editor: this.squareHillEditor },
          { editor: this.driveBoxEditor },
          { editor: this.obstacleEditor },
          { editor: this.decorationsEditor },
          { editor: this.trackSignEditor },
          { editor: this.trackLightEditor },
        ];

        for (const handler of clickHandlers) {
          if (this._handleMeshSelection(clickedMesh, handler.editor, handler.selectFn)) return;
        }

        // Check if clicked mesh is an AI / terrain path waypoint.
        if (this._handleWaypointSelection(clickedMesh, null, this.aiPathEditor, 'aiPath', null, pointerInfo.event.button)) return;
        if (this._handleWaypointSelection(clickedMesh, null, this.terrainPathEditor, 'terrainPath', null, pointerInfo.event.button)) return;

        const isObstaclePlacementActive = !!this._editorStore?.obstacle?.placementActive;
        if (pointerInfo.event.button === 2 && isObstaclePlacementActive) {
          const placementPoint = pickResult.pickedPoint ?? this._pointerWorldXZ();
          if (placementPoint) {
            this.addObstacleAt(placementPoint.x, placementPoint.z);
          }
          return;
        }
        // Clicked something no editor claimed (terrain, etc.). This is a
        // pan candidate (drag pans the camera) but keeps the current selection —
        // a plain click no longer deselects. If you clicked a gizmo and expected
        // it to select, the picked mesh below is what the ray actually hit (e.g.
        // "ground" occluding a buried gizmo).
        this._logGizmoDiag('click hit a mesh but no editor claimed it → keep selection (pan candidate)', clickedMesh);
      }
    }
  }

  // ─── Checkpoint thin wrappers (delegated to CheckpointEditor) ──────────────

  deselectCheckpoint() { this.checkpointEditor.deselect(); }
  deleteSelectedCheckpoint() { this.checkpointEditor.deleteSelected(); }
  duplicateSelectedCheckpoint() { this.checkpointEditor.duplicateSelected(); }

  // ─── Terrain Shape Editing (delegated to TerrainShapeEditor) ─────────────

  addTerrainEntity()                     { this.terrainShapeEditor.addEntity(); }
  deselectTerrainShape()           { this.terrainShapeEditor.deselect(); }
  duplicateSelectedTerrainShape()  { this.terrainShapeEditor.duplicateSelected(); }
  deleteSelectedTerrainShape()     { this.terrainShapeEditor.deleteSelected(); }

  get selectedTerrainRect()  { return this.terrainShapeEditor.selected?.feature.shape === 'rect'   ? this.terrainShapeEditor.selected : null; }
  get selectedTerrainCircle(){ return this.terrainShapeEditor.selected?.feature.shape === 'circle' ? this.terrainShapeEditor.selected : null; }

  toggleAddMenu()     { this._editorStore.toggleAddMenu(); }
  hideAddMenu()       { this._editorStore.closeAddMenu(); }

  addMeshGridEntity()   { this.meshGridEditor?.addMeshGridFeature(); this.hideAddMenu(); }
  addPolyWallEntity()   { this.polyWallEditor?.addPolyWallFeature(); this.hideAddMenu(); }
  addPolyHillEntity()   { this.polyHillEditor?.addPolyHillFeature(); this.hideAddMenu(); }
  addPolyCurbEntity()   { this.polyCurbEditor?.addPolyCurbFeature(); this.hideAddMenu(); }
  addTunnelEntity()     { this.tunnelEditor?.addTunnelFeature(); this.hideAddMenu(); }
  
  /**
   * Add a new checkpoint at camera target position
   */
  addCheckpoint() { this.checkpointEditor.addEntity(); }

  // ─── Checkpoint Properties (delegated to CheckpointEditor) ─────────────────

  shiftCheckpointOrder(direction)  { this.checkpointEditor.shiftOrder(direction); }

  // ─── Grid Snapping ────────────────────────────────────────────────────────

  /**
   * Round a world-space coordinate to the current snap grid, if snap is on.
   * `padding` widens the clamp beyond the track perimeter — used to let poly
   * walls reach into the surrounding dead space (see EDITOR_DEAD_SPACE_REACH).
   */
  _snap(v, axis = null, padding = 0) {
    const { snapEnabled, snapSize } = this._editorStore;

    // Determine dynamic boundaries from current track
    let clampMax = 80;
    if (this.currentTrack) {
      if (axis === 'x') clampMax = (this.currentTrack.width ?? 160) / 2;
      else if (axis === 'z') clampMax = (this.currentTrack.depth ?? 160) / 2;
      else clampMax = Math.max(this.currentTrack.width ?? 160, this.currentTrack.depth ?? 160) / 2;
    }
    clampMax += padding;

    const clamped = Math.max(-clampMax, Math.min(clampMax, v));
    return snapEnabled ? Math.round(clamped / snapSize) * snapSize : clamped;
  }

  // ─── Quick Test ───────────────────────────────────────────────────────────

  quickTestTrack() {
    rebuild.quickTestTrack?.();
  }

  rebuildScene() {
    rebuild.editorScene?.();
  }

  // ─── Hill Editing (delegated to HillEditor) ──────────────────────────────

  addHillEntity() { this.hillEditor.addEntity(); }
  deselectHill() { this.hillEditor.deselect(); }
  duplicateSelectedHill() { this.hillEditor.duplicateSelected(); }
  deleteSelectedHill() { this.hillEditor.deleteSelected(); }

  // ─── Square Hill Editing (delegated to SquareHillEditor) ─────────────────

  addSquareHillEntity()          { this.squareHillEditor.addEntity(); }
  deselectSquareHill()           { this.squareHillEditor.deselect(); }
  deleteSelectedSquareHill()     { this.squareHillEditor.deleteSelected(); }
  duplicateSelectedSquareHill()  { this.squareHillEditor.duplicateSelected(); }

  get selectedSquareHill()       { return this.squareHillEditor.selected; }

  // ─── Vue Bridge — change methods called by Pinia store actions ──────────────────

  /**
   * Generic panel-property route: (panelKey, prop) dispatches to the matching
   * change<Panel><Prop> method — e.g. ('hill', 'radiusX') → changeHillRadiusX.
   * The store's setFeatureProp calls this after mirroring the value into panel
   * state; scripts/check-panel-bindings.mjs statically verifies every panel
   * binding resolves to a real method.
   */
  setFeatureProp(panelKey, prop, val) {
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    this[`change${cap(panelKey)}${cap(prop)}`]?.(val);
  }

  changeCheckpointWidth(val) { this.checkpointEditor.changeWidth(val); }
  changeCheckpointHeading(degrees) { this.checkpointEditor.changeHeading(degrees); }
  changeCheckpointAlternative(val) { this.checkpointEditor.changeAlternative(val); }
  changeCheckpointJokerLap(val) { this.checkpointEditor.changeJokerLap(val); }

  changeHillRadius(val) { this.hillEditor.changeRadius(val); }
  changeHillRadiusX(val) { this.hillEditor.changeRadiusX(val); }
  changeHillRadiusZ(val) { this.hillEditor.changeRadiusZ(val); }
  changeHillRotation(val) { this.hillEditor.changeAngle(val); }
  changeHillHeight(val) { this.hillEditor.changeHeight(val); }
  changeHillWaterLevelOffset(val) { this.hillEditor.changeWaterLevelOffset(val); }
  changeHillTerrainType(name) { this.hillEditor.changeTerrainType(name); }
  changeHillBlendWidth(val) { this.hillEditor.changeBlendWidth(val); }
  changeHillEdgeShape(val) { this.hillEditor.changeEdgeShape(val); }
  changeHillFlatTop(val) { this.hillEditor.changeFlatTop(val); }
  changeHillJitter(val) { this.hillEditor.changeJitter(val); }
  rerollHillJitter() { this.hillEditor.rerollJitter(); }

  changeTrackDefaultTerrain(name) {
    const key = Object.keys(TERRAIN_TYPES).find(k => TERRAIN_TYPES[k].name === name);
    if (!key) return;
    this.saveSnapshot();
    this.currentTrack.defaultTerrainType = TERRAIN_TYPES[key];
    rebuild.terrainGrid?.();
    rebuild.terrainTexture?.(false, { wear: false, normals: false });
    rebuild.normalMap?.();
    this._syncTrackSettingsPanel();
  }

  changeTrackBorderTerrain(name) {
    const key = Object.keys(TERRAIN_TYPES).find(k => TERRAIN_TYPES[k].name === name);
    if (!key) return;
    this.saveSnapshot();
    this.currentTrack.borderTerrainType = TERRAIN_TYPES[key];
    rebuild.terrainGrid?.();
    rebuild.terrainTexture?.(false, { wear: false, normals: false });
    rebuild.normalMap?.();
    this._syncTrackSettingsPanel();
    // The outskirt plain fades to the border terrain, and that target is a
    // uniform rather than something the terrain bake carries.
    this._refreshOutskirtsTerrain(name);
  }

  /** Retarget the outskirt plain's outside-fade at a terrain type by name. */
  async _refreshOutskirtsTerrain(name) {
    const material = this.scene?.getMaterialByName(OUTSKIRTS_MATERIAL_NAME);
    if (!material) return;
    const { setTerrainOutsideType } = await import('../shaders/ground-shader.js');
    setTerrainOutsideType(material, name);
  }

  // Track id slug: lowercase, spaces → underscores, drop any other non-slug
  // characters. Underscores are preserved and no trailing/leading trim is done
  // so the field stays editable mid-word (otherwise the controlled input would
  // strip a just-typed separator on every keystroke).
  _slugifyTrackId(str) {
    return (str ?? '')
      .toLowerCase()
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9_]+/g, '');
  }

  changeTrackName(name) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    // Keep the raw value (including spaces) so names like "Desert Run" are
    // typable; only the export path applies the "Untitled Track" fallback.
    this.currentTrack.name = name ?? '';
    // Track id automatically follows the name.
    this.currentTrack.id = this._slugifyTrackId(name);
    this._syncTrackSettingsPanel();
  }

  changeTrackId(id) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.id = this._slugifyTrackId(id);
    this._syncTrackSettingsPanel();
  }

  changeTrackHidden(hidden) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.hidden = !!hidden;
    this._syncTrackSettingsPanel();
  }

  changeTrackDirtChunks(enabled) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.dirtChunks = !!enabled;
    this._syncTrackSettingsPanel();
    this._refreshDirtChunks();
  }

  changeTrackGrassBlades(enabled) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.grassBlades = !!enabled;
    this._syncTrackSettingsPanel();
    this._refreshGrassBlades();
  }

  changeTrackOobDeadSpace(enabled) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.oobDeadSpace = !!enabled;
    this._syncTrackSettingsPanel();
  }

  /** Tracks whose terrain only works one way (Mesa Madness) opt out here rather
   *  than through per-feature overrides — the whole track is excluded from
   *  reverse selection, not just individually adjusted. */
  changeTrackAllowReverse(enabled) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.allowReverse = !!enabled;
    this._syncTrackSettingsPanel();
  }

  /** Arena tracks that want the old 4-corner stadium floodlight day look (no
   *  sun) opt in here; every other track defaults to the single directional
   *  sun. Re-dispatches display-settings so the editor preview updates live,
   *  same mechanism as the night toggle. */
  changeTrackStadiumLighting(enabled) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.stadiumLighting = !!enabled;
    this._syncTrackSettingsPanel();
    this._refreshStadiumLighting();
  }

  _refreshStadiumLighting() {
    this.trackLightEditor.setNight(this._nightPreview);
    window.dispatchEvent(new CustomEvent('offroad:display-settings-changed', {
      detail: loadDisplaySettings(),
    }));
  }

  /** Editor-only night-mode preview. Night is a per-race setting, not a track
   *  property — this just lights the scene so track lights can be authored. Not
   *  persisted; not on undo/redo. */
  toggleNightPreview(on) {
    this._nightPreview = !!on;
    if (this._editorStore) this._editorStore.nightPreview = this._nightPreview;
    applyNightMode(this.scene, this._nightPreview);
    this.trackLightEditor.setNight(this._nightPreview);
  }

  /** Patch the perimeter-wall settings and rebuild the perimeter in place.
   *  Done in place (rather than via Rebuild Scene, which reloads the track from
   *  storage) so the change shows immediately without dropping unsaved edits. */
  changeTrackBorderWall(patch) {
    if (!this.currentTrack || !this.scene) return;
    this.saveSnapshot(true);
    this.currentTrack.borderWall = {
      ...resolveBorderWall(this.currentTrack),
      ...patch,
    };
    this._syncTrackSettingsPanel();
    // Toggling the wall also toggles the ground's border-edge jitter (it has to
    // stay flat to meet the outskirt plain), so the ground mesh is re-displaced.
    if ('enabled' in patch) rebuild.terrainGrid?.();
    this._refreshPerimeter();
  }

  /** Rebuild the perimeter walls and the outskirt plain from current settings. */
  _refreshPerimeter() {
    if (!this.scene) return;
    buildBorderWalls(this.scene, this.currentTrack);
    buildOutskirts(this.scene, this.currentTrack, this.scene.metadata?.driveSurfaceManager ?? null);
  }

  /** Dispose any existing dirt-chunk meshes/materials and regenerate if enabled.
   *  Done in place so the toggle is instant (a full scene rebuild reloads the
   *  track from storage and would drop the unsaved setting change). */
  _refreshDirtChunks() {
    if (!this.scene) return;
    for (const mesh of this.scene.meshes.slice()) {
      if (typeof mesh?.name === 'string' && mesh.name.startsWith('dirtChunk_')) mesh.dispose();
    }
    for (const mat of this.scene.materials.slice()) {
      if (typeof mat?.name === 'string' && mat.name.startsWith('dirtChunkMat_')) mat.dispose();
    }
    if (this.currentTrack.dirtChunks !== false) {
      scatterDirtChunks(this.scene, this.currentTrack);
    }
  }

  /** Dispose any existing grass-blade meshes/material and regenerate if enabled.
   *  In place, so the toggle is instant. Async (the OBJ load), fire-and-forget. */
  _refreshGrassBlades() {
    if (!this.scene) return;
    for (const mesh of this.scene.meshes.slice()) {
      if (typeof mesh?.name === 'string' && mesh.name.startsWith('grassBlade_')) mesh.dispose();
    }
    for (const mat of this.scene.materials.slice()) {
      if (mat?.name === 'grassBladeMat') mat.dispose();
    }
    if (this.currentTrack.grassBlades !== false) {
      scatterGrassBlades(this.scene, this.currentTrack).catch((err) =>
        console.warn('[GrassBlades] scatter failed:', err),
      );
    }
  }

  changeTrackPackId(packId) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    // Pack ids are slugs like track ids; empty means "no pack".
    const slug = this._slugifyTrackId(packId);
    this.currentTrack.packId = slug || null;
    this._syncTrackSettingsPanel();
  }

  _normalizeTrackDimension(value, fallback = 160) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.max(80, Math.min(320, Math.round(numeric)));
  }

  changeTrackWidth(val) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.width = this._normalizeTrackDimension(val, this.currentTrack.width ?? 160);
    rebuild.terrainGrid?.();
    rebuild.terrainTexture?.();
    this._syncTrackSettingsPanel();
    this._refreshPerimeter();
  }

  changeTrackDepth(val) {
    if (!this.currentTrack) return;
    this.saveSnapshot(true);
    this.currentTrack.depth = this._normalizeTrackDimension(val, this.currentTrack.depth ?? 160);
    rebuild.terrainGrid?.();
    rebuild.terrainTexture?.();
    this._syncTrackSettingsPanel();
    this._refreshPerimeter();
  }

  addDriveBoxEntity()               { this.driveBoxEditor.addEntity(); }
  deselectDriveBox()                { this.driveBoxEditor.deselect(); }
  deleteSelectedDriveBox()          { this.driveBoxEditor.deleteSelected(); }
  duplicateSelectedDriveBox()       { this.driveBoxEditor.duplicateSelected(); }
  changeDriveBoxWidth(val)          { this.driveBoxEditor.changeWidth(val); }
  changeDriveBoxDepth(val)          { this.driveBoxEditor.changeDepth(val); }
  changeDriveBoxRotation(val)       { this.driveBoxEditor.changeRotation(val); }
  changeDriveBoxHeight(val)         { this.driveBoxEditor.changeHeight(val); }
  changeDriveBoxHeightAtMin(val)    { this.driveBoxEditor.changeHeightMin(val); }
  changeDriveBoxHeightAtMax(val)    { this.driveBoxEditor.changeHeightMax(val); }
  changeDriveBoxSlopeMode(sloped)   { this.driveBoxEditor.changeMode(sloped); }
  changeDriveBoxSolidBase(val)      { this.driveBoxEditor.changeSolidBase(val); }
  changeDriveBoxThickness(val)      { this.driveBoxEditor.changeThickness(val); }
  changeDriveBoxLayerId(val)        { this.driveBoxEditor.changeLayerId(val); }
  changeDriveBoxColor(val)          { this.driveBoxEditor.changeColor(val); }
  changeDriveBoxSideColor(val)      { this.driveBoxEditor.changeSideColor(val); }
  changeDriveBoxLegs(val)           { this.driveBoxEditor.changeLegs(val); }
  changeDriveBoxReverseMode(val)    { this.driveBoxEditor.changeReverseMode(val); }

  changeSquareHillWidth(val)        { this.squareHillEditor.changeWidth(val); }
  changeSquareHillDepth(val)        { this.squareHillEditor.changeDepth(val); }
  changeSquareHillTransition(val)   { this.squareHillEditor.changeTransition(val); }
  changeSquareHillEdgeShape(val)    { this.squareHillEditor.changeEdgeShape(val); }
  changeSquareHillJitter(val)       { this.squareHillEditor.changeJitter(val); }
  rerollSquareHillJitter()          { this.squareHillEditor.rerollJitter(); }
  changeSquareHillAngle(val)        { this.squareHillEditor.changeAngle(val); }
  changeSquareHillHeight(val)       { this.squareHillEditor.changeHeight(val); }
  changeSquareHillWaterLevelOffset(val) { this.squareHillEditor.changeWaterLevelOffset(val); }
  changeSquareHillHeightMin(val)    { this.squareHillEditor.changeHeightMin(val); }
  changeSquareHillHeightMax(val)    { this.squareHillEditor.changeHeightMax(val); }
  changeSquareHillMode(sloped)      { this.squareHillEditor.changeMode(sloped); }
  changeSquareHillTerrainType(name) { this.squareHillEditor.changeTerrainType(name); }
  changeSquareHillBlendWidth(val)   { this.squareHillEditor.changeBlendWidth(val); }
  changeSquareHillReverseMode(val)  { this.squareHillEditor.changeReverseMode(val); }

  changeTerrainShapeShape(val)     { this.terrainShapeEditor.changeShape(val); }
  changeTerrainShapeWidth(val)    { this.terrainShapeEditor.changeWidth(val); }
  changeTerrainShapeDepth(val)    { this.terrainShapeEditor.changeDepth(val); }
  changeTerrainShapeRotation(val) { this.terrainShapeEditor.changeRotation(val); }
  changeTerrainShapeBlendWidth(val) { this.terrainShapeEditor.changeBlendWidth(val); }
  changeTerrainShapeTerrainType(n) { this.terrainShapeEditor.changeTerrainType(n); }
  changeTerrainShapeRoughness(val) { this.terrainShapeEditor.changeRoughness(val); }
  insertTerrainShapePoint()        { this.terrainShapeEditor.insertPoint(); }
  deleteTerrainShapePoint()        { this.terrainShapeEditor.deletePoint(); }

  // ─── Obstacle Editing (delegated to ObstacleEditor) ─────────────────────

  addObstacleEntity() {
    this.deselectAll();
    if (this._editorStore) {
      this._editorStore.selectedType = 'obstacle';
      this._editorStore.obstacle.placementActive = true;
    }
    this.hideAddMenu();
  }
  addObstacleAt(x, z) {
    this.obstacleEditor.addEntityAt(x, z);
  }
  changeObstacleType(val) {
    this.obstacleEditor.changeType(val);
  }
  changeObstacleScale(val) {
    this.obstacleEditor.changeScale(val);
  }
  changeObstacleCount(val) {
    this.obstacleEditor.changeCount(val);
  }
  changeObstacleRotation(val) {
    this.obstacleEditor.changeRotation(val);
  }
  changeObstacleWeight(val) {
    this.obstacleEditor.changeWeight(val);
  }
  changeObstacleColor(val) {
    this.obstacleEditor.changeColor(val);
  }
  resetObstacleDefaults() {
    this.obstacleEditor.resetToDefaults();
  }
  closeObstacle() {
    if (this._editorStore) {
      this._editorStore.obstacle.placementActive = false;
      if (this._editorStore.selectedType === 'obstacle') this._editorStore.selectedType = null;
    }
    this.obstacleEditor.deselect();
  }
  deleteSelectedObstacle()         { this.obstacleEditor.deleteSelectedObstacle(); }

  get selectedObstacle()           { return this.obstacleEditor.selected; }

  // ─── Decorations Editing ─────────────────────────────────────────────────
  // Every decoration (flag, banner string, tent, tree, …) goes through the same
  // two channels: pick a kind, then set any control the descriptor exposes.

  addDecorationEntity()            { this.decorationsEditor.addEntity(); }
  duplicateSelectedDecoration()    { return this.decorationsEditor.duplicateSelected(); }
  deleteSelectedDecoration()       { return this.decorationsEditor.deleteSelected(); }
  deselectDecoration()             { this.decorationsEditor.deselect(); }
  changeDecorationType(id)         { this.decorationsEditor.changeType(id); }
  changeDecorationProp(prop, val)  { this.decorationsEditor.changeProp(prop, val); }

  deselectAll() {
    this._clearDragHoldTimer();
    // decalEditor.deselect() only clears a selected placed decal; its
    // stamp mode is a separate state closed explicitly (Esc / X), not here.
    this._deselectOthers(null);
  }

  // ── Poly Wall Vue bridge methods ──
  changePolyWallRadius(val)          { this.polyWallEditor.changePolyWallRadius(val); }
  changePolyWallSmoothing(val)       { this.polyWallEditor.changePolyWallSmoothing(val); }
  changePolyWallHeight(val)          { this.polyWallEditor.changePolyWallHeight(val); }
  changePolyWallCollisionHeight(val) { this.polyWallEditor.changePolyWallCollisionHeight(val); }
  changePolyWallThickness(val)       { this.polyWallEditor.changePolyWallThickness(val); }
  changePolyWallClosed(val)          { this.polyWallEditor.changePolyWallClosed(val); }
  changePolyWallFence(val)           { this.polyWallEditor.changePolyWallFence(val); }
  changePolyWallColors(colors)       { this.polyWallEditor.changePolyWallColors(colors); }
  insertPolyWallPoint()         { this.polyWallEditor.insertPolyWallPoint(); }
  deletePolyWallPoint()         { this.polyWallEditor.deleteSelectedPoint(); }
  deletePolyWall()              { this.polyWallEditor.deletePolyWall(); }
  duplicatePolyWall()           { this.polyWallEditor.duplicatePolyWall(); }
  deselectPolyWall()            { this.polyWallEditor.deselectPoint(); }
  closePolyWall() {
    this.polyWallEditor.deselectPoint();
    // Remove the wall if empty; otherwise revert its (still-visible) points to
    // the transparent/normal material so closing doesn't leave them stuck solid.
    if (!this.polyWallEditor.discardActiveIfEmpty()) this.polyWallEditor.deactivate();
    if (this._editorStore) this._editorStore.selectedType = null;
  }

  // ── Poly Hill Vue bridge methods ──
  changePolyHillRadius(val)     { this.polyHillEditor.setPointRadius(val); }
  changePolyHillHeight(val)     { this.polyHillEditor.setHeight(val); }
  changePolyHillWidth(val)      { this.polyHillEditor.setWidth(val); }
  changePolyHillTerrainType(val){ this.polyHillEditor.setTerrainType(val); }
  changePolyHillBlendWidth(val) { this.polyHillEditor.setBlendWidth(val); }
  changePolyHillEdgeShape(val)  { this.polyHillEditor.setEdgeShape(val); }
  changePolyHillJitter(val)     { this.polyHillEditor.setJitter(val); }
  rerollPolyHillJitter()        { this.polyHillEditor.rerollJitter(); }
  changePolyHillWaterLevelOffset(val) { this.polyHillEditor.setWaterLevelOffset(val); }
  changePolyHillClosed(val)     { this.polyHillEditor.setClosed(val); }
  changePolyHillFilled(val)     { this.polyHillEditor.setFilled(val); }
  changePolyHillEndTaper(val)   { this.polyHillEditor.setEndTaper(val); }
  insertPolyHillPoint()         { this.polyHillEditor.insertPointAfter(); }
  deletePolyHillPoint()         { this.polyHillEditor.deleteSelectedPoint(); }
  deletePolyHill()              { this.polyHillEditor.deletePolyHill(); }
  duplicatePolyHill()           { this.polyHillEditor.duplicatePolyHill(); }
  deselectPolyHill()            { this.closePolyHill(); }
  /** polyHill has no point-placement mode, so closing the panel just ends the edit. */
  closePolyHill() {
    this.polyHillEditor.deselect();
    if (this._editorStore) this._editorStore.selectedType = null;
  }

  // ── Track Sign Vue bridge methods ──
  addStartPositionEntity()          { this.startPositionEditor.addEntity(); }
  deselectStartPosition()           { this.startPositionEditor.deselect(); }
  deleteStartPosition()             { this.startPositionEditor.deleteSelected(); }
  changeStartPositionMode(val)      { this.startPositionEditor.changeMode(val); }
  setStartPositionPole()            { this.startPositionEditor.setPole(); }
  resetStartPositionLayout()        { this.startPositionEditor.resetLayout(); }
  changeStartPositionRotation(val)  { this.startPositionEditor.changeRotation(val); }
  changeStartPositionSlotRotation(val) { this.startPositionEditor.changeSlotRotation(val); }
  changeStartPositionColumns(val)   { this.startPositionEditor.changeColumns(val); }
  changeStartPositionColSpacing(val){ this.startPositionEditor.changeColSpacing(val); }
  changeStartPositionRowSpacing(val){ this.startPositionEditor.changeRowSpacing(val); }

  addTrackSignEntity()         { this.trackSignEditor.addEntity(); }
  deselectTrackSign()          { this.trackSignEditor.deselect(); }
  changeTrackSignName(val)     { this.trackSignEditor.changeName(val); }
  changeTrackSignRotation(val) { this.trackSignEditor.changeRotation(val); }
  changeTrackSignContentType(val) { this.trackSignEditor.changeContentType(val); }
  changeTrackSignBrandImage(val) { this.trackSignEditor.changeBrandImage(val); }
  changeTrackSignLogoScale(val) { this.trackSignEditor.changeLogoScale(val); }
  changeTrackSignBackground(val) { this.trackSignEditor.changeBackground(val); }
  changeTrackSignPrimaryColor(val) { this.trackSignEditor.changePrimaryColor(val); }
  changeTrackSignScale(val) { this.trackSignEditor.changeScale(val); }
  changeTrackSignHeightOffset(val) { this.trackSignEditor.changeHeightOffset(val); }
  changeTrackSignWidth(val) { this.trackSignEditor.changeWidth(val); }
  deleteTrackSign()            { this.trackSignEditor.deleteSelected(); }
  duplicateTrackSign()         { this.trackSignEditor.duplicateSelected(); }

  // ── Track Light Vue bridge methods ──
  addTrackLightEntity()          { this.trackLightEditor.addEntity(); }
  deselectTrackLight()           { this.trackLightEditor.deselect(); }
  changeTrackLightHeight(val)    { this.trackLightEditor.changeHeight(val); }
  changeTrackLightSpread(val)    { this.trackLightEditor.changeSpread(val); }
  changeTrackLightIntensity(val) { this.trackLightEditor.changeIntensity(val); }
  changeTrackLightColor(val)     { this.trackLightEditor.changeColor(val); }
  changeTrackLightTilt(val)      { this.trackLightEditor.changeTilt(val); }
  changeTrackLightRotation(val)  { this.trackLightEditor.changeRotation(val); }
  deleteTrackLight()             { this.trackLightEditor.deleteSelected(); }
  duplicateTrackLight()          { this.trackLightEditor.duplicateSelected(); }

  // ── Action Zone Vue bridge methods ──
  addActionZoneEntity()           { this.actionZoneEditor.addEntity(); }
  deselectActionZone()            { this.actionZoneEditor.deselect(); }
  changeActionZoneRadius(val)     { this.actionZoneEditor.changeRadius(val); }
  changeActionZoneType(val)       { this.actionZoneEditor.changeZoneType(val); }
  changeActionZoneShape(val)      { this.actionZoneEditor.changeShape(val); }
  changeActionZoneBoostStrength(val) { this.actionZoneEditor.changeBoostStrength(val); }
  changeActionZoneBoostDuration(val) { this.actionZoneEditor.changeBoostDuration(val); }
  changeActionZoneSlowStrength(val) { this.actionZoneEditor.changeSlowStrength(val); }
  changeActionZoneFireworkCount(val) { this.actionZoneEditor.changeFireworkCount(val); }
  changeActionZoneFireworkHeight(val) { this.actionZoneEditor.changeFireworkHeight(val); }
  changeActionZoneHeading(degrees) { this.actionZoneEditor.changeHeading(degrees); }
  changeActionZoneFireworkMode(val) { this.actionZoneEditor.changeFireworkMode(val); }
  changeActionZoneFireworkDuration(val) { this.actionZoneEditor.changeFireworkDuration(val); }
  changeActionZoneFireworkColor(val) { this.actionZoneEditor.changeFireworkColor(val); }
  previewActionZoneFireworks()    { this.actionZoneEditor.previewFireworks(); }
  insertActionZonePoint()         { this.actionZoneEditor.insertPoint(); }
  deleteActionZonePoint()         { this.actionZoneEditor.deletePoint(); }
  deleteActionZone()              { this.actionZoneEditor.deleteSelected(); }
  duplicateActionZone()           { this.actionZoneEditor.duplicateSelected(); }

  // ── Poly Curb Vue bridge methods ──
  changePolyCurbRadius(val)  { this.polyCurbEditor?.changePolyCurbRadius(val); }
  changePolyCurbHeight(val)  { this.polyCurbEditor?.changePolyCurbHeight(val); }
  changePolyCurbWidth(val)   { this.polyCurbEditor?.changePolyCurbWidth(val); }
  changePolyCurbClosed(val)  { this.polyCurbEditor?.changePolyCurbClosed(val); }
  changePolyCurbColors(colors) { this.polyCurbEditor?.changePolyCurbColors(colors); }
  insertPolyCurbPoint()      { this.polyCurbEditor?.insertPolyCurbPoint(); }
  deletePolyCurbPoint()      { this.polyCurbEditor?.deletePolyCurbPoint(); }
  deletePolyCurb()           { this.polyCurbEditor?.deletePolyCurb(); }
  duplicatePolyCurb()        { this.polyCurbEditor?.duplicatePolyCurb(); }
  deselectPolyCurb()         { this.polyCurbEditor?.deselectPolyCurb(); }
  changeTunnelWidth(val)     { this.tunnelEditor?.changeTunnelWidth(val); }
  changeTunnelHeight(val)    { this.tunnelEditor?.changeTunnelHeight(val); }
  changeTunnelCover(val)     { this.tunnelEditor?.changeTunnelCover(val); }
  changeTunnelFloorTerrain(val) { this.tunnelEditor?.changeTunnelFloorTerrain(val); }
  changeTunnelRadius(val)    { this.tunnelEditor?.changeTunnelRadius(val); }
  changeTunnelFloorY(val)    { this.tunnelEditor?.changeTunnelFloorY(val); }
  changeTunnelFloorAuto(val) { this.tunnelEditor?.changeTunnelFloorAuto(val); }
  insertTunnelPoint()        { this.tunnelEditor?.insertTunnelPoint(); }
  deleteTunnelPoint()        { this.tunnelEditor?.deleteTunnelPoint(); }
  deleteTunnel()             { this.tunnelEditor?.deleteTunnel(); }
  duplicateTunnel()          { this.tunnelEditor?.duplicateTunnel(); }
  closeTunnel() {
    this.tunnelEditor?.deselectPoint();
    if (this.tunnelEditor && !this.tunnelEditor.discardActiveIfEmpty()) this.tunnelEditor.deactivate();
    if (this._editorStore) this._editorStore.selectedType = null;
  }

  closePolyCurb() {
    this.polyCurbEditor?.deselectPoint();
    // Remove the curb if empty; otherwise revert its (still-visible) points to
    // the transparent/normal material so closing doesn't leave them stuck solid.
    if (this.polyCurbEditor && !this.polyCurbEditor.discardActiveIfEmpty()) this.polyCurbEditor.deactivate();
    if (this._editorStore) this._editorStore.selectedType = null;
  }

  // ── Mesh grid bridge ─────────────────────────────────────────────────────
  changeMeshGridSmoothing(v) {
    if (this.meshGridEditor?.activeFeature) {
      this.meshGridEditor.activeFeature.smoothing = v;
      rebuild.terrain?.(this.meshGridEditor.activeFeature);
    }
  }
  changeMeshGridAngle(v)        { this.meshGridEditor?.setAngle(v); }
  changeMeshGridFalloff(v)      { this.meshGridEditor?.setFalloff(v); }
  changeMeshGridStepSize(v)     { if (this.meshGridEditor) this.meshGridEditor.stepSize = v; }
  setMeshGridPointHeight(v)     { this.meshGridEditor?.setPointHeightFromStore(v); }
  meshGridAdjustUp()            { if (this.meshGridEditor) this.meshGridEditor.adjustHeight(this.meshGridEditor.stepSize); }
  meshGridAdjustDown()          { if (this.meshGridEditor) this.meshGridEditor.adjustHeight(-this.meshGridEditor.stepSize); }
  applyMeshGridChanges(c, r, w, d) { this.meshGridEditor?.applyGridChanges(c, r, w, d); }
  flattenMeshGrid()             { this.meshGridEditor?.flattenGrid(); }
  deleteMeshGrid()              { this.meshGridEditor?.deleteMeshGrid(); }
  duplicateMeshGrid()           { this.meshGridEditor?.duplicateMeshGrid(); }
  closeMeshGrid() {
    this.meshGridEditor?.deselectPoint();
    if (this._editorStore) this._editorStore.selectedType = null;
  }

  // ── Bridge Mesh bridge methods ────────────────────────────────────────────
  addBridgeMeshEntity()              { this.bridgeMeshEditor?.addBridgeMeshFeature(); this.hideAddMenu(); }
  changeBridgeMeshStepSize(v)        { if (this.bridgeMeshEditor) this.bridgeMeshEditor.stepSize = v; }
  setBridgeMeshPointHeight(v)        { this.bridgeMeshEditor?.setPointHeight(v); }
  changeBridgeMeshRotation(v) {
    if (!this.bridgeMeshEditor?.activeFeature) return;
    this.saveSnapshot();
    this.bridgeMeshEditor.activeFeature.rotation = v;
    this.bridgeMeshEditor._updateGizmoPositions?.();
    rebuild.bridgeMesh?.(this.bridgeMeshEditor.activeFeature);
  }
  bridgeMeshAdjustUp()               { if (this.bridgeMeshEditor) this.bridgeMeshEditor.adjustHeight(this.bridgeMeshEditor.stepSize); }
  bridgeMeshAdjustDown()             { if (this.bridgeMeshEditor) this.bridgeMeshEditor.adjustHeight(-this.bridgeMeshEditor.stepSize); }
  applyBridgeMeshChanges(c, r, w, d) { this.bridgeMeshEditor?.applyGridChanges(c, r, w, d); }
  changeBridgeMeshThickness(v) {
    if (!this.bridgeMeshEditor?.activeFeature) return;
    this.saveSnapshot();
    this.bridgeMeshEditor.activeFeature.thickness = Math.max(0.1, v);
    rebuild.bridgeMesh?.(this.bridgeMeshEditor.activeFeature);
  }
  changeBridgeMeshSmoothing(v) {
    if (!this.bridgeMeshEditor?.activeFeature) return;
    this.saveSnapshot(true);
    this.bridgeMeshEditor.activeFeature.smoothing = Math.max(0, Math.min(1, v));
    rebuild.bridgeMesh?.(this.bridgeMeshEditor.activeFeature);
  }
  changeBridgeMeshLayerId(v) {
    if (!this.bridgeMeshEditor?.activeFeature) return;
    this.saveSnapshot();
    const nextLayerId = Math.max(0, Math.round(v));
    // Keep legacy `level` mirrored for backward-compatible consumers.
    this.bridgeMeshEditor.activeFeature.layerId = nextLayerId;
    this.bridgeMeshEditor.activeFeature.level = nextLayerId;
    rebuild.bridgeMesh?.(this.bridgeMeshEditor.activeFeature);
  }
  // Top face. 'terrain' clears the color (terrain-blend look); a hex sets flat diffuse.
  changeBridgeMeshColor(v) {
    const feature = this.bridgeMeshEditor?.activeFeature;
    if (!feature) return;
    this.saveSnapshot();
    if (v === 'terrain') delete feature.color;
    else feature.color = v;
    rebuild.bridgeMesh?.(feature);
  }
  // Sides + bottom. Always written explicitly (including 'terrain') so the sides
  // can keep the terrain look while the top is colored; only a feature that has
  // never set it falls back to the top material.
  changeBridgeMeshSideColor(v) {
    const feature = this.bridgeMeshEditor?.activeFeature;
    if (!feature) return;
    this.saveSnapshot();
    feature.sideColor = v;
    rebuild.bridgeMesh?.(feature);
  }
  /**
   * 'active' (default, unchanged), 'rotate180' (turned to face the oncoming
   * direction — the ramp case), 'remove' (dropped in reverse — a jump with no
   * reverse landing, in place of a track-wide Allow Reverse veto), or 'only'
   * (dropped in forward — a feature that exists only when racing backwards).
   */
  changeBridgeMeshReverseMode(v) {
    const feature = this.bridgeMeshEditor?.activeFeature;
    if (!feature) return;
    this.saveSnapshot();
    delete feature.forwardOnly;
    delete feature.reverseOverride;
    delete feature.reverseOnly;
    if (v === 'remove') {
      feature.forwardOnly = true;
    } else if (v === 'only') {
      feature.reverseOnly = true;
    } else if (v === 'rotate180') {
      feature.reverseOverride = { rotation: ((feature.rotation ?? 0) + 180) % 360 };
    }
    rebuild.bridgeMesh?.(feature);
  }
  flattenBridgeMesh()                { this.bridgeMeshEditor?.flattenBridgeMesh(); }
  deleteBridgeMesh()                 { this.bridgeMeshEditor?.deleteBridgeMesh(); }
  duplicateBridgeMesh()              { this.bridgeMeshEditor?.duplicateBridgeMesh(); }
  closeBridgeMesh() {
    this.bridgeMeshEditor?.deselect?.();
    if (this._editorStore) this._editorStore.selectedType = null;
  }

  // ── Decal helper methods (one editor, any surface) ───────────────────────
  setDecalManager(manager) {
    this.decalManager = manager;
    this.decalEditor.setDecalManager(manager);
    // Editor mode disposes the runtime decoration / obstacle managers and builds
    // its own visuals, so attached decals must resolve against the sub-editors.
    manager.setAttachResolver((attachTo) =>
      attachTo?.kind === 'obstacle'
        ? this.obstacleEditor.findById(attachTo.id)
        : this.decorationsEditor.findById(attachTo.id));
    // Rebuild decals: the ones built during buildScene parented to the now-gone
    // runtime props and were disposed with them.
    manager.clearAll();
    for (const feature of this.currentTrack?.features ?? []) {
      if (feature.type === 'decal') manager.createDecal(feature);
    }
  }

  /** Provide the scene's shadow generator so editor decorations can cast shadows. */
  setShadows(shadows) {
    this._shadows = shadows ?? null;
  }

  openDecalStamp()  { this.decalEditor.open(); }
  closeDecalStamp() { this.decalEditor.close(); }

  setDecalShape(v)     { this.decalEditor.setShape(v); }
  setDecalCount(v)     { this.decalEditor.setCount(v); }
  setDecalOutline(v)   { this.decalEditor.setOutline(v); }
  setDecalColor(v)     { this.decalEditor.setColor(v); }
  setDecalText(v)      { this.decalEditor.setText(v); }
  setDecalBrand(v)     { this.decalEditor.setBrand(v); }
  setDecalRotation(v)  { this.decalEditor.setRotation(v); }
  setDecalOpacity(v)   { this.decalEditor.setOpacity(v); }
  setDecalWidth(v)     { this.decalEditor.setWidth(v); }
  setDecalHeight(v)    { this.decalEditor.setHeight(v); }
  setDecalLinkScale(v) { this.decalEditor.setLinkScale(v); }
  setDecalThickness(v) { this.decalEditor.setThickness(v); }

  // Editing a placed decal (selected via click) — shares the 'decal' panel
  // slice; selectedType ('decal' vs 'decalEdit') distinguishes stamp from edit.
  deselectDecal()            { this.decalEditor.deselect(); }
  deleteSelectedDecal()      { this.decalEditor.deleteSelected(); }
  duplicateSelectedDecal()   { this.decalEditor.duplicateSelected(); }
  changeDecalWidth(v)     { this.decalEditor.changeWidth(v); }
  changeDecalHeight(v)    { this.decalEditor.changeHeight(v); }
  changeDecalLinkScale(v) { this.decalEditor.setLinkScale(v); }
  changeDecalRotation(v)  { this.decalEditor.changeRotation(v); }
  changeDecalOpacity(v)   { this.decalEditor.changeOpacity(v); }
  changeDecalCount(v)     { this.decalEditor.changeCount(v); }
  changeDecalOutline(v)   { this.decalEditor.changeOutline(v); }
  changeDecalColor(v)     { this.decalEditor.changeColor(v); }
  changeDecalText(v)      { this.decalEditor.changeText(v); }
  changeDecalBrand(v)     { this.decalEditor.changeBrand(v); }
  changeDecalRadius(v)    { this.decalEditor.changeRadius(v); }
  changeDecalThickness(v) { this.decalEditor.changeThickness(v); }
  changeDecalReverseMode(v) { this.decalEditor.changeReverseMode(v); }
  insertDecalPoint()     { this.decalEditor.insertPoint(); }
  deleteDecalPoint()     { this.decalEditor.deletePoint(); }

  // ── AI Path helper methods ───────────────────────────────────────────────
  openAiPath() {
    if (this._editorStore) {
      this._editorStore.selectedType = 'aiPath';
      this.aiPathEditor.deselect();
      this._syncAiPathPanel();
    }
  }

  closeAiPath() {
    this.aiPathEditor.deselect();
    if (this._editorStore) this._editorStore.selectedType = null;
  }

  // ── AI Path Vue bridge methods ────────────────────────────────────────────
  insertAiWaypointEntity() {
    this.aiPathEditor.insertAfterSelected();
    this.hideAddMenu();
    this._syncAiPathPanel();
  }
  deleteAiWaypoint()   { this.aiPathEditor.deleteSelected(); }
  clearAiPath()        { this.aiPathEditor.clearAll(); }
  editMainAiPath()             { this.aiPathEditor.editMainPath(); }
  createAiPathBranchFromSelected() { this.aiPathEditor.createBranchFromSelected(); }
  selectAiPathBranch(branchId) { this.aiPathEditor.selectBranch(branchId); }
  setActiveAiPathBranchJoker(val) { this.aiPathEditor.setActiveBranchJoker(val); }
  setActiveAiPathBranchWeight(weight) { this.aiPathEditor.setActiveBranchWeight(weight); }
  setActiveAiPathBranchRejoinIndex(index) { this.aiPathEditor.setActiveBranchRejoinIndex(index); }
  deleteActiveAiPathBranch()   { this.aiPathEditor.deleteActiveBranch(); }
  changeAiPathWearEnabled(val)      { this._updateAiPathWear({ enabled: !!val }, false); }
  changeAiPathWearWidth(val)        { this._updateAiPathWear({ width: val }, true); }
  changeAiPathWearIntensity(val)    { this._updateAiPathWear({ intensity: val }, true); }
  changeAiPathWearLaneSpacing(val)  { this._updateAiPathWear({ laneSpacing: val }, true); }
  changeAiPathWearPathWander(val)      { this._updateAiPathWear({ pathWander: val }, true); }
  changeAiPathWearEdgeSoftness(val) { this._updateAiPathWear({ edgeSoftness: val }, true); }
  changeAiPathWearSecondaryPathCount(val) { this._updateAiPathWear({ secondaryPathCount: Math.max(0, Math.round(val)) }, true); }
  changeAiPathWearSecondaryPathStrength(val) { this._updateAiPathWear({ secondaryPathStrength: val }, true); }
  changeAiPathWearSecondaryPathSpacing(val) { this._updateAiPathWear({ secondaryPathSpacing: val }, true); }

  // ── Terrain Path helper methods ──────────────────────────────────────────

  closeTerrainPath() {
    this.terrainPathEditor.deselect();
    this.terrainPathEditor.discardActiveIfEmpty();
    if (this._editorStore) this._editorStore.selectedType = null;
  }

  // ── Terrain Path Vue bridge methods ──────────────────────────────────────
  addTerrainPathEntity() {
    this.terrainPathEditor.createNewPath();
    if (this._editorStore) this._editorStore.selectedType = 'terrainPath';
    this.hideAddMenu();
    this.terrainPathEditor.syncPanel();
  }
  deleteTerrainPathWaypoint()   { this.terrainPathEditor.deleteSelected(); }
  insertTerrainPathWaypoint()   { this.terrainPathEditor.insertAfterSelected(); }
  duplicateTerrainPath()        { this.terrainPathEditor.duplicateActivePath(); }
  deleteTerrainPath()           { this.terrainPathEditor.clearActivePath(); }
  changeTerrainPathWidth(val)          { this.terrainPathEditor.changeWidth(val); }
  changeTerrainPathBlendWidth(val)     { this.terrainPathEditor.changeBlendWidth(val); }
  changeTerrainPathCornerRadius(val)   { this.terrainPathEditor.changeCornerRadius(val); }
  changeTerrainPathClosed(val)         { this.terrainPathEditor.setClosed(val); }
  changeTerrainPathRoughness(val)      { this.terrainPathEditor.changeRoughness(val); }
  changeTerrainPathTerrainType(name)   { this.terrainPathEditor.changeTerrainType(name); }

  /**
   * Dispose of the controller
   */
  dispose() {
    this.deactivate();
  }

  toggleGizmosVisible() {
    this.setGizmosVisible(!this.gizmosVisible);
  }

  /**
   * Frame the whole track from an overhead tilt (matching the in-game
   * "screenshot" camera angle), hide the editor gizmos, and produce a square
   * 1200×1200 PNG of the clean track.
   *
   * The camera solve below consistently frames wider than intended — Babylon's
   * effective field of view at render time doesn't match what the projection
   * matrix reports here — so rather than keep chasing that discrepancy we
   * capture at CAPTURE×CAPTURE and take the middle SIZE×SIZE. CAPTURE/SIZE is
   * therefore the zoom factor: raise CAPTURE to crop in tighter, lower it to
   * pull back. No rescaling happens, so the output is native pixels.
   * Restores the camera + gizmos after.
   */
  async captureTrackScreenshot({ download = true, persistTrack = true } = {}) {
    const engine = this.scene.getEngine();
    const camera = this.camera;
    const SIZE = 1200;
    const CAPTURE = 1800;

    const savedPos = camera.position.clone();
    const savedTarget = camera.getTarget().clone();
    const savedGizmos = this.gizmosVisible;

    this.setGizmosVisible(false);

    // Force the engine square for the duration of the shot. Babylon derives
    // the camera projection from the engine's aspect ratio rather than the
    // render target's, so without this the framing drifts with the browser
    // window — the same track came out cropped in a squarish window and
    // postage-stamped in a wide one. Square here makes it repeatable, which
    // is what lets a fixed crop factor work.
    const savedWidth = engine.getRenderWidth();
    const savedHeight = engine.getRenderHeight();
    engine.setSize(CAPTURE, CAPTURE);

    const width = this.currentTrack?.width ?? 160;
    const depth = this.currentTrack?.depth ?? 160;
    const maxDim = Math.max(width, depth);

    // Corners of the track volume (ground rect + boundary-wall height) used to
    // solve the framing.
    const wallTop = maxDim * 0.08;
    const corners = [];
    for (const sx of [-1, 1])
      for (const sz of [-1, 1])
        for (const y of [0, wallTop])
          corners.push(new Vector3(sx * width / 2, y, sz * depth / 2));

    // Same overhead tilt as the in-game screenshot camera, aimed at the centre
    // of the track.
    const dir = new Vector3(0, 0.78, -0.80).normalize();
    const target = new Vector3(0, 0, 0);
    const place = (offset) => {
      camera.position.copyFrom(target).addInPlace(offset);
      camera.setTarget(target);
      const view = camera.getViewMatrix(true);
      return corners.map(c => Vector3.TransformCoordinates(c, view));
    };

    // Half-angle tangents read off the projection matrix (for a perspective
    // matrix m[0] = 1/tanH, m[5] = 1/tanV) rather than derived from
    // camera.fov, so this stays correct whatever the fovMode.
    const proj = camera.getProjectionMatrix(true);
    const tanH = 1 / proj.m[0];
    const tanV = 1 / proj.m[5];

    // Dollying back along `dir` leaves camera-space x/y untouched and adds a
    // constant to z, so the distance needed to fit the track horizontally
    // solves in one step.
    let pts = place(dir.scale(maxDim));
    const back = Math.max(0, ...pts.map(p => Math.abs(p.x) / tanH - p.z));
    pts = place(dir.scale(maxDim + back));

    // Centre vertically: shifting camera + target along the camera's up vector
    // slides everything the opposite way in camera space.
    const ndcY = pts.map(p => p.y / (p.z * tanV));
    const mid = (Math.min(...ndcY) + Math.max(...ndcY)) / 2;
    const avgZ = pts.reduce((s, p) => s + p.z, 0) / pts.length;
    // Camera-local up (world up with the view direction removed), so the shift
    // is a pure vertical slide in camera space.
    const fwd = dir.scale(-1);
    const camUp = new Vector3(0, 1, 0).subtract(fwd.scale(fwd.y)).normalize();
    target.addInPlace(camUp.scale(mid * tanV * avgZ));
    place(dir.scale(maxDim + back));

    const name = this.currentTrack?.id || this.currentTrack?.name || 'track';
    try {
      // No fileName → resolves with the PNG data-URL instead of downloading.
      const rendered = await Tools.CreateScreenshotUsingRenderTargetAsync(
        engine, camera, { width: CAPTURE, height: CAPTURE }, 'image/png', 4, true,
      );
      const dataUrl = await this._cropToSquare(rendered, SIZE);
      await this._saveTrackImage(`${name}.png`, dataUrl, persistTrack);
      if (download) {
        const link = document.createElement('a');
        link.href = dataUrl;
        link.download = `${name}.png`;
        link.click();
      }
    } catch (e) {
      console.warn('[Editor] Screenshot failed:', e);
    } finally {
      engine.setSize(savedWidth, savedHeight);
      engine.resize(true);
      camera.position.copyFrom(savedPos);
      camera.setTarget(savedTarget);
      this.setGizmosVisible(savedGizmos);
    }
  }

  /**
   * Take the centre `size`×`size` pixels of a rendered screenshot. Pure crop,
   * no rescaling — the caller renders larger than it needs and this trims the
   * surplus evenly off all four sides, which zooms the framing in by
   * (render size / size).
   */
  async _cropToSquare(dataUrl, size) {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode screenshot'));
      el.src = dataUrl;
    });

    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    canvas.getContext('2d').drawImage(
      img, (img.width - size) / 2, (img.height - size) / 2, size, size,
      0, 0, size, size,
    );
    return canvas.toDataURL('image/png');
  }

  /**
   * Store a freshly captured screenshot as this track's image so the track
   * carousel picks it up without a rebuild: the thumbnail goes into TrackStore
   * (IndexedDB) under `<filename>`, and the track JSON is updated
   * to reference it. A track that is already saved only gets its
   * `image` field patched, so capturing a screenshot never commits unsaved
   * edits behind the user's back.
   *
   * `persistTrack` is false when the caller is a save that is about to write
   * the track itself — it already knows the right storage key, which is not
   * necessarily `currentTrack.id`, so writing here too would risk a stray entry.
   */
  async _saveTrackImage(filename, dataUrl, persistTrack = true) {
    if (!this.currentTrack) return;
    try {
      await storeTrackImage(filename, dataUrl);
      this.currentTrack.image = filename;

      // The key the track is actually filed under, which is only the same as
      // `currentTrack.id` once a save has moved it there — patching by id after
      // a rename would file a stray copy under the new id and leave the real
      // entry untouched.
      const openKey = this.menuManager?.selectedTrack;
      const key = (openKey && openKey !== 'new') ? openKey : this.currentTrack.id;
      if (!persistTrack || !key) return;
      const stored = getTrackJson(key);
      if (stored) {
        const data = JSON.parse(stored);
        data.image = filename;
        setTrackJson(key, JSON.stringify(data, null, 2));
      } else {
        setTrackJson(key, this.currentTrack.toJSON());
      }
    } catch (e) {
      console.warn('[Editor] Failed to store track image:', e);
    }
  }

  setGizmosVisible(visible) {
    this.gizmosVisible = visible;
    if (this._editorStore) this._editorStore.gizmosVisible = visible;

    const setMeshVisibility = (item, props) => {
      for (const prop of props) {
        const mesh = item?.[prop];
        if (mesh && typeof mesh.isVisible === 'boolean') mesh.isVisible = visible;
      }
    };

    const setListVisibility = (items, props) => {
      for (const item of items || []) setMeshVisibility(item, props);
    };

    // The highlight mesh for hills and square hills is selected-only,
    // so do not force all of those meshes visible on a global gizmo toggle.
    setListVisibility(this.hillEditor?.meshes, ['node', 'sphere']);
    setListVisibility(this.squareHillEditor?.meshes, ['node', 'sphere']);
    setListVisibility(this.driveBoxEditor?.meshes, ['sphere']);
    // Terrain shapes have no overlay mesh — only a handle sphere (below).
    setListVisibility(this.obstacleEditor?.meshes, ['node', 'mesh']);

    // Editors whose features carry a GizmoHandle sphere.
    for (const ed of [this.terrainShapeEditor, this.trackSignEditor, this.trackLightEditor,
                      this.decorationsEditor, this.decalEditor,
                      this.startPositionEditor]) {
      ed?.setHandlesVisible?.(visible);
    }

    if (this.checkpointManager) {
      for (const cp of this.checkpointManager.checkpointMeshes || []) {
        if (cp.handle) cp.handle.isVisible = visible;
      }
    }

    if (this.meshGridEditor) {
      if (visible) {
        this.meshGridEditor._updatePointVisibility?.();
      } else {
        for (const p of this.meshGridEditor.pointMeshes || []) {
          if (p.mesh) p.mesh.isVisible = false;
        }
      }
      for (const ls of this.meshGridEditor.lineSystems || []) ls.isVisible = visible;
    }

    if (this.actionZoneEditor) {
      for (const z of this.actionZoneEditor.zones || []) {
        if (z.cyl) z.cyl.isVisible = visible;
        if (z.handle) z.handle.isVisible = visible;
        for (const p of z.pointHandles || []) {
          if (p) p.isVisible = visible;
        }
        if (z.lineSystem) z.lineSystem.isVisible = visible;
      }
    }

    // polyWall / polyHill / polyCurb share PolyPointEditor's handle pooling.
    this.polyWallEditor?.setHandlesVisible?.(visible);
    this.polyHillEditor?.setHandlesVisible?.(visible);
    this.polyCurbEditor?.setHandlesVisible?.(visible);
    this.tunnelEditor?.setHandlesVisible?.(visible);

    if (this.aiPathEditor) {
      for (const h of this.aiPathEditor.handles || []) {
        if (h.mesh) h.mesh.isVisible = visible;
      }
      if (this.aiPathEditor.lineMesh) this.aiPathEditor.lineMesh.isVisible = visible;
      // Alternate/branch path lines (teal) live in a separate list.
      for (const lm of this.aiPathEditor.lineMeshes || []) lm.isVisible = visible;
    }

    if (this.bridgeMeshEditor) {
      if (visible) {
        // Restore selection-aware visibility (corners + selected points show).
        for (const l of this.bridgeMeshEditor.lineSystems || []) {
          if (l.mesh) l.mesh.isVisible = true;
        }
        for (const c of this.bridgeMeshEditor.centerGizmos || []) {
          this.bridgeMeshEditor._updateVisibilityForFeature?.(c.featureRef);
        }
      } else {
        for (const p of this.bridgeMeshEditor.pointMeshes || []) {
          if (p.mesh) p.mesh.isVisible = false;
        }
        for (const c of this.bridgeMeshEditor.centerGizmos || []) {
          if (c.mesh) c.mesh.isVisible = false;
        }
        for (const l of this.bridgeMeshEditor.lineSystems || []) {
          if (l.mesh) l.mesh.isVisible = false;
        }
      }
    }

    if (this.terrainPathEditor) {
      for (const h of this.terrainPathEditor.handles || []) {
        if (h.mesh) h.mesh.isVisible = visible;
      }
      for (const lm of this.terrainPathEditor.lineMeshes?.values() ?? []) {
        lm.isVisible = visible;
      }
    }

    if (this.hillEditor?.selected?.mesh) {
      this.hillEditor.selected.mesh.isVisible = visible;
    }
    if (this.squareHillEditor?.selected?.sphere) {
      this.squareHillEditor.selected.sphere.isVisible = visible;
    }
    if (this.driveBoxEditor?.selected?.sphere) {
      this.driveBoxEditor.selected.sphere.isVisible = visible;
    }
  }
}
