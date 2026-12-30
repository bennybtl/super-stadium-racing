import { Scene, Vector3, Color4, FreeCamera } from "@babylonjs/core";
import { installEffectLog } from "../utils/effect-log.js";
import { Track } from "../world/track.js";
import { CameraController } from "../managers/CameraController.js";
import { TrackSignManager } from "../managers/TrackSignManager.js";
import { TrackLightManager } from "../managers/TrackLightManager.js";
import { DecorationManager } from "../managers/DecorationManager.js";
import { isModelFeature } from "../decorations/decorations-registry.js";
import { DecalManager } from "../managers/DecalManager.js";
import { buildWaterBodies } from "../objects/Water.js";
import { createPrecipitation } from "../objects/Precipitation.js";
import { randomSeed } from "../sim/rng.js";
import { createSnowSurface } from "../objects/SnowSurface.js";
import { createWakeField } from "../managers/WakeFieldManager.js";
import { createWaterDepthSampler, createMudDepthSampler } from "../objects/water-field.js";
import { scatterDirtChunks } from "../objects/DirtChunks.js";
import { scatterGrassBlades } from "../objects/GrassBlades.js";
import { PaintedPlants } from "../objects/PaintedPlants.js";
import { OutskirtsPlants } from "../objects/OutskirtsPlants.js";
import { loadDisplaySettings, loadGameplaySettings } from "../settingsStorage.js";
import { createSceneLighting } from "./scene-lighting.js";
import { createGroundVisuals } from "./scene-ground.js";
import { SharedTireMarksManager } from "../managers/SharedTireMarksManager.js";
import { enableSimPhysics, buildSimTerrain, buildSimFeatures } from "../sim/sim-scene.js";
import { trackLoader } from "../managers/TrackLoader.js";

/**
 * Toggle a live scene between day and night lighting. Stashes the flag on
 * scene.metadata and re-runs the display-settings reconciliation (the listener
 * registered in scene-lighting.js reads scene.metadata.night). Used by the editor's
 * night-mode toggle so the switch is instant without a full scene rebuild.
 */
export function applyNightMode(scene, night) {
  if (!scene) return;
  scene.metadata = { ...(scene.metadata ?? {}), night: !!night };
  window.dispatchEvent(new CustomEvent('offroad:display-settings-changed', {
    detail: loadDisplaySettings(),
  }));
}

/** The track to build, set to the direction and weather `opts` asks for. */
function resolveTrack(trackKey, opts) {
  let track;
  if (trackKey === "new") {
    const draft = trackLoader.pendingDraft;
    trackLoader.pendingDraft = null;
    track = draft
      ? Track.fromJSON(JSON.stringify(draft))
      : new Track(`New Track ${Date.now().toString(36)}`);
  } else {
    track = trackLoader.getTrack(trackKey);
    if (!track) {
      console.warn(`Track ${trackKey} not found, creating empty track`);
      track = new Track(trackKey);
    } else if (opts.editable) {
      // A built-in track is one object shared by every mode; the editor works on
      // a copy so unsaved edits don't show up in races.
      track = Track.fromJSON(track.toJSON());
    }
  }

  // Resolve the reverse-direction feature layout (reverseOverride/forwardOnly/
  // reverseOnly) before anything below samples terrain or builds features from
  // the track. Tracks that opt out (allowReverse: false) always build forward,
  // regardless of what the caller asks for.
  track.setReverse(opts.reverse === true && track.allowReverse !== false);
  // Weather is a per-race setting too. Always set, since the track is shared and
  // may still have the last race's. Puddles land somewhere new each time unless
  // the caller pins the seed.
  track.setWeather(opts.weather ?? "clear", opts.weatherSeed ?? randomSeed());
  return track;
}

/**
 * Signs, light poles, decorations, painted plants and decals, with the managers that own them.
 * Decals land on everything else, so the ground, walls and obstacles come first.
 */
function buildVisualFeatures(scene, track, { shadows, ground, obstacleManager }) {
  const trackSignManager = new TrackSignManager(scene, track, shadows);
  const trackLightManager = new TrackLightManager(scene, track, shadows);
  const decorationManager = new DecorationManager(scene, track, shadows);
  const decalManager = new DecalManager(scene, track, ground);
  // Stuck-on decals resolve their parent decoration / obstacle by feature id.
  decalManager.setAttachResolver((attachTo) =>
    attachTo?.kind === "obstacle"
      ? obstacleManager.findById(attachTo.id)
      : decorationManager.findById(attachTo.id));

  for (const feature of track.getFeatures()) {
    if (feature.type === "trackSign") {
      trackSignManager.createSign(feature);
    } else if (feature.type === "trackLight") {
      trackLightManager.createLight(feature);
    } else if (isModelFeature(feature)) {
      decorationManager.createDecoration(feature);
    }
  }

  const paintedPlants = new PaintedPlants(scene, track, shadows);
  paintedPlants.refresh();

  // Decals run after the feature loop so every surface they can land on exists:
  //  1. flat (ground / bridge decks)   2. wall-ish (perimeter + poly walls)
  //  3. attached — stuck to a decoration / obstacle built above.
  for (const feature of track.getFeatures()) {
    if (feature.type === "decal" && !feature.attachTo && decalManager.isFlatFeature(feature)) {
      decalManager.createDecal(feature);
    }
  }
  for (const feature of track.getFeatures()) {
    if (feature.type === "decal" && !feature.attachTo && !decalManager.isFlatFeature(feature)) {
      decalManager.createDecal(feature);
    }
  }
  for (const feature of track.getFeatures()) {
    if (feature.type === "decal" && feature.attachTo) {
      decalManager.createDecal(feature);
    }
  }

  return { trackSignManager, trackLightManager, decorationManager, decalManager, paintedPlants };
}

/** Water, wake field, rain or snow, and the dirt and grass scatter. */
function buildSurroundings(scene, camera, track) {
  // Water is built per *body*, not per feature — overlapping water features share
  // one surface — so it runs once over the whole track rather than in the loop.
  buildWaterBodies(track, scene);
  // Published for anything that needs to know how deep the water is at a point —
  // splash effects, most of all. Shared so each truck doesn't build its own, and
  // scene-scoped so it can never outlive the track it was built from.
  // Frozen water is ground: nothing to splash in.
  scene.metadata.waterDepthAt = track.isWinter ? () => 0 : createWaterDepthSampler(track);
  // Same, for muddy-water pools — kept separate from waterDepthAt so splash
  // effects can still tell a mud puddle from real water.
  scene.metadata.mudDepthAt = createMudDepthSampler(track);
  // The wake field the trucks stamp into while wading. Published the same way
  // and for the same reason; empty on a track with neither water nor mud.
  createWakeField(track, scene);

  createPrecipitation(scene, camera, track.weather, { night: scene.metadata.night });

  // Procedural dirt-chunk scatter (along walls / outside the AI drive path).
  // Disabled per-track for on-road / paved tracks.
  if (track.dirtChunks !== false) {
    scatterDirtChunks(scene, track);
  }

  // Procedural grass-blade scatter — same idea, but only over grass terrain.
  // Fire-and-forget: the OBJ load is async and nothing downstream depends on it.
  if (track.grassBlades !== false) {
    scatterGrassBlades(scene, track).catch((err) =>
      console.warn("[GrassBlades] scatter failed:", err),
    );
  }
}

/**
 * Builds the shared Babylon scene used by both RaceMode and EditorMode:
 * physics, lighting, shadows, ground mesh, terrain texture, and all
 * feature managers (checkpoints, walls, tires).
 *
 * Returns an object with every constructed resource so the calling mode
 * can hold references for updates / disposal.
 */
export async function buildScene(engine, trackKey, opts = {}) {
  installEffectLog(engine);
  const scene = new Scene(engine);
  scene.clearColor = new Color4(0.15, 0.12, 0.1, 1);

  // Truck spray particles (splash/mud/deep/rooster) live in rendering group 1 so
  // they draw after the translucent water surface in group 0. By default Babylon
  // clears the depth buffer before each rendering group, which would let those
  // particles paint straight over the truck, walls and bridges (all group 0).
  // Keeping group 1's depth means the particles still test against that solid
  // geometry and get occluded by it, while remaining on top of the water (which
  // is alpha-blended and never wrote depth anyway). The checkpoint arrow keeps
  // its own group 2 with the default depth-clear, so it stays a HUD-style cue.
  scene.setRenderingAutoClearDepthStencil(1, false);

  // Lift every material's simultaneous-light cap above StandardMaterial's
  // default of 4 (matches groundMat, which set this explicitly before this
  // hook existed). Night scenes stack several track-light spots on top of the
  // ambient fill, the moon, and the player headlight — at the default cap a
  // mesh only picks its ~2 nearest lights and everything past that (walls,
  // decorations, obstacles, drive boxes, bridge decks, …) silently ignores the
  // rest. One hook here covers every material as it's created — present and
  // future — instead of patching each object's material by hand.
  scene.onNewMaterialAddedObservable.add((mat) => {
    if ('maxSimultaneousLights' in mat) mat.maxSimultaneousLights = 9;
  });

  // -- Camera --
  const camera = new FreeCamera("cam", new Vector3(0, 28, -20), scene);
  camera.setTarget(Vector3.Zero());
  const cameraController = new CameraController(camera, new Vector3(0, 28, -20));
  // Starting mode only — a live settings change mid-drive shouldn't yank the
  // camera away from whatever the player has since cycled to with 'C'.
  cameraController.mode = loadGameplaySettings().preferredView;

  const currentTrack = resolveTrack(trackKey, opts);

  // -- Simulation: physics, terrain grid, ground geometry, drive surfaces --
  await enableSimPhysics(scene);
  const simTerrain = buildSimTerrain(scene, currentTrack);

  // Night is a per-race setting (like reverse), not a track property — the
  // caller passes it through from the race config.
  scene.metadata.night = opts.night === true;
  scene.metadata.weather = currentTrack.weather;
  const shadows = createSceneLighting(scene, camera, currentTrack, simTerrain);
  const { outskirtsMaterial, bridgeBlendConfig, ...groundVisuals } =
    await createGroundVisuals(scene, currentTrack, simTerrain, { editable: !!opts.editable });

  // -- Simulation features: walls, checkpoints, obstacles, pickups, tunnels,
  // steep-slope blockers, bridge/driveBox decks (visual hooks passed in) --
  const simFeatures = buildSimFeatures(scene, currentTrack, simTerrain, {
    shadows,
    outskirtsMaterial,
    bridgeBlendConfig,
  });

  // Shared, persistent tire marks — grooves pressed into the ground shader, plus
  // ribbons on bridge decks — replayed from last session's save. Built only
  // now, after ground AND bridge drive surfaces are registered, since replay
  // resolves each saved point's height against those surfaces' layers
  // (TerrainQuery) — any earlier and every point would miss and fall back to
  // y=0, floating the marks above real terrain. Attached directly to the
  // track object so truck.js can reach it through the `track` reference it
  // already receives every frame.
  currentTrack._sharedTireMarks = new SharedTireMarksManager(scene, currentTrack, simTerrain.terrainManager, {
    worldWidth: simTerrain.groundWidth,
    worldDepth: simTerrain.groundDepth,
  });
  // The track outlives the scene, and through the marks would keep all of it in memory.
  const marks = currentTrack._sharedTireMarks;
  scene.onDisposeObservable.addOnce(() => {
    if (currentTrack._sharedTireMarks === marks) currentTrack._sharedTireMarks = null;
  });
  // Saved marks load from IndexedDB; have them replayed before the race starts.
  await currentTrack._sharedTireMarks.ready;
  // Drawn from the same field, and kept out from under those decks.
  createSnowSurface(scene, currentTrack, simTerrain);

  const visualFeatures = buildVisualFeatures(scene, currentTrack, {
    shadows,
    ground: simTerrain.ground,
    obstacleManager: simFeatures.obstacleManager,
  });
  buildSurroundings(scene, camera, currentTrack);

  // The plain past the edge of a track with no perimeter wall.
  const outskirtsPlants = new OutskirtsPlants(scene, currentTrack);
  const refreshOutskirts = () => outskirtsPlants.refresh(groundVisuals.refreshOutskirts());
  refreshOutskirts();

  return {
    scene,
    camera,
    cameraController,
    shadows,
    currentTrack,
    terrainManager: simTerrain.terrainManager,
    ground: simTerrain.ground,
    ...groundVisuals,
    ...simFeatures,
    ...visualFeatures,
    refreshOutskirts,
    driveSurfaceManager: simTerrain.driveSurfaceManager,
  };
}
