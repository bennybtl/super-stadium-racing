import { Color3, MeshBuilder, PointerEventTypes, Vector3 } from "@babylonjs/core";
import rebuild from "./editor-rebuild.js";
import { PaintOverlay } from "./PaintOverlay.js";
import { PAINT_PLANTS } from "../world/paint-grid.js";
import { BRUSH_RADIUS_MIN, BRUSH_RADIUS_MAX } from "./brush-limits.js";

const RING_POINTS = 64;
const RING_LIFT = 0.15;
const PAINT_COLOR = new Color3(1, 1, 1);
const ERASE_COLOR = new Color3(1, 0.25, 0.2);

/**
 * The brush: drag to paint terrain, water, roughness, zones or plants into `track.paint`, or to erase them.
 * Open while the panel's `selectedType` is 'paint', and then it owns left-drag;
 * the right button pans instead. Settings live in the store's `paint`.
 */
export class PaintEditor {
  constructor(editor) {
    this.editor = editor;
    this._last = null; // where the stroke in progress has got to, or null
    this._dirty = null; // what that stroke has covered, if the ground depends on it
    this._stalePlants = null; // the kind of plant that stroke has changed since it was redrawn
    this._tint = new PaintOverlay();
    this._ring = null;
    this._ringPath = Array.from({ length: RING_POINTS + 1 }, () => new Vector3());
  }

  get _settings() { return this.editor._editorStore.paint; }

  /** The `track.paint` layer in use. Water is picked as a terrain type but has its own. */
  get _layer() {
    const { layer, terrainType } = this._settings;
    return layer === 'terrain' && terrainType === 'water' ? 'water' : layer;
  }

  get isOpen() { return this.editor._editorStore?.selectedType === 'paint'; }

  open() {
    this.editor.deselectAll();
    this.editor._editorStore.selectedType = 'paint';
  }

  /** Put the brush down: also called when another panel has taken over. */
  putDown() {
    this.endStroke();
    this.hideCursor();
  }

  /** Each frame: notice when another panel has taken over, and show the plants painted. */
  update() {
    if (!this.isOpen) this.putDown();
    if (this._stalePlants !== 'grass') this._redrawPlants(); // grass is too slow to do during the stroke
  }

  close() {
    this.putDown();
    if (this.isOpen) this.editor._editorStore.selectedType = null;
  }

  dispose() {
    this._last = null;
    this._tint.dispose();
    this._ring?.dispose();
    this._ring = null;
  }

  /** Handles a pointer event while open. True when nothing else should see it. */
  onPointer({ type, event }) {
    if (type === PointerEventTypes.POINTERDOWN) {
      if (event.button !== 0) return false;
      // A slider that still has focus would swallow the keyboard shortcuts.
      document.activeElement?.blur?.();
      const point = this._groundPoint();
      if (point) {
        this.editor.saveSnapshot();
        this._last = point;
        this._paintTo(point);
      }
      return true;
    }
    if (type === PointerEventTypes.POINTERMOVE) {
      // The button can come up outside the window, where no event reaches us.
      if (this._last && !(event.buttons & 1)) this.endStroke();
      const point = this._groundPoint();
      if (point && this._last) this._paintTo(point);
      this._showCursor(point);
      return true;
    }
    if (type === PointerEventTypes.POINTERUP && event.button === 0) this.endStroke();
    return false;
  }

  /** `[` `]` resize the brush, X toggles the eraser. True when handled. */
  onKeyDown(event) {
    if (!this.isOpen || event.ctrlKey || event.metaKey) return false;
    const s = this._settings;
    switch (event.key.toLowerCase()) {
      case '[': s.radius = Math.max(BRUSH_RADIUS_MIN, s.radius - 1); break;
      case ']': s.radius = Math.min(BRUSH_RADIUS_MAX, s.radius + 1); break;
      case 'x': s.erase = !s.erase; break;
      default: return false;
    }
    if (this._ring?.isVisible) this._showCursor(this._groundPoint());
    return true;
  }

  _groundPoint() {
    const { scene } = this.editor;
    // Only the ground: gizmos, props and bridge decks are painted straight through.
    const pick = scene.pick(scene.pointerX, scene.pointerY, (mesh) => mesh.name === 'ground');
    return pick?.hit ? pick.pickedPoint.clone() : null;
  }

  _paintTo(point) {
    const { radius, softness, erase } = this._settings;
    const layer = this._layer;
    const isTerrain = layer === 'terrain';
    const changed = this.editor.currentTrack.paint[layer].stroke(this._last, point, {
      value: this._brushValue(),
      radius,
      softness: isTerrain ? softness : 0,
      erase,
    });
    this._last = point;
    if (!changed) return;
    if (layer === 'water') { rebuild.puddles?.(); return; }
    if (PAINT_PLANTS.includes(layer)) { this._stalePlants = layer; return; }
    if (!isTerrain) this.refreshTint();
    if (!isTerrain && layer !== 'roughness') return;
    const d = this._dirty ?? changed;
    this._dirty = {
      minX: Math.min(d.minX, changed.minX), maxX: Math.max(d.maxX, changed.maxX),
      minZ: Math.min(d.minZ, changed.minZ), maxZ: Math.max(d.maxZ, changed.maxZ),
    };
    if (isTerrain) rebuild.paint?.(changed);
  }

  /** What the brush puts down: a terrain name, water, a roughness, or a zone's or plant's settings. */
  _brushValue() {
    const { erase, terrainType, roughness, slowStrength, boostStrength, boostDuration } = this._settings;
    const layer = this._layer;
    if (layer === 'terrain') return terrainType;
    if (erase) return undefined; // everything else is erased whatever its settings
    if (layer === 'roughness') return roughness;
    if (layer === 'water') return true;
    if (layer === 'slowZone') return { slowStrength };
    if (layer === 'speedBoost') return { boostStrength, boostDuration };
    if (PAINT_PLANTS.includes(layer)) {
      const { preset, color, density, minScale, maxScale } = this._settings.plants[layer];
      return { preset, color, density, scale: [Math.min(minScale, maxScale), Math.max(minScale, maxScale)] };
    }
    return {};
  }

  _redrawPlants() {
    if (!this._stalePlants) return;
    rebuild.plants?.(this._stalePlants);
    this._stalePlants = null;
  }

  /** Redraw the tint, after the track's paint changed or was replaced. */
  refreshTint() {
    this._tint.refresh(this.editor.scene, this.editor.currentTrack.paint);
    this._tint.setVisible(this.editor.gizmosVisible);
  }

  setVisible(visible) {
    this._tint.setVisible(visible);
    if (!visible) this.hideCursor();
  }

  endStroke() {
    if (!this._last) return;
    this._last = null;
    this._redrawPlants();
    if (!this._dirty) return;
    // Bumps move the ground, which is too slow to do during the stroke.
    if (this._settings.layer === 'roughness') {
      rebuild.terrainRegion?.(this._dirty);
      rebuild.water?.();
    }
    rebuild.terrainTexture?.(false, { wear: false });
    this._dirty = null;
  }

  // ─── Brush ring ───────────────────────────────────────────────────────────

  _showCursor(point) {
    if (!point) { this.hideCursor(); return; }
    const { radius, erase } = this._settings;
    const { currentTrack: track, terrainQuery } = this.editor;
    this._ringPath.forEach((p, i) => {
      const angle = (i / RING_POINTS) * Math.PI * 2;
      p.x = point.x + Math.cos(angle) * radius;
      p.z = point.z + Math.sin(angle) * radius;
      // The drawn ground, which lags the track while roughness is being painted.
      p.y = terrainQuery.surfaceHeightAt(p.x, p.z, track, { fromY: point.y, fast: true }) + RING_LIFT;
    });
    this._ring = MeshBuilder.CreateLines('paintBrushRing', {
      points: this._ringPath, updatable: true, instance: this._ring,
    }, this.editor.scene);
    this._ring.color = erase ? ERASE_COLOR : PAINT_COLOR;
    this._ring.isPickable = false;
    this._ring.alwaysSelectAsActiveMesh = true; // its bounds are where it was first drawn
    this._ring.renderingGroupId = 1; // drawn over the ground, so bumps don't hide it
    this._ring.isVisible = true;
  }

  hideCursor() {
    if (this._ring) this._ring.isVisible = false;
  }
}
