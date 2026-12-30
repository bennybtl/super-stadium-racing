import { VertexBuffer } from "@babylonjs/core";
import { EditorController } from "../editor/EditorController.js";
import { DebugManager } from "../managers/DebugManager.js";
import { buildScene } from "./SceneBuilder.js";
import { BaseMode } from "./BaseMode.js";
import rebuild, { reset as resetRebuild } from "../editor/editor-rebuild.js";
import {
  updateTerrainIdTexture,
  applySteepGrassTerrainRemap,
  applySteepWaterTerrainRemap,
} from "../world/terrain-utils.js";
import { bakeShoreMask } from "../world/shoreline.js";
import { bakePaintedPuddleMask } from "../world/puddles.js";
import { trackLoader } from "../managers/TrackLoader.js";

/**
 * EditorMode – track editing interface.
 *
 * Builds a scene via SceneBuilder (ground, walls, checkpoints visible for
 * editing), activates EditorController for camera/tool interaction, and
 * exposes terrain-rebuild helpers on `window` for editor tools to call.
 */
export class EditorMode extends BaseMode {
  constructor(controller) {
    super(controller);
    this.editorController = null;
    this.debugManager = null;
    this._onEditorDebugKeyDown = null;
    this._cancelRebuilds = [];
  }

  async setup({ trackKey }) {
    const { engine, menuManager } = this.controller;

    const {
      scene,
      camera,
      currentTrack,
      terrainManager,
      ground,
      rebakeTerrainTexture,
      terrainIdTex,
      pixelsPerCell,
      compositeNormalMap,
      checkpointManager,
      wallManager,
      shadows,
      obstacleManager,
      trackSignManager,
      trackLightManager,
      decorationManager,
      bridgeMeshManager,
      tunnelManager,
      steepSlopeColliderManager,
      decalManager,
      driveSurfaceManager,
      paintedPlants,
      refreshOutskirts,
    } = await buildScene(engine, trackKey, { editable: true });

    // Dispose runtime ObstacleManager stacks – the ObstacleEditor creates
    // its own pickable gizmo cylinders. The real Obstacle objects have
    // physics bodies and disc meshes that are pickable by default, which
    // intercept raycasts and make existing stacks impossible to select.
    obstacleManager.dispose();

    // Dispose runtime TrackSignManager signs for the same reason — the
    // TrackSignEditor creates its own copies that are tracked for selection.
    trackSignManager.dispose();

    // Dispose runtime DecorationManager props — DecorationsEditor creates its own.
    decorationManager.dispose();

    // Dispose runtime TrackLightManager poles — TrackLightEditor creates its own.
    trackLightManager.dispose();

    this.scene = scene;
    scene.fogEnabled = false; // the camera and thumbnails go far enough out to be lost in it

    // -- Debug manager (collision geometry + panel in editor mode) --
    const debugManager = new DebugManager(scene);
    this.debugManager = debugManager;
    this._onEditorDebugKeyDown = (event) => {
      if (event.code !== 'Backslash' || event.repeat) return;
      debugManager.toggle();
      event.preventDefault();
    };
    window.addEventListener('keydown', this._onEditorDebugKeyDown);

    // -- Editor controller --
    const editorController = new EditorController(camera, scene);
    editorController.setShadows(shadows);
    editorController.activate(currentTrack, checkpointManager, menuManager);
    editorController.setDecalManager(decalManager);
    this.editorController = editorController;

    // -- Editor globals (used by editor tool UI) --
    rebuild.currentTrack = currentTrack;
    rebuild.currentScene = scene;

    // Whole-track rebuilds wait for a pause in the edits. `later` restarts the
    // wait, `now` runs at once, and teardown cancels whatever is still waiting.
    const debounced = (fn, delayMs) => {
      let timer = null;
      const cancel = () => { clearTimeout(timer); timer = null; };
      this._cancelRebuilds.push(cancel);
      return {
        cancel,
        now: () => { cancel(); fn(); },
        later: () => { cancel(); timer = setTimeout(fn, delayMs); },
      };
    };

    // Work that has to follow a terrain edit but not on every slider tick:
    //
    //  • Steep-slope colliders are consumed only by physics/collision, which does
    //    not run in the editor. Rebuilding them (thousands of getHeightAt samples
    //    + mesh churn) mid-drag is wasted work; the fresh race/test scene
    //    rebuilds its own colliders regardless.
    //  • The ground's picking acceleration describes the shape it had when the
    //    track loaded. Until it is rebuilt, `scene.pick` culls against the old
    //    terrain, so a ray aimed at a hill raised this session passes through
    //    it and reports the ground behind it — that is what dropped
    //    right-click-placed poly points past a slope. (TerrainQuery's height
    //    layer is refreshed on every rebuild instead; see rebuild.terrain.)
    const refreshAfterTerrainEdit = debounced(() => {
      driveSurfaceManager.refreshSurface(ground);
      steepSlopeColliderManager.rebuild();
      // Steep-slope normal overlays are baked from heights, so any height
      // edit stales them — not just the editors that remembered to ask.
      rebuild.normalMap?.();
      rebuild.plants(); // stand them on the new ground
    }, 300);

    // Dirty-region terrain updates: when the caller names the one feature that
    // changed, only vertices inside the union of its bounds at the previous
    // rebuild and now are re-queried (a slider drag touches a local patch, not
    // all ~4k vertices). The first rebuild for a feature is always full — we
    // have no record of where it reached before the mutation — which also
    // makes stale recorded bounds after undo/paste/load harmless.
    const _lastPatchBounds = new WeakMap();
    rebuild.terrain = (dirtyFeature = null) => {
      let region = null;
      if (dirtyFeature) {
        const bounds = currentTrack.getFeatureHeightBounds(dirtyFeature);
        const prev = _lastPatchBounds.get(dirtyFeature);
        if (bounds) _lastPatchBounds.set(dirtyFeature, bounds);
        if (bounds && prev) {
          region = {
            minX: Math.min(prev.minX, bounds.minX),
            maxX: Math.max(prev.maxX, bounds.maxX),
            minZ: Math.min(prev.minZ, bounds.minZ),
            maxZ: Math.max(prev.maxZ, bounds.maxZ),
          };
          region = currentTrack.expandHeightRegionForTunnels(region);
        }
      }
      patchGround(region);
    };
    // The same for ground whose painted roughness changed inside `region`. The
    // bumps fade out up to a metre beyond it.
    rebuild.terrainRegion = ({ minX, maxX, minZ, maxZ }) => patchGround(
      currentTrack.expandHeightRegionForTunnels({ minX: minX - 1, maxX: maxX + 1, minZ: minZ - 1, maxZ: maxZ + 1 }),
    );
    // Re-read the ground's heights inside `region`, or everywhere.
    const patchGround = (region) => {
      const positions = ground.getVerticesData(VertexBuffer.PositionKind);
      for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i];
        const z = positions[i + 2];
        if (region && (x < region.minX || x > region.maxX ||
                       z < region.minZ || z > region.maxZ)) continue;
        positions[i + 1] = currentTrack.getHeightAt(x, z);
      }
      ground.setVerticesData(VertexBuffer.PositionKind, positions);
      ground.createNormals(true);
      driveSurfaceManager.refreshLayer(ground);
      refreshAfterTerrainEdit.later();
      // The ground just moved under every gizmo placed against the old heights —
      // lift the handles back out (debounced; this runs on every slider tick).
      editorController.scheduleGizmoHeightRefresh();
    };

    // Re-read terrainManager.grid from the track, for the cells centred inside
    // `region` or for all of them.
    const readTerrainCells = (region = null) => {
      const worldWidth = terrainManager.worldWidth ?? terrainManager.gridSize;
      const worldDepth = terrainManager.worldDepth ?? terrainManager.gridSize;
      for (let row = 0; row < terrainManager.cellsPerSide; row++) {
        const worldZ = ((row + 0.5) / terrainManager.cellsPerSide) * worldDepth - worldDepth / 2;
        if (region && (worldZ < region.minZ || worldZ > region.maxZ)) continue;
        for (let col = 0; col < terrainManager.cellsPerSide; col++) {
          const worldX = ((col + 0.5) / terrainManager.cellsPerSide) * worldWidth - worldWidth / 2;
          if (region && (worldX < region.minX || worldX > region.maxX)) continue;
          terrainManager.grid[row * terrainManager.cellsPerSide + col] =
            currentTrack.getTerrainTypeAt(worldX, worldZ);
        }
      }
    };

    // Sync terrainManager.grid from the track. Costs up to ~250 ms, and only
    // the texture bakes read the grid here, so it runs with them, not per edit.
    const syncTerrainGrid = () => {
      readTerrainCells();
      bakePaintedPuddleMask(terrainManager, currentTrack);
      applySteepGrassTerrainRemap(terrainManager, currentTrack);
      applySteepWaterTerrainRemap(terrainManager, currentTrack);
    };

    // Rebuild the terrain grid and the texture buffers baked from it.
    // Callers that know their edit can't affect a pass may opt out of it via
    // `opts` — e.g. terrain-type edits skip the (expensive, type-independent)
    // wear bake, and aiPath/wear edits skip the grid/overlay resync. Flags from
    // calls that land in the same debounce window are unioned, so a broader
    // request is never dropped by a narrower one.
    const _pendingTexFlags = { grid: false, wear: false, overlays: false, normals: false };
    const _rebuildTerrainTextureNow = () => {
      const flags = { ..._pendingTexFlags };
      _pendingTexFlags.grid = _pendingTexFlags.wear = _pendingTexFlags.overlays = _pendingTexFlags.normals = false;
      console.debug('[EditorMode] rebuildTerrainTexture: re-baking...', flags);
      if (flags.grid) {
        syncTerrainGrid();
        bakeShoreMask(terrainManager, currentTrack);
        updateTerrainIdTexture(terrainIdTex, terrainManager);
        rebuild.plants('grass'); // takes its color from the terrain
        rebuild.outskirts();
        // A tunnel floor takes after the ground at its start.
        if (currentTrack.features.some((f) => f.type === 'tunnel')) rebuild.tunnel(null);
      }
      rebakeTerrainTexture({ wear: flags.wear, overlays: flags.overlays });
      if (flags.normals) rebuild.normalMap?.(true);
      console.debug('[EditorMode] rebuildTerrainTexture: done');
    };
    const terrainTextureBake = debounced(_rebuildTerrainTextureNow, 300);
    rebuild.terrainTexture = (immediate = false, opts = null) => {
      _pendingTexFlags.grid ||= opts?.grid ?? true;
      _pendingTexFlags.wear ||= opts?.wear ?? true;
      _pendingTexFlags.overlays ||= opts?.overlays ?? true;
      _pendingTexFlags.normals ||= opts?.normals ?? true;
      if (immediate) terrainTextureBake.now();
      else terrainTextureBake.later();
    };

    // Show a brush stroke as it is drawn: just the cells it touched. The bakes
    // that follow from the terrain type wait for rebuild.terrainTexture when the
    // stroke ends; one still waiting from the last stroke is held back until then,
    // or it would stall this one.
    rebuild.paint = (region) => {
      terrainTextureBake.cancel();
      readTerrainCells(region);
      updateTerrainIdTexture(terrainIdTex, terrainManager);
    };

    // The same for painted water, which lies on the terrain without changing it.
    rebuild.puddles = () => {
      bakePaintedPuddleMask(terrainManager, currentTrack);
      updateTerrainIdTexture(terrainIdTex, terrainManager);
    };

    // Match painted plants of one kind, or all of them, to the track.
    rebuild.plants = (kind) => paintedPlants.refresh(kind);

    // Match the plain past the track's edge to the track.
    const outskirtsBake = debounced(refreshOutskirts, 300);
    rebuild.outskirts = () => outskirtsBake.later();

    // Rebuild composite normal map from normal map decal features
    const _rebuildNormalMapNow = async () => {
      const normalMapDecals = currentTrack.features.filter(f => f.type === 'normalMapDecal');
      const { updateCompositeNormalMap } = await import('../shaders/ground-shader.js');
      const worldWidth = terrainManager.worldWidth ?? terrainManager.gridSize;
      const worldDepth = terrainManager.worldDepth ?? terrainManager.gridSize;
      await updateCompositeNormalMap(compositeNormalMap, scene, normalMapDecals, terrainManager, currentTrack, worldWidth, worldDepth);
    };
    const normalMapBake = debounced(_rebuildNormalMapNow, 300);
    rebuild.normalMap = (immediate = false) => {
      if (immediate) normalMapBake.now();
      else normalMapBake.later();
    };

    // Rebuild water meshes so level/position changes are visible immediately.
    // Water features are grouped into shared-level bodies, so an edit can move a
    // feature between groups and every body has to be rebuilt — there is nothing
    // meaningful to scope this to. Debounced like the other whole-track rebakes:
    // a full rebuild costs ~20ms on a water-heavy track, which is a dropped frame
    // if it runs on every pointermove of a drag.
    const _rebuildWaterNow = async () => {
      for (const mesh of scene.meshes.slice()) {
        if (!mesh?.name?.startsWith('water_')) continue;
        // Plain dispose: the water and foam materials are shared per scene, so
        // taking them down with a mesh would break every rebuild after this one.
        mesh.dispose();
      }
      const { buildWaterBodies } = await import('../objects/Water.js');
      const { createWaterDepthSampler, createMudDepthSampler } = await import('../objects/water-field.js');
      const { createWakeField } = await import('../managers/WakeFieldManager.js');
      if (scene.isDisposed) return; // the editor closed during the imports
      buildWaterBodies(currentTrack, scene);
      // Keep the shared depth queries in step with the surfaces they describe.
      scene.metadata.waterDepthAt = createWaterDepthSampler(currentTrack);
      scene.metadata.mudDepthAt = createMudDepthSampler(currentTrack);
      // Same for the wake field: its bounds come from the bodies that just moved.
      // It disposes the previous one, so this does not stack up observers.
      createWakeField(currentTrack, scene);
      // And the soaked ground round their edges.
      bakeShoreMask(terrainManager, currentTrack);
      updateTerrainIdTexture(terrainIdTex, terrainManager);
    };
    const waterRebuild = debounced(_rebuildWaterNow, 120);
    rebuild.water = (immediate = false) => {
      if (immediate) waterRebuild.now();
      else waterRebuild.later();
    };

    // Rebuild a specific polyWall (or all polyWalls if feature is null)
    rebuild.polyWall = (targetFeature) => {
      wallManager._walls = wallManager._walls.filter(w => {
        if (w._feature && (targetFeature === null || w._feature === targetFeature)) {
          w.dispose?.();
          return false;
        }
        return true;
      });
      for (const f of currentTrack.features) {
        if (f.type === 'polyWall') {
          if (targetFeature === null || f === targetFeature) {
            wallManager.createPolyWall(f);
          }
        }
      }
    };

    // Rebuild a specific polyCurb (or all polyCurbs if feature is null)
    rebuild.polyCurb = (targetFeature) => {
      wallManager._curbs = wallManager._curbs.filter(c => {
        if (c._feature && (targetFeature === null || c._feature === targetFeature)) {
          c.dispose?.();
          return false;
        }
        return true;
      });
      for (const f of currentTrack.features) {
        if (f.type === 'polyCurb') {
          if (targetFeature === null || f === targetFeature) {
            wallManager.createPolyCurb(f);
          }
        }
      }
    };

    // Rebuild a specific bridgeMesh (or all bridgeMesh features if null)
    rebuild.bridgeMesh = (targetFeature = null) => {
      bridgeMeshManager.rebuild(currentTrack.features, targetFeature);
    };

    // Rebuild a specific tunnel (or all tunnels if feature is null)
    rebuild.tunnel = (targetFeature = null) => {
      tunnelManager.rebuild(targetFeature);
    };

    // Rebuild a specific polyHill (or all polyHills if feature is null)
    rebuild.polyHill = (targetFeature = null) => {
      // PolyHill preview ribbon is disabled in editor mode.
      // Rebuild terrain mesh after height modifications
      rebuild.terrain?.(targetFeature);
    };

    // Hide racing HUD while in editor (it starts hidden; only UIManager.showRaceStatusPanel shows it)
    console.debug("[Editor] Track editor mode active");

    // -- Menu callbacks --
    menuManager.onEditorResume = () => menuManager.hideMenu();

    menuManager.onEditorSave = async () => {
      if (rebuild.currentTrack) {
        const openKey = (menuManager.selectedTrack && menuManager.selectedTrack !== 'new')
          ? menuManager.selectedTrack
          : null;
        const desiredKey = rebuild.currentTrack.id || 'custom';

        // The id in Track Settings IS the storage key, so a rename has to move
        // the entry. Without this a track keeps whatever key it was born with —
        // a new one is created as `New Track <stamp>`, so it stayed filed under
        // `new_track_<stamp>` forever no matter what the panel said.
        //
        // Built-in keys are exempt: their stored copy is an override of a
        // shipped track and has to stay under the shipped key to be found. And
        // an id already in use is never overwritten — the save falls back to the
        // existing key rather than clobbering another track.
        let saveKey = openKey ?? desiredKey;
        let renamedFrom = null;
        if (openKey && desiredKey !== openKey && !trackLoader.builtinKeys.has(openKey)) {
          if (trackLoader.builtinKeys.has(desiredKey) || trackLoader.hasStoredTrack(desiredKey)) {
            console.warn(
              `[Editor] Not renaming "${openKey}" to "${desiredKey}" — that id is already taken. ` +
              `Saved under "${openKey}".`
            );
          } else {
            saveKey = desiredKey;
            renamedFrom = openKey;
          }
        }
        // A track with no preview image yet gets one captured on its first
        // save, so it shows up in the selection carousel without the author
        // having to remember the screenshot button. No download here — that
        // only happens when the button is pressed explicitly. The capture
        // sets currentTrack.image, so the save below persists the reference.
        if (!rebuild.currentTrack.image) {
          await editorController.captureTrackScreenshot({ download: false, persistTrack: false });
        }
        trackLoader.saveTrackToStorage(saveKey, rebuild.currentTrack);
        // Write first, then drop the old entry — a failed write leaves the track
        // where it was rather than losing it between the two keys.
        if (renamedFrom) {
          trackLoader.removeTrack(renamedFrom);
          console.debug(`[Editor] Renamed saved track "${renamedFrom}" → "${saveKey}"`);
        }
        menuManager.selectedTrack = saveKey;
      }
      menuManager.hideMenu();
    };

    menuManager.onEditorExit = () => {
      menuManager.editorMode = false;
      menuManager.gameStarted = false;
      menuManager.hideMenu();
      this.controller.exit();
    };

    // Quick-test: hot-swap live track into loader, then switch to race for 1 lap.
    // RaceMode will return here when the player exits.
    rebuild.quickTestTrack = async () => {
      // Save first — switching modes discards unsaved editor changes.
      await menuManager.onEditorSave();
      const testKey = '__quicktest__';
      trackLoader.tracks.set(testKey, currentTrack);
      // Return to the key it was saved under: a new track was opened as 'new',
      // and a renamed one no longer exists under the key it was opened with.
      this.controller.goToTest({ trackKey: testKey, returnToEditor: menuManager.selectedTrack });
    };

    rebuild.editorScene = () => {
      const liveKey = '__editor_live__';
      trackLoader.tracks.set(liveKey, currentTrack);
      this.controller.goToEditor({ trackKey: liveKey, originalTrackKey: trackKey });
    };

    // -- Game loop --
    scene.onBeforeRenderObservable.add(() => {
      if (menuManager.isMenuActive() || document.hidden) return;
      const dt = engine.getDeltaTime() / 1000;
      editorController.update(dt);
      debugManager.updateCollisionDebugOnly();
    });

    return scene;
  }

  teardown() {
    if (this._onEditorDebugKeyDown) {
      window.removeEventListener('keydown', this._onEditorDebugKeyDown);
      this._onEditorDebugKeyDown = null;
    }
    if (this.debugManager) {
      this.debugManager.hide();
      this.debugManager = null;
    }
    if (this.editorController) {
      this.editorController.dispose?.();
      this.editorController = null;
    }

    // After the editor's own disposal, which can still ask for a rebuild: nothing
    // may fire against the scene being disposed.
    for (const cancel of this._cancelRebuilds) cancel();
    this._cancelRebuilds = [];
    resetRebuild();

    // (race HUD visibility is managed by UIManager / Pinia — nothing to restore here)

    super.teardown();
  }
}
