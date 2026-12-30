import { Constants, RawTexture, Texture } from "@babylonjs/core";

/**
 * Tire marks pressed into the ground: a track-wide texture the trucks stamp and
 * the ground shader reads (TERRAIN_HAS_MARKS in ground-shader.js). The marks are
 * part of the lit surface, so sun, moon, floodlights and headlights shade their
 * edges — they carry no light/dark colour of their own.
 *
 * Stamped on the CPU, and only the touched rectangle is uploaded, so a mark
 * costs a few hundred texels when it is laid and nothing afterwards.
 *
 * Channels: R = groove depth, G = the lip pushed up either side of it,
 * B = how much the surface darkens, A = added gloss.
 */

const TEXELS_PER_METER = 12;
const MAX_TEX_SIZE = 3072;

// How each surface takes a mark, all 0–1. `relief` scales the groove, so 0 is a
// flat stain (rubber on asphalt). Water takes none.
const PACKED_DIRT_RESPONSE = { relief: 0.7, dark: 0.5, gloss: 0.1 };
const GRASS_RESPONSE = { relief: 0.5, dark: 0.6, gloss: 0 };
const MARK_RESPONSE = {
  asphalt: { relief: 0, dark: 0.8, gloss: 0.5 },
  packed_dirt: PACKED_DIRT_RESPONSE,
  loamy_dirt: { relief: 1, dark: 0.55, gloss: 0.1 },
  loose_dirt: { relief: 1, dark: 0.5, gloss: 0.05 },
  mud: { relief: 1, dark: 0.5, gloss: 1 },
  rocky: { relief: 0.35, dark: 0.4, gloss: 0.1 },
  grass: GRASS_RESPONSE,
  weedy_grass: GRASS_RESPONSE,
  water: { relief: 0, dark: 0, gloss: 0 },
  ice: { relief: 0, dark: 0.2, gloss: 0.3 },
};
/**
 * Groove depth at which snow is pressed flat. Short of 1, so a track's edge falls
 * on the slope of its wall, where the texture is smooth, not on the rounded foot.
 */
export const SNOW_PRESSED_AT = 0.7;
// Pressed right down to the ground (snow-shader.js, SnowTracks.js).
export const SNOW_RESPONSE = { relief: 1, dark: 0.35, gloss: 0 };

export function markResponseForTerrain(terrain) {
  if (terrain?.snow) return SNOW_RESPONSE;
  return MARK_RESPONSE[terrain?.name] ?? PACKED_DIRT_RESPONSE;
}

// Cross-section, in half-widths from the centreline.
const GROOVE_FLAT = 0.5; // groove floor ends here, wall rises to 1
const LIP_CENTER = 1.15;
const LIP_HALF = 0.4;
const REACH = LIP_CENTER + LIP_HALF;

const lerp = (a, b, t) => a + (b - a) * t;

export class TireMarkField {
  constructor(scene, worldWidth, worldDepth) {
    this._engine = scene.getEngine();
    this._halfW = worldWidth / 2;
    this._halfD = worldDepth / 2;
    const maxSize = Math.min(MAX_TEX_SIZE, this._engine.getCaps().maxTextureSize || MAX_TEX_SIZE);
    this.width = Math.min(maxSize, Math.round(worldWidth * TEXELS_PER_METER));
    this.height = Math.min(maxSize, Math.round(worldDepth * TEXELS_PER_METER));
    // Texels per metre, per axis: a clamped or non-square track has two.
    this._perX = this.width / worldWidth;
    this._perZ = this.height / worldDepth;
    this.data = new Uint8Array(this.width * this.height * 4);
    this._scratch = new Uint8Array(0);

    this.texture = RawTexture.CreateRGBATexture(
      this.data, this.width, this.height, scene, false, false,
      Texture.BILINEAR_SAMPLINGMODE, Constants.TEXTURETYPE_UNSIGNED_BYTE
    );
    this.texture.wrapU = Texture.CLAMP_ADDRESSMODE;
    this.texture.wrapV = Texture.CLAMP_ADDRESSMODE;
    this.texture.gammaSpace = false;
  }

  contains(x, z) {
    return Math.abs(x) <= this._halfW && Math.abs(z) <= this._halfD;
  }

  /**
   * Press one stretch of a mark. `a` and `b` are its ends, `{ x, z, strength,
   * response }`, with strength 0–1 and response from markResponseForTerrain.
   * `flat` is how much of the half-width is groove floor, and `lip` whether the
   * sides are pushed up.
   * Pass `upload: false` when stamping in bulk, then call uploadAll().
   */
  stampSegment(a, b, halfWidth, { upload = true, flat = GROOVE_FLAT, lip = true } = {}) {
    const maxU = lip ? REACH : 1;
    const reach = halfWidth * maxU;
    const toI = (x) => (x + this._halfW) * this._perX;
    const toJ = (z) => (z + this._halfD) * this._perZ;
    const i0 = Math.max(0, Math.floor(toI(Math.min(a.x, b.x) - reach)));
    const i1 = Math.min(this.width - 1, Math.ceil(toI(Math.max(a.x, b.x) + reach)));
    const j0 = Math.max(0, Math.floor(toJ(Math.min(a.z, b.z) - reach)));
    const j1 = Math.min(this.height - 1, Math.ceil(toJ(Math.max(a.z, b.z) + reach)));
    if (i1 < i0 || j1 < j0) return;

    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz;
    if (len2 < 1e-8) return;
    const data = this.data;

    for (let j = j0; j <= j1; j++) {
      const z = (j + 0.5) / this._perZ - this._halfD;
      for (let i = i0; i <= i1; i++) {
        const x = (i + 0.5) / this._perX - this._halfW;
        const along = ((x - a.x) * dx + (z - a.z) * dz) / len2;
        const t = Math.min(1, Math.max(0, along));
        const u = Math.hypot(x - a.x - dx * t, z - a.z - dz * t) / halfWidth;
        if (u >= maxU) continue;

        const strength = lerp(a.strength, b.strength, t);
        const relief = strength * lerp(a.response.relief, b.response.relief, t);
        const k = (j * this.width + i) * 4;

        if (u < 1) {
          // The rounded ends overlap the neighbouring stretch, which keeps the
          // groove unbroken round a bend.
          const w = Math.min(1, Math.max(0, (1 - u) / (1 - flat)));
          const press = w * w * (3 - 2 * w);
          // Max, not add: driving the same line again must not saturate it.
          data[k] = Math.max(data[k], press * relief * 255);
          // A new groove flattens any older lip it crosses.
          data[k + 1] *= 1 - press * relief;
          data[k + 2] = Math.max(data[k + 2], press * strength * lerp(a.response.dark, b.response.dark, t) * 255);
          data[k + 3] = Math.max(data[k + 3], press * strength * lerp(a.response.gloss, b.response.gloss, t) * 255);
        }
        // Lips run along the sides only; round the ends they would leave a bar
        // across the groove at every node.
        if (lip && along >= 0 && along <= 1) {
          const d = (u - LIP_CENTER) / LIP_HALF;
          if (d > -1 && d < 1) {
            data[k + 1] = Math.max(data[k + 1], (1 - d * d) * (1 - d * d) * relief * 255);
          }
        }
      }
    }
    if (upload) this._uploadRect(i0, j0, i1 - i0 + 1, j1 - j0 + 1);
  }

  uploadAll() {
    this.texture.update(this.data);
  }

  _uploadRect(x, y, w, h) {
    const texture = this.texture.getInternalTexture();
    if (!texture) return;
    const size = w * h * 4;
    if (this._scratch.length < size) this._scratch = new Uint8Array(size);
    for (let row = 0; row < h; row++) {
      const from = ((y + row) * this.width + x) * 4;
      this._scratch.set(this.data.subarray(from, from + w * 4), row * w * 4);
    }
    this._engine.updateTextureData(texture, this._scratch.subarray(0, size), x, y, w, h);
  }

  dispose() {
    this.texture?.dispose();
    this.texture = null;
  }
}
