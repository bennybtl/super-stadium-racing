import { decorationLoader } from "../managers/DecorationLoader.js";
import { createDecoration } from "../decorations/decorations-registry.js";
import { placeOutskirtsPlants } from "../world/outskirts-map.js";

/**
 * The plants and rocks dotted over the plain beyond a track with no perimeter wall.
 * Scenery only, like PaintedPlants, and without shadows: the plain shows none.
 */
export class OutskirtsPlants {
  constructor(scene, track) {
    this._scene = scene;
    this._track = track;
    this._visuals = [];
  }

  /** Match the plants to `map`, bakeOutskirts()'s result, or clear them when it's null. */
  refresh(map) {
    const before = this._visuals;
    this._visuals = [];
    for (const { kind, x, z, heading, scale, seed, preset, color } of map ? placeOutskirtsPlants(this._track, map) : []) {
      const def = decorationLoader.getDecoration(kind);
      const feature = { type: "model", model: kind, x, z, heading, scale, seed, preset, color, detail: "low" };
      const visual = createDecoration(feature, def, 0, this._scene, null); // the plain is flat at y = 0
      if (!visual) continue;
      visual.makeScenery();
      this._visuals.push(visual);
    }
    // Last, so that geometry the new plants share with these isn't built again.
    for (const visual of before) visual.dispose();
  }
}
