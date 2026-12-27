import { decorationLoader } from "../managers/DecorationLoader.js";
import { createDecoration } from "../decorations/decorations-registry.js";
import { PAINT_PLANTS } from "../world/paint-grid.js";
import { placePlants } from "../world/paint-plants.js";
import { MeshMaterialResolver } from "../utils/mesh-materials.js";
import { ModelDecoration } from "./ModelDecoration.js";
import { drawPaintedGrass } from "./GrassBlades.js";

const MUSHROOMS = ["forest_mushroom_1", "forest_mushroom_2", "forest_mushroom_3"];

/**
 * The plants and rocks standing in the areas painted for them. Scenery only: they
 * can't be clicked or hit, since the server's race has no decorations to hit.
 */
export class PaintedPlants {
  constructor(scene, track, shadows) {
    this._scene = scene;
    this._track = track;
    this._shadows = shadows;
    this._plants = new Map(PAINT_PLANTS.map((kind) => [kind, new Map()])); // spot id → { look, visual }
    this._grass = null;
    this._mushroomMats = new Map(); // def id → MeshMaterialResolver
  }

  /** Match one kind, or all of them, to the track's paint and the ground's height. */
  refresh(kind = null) {
    for (const k of kind ? [kind] : PAINT_PLANTS) {
      if (k === "grass") this._refreshGrass();
      else this._refreshKind(k);
    }
  }

  _refreshKind(kind) {
    const before = this._plants.get(kind);
    const after = new Map();
    for (const plant of placePlants(this._track.paint[kind], kind)) {
      const y = this._track.getHeightAt(plant.x, plant.z);
      const { preset, color, scale } = plant.entry;
      const look = [y, preset, color, ...scale].join();
      const old = before.get(plant.id);
      if (old?.look === look) {
        after.set(plant.id, old);
        before.delete(plant.id);
        continue;
      }
      const visual = this._build(kind, plant, y);
      if (visual) after.set(plant.id, { look, visual });
    }
    // Last, so that geometry the new plants share with these isn't built again.
    for (const { visual } of before.values()) visual.dispose();
    this._plants.set(kind, after);
  }

  _build(kind, { x, z, heading, scale, variant, entry }, y) {
    if (kind === "mushroom") {
      const def = decorationLoader.getDecoration(MUSHROOMS[variant % MUSHROOMS.length]);
      return def ? this._buildMushroom(def, { x, y, z, heading, scale }) : null;
    }
    const def = decorationLoader.getDecoration(kind);
    const feature = {
      type: "model", model: kind, x, z, heading, scale, seed: variant,
      preset: entry.preset, color: entry.color, detail: "low",
    };
    const visual = createDecoration(feature, def, y, this._scene, this._shadows);
    visual?.makeScenery();
    return visual;
  }

  /** An instance of the model, which loads once. Decorations clone it for each one. */
  _buildMushroom(def, { x, y, z, heading, scale }) {
    const instances = [];
    let disposed = false;
    ModelDecoration.loadSourceMeshes(this._scene, def).then((sources) => {
      if (disposed || this._scene.isDisposed) return;
      if (!this._mushroomMats.has(def.id)) {
        this._mushroomMats.set(def.id, new MeshMaterialResolver(def, this._scene, `painted_${def.id}`));
      }
      for (const source of sources) {
        source.material = this._mushroomMats.get(def.id).materialFor(source.name);
        const mesh = source.createInstance(`painted_${def.id}`);
        mesh.position.set(x, y, z);
        mesh.rotation.y = heading;
        mesh.scaling.setAll(scale);
        mesh.isPickable = false;
        this._shadows?.addShadowCaster(mesh, false);
        mesh.freezeWorldMatrix();
        instances.push(mesh);
      }
    }).catch((err) => console.warn(`[PaintedPlants] Failed to load '${def.id}':`, err));
    return {
      dispose() {
        disposed = true;
        for (const mesh of instances) mesh.dispose();
      },
    };
  }

  _refreshGrass() {
    this._grass?.[0].material.dispose();
    for (const mesh of this._grass ?? []) mesh.dispose();
    this._grass = drawPaintedGrass(this._scene, this._track);
  }
}
