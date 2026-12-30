import { Color3, Color4, Mesh, MeshBuilder, Scene, StandardMaterial } from "@babylonjs/core";
import { SkyPlugin } from "../shaders/sky-shader.js";
import { groundColor } from "./scatter-utils.js";

// Metres from the camera over which the ground fades into the horizon. The far end is
// where the plain round a track with no wall stops (OUTSKIRTS_EXTENT), and the near one
// is past anything on the track that matters.
const FOG = [250, 600];
const DOME_DIAMETER = 6000; // inside the camera's far plane

/**
 * Sky colours by mood. `haze` is the foot of the sky, `cloud`'s fourth number is
 * how much cloud there is, `light` is how brightly the land is lit, and `void` is what
 * the overhead cameras see past the edge of a walled track.
 */
const MOODS = {
  day:     { zenith: [0.22, 0.45, 0.78], haze: [0.74, 0.83, 0.90], cloud: [0.97, 0.98, 1.00, 0.75], light: 1,    void: [0.15, 0.12, 0.10] },
  rain:    { zenith: [0.30, 0.34, 0.39], haze: [0.50, 0.54, 0.58], cloud: [0.24, 0.27, 0.31, 0.70], light: 0.8,  void: [0.30, 0.33, 0.37] },
  winter:  { zenith: [0.50, 0.60, 0.72], haze: [0.76, 0.81, 0.86], cloud: [0.86, 0.89, 0.93, 0.60], light: 1,    void: [0.62, 0.68, 0.75] },
  night:   { zenith: [0.01, 0.02, 0.05], haze: [0.06, 0.08, 0.14], cloud: [0.09, 0.11, 0.17, 0.50], light: 0.15, void: [0.02, 0.03, 0.06] },
  // Dusk, for day races under floodlights.
  stadium: { zenith: [0.04, 0.07, 0.17], haze: [0.36, 0.31, 0.38], cloud: [0.42, 0.30, 0.34, 0.55], light: 0.5,  void: [0.02, 0.03, 0.06] },
};
const SNOW = [0.5, 0.53, 0.57]; // terrainSnowColor in ground-shader.js

// How much of the land's colour is left where it fades out completely. With none, a
// pale strip like water shows between the ground and the hills.
const FAR_LAND = 0.4;

/** The colour of the land round the track, from its border terrain. */
function landColor(track, light) {
  const terrain = track.borderTerrainType ?? track.defaultTerrainType;
  const snow = track.isWinter ? terrain?.snowCover ?? 0 : 0;
  return groundColor(terrain, track.isRaining).map((c, i) => (c + (SNOW[i] - c) * snow) * light);
}

/**
 * The sky, and the haze that the distance fades into. Returns { setMood(name) }, with
 * a name from MOODS; nothing shows until that is called.
 */
export function createSky(scene, track) {
  let mood = MOODS.day;
  const look = () => {
    const land = landColor(track, mood.light);
    return { ...mood, land, far: mood.haze.map((c, i) => c + (land[i] - c) * FAR_LAND), fog: FOG };
  };

  const material = new StandardMaterial("skyMat", scene);
  material.disableLighting = true;
  material.disableDepthWrite = true;
  new SkyPlugin(material, look);

  const dome = MeshBuilder.CreateSphere(
    "sky", { diameter: DOME_DIAMETER, segments: 12, sideOrientation: Mesh.BACKSIDE }, scene);
  dome.material = material;
  dome.infiniteDistance = true; // rides along with the camera
  dome.alwaysSelectAsActiveMesh = true;
  dome.applyFog = false;
  dome.isPickable = false;

  return {
    setMood(name) {
      mood = MOODS[name];
      scene.clearColor = new Color4(...mood.void, 1);
      scene.fogMode = Scene.FOGMODE_LINEAR;
      scene.fogColor = new Color3(...look().far);
      [scene.fogStart, scene.fogEnd] = FOG;
    },
  };
}
