import { TrackLight } from "../objects/TrackLight.js";
import { TerrainQuery } from "./TerrainQuery.js";

/**
 * TrackLightManager — creates floodlight poles from `trackLight` features in
 * game/practice mode. Purely visual; the SpotLights illuminate night tracks,
 * and stadium-lighting tracks (Track.stadiumLighting) during the day too.
 */
export class TrackLightManager {
  constructor(scene, track, shadows = null) {
    this.scene = scene;
    this.track = track;
    this.shadows = shadows;
    this._lights = [];
    this._terrainQuery = new TerrainQuery(scene);
  }

  createLight(feature) {
    const groundY = this._terrainQuery.surfaceHeightAt(feature.x, feature.z, this.track);
    const light = new TrackLight(feature, groundY, this.scene, this.shadows);
    // Stadium-lighting tracks (Track.stadiumLighting) reuse these poles for
    // the daytime look too — see scene-lighting.js's applyDisplaySettings, which
    // otherwise only lights them at night.
    if (this.track?.stadiumLighting && this.scene?.metadata?.night !== true) {
      light.setNight(true);
    }
    this._lights.push(light);
    return light;
  }

  dispose() {
    for (const l of this._lights) l.dispose();
    this._lights = [];
  }
}
