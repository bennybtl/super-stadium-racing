import { Color3, Constants, Mesh, RawTexture, StandardMaterial } from "@babylonjs/core";
import { PAINT_SIZE, PAINT_ZONES } from "../world/paint-grid.js";
import { ZONE_TINTS, ROUGHNESS_TINT } from "./paint-colors.js";

const OPACITY = 0.45;

/**
 * Tints the ground where zones are painted, since the game never shows them, and
 * where roughness is, stronger where it is rougher. Overlaps mix their colors. The
 * mesh borrows the ground's geometry, so it follows terrain edits by itself.
 */
export class PaintOverlay {
  constructor() {
    this._mesh = null;
    this._pixels = null;
    this._texture = null;
  }

  /** Redraw from the track's paint. Costs nothing until there is something to show. */
  refresh(scene, paint) {
    const zones = PAINT_ZONES.filter((zone) => !paint[zone].isEmpty);
    if (!this._mesh) {
      const ground = zones.length || !paint.roughness.isEmpty ? scene.getMeshByName("ground") : null;
      if (!ground) return;
      this._create(scene, ground);
    }
    const px = this._pixels;
    px.fill(0);
    for (let k = 0; k < PAINT_SIZE * PAINT_SIZE; k++) {
      let r = 0, g = 0, b = 0, n = 0;
      const mix = (tint) => { r += tint[0]; g += tint[1]; b += tint[2]; n++; };
      for (const zone of zones) if (paint[zone].cell(k)) mix(ZONE_TINTS[zone]);
      const inZone = n > 0;
      const roughness = paint.roughness.cell(k);
      if (roughness !== undefined) mix(ROUGHNESS_TINT);
      if (!n) continue;
      px[k * 4] = r / n; px[k * 4 + 1] = g / n; px[k * 4 + 2] = b / n;
      px[k * 4 + 3] = inZone ? 255 : 90 + 165 * roughness; // painted smooth still shows
    }
    this._texture.update(px);
  }

  setVisible(visible) {
    if (this._mesh) this._mesh.isVisible = visible;
  }

  _create(scene, ground) {
    this._pixels = new Uint8Array(PAINT_SIZE * PAINT_SIZE * 4);
    const texture = this._texture = RawTexture.CreateRGBATexture(
      this._pixels, PAINT_SIZE, PAINT_SIZE, scene, false, false, Constants.TEXTURE_NEAREST_SAMPLINGMODE,
    );
    texture.hasAlpha = true;
    // The ground's UVs run 0..1 over its own size; the paint is a fixed size
    // around the same centre.
    const { extendSize } = ground.getBoundingInfo().boundingBox;
    texture.uScale = (extendSize.x * 2) / PAINT_SIZE;
    texture.vScale = (extendSize.z * 2) / PAINT_SIZE;
    texture.uOffset = (1 - texture.uScale) / 2;
    texture.vOffset = (1 - texture.vScale) / 2;

    const material = new StandardMaterial("paintTint", scene);
    material.diffuseTexture = texture;
    material.useAlphaFromDiffuseTexture = true;
    material.emissiveColor = Color3.White();
    material.specularColor = Color3.Black();
    material.disableLighting = true;
    material.alpha = OPACITY;
    material.disableDepthWrite = true;
    material.zOffset = -2; // it lies exactly on the ground

    this._mesh = new Mesh("paintTint", scene);
    ground.geometry.applyToMesh(this._mesh);
    this._mesh.material = material;
    this._mesh.isPickable = false;
  }

  dispose() {
    this._mesh?.dispose(false, true);
    this._mesh = this._texture = this._pixels = null;
  }
}
