import {
  Vector3,
  HemisphericLight,
  DirectionalLight,
  PointLight,
  Color3,
  Color4,
  ClusteredLightContainer,
  SSAO2RenderingPipeline,
  ShadowGenerator,
} from "@babylonjs/core";
import { loadDisplaySettings } from "../settingsStorage.js";
import { ShadowCasterGroup } from "./ShadowCasterGroup.js";

// -- Light intensity tuning --
// Every number here is consumed by applyDisplaySettings() below, which runs
// as soon as the lights are built and on every Display-settings change — it is
// the sole source of truth for light intensity. Edit these, not intensity
// assignments made at light creation time (those are just off-screen defaults
// and get overwritten before the first frame renders).
const LIGHT_AMBIENT_DAY = 0.35;
const LIGHT_SUN_DAY = 2.2;
// Rain: heavy cloud.
const LIGHT_AMBIENT_RAIN = 0.65;
const LIGHT_SUN_RAIN = 0.9;
// Winter day: overcast. Softer sun, more (and cooler) sky light, so shadows on
// snow stay pale. terrainSnowColor in ground-shader.js is tuned to this sum.
const LIGHT_AMBIENT_WINTER = 0.7;
const LIGHT_SUN_WINTER = 1.3;
const LIGHT_AMBIENT_NIGHT = 0.18;
const LIGHT_MOON_NIGHT = 0.22;
// Stadium-lighting day tracks: same recipe as night (ambient floor + the
// placed trackLight poles carrying the illumination, no sun/moon), but
// raised since it's daytime, not night-black.
const LIGHT_AMBIENT_STADIUM_DAY = 0.82;

// Stadium lights (unused day/night, kept as the primary shadow group's fixed
// key light — see createShadows).
// 4 point lights arranged in a square, elevated like stadium floodlights.
// No display mode actually illuminates with these any more (day uses a sun,
// stadiumLighting tracks use the placed trackLight poles, night uses the
// moon) — they stay disabled and exist only so the shadow group has a fixed
// light to build its eager primary generator against.
function createStadiumLights(scene, track, terrainSize) {
  const height = 60;
  const spread = Math.max(track.width ?? 160, track.depth ?? 160) * 0.30;
  const positions = [
    new Vector3(-spread, height, -spread),
    new Vector3( spread, height, -spread),
    new Vector3( spread, height,  spread),
    new Vector3(-spread, height,  spread),
  ];
  return positions.map((pos, i) => {
    const light = new PointLight(`stadiumLight${i}`, pos, scene);
    light.range = terrainSize * 2.2;
    light.diffuse  = new Color3(1.0, 0.97, 1.00);
    light.specular = new Color3(1.0, 0.97, 1.00);
    light.setEnabled(false);
    return light;
  });
}

/**
 * The sun or the moon: a directional light, off until applyDisplaySettings turns
 * it on, with a shadow camera that covers the whole track.
 */
function createSkyLight(scene, track, name, direction, color) {
  const trackWidth = track.width ?? 160;
  const trackDepth = track.depth ?? 160;
  const maxTrackDim = Math.max(trackWidth, trackDepth);

  const light = new DirectionalLight(name, direction, scene);
  light.intensity = 0;
  light.diffuse = color;
  light.specular = color.clone();
  light.setEnabled(false);

  // A directional light's shadow camera sits at `light.position`, which
  // defaults to -direction — i.e. about 1 unit from the track centre. Casters
  // on the far side of that plane (lower-right, tall ones like trees worst)
  // fell behind its near plane and silently lost their shadows. Park the
  // light well back along its direction so every caster is in front.
  // (Position doesn't affect directional lighting, only the shadow camera.)
  // NOT autoCalcShadowZBounds: with the blur-ESM map a tight depth range
  // pushes the far casters to depth≈1 where ESM fades them out, so only the
  // caster nearest the light kept a shadow (verified in a standalone repro).
  const backoff = maxTrackDim + 200;
  light.position = light.direction.normalizeToNew().scale(-backoff);

  // Pin the shadow depth range to the track (every caster lies
  // within ~maxTrackDim of the centre, backoff away). Otherwise it
  // defaults to the camera's (~10000), and the PCF bias — a fraction of that
  // range, see ShadowCasterGroup.biasWorld — would lift shadows off by metres.
  // Also pin the ortho extents: autoUpdateExtends refits them to the casters'
  // bounds every frame, so a truck moving/jumping or a knocked obstacle
  // resized the map and every shadow texel swam (flicker). The light looks
  // through the track centre, so a circle round the footprint covers it at
  // any sun angle.
  light.shadowMinZ = backoff - maxTrackDim - 50;
  light.shadowMaxZ = backoff + maxTrackDim + 50;
  light.autoUpdateExtends = false;
  light.shadowOrthoScale = 0;
  const radius = Math.hypot(trackWidth, trackDepth) / 2 + 20;
  light.orthoLeft = -radius;
  light.orthoRight = radius;
  light.orthoBottom = -radius;
  light.orthoTop = radius;
  return light;
}

function createShadows(stadiumLights, ground) {
  // The group's fixed/eager generator is built against the (permanently
  // disabled) corner light 0 and parked at refreshRate 0 by every display
  // branch — actual shadows all come from `shadows.addLight()` extras
  // (the sun, the moon, or the stadium trackLight poles).
  const shadows = ShadowCasterGroup.create([stadiumLights[0], stadiumLights[2]], { mapSize: 1024 });
  shadows.floorY = () => ground.getBoundingInfo().boundingBox.minimumWorld.y;
  // biasWorld: PCF depth offset in world units, for lights with an explicit
  // shadow depth range; `bias` is the fallback for the rest (stadium points).
  // normalBias (world units × sin of the light angle) must be about one sun
  // shadow texel (~0.2) or grazing-lit faces like wall sides stripe with acne.
  shadows.configure({ bias: 0.005, biasWorld: 0.04, normalBias: 0.15 });
  // NOTE: forceBackFacesOnly is deliberately OFF. It was tried to kill the
  // "double shadow" from double-sided caster materials, but under this single
  // *point* light it renders each solid's FAR side into the cube depth map, and
  // the heavy ESM blur then smears that far-face depth back under the caster —
  // reading as a second shadow lobe pointing the "wrong" way. The real fix is to
  // make every caster a single-sided, outward-wound closed solid (poly-ribbon
  // walls/curbs and the bridge/driveBox slab all are now), so a plain front-face
  // shadow pass yields one clean silhouette.
  return shadows;
}

// Shadow filter: PCF (not blur-ESM) on every detail tier but low. ESM blurs
// depth, so any caster that also receives (walls, tent roofs, the bridge
// deck) sat in its own blurred shadow: a dark middle with a bright rim, or a
// dark-top/light-bottom gradient. PCF's depth test + bias doesn't self-shadow.
const shadowFilter = (detail) => ({
  useBlurExponentialShadowMap: false,
  usePoissonSampling: detail === 'low',
  usePercentageCloserFiltering: detail !== 'low',
  filteringQuality: detail === 'high' ? ShadowGenerator.QUALITY_HIGH : ShadowGenerator.QUALITY_MEDIUM,
  refreshRate: detail === 'low' ? 2 : 1,
});

// Screen-space ambient occlusion, for scenes lit by the track lights. Those
// need to be wide and bright enough to actually light the track, and at that spread the
// beams overlap enough that whatever one light's shadow blocks, another
// fills back in — the shadow-map mechanism is fine (verified directly
// against a live scene), it just reads as washed out. SSAO darkens contact
// points (truck-to-ground, structure legs, corners) from geometry proximity
// alone, independent of how many lights are hitting them, so it stays
// visible no matter how much the track lights overlap. Built once and
// attached/detached from the camera as night toggles, rather than rebuilt
// each time — construction pulls in a geometry buffer renderer and several
// render targets, not something to redo on every editor NIGHT toggle.
function createAmbientOcclusion(scene, camera) {
  if (!SSAO2RenderingPipeline.IsSupported) return { setEnabled() {}, dispose() {} };
  const pipeline = new SSAO2RenderingPipeline('ssao', scene, 0.75);
  pipeline.radius = 2;
  pipeline.totalStrength = 0.8;
  pipeline.base = 0.2;
  pipeline.expensiveBlur = false;

  let attached = false;
  return {
    setEnabled(on) {
      if (on === attached) return;
      const pipelines = scene.postProcessRenderPipelineManager;
      if (on) pipelines.attachCamerasToRenderPipeline('ssao', camera);
      else pipelines.detachCamerasFromRenderPipeline('ssao', camera);
      attached = on;
    },
    dispose: () => pipeline.dispose(),
  };
}

// Vehicle headlights (Truck.js): every truck gets a pair, and a starting
// grid of ~10 trucks means 20 real spotlights — way past what any
// material's maxSimultaneousLights budget can hold. A ClusteredLightContainer
// buckets an arbitrary number of point/spot lights into screen-space tiles
// behind a single light "slot", so all vehicle headlights together only
// ever cost 1 slot. Tradeoff: clustered lights can't cast shadows, so
// Truck.js never registers them with the ShadowCasterGroup. If the GPU
// doesn't support clustering, Truck.js falls back to just the player
// getting a real (budget-costing) headlight.
function createVehicleLights(scene) {
  if (!scene.metadata.night) return null;
  const lights = new ClusteredLightContainer('vehicleHeadlights', [], scene);
  if (lights.isSupported) return lights;
  lights.dispose();
  return null;
}

/**
 * Lights, shadows and ambient occlusion for a track scene, kept in step with the
 * Display settings and scene.metadata's `night` and `weather` (set those first).
 * `terrain` is buildSimTerrain()'s result. Returns the ShadowCasterGroup that
 * every caster registers with.
 */
export function createSceneLighting(scene, camera, track, terrain) {
  // --- Ambient ---
  const ambient = new HemisphericLight("ambient", new Vector3(0, 1, 0), scene);
  // Lower ambient fill deepens shadows: the hemispheric light is never occluded,
  // so it sets the brightness floor inside every shadowed area. Real value is
  // set by applyDisplaySettings() below; this is just the pre-first-frame default.
  ambient.intensity = LIGHT_AMBIENT_DAY;
  ambient.groundColor = new Color3(0.1, 0.1, 0.1);

  const stadiumLights = createStadiumLights(scene, track, terrain.terrainSize);

  // Moon key — a dim, cool directional light that raked low from one side gives
  // night scenes enough directional modelling for the terrain ruts and truck
  // bodies to read. Off in the daytime; applyDisplaySettings enables it and
  // sets its intensity on night tracks.
  const moonLight = createSkyLight(scene, track, "moonLight", new Vector3(-0.35, -1, 0.5), new Color3(0.55, 0.62, 0.85));

  // Daytime sun — same idea as moonLight, warm instead of cool. Default day
  // lighting for every track; tracks that opt into `stadiumLighting` (see
  // Track.js) instead light the placed trackLight poles, same as night, with
  // no sun/moon.
  const sunLight = createSkyLight(scene, track, "sunLight", new Vector3(-0.4, -1, 0.3), new Color3(1.0, 0.96, 0.88));

  const shadows = createShadows(stadiumLights, terrain.ground);
  const ambientOcclusion = createAmbientOcclusion(scene, camera);

  const applyDisplaySettings = (settings) => {
    const shadowDetail = settings?.shadow ?? 'medium';
    const night = scene.metadata?.night === true;

    // Night races: deep blue-black sky, faint cool moonlight fill, and the
    // placed trackLight poles (TrackLightManager) carrying the illumination.
    if (night) {
      sunLight.setEnabled(false);
      sunLight.intensity = 0;
      shadows.removeLight(sunLight);
      scene.clearColor = new Color4(0.02, 0.03, 0.06, 1);
      // Lifted off pitch-black: a moonlit ambient floor so shadowed faces and
      // undersides still carry some cool skylight instead of crushing to zero.
      ambient.intensity = LIGHT_AMBIENT_NIGHT;
      ambient.diffuse = new Color3(0.4, 0.45, 0.65);
      ambient.groundColor = new Color3(0.05, 0.06, 0.11);
      moonLight.setEnabled(true);
      moonLight.intensity = LIGHT_MOON_NIGHT;
      const shadowMap = shadows.getShadowMap?.();
      if (shadowMap) shadowMap.refreshRate = 0;

      // Moonlight shadows: a single DirectionalLight shadow map, auto-fit to
      // the registered casters via Babylon's autoUpdateExtends (no manual
      // ortho frustum needed — the track's whole footprint is already
      // on-screen from the isometric camera, so one map covers it without
      // CSM-style cascades).
      if (shadowDetail === 'off') {
        shadows.removeLight(moonLight);
      } else {
        shadows.configure(shadowFilter(shadowDetail));
        shadows.addLight(moonLight, { mapSize: 2048 });
      }
      ambientOcclusion.setEnabled(true);
      return;
    }

    moonLight.setEnabled(false);
    moonLight.intensity = 0;
    shadows.removeLight(moonLight);

    // Arena/stadium tracks (Track.stadiumLighting) reuse the placed
    // trackLight floodlight poles — the same ones night races light up
    // (TrackLightManager.createLight lights them for this case too) —
    // instead of the sun. Same recipe as night (ambient floor + pole
    // spotlights, no sun/moon), just with the ambient floor raised since
    // it's daytime, not night-black.
    if (track.stadiumLighting) {
      sunLight.setEnabled(false);
      sunLight.intensity = 0;
      shadows.removeLight(sunLight);
      scene.clearColor = new Color4(0.02, 0.03, 0.06, 1);
      ambient.intensity = LIGHT_AMBIENT_STADIUM_DAY;
      ambient.diffuse = new Color3(0.8, 0.82, 0.9);
      ambient.groundColor = new Color3(0.25, 0.26, 0.32);
      const shadowMap = shadows.getShadowMap?.();
      if (shadowMap) shadowMap.refreshRate = 0;
      // The pole spotlights' shadow maps take the same filter as night.
      if (shadowDetail !== 'off') shadows.configure(shadowFilter(shadowDetail));
      ambientOcclusion.setEnabled(true);
      return;
    }

    // Default day: a single directional sun, which reads better on open
    // outdoor terrain than lights that only make sense under a roof or at
    // night.
    const weather = scene.metadata?.weather;
    scene.clearColor = new Color4(...({ winter: [0.62, 0.68, 0.75], rain: [0.3, 0.33, 0.37] }[weather] ?? [0.15, 0.12, 0.1]), 1);
    ambient.intensity = { winter: LIGHT_AMBIENT_WINTER, rain: LIGHT_AMBIENT_RAIN }[weather] ?? LIGHT_AMBIENT_DAY;
    ambient.diffuse = new Color3(...({ winter: [0.85, 0.92, 1.05], rain: [0.88, 0.95, 1.05] }[weather] ?? [1, 1, 1]));
    ambient.groundColor = new Color3(...({ winter: [0.4, 0.43, 0.48], rain: [0.25, 0.27, 0.3] }[weather] ?? [0.1, 0.1, 0.1]));
    ambientOcclusion.setEnabled(false);

    sunLight.setEnabled(true);
    sunLight.intensity = { winter: LIGHT_SUN_WINTER, rain: LIGHT_SUN_RAIN }[weather] ?? LIGHT_SUN_DAY;
    if (shadowDetail === 'off') {
      shadows.removeLight(sunLight);
    } else {
      shadows.configure(shadowFilter(shadowDetail));
      shadows.addLight(sunLight, { mapSize: 2048 });
    }
  };

  scene.metadata.vehicleLights = createVehicleLights(scene);

  applyDisplaySettings(loadDisplaySettings());
  const onDisplaySettingsChanged = (event) => {
    applyDisplaySettings(event?.detail ?? loadDisplaySettings());
  };
  window.addEventListener('offroad:display-settings-changed', onDisplaySettingsChanged);
  scene.onDisposeObservable.add(() => {
    window.removeEventListener('offroad:display-settings-changed', onDisplaySettingsChanged);
    ambientOcclusion.dispose();
  });

  return shadows;
}
