import { zlibSync, unzlibSync } from "fflate";
import { usePrimaryTerrainWithBlend } from "./terrain-blend-utils.js";

/**
 * Painted areas: what the editor's brush draws (docs/PAINT_BRUSH.md).
 *
 * Cells are 1 m, on whole world metres, and the grid is a fixed size centred on
 * the origin. It covers the largest track plus its border, so resizing a track
 * never touches the paint.
 *
 * Babylon-free, so the headless race and the check scripts can read it.
 */

export const PAINT_SIZE = 360; // cells per side; tracks max out at 320 + borders
const HALF = PAINT_SIZE / 2;

function toBase64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * Action zones that can be painted, by `zoneType`. Each has a layer of its own, so
 * zones can overlap; its palette holds the settings a zone feature would have.
 */
export const PAINT_ZONES = ["outOfBounds", "slowZone", "speedBoost"];

/**
 * Kinds of plant (and rock) that can be painted, each on a layer of its own. The
 * palette holds { preset, color, density, scale: [min, max] }, and paint-plants.js
 * works out from the painted area where each one stands.
 */
export const PAINT_PLANTS = ["tree", "bush", "cactus", "rock", "mushroom", "grass"];

const MAX_PALETTE = 255; // a cell is one byte, and 0 is bare

/** One paintable thing. A cell is 0 (unpainted) or a `palette` index + 1. */
export class PaintLayer {
  constructor() {
    this.palette = [];
    this._cells = null; // allocated by the first stroke
    this._json = null;  // cached toJSON result, stale while _dirty
    this._dirty = false;
  }

  /** True until something is painted (an erased layer may still say false). */
  get isEmpty() { return !this._cells; }

  /** The palette entry in cell `k` (row * PAINT_SIZE + col), or undefined. */
  cell(k) { return this._cells ? this.palette[this._cells[k] - 1] : undefined; }

  /** The palette entry painted at a world position, or undefined. */
  at(x, z) {
    if (!this._cells) return undefined;
    const col = Math.floor(x) + HALF;
    const row = Math.floor(z) + HALF;
    if (col < 0 || col >= PAINT_SIZE || row < 0 || row >= PAINT_SIZE) return undefined;
    return this.cell(row * PAINT_SIZE + col);
  }

  /**
   * For a layer of numbers: the painted value at a world position, faded across
   * the metre between cell centres so it has no steps. Bare cells count as 0, so it
   * reaches up to 1 m past the painted ones.
   */
  blendAt(x, z) { return this._blend(x, z, (id) => this.palette[id - 1]); }

  /** The share of the same blend that comes from painted cells, 0..1. */
  coverAt(x, z) { return this._blend(x, z, () => 1); }

  _blend(x, z, valueOf) {
    if (!this._cells) return 0;
    const fx = x + HALF - 0.5;
    const fz = z + HALF - 0.5;
    const col = Math.floor(fx);
    const row = Math.floor(fz);
    if (col < 0 || col >= PAINT_SIZE - 1 || row < 0 || row >= PAINT_SIZE - 1) return 0;
    const tx = fx - col, tz = fz - row;
    const k = row * PAINT_SIZE + col;
    let value = 0;
    const add = (id, weight) => {
      if (id) value += weight * valueOf(id);
    };
    add(this._cells[k], (1 - tx) * (1 - tz));
    add(this._cells[k + 1], tx * (1 - tz));
    add(this._cells[k + PAINT_SIZE], (1 - tx) * tz);
    add(this._cells[k + PAINT_SIZE + 1], tx * tz);
    return value;
  }

  /**
   * Drag a round brush from `a` to `b` ({x, z}; the same point for a dab).
   * `softness` (0..1 of the radius) thins the paint out toward the rim. Which
   * cells it drops depends only on their position, so repeated passes don't
   * build up. `erase` removes `value` and leaves everything else alone, or
   * removes whatever is there when no `value` is given.
   *
   * Returns the world bounds the stroke covered, or null if it changed nothing.
   */
  stroke(a, b, { value, radius, softness = 0, erase = false }) {
    const key = JSON.stringify(value);
    let id = this.palette.findIndex((entry) => JSON.stringify(entry) === key) + 1;
    if (!id) {
      if (erase && value !== undefined) return null;
      if (!erase) id = this._addToPalette(value);
      if (!erase && !id) return null;
    }
    this._cells ??= new Uint8Array(PAINT_SIZE * PAINT_SIZE);

    const bounds = {
      minX: Math.min(a.x, b.x) - radius, maxX: Math.max(a.x, b.x) + radius,
      minZ: Math.min(a.z, b.z) - radius, maxZ: Math.max(a.z, b.z) + radius,
    };
    const clampCell = (v) => Math.max(0, Math.min(PAINT_SIZE - 1, Math.floor(v) + HALF));
    const col0 = clampCell(bounds.minX), col1 = clampCell(bounds.maxX);
    const row0 = clampCell(bounds.minZ), row1 = clampCell(bounds.maxZ);

    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz;
    let changed = false;
    for (let row = row0; row <= row1; row++) {
      for (let col = col0; col <= col1; col++) {
        const k = row * PAINT_SIZE + col;
        if (erase ? !this._cells[k] || (id && this._cells[k] !== id) : this._cells[k] === id) continue;
        const x = col - HALF + 0.5, z = row - HALF + 0.5;
        const t = len2 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / len2)) : 0;
        const inside = radius - Math.hypot(x - a.x - dx * t, z - a.z - dz * t);
        if (inside < 0 || !usePrimaryTerrainWithBlend(x, z, inside, softness * radius, 0)) continue;
        this._cells[k] = erase ? 0 : id;
        changed = true;
      }
    }
    if (!changed) return null;
    this._dirty = true;
    return bounds;
  }

  /** The new entry's cell id, or 0 when every one is in use. */
  _addToPalette(value) {
    if (this.palette.length < MAX_PALETTE) return this.palette.push(value);
    // Each change of a slider makes an entry, so most of a full palette is unused.
    const used = new Set(this._cells);
    const free = this.palette.findIndex((_, i) => !used.has(i + 1));
    if (free >= 0) this.palette[free] = value;
    return free + 1;
  }

  /**
   * Paint every bare cell with what `valueAt(x, z)` gives for its centre, if anything.
   * `width` and `depth` limit it to that much ground around the origin.
   */
  fill(valueAt, width = PAINT_SIZE, depth = PAINT_SIZE) {
    const ids = new Map(this.palette.map((entry, i) => [JSON.stringify(entry), i + 1]));
    for (let row = 0; row < PAINT_SIZE; row++) {
      for (let col = 0; col < PAINT_SIZE; col++) {
        const k = row * PAINT_SIZE + col;
        if (this._cells?.[k]) continue;
        const x = col - HALF + 0.5, z = row - HALF + 0.5;
        if (Math.abs(x) > width / 2 || Math.abs(z) > depth / 2) continue;
        const value = valueAt(x, z);
        if (value === undefined) continue;
        const key = JSON.stringify(value);
        if (!ids.has(key)) ids.set(key, this.palette.push(value));
        this._cells ??= new Uint8Array(PAINT_SIZE * PAINT_SIZE);
        this._cells[k] = ids.get(key);
        this._dirty = true;
      }
    }
  }

  /** Saved form, or null when nothing is painted. Cached: undo snapshots ask often. */
  toJSON() {
    if (this._dirty) {
      this._dirty = false;
      this._json = this._cells.some((c) => c !== 0)
        ? { palette: [...this.palette], cells: toBase64(zlibSync(this._cells, { level: 6 })) }
        : null;
    }
    return this._json;
  }

  static fromJSON(json) {
    const layer = new PaintLayer();
    if (!json?.cells) return layer;
    const cells = unzlibSync(fromBase64(json.cells));
    if (cells.length !== PAINT_SIZE * PAINT_SIZE) throw new Error("Painted layer has the wrong size");
    layer.palette = [...json.palette];
    layer._cells = cells;
    layer._json = json;
    return layer;
  }
}

/** A track's painted layers. */
export class TrackPaint {
  constructor() {
    this.terrain = new PaintLayer(); // palette: terrain type names
    this.water = new PaintLayer(); // puddles lying on the terrain (puddles.js); palette: true
    this.roughness = new PaintLayer(); // palette: 0..1
    for (const zone of PAINT_ZONES) this[zone] = new PaintLayer(); // palette: zone settings
    for (const kind of PAINT_PLANTS) this[kind] = new PaintLayer(); // palette: plant settings
  }

  /** Undefined when nothing is painted, so unpainted tracks save no `paint`. */
  toJSON() {
    const saved = Object.entries(this).filter(([, layer]) => layer.toJSON());
    return saved.length ? Object.fromEntries(saved) : undefined;
  }

  static fromJSON(json) {
    const paint = new TrackPaint();
    for (const name of Object.keys(paint)) paint[name] = PaintLayer.fromJSON(json?.[name]);
    // Water was briefly a terrain type to paint, instead of lying on top of one.
    if (paint.terrain.palette.includes("water")) {
      paint.water.fill((x, z) => (paint.terrain.at(x, z) === "water" ? true : undefined));
      const centre = { x: 0, z: 0 };
      paint.terrain.stroke(centre, centre, { value: "water", radius: PAINT_SIZE, erase: true });
    }
    return paint;
  }
}
