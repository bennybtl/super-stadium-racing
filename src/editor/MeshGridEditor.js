import { Vector3, MeshBuilder } from "@babylonjs/core";
import rebuild from './editor-rebuild.js';
import { EditorMaterials, LINE_COLOR_MESH_GRID } from './EditorMaterials.js';
import { GIZMO_CLEARANCE, GIZMO_LINE_CLEARANCE, gizmoY } from './gizmo-height.js';

// Defaults for a new *regional* mesh grid (added when a base mesh already exists).
const REGIONAL_DEFAULT = { width: 60, depth: 60, falloff: 15, angle: 0, cols: 9, rows: 9 };

// Control-point height limits (must match the Point Height input's min/max in
// MeshGridPanel.vue). Every write to a point height clamps to this range.
const MIN_POINT_HEIGHT = -30;
const MAX_POINT_HEIGHT = 30;

/** Clamp a point height to the valid range, or null if it isn't a finite number. */
function clampPointHeight(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(MAX_POINT_HEIGHT, Math.max(MIN_POINT_HEIGHT, n));
}

/**
 * MeshGridEditor – terrain mesh deformation via a grid of selectable control points.
 *
 * The track may hold any number of `meshGrid` features. Each is a `cols × rows`
 * grid of control-point heights (row-major in `feature.heights[]`) placed at
 * `centerX/Z` with `width/depth`, an optional `angle` (degrees) and, for regional
 * meshes, a `falloff` blend band. `Track.getHeightAt` samples and sums them.
 *
 * The first mesh added is a full-track base (regional: false → clamp-to-edge
 * spread, unchanged legacy behaviour). Subsequent meshes are smaller regions
 * (regional: true) that ease to zero across their falloff band so they stack
 * without bleeding edge heights across the whole map.
 *
 * Editing: every mesh shows corner-sphere handles; clicking a corner makes that
 * mesh active and reveals its full grid. Clicking any sphere on the active mesh
 * selects that control point for raise/lower via wheel or [ / ] keys; Shift+click
 * adds or removes points so several can be raised or moved together. The larger
 * handle near the middle moves the whole mesh.
 */
export class MeshGridEditor {
  constructor(editorController) {
    this.ec           = editorController;   // EditorController reference
    this.scene        = null;
    this.track        = null;
    this.activeFeature = null;

    // Gizmo state — pointMeshes span every meshGrid feature; each entry knows
    // which feature it belongs to so a click can switch the active mesh.
    this.pointMeshes   = [];   // [{ mesh, r, c, feature }]
    this.selectedPoint = null; // the pointMeshes entry clicked last
    this.selectedPoints = [];  // every selected entry, selectedPoint included
    this.centerGizmos   = [];  // [{ mesh, feature }] — drags the whole mesh
    this.selectedCenter = null; // one of centerGizmos entries
    this.lineSystems   = [];   // one LineSystem per feature

    // Materials (created in activate)
    this.normalMat    = null;
    this.highlightMat = null;

    // UI
    this.stepSize        = 0.5;

    this._boundWheel = this._onWheel.bind(this);
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  activate(scene, track) {
    this.scene = scene;
    this.track = track;

    const m = EditorMaterials.for(scene);
    this.normalMat    = m.meshGridNode;
    this.highlightMat = m.meshGridHighlight;

    document.addEventListener('wheel', this._boundWheel, { passive: false });

    // Build handles for any meshGrid features already in the track (loaded file).
    const features = this._features();
    this.activeFeature = features[0] ?? null;
    if (features.length > 0) {
      this.rebuildGizmos();
      // Panel is intentionally not shown here — it opens when a corner is clicked
      // or when a new mesh grid is added via the Add Entity menu.
    }
  }

  deactivate() {
    document.removeEventListener('wheel', this._boundWheel);
    this.destroyGizmos();
    const s = this.ec._editorStore;
    if (s) s.selectedType = null;
    this.normalMat    = null;
    this.highlightMat = null;
    this.activeFeature = null;
    this.scene = null;
    this.track = null;
  }

  /** All meshGrid features on the track, in array order. */
  _features() {
    return this.track ? this.track.features.filter(f => f.type === 'meshGrid') : [];
  }

  // ─── Feature management ───────────────────────────────────────────────────

  /** Called from EditorController "Add Entity → Mesh Grid" */
  addMeshGridFeature() {
    const existing = this._features();

    let feature;
    if (existing.length === 0) {
      // Base mesh: full-track, legacy clamp-to-edge spread.
      const trackWidth = this.track.width ?? 160;
      const trackDepth = this.track.depth ?? 160;
      const cols = 9, rows = 9;
      feature = {
        type: 'meshGrid', regional: false,
        centerX: 0, centerZ: 0, angle: 0,
        width: trackWidth, depth: trackDepth,
        cols, rows, heights: new Array(cols * rows).fill(0),
      };
    } else {
      // Additional region: smaller, rotatable, blends out across a falloff band.
      // Dropped at the center of the view, like every other immediate add.
      const { width, depth, falloff, angle, cols, rows } = REGIONAL_DEFAULT;
      const center = this.ec.viewCenterXZ();
      feature = {
        type: 'meshGrid', regional: true,
        centerX: center.x, centerZ: center.z, angle,
        width, depth, falloff,
        cols, rows, heights: new Array(cols * rows).fill(0),
      };
    }

    this.ec.saveSnapshot();
    this.track.features.push(feature);
    this.activeFeature = feature;
    this.rebuildGizmos();

    // Auto-select the active mesh's first corner so all its points are visible.
    const firstCorner = this.pointMeshes.find(p => p.feature === feature && p.r === 0 && p.c === 0);
    if (firstCorner) {
      this.selectPoint(firstCorner);
    } else {
      this._syncToStore(feature);
    }

    rebuild.terrain?.();
  }

  deleteMeshGrid() {
    if (!this.activeFeature) return;
    this.ec.saveSnapshot();
    const idx = this.track.features.indexOf(this.activeFeature);
    if (idx > -1) this.track.features.splice(idx, 1);
    this.deselect();
    this.activeFeature = this._features()[0] ?? null;
    this.rebuildGizmos();
    if (this.activeFeature) {
      this._syncToStore(this.activeFeature);
    } else {
      const s = this.ec._editorStore;
      if (s) s.selectedType = null;
    }
    rebuild.terrain?.();
    rebuild.terrainTexture?.();
  }

  duplicateMeshGrid() {
    if (!this.activeFeature) return;
    this.ec.saveSnapshot();
    const src = this.activeFeature;
    const feature = {
      ...src,
      centerX: src.centerX + 10,
      centerZ: src.centerZ + 10,
      heights: [...src.heights],
      // Break the shared references from the spread so edits don't bleed back.
      offsetsX: src.offsetsX ? [...src.offsetsX] : undefined,
      offsetsZ: src.offsetsZ ? [...src.offsetsZ] : undefined,
    };
    this.track.features.push(feature);
    this.rebuildGizmos();
    // Select its move handle: the copy lands almost on top of the original.
    this._selectCenter(this.centerGizmos.find(c => c.feature === feature));
    rebuild.terrain?.();
  }

  flattenGrid() {
    if (!this.activeFeature) return;
    this.ec.saveSnapshot();
    this.activeFeature.heights.fill(0);
    this._updateGizmoPositions();
    rebuild.terrain?.(this.activeFeature);
  }

  /**
   * Resample the active grid to new density + bounds in a single undo step.
   * Heights are bilinearly interpolated from the old grid into the new one.
   */
  applyGridChanges(newCols, newRows, newWidth, newDepth) {
    if (!this.activeFeature) return;
    this.ec.saveSnapshot();

    const f = this.activeFeature;
    const oldCols = f.cols, oldRows = f.rows, oldH = f.heights;

    // Resample heights
    const newH = [];
    for (let r = 0; r < newRows; r++) {
      for (let c = 0; c < newCols; c++) {
        const fc = (newCols > 1) ? c * (oldCols - 1) / (newCols - 1) : 0;
        const fr = (newRows > 1) ? r * (oldRows - 1) / (newRows - 1) : 0;
        const c0 = Math.max(0, Math.min(Math.floor(fc), oldCols - 2));
        const r0 = Math.max(0, Math.min(Math.floor(fr), oldRows - 2));
        const c1 = c0 + 1, r1 = r0 + 1;
        const tc = fc - c0, tr = fr - r0;
        newH.push(
          (oldH[r0 * oldCols + c0] ?? 0) * (1 - tc) * (1 - tr) +
          (oldH[r0 * oldCols + c1] ?? 0) *      tc  * (1 - tr) +
          (oldH[r1 * oldCols + c0] ?? 0) * (1 - tc) *      tr  +
          (oldH[r1 * oldCols + c1] ?? 0) *      tc  *      tr
        );
      }
    }

    f.cols   = newCols;
    f.rows   = newRows;
    f.width  = newWidth;
    f.depth  = newDepth;
    f.heights = newH;
    // Grid topology changed — per-point x/z offsets no longer map; drop them.
    delete f.offsetsX;
    delete f.offsetsZ;

    this.rebuildGizmos();

    // Keep editing flow continuous: auto-select the active mesh's first corner.
    const firstCorner = this.pointMeshes.find(p => p.feature === f && p.r === 0 && p.c === 0);
    if (firstCorner) {
      this.selectPoint(firstCorner);
    } else {
      this._syncToStore(f);
    }

    rebuild.terrain?.();
  }

  // ─── Gizmo creation / teardown ────────────────────────────────────────────

  /**
   * This feature's own height contribution at (x, z), with every other
   * feature excluded from the sum. `Track.getHeightAt` sums all features
   * together, so sampling it plain would place a mesh grid's handles at the
   * *combined* terrain height — meaning a hill or crater placed over the grid
   * would visibly drag its control points along, even though the grid's own
   * `heights[]` data never changed. Isolating the feature keeps handles at
   * exactly what this mesh grid contributes, so it reads as the base layer
   * other features build on top of, matching what's actually stored.
   */
  _ownHeightAt(feature, x, z) {
    return this.track.getHeightAt(x, z, f => f !== feature);
  }

  /** World position of grid point (r, c), applying the mesh's rotation. */
  _gridPointWorld(feature, r, c) {
    const { centerX, centerZ, width, depth, cols, rows } = feature;
    const halfW = width / 2, halfD = depth / 2;
    const stepX = cols > 1 ? width / (cols - 1) : 0;
    const stepZ = rows > 1 ? depth / (rows - 1) : 0;
    const idx = r * cols + c;
    const lx = -halfW + c * stepX + (feature.offsetsX?.[idx] ?? 0);
    const lz = -halfD + r * stepZ + (feature.offsetsZ?.[idx] ?? 0);
    const a = (feature.angle ?? 0) * Math.PI / 180;
    const cosA = Math.cos(a), sinA = Math.sin(a);
    return {
      x: centerX + lx * cosA - lz * sinA,
      z: centerZ + lx * sinA + lz * cosA,
    };
  }

  /**
   * World position of the move handle: the middle of the cell nearest the
   * centre, so it never sits on top of a control point.
   */
  _centerHandleWorld(feature) {
    const { centerX, centerZ, width, depth, cols, rows } = feature;
    const mid = (n, size) => (n > 1 ? -size / 2 + (Math.floor((n - 2) / 2) + 0.5) * size / (n - 1) : 0);
    const lx = mid(cols, width), lz = mid(rows, depth);
    const a = (feature.angle ?? 0) * Math.PI / 180;
    const cosA = Math.cos(a), sinA = Math.sin(a);
    const x = centerX + lx * cosA - lz * sinA;
    const z = centerZ + lx * sinA + lz * cosA;
    return new Vector3(x, gizmoY(this.track, x, z), z);
  }

  /** Rebuild handles + grid lines for every meshGrid feature. */
  rebuildGizmos() {
    this.destroyGizmos();
    for (const feature of this._features()) {
      this._createFeatureGizmos(feature);
    }
    this._updatePointVisibility();
  }

  _createFeatureGizmos(feature) {
    const { cols, rows, width, depth } = feature;
    const stepX  = cols > 1 ? width  / (cols - 1) : 0;
    const stepZ  = rows > 1 ? depth  / (rows - 1) : 0;
    const radius = Math.max(0.9, Math.min(2.0, Math.min(stepX, stepZ) * 0.16));

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const { x: worldX, z: worldZ } = this._gridPointWorld(feature, r, c);
        const worldY = this._ownHeightAt(feature, worldX, worldZ) + GIZMO_CLEARANCE;

        const mesh = MeshBuilder.CreateSphere(`mgPt_${r}_${c}`, {
          diameter: radius,
          segments: 6,
        }, this.scene);
        mesh.position  = new Vector3(worldX, worldY, worldZ);
        mesh.material  = this.normalMat;
        mesh.isPickable = true;
        // Drawn over the ground: another feature can raise it above this mesh's
        // own height, which would bury the handle.
        mesh.renderingGroupId = 3;

        this.pointMeshes.push({ mesh, r, c, feature });
      }
    }

    const center = MeshBuilder.CreateSphere('mgCenter', { diameter: 3, segments: 8 }, this.scene);
    center.position = this._centerHandleWorld(feature);
    center.material = this.normalMat;
    center.renderingGroupId = 3;
    this.centerGizmos.push({ mesh: center, feature });

    this._buildLineSystem(feature);
  }

  destroyGizmos() {
    for (const p of this.pointMeshes) p.mesh.dispose();
    this.pointMeshes = [];
    for (const ls of this.lineSystems) ls.dispose();
    this.lineSystems = [];
    for (const c of this.centerGizmos) c.mesh.dispose();
    this.centerGizmos = [];
    this.selectedPoint = null;
    this.selectedPoints = [];
    this.selectedCenter = null;
  }

  /**
   * On the active mesh show all gizmos once something is selected (otherwise just
   * its corners); on every other mesh show only the corner spheres so an
   * inactive region stays a pickable handle without cluttering the view.
   */
  _updatePointVisibility() {
    const hasSelection = !!(this.selectedPoint || this.selectedCenter);
    for (const p of this.pointMeshes) {
      const { cols, rows } = p.feature;
      const isCorner = (p.r === 0 || p.r === rows - 1) && (p.c === 0 || p.c === cols - 1);
      const isActive = p.feature === this.activeFeature;
      const visible = isCorner || (isActive && hasSelection);
      p.mesh.isVisible = visible;
      p.mesh.isPickable = visible;
    }
    for (const c of this.centerGizmos) c.mesh.isVisible = true;
  }

  _buildLineSystem(feature) {
    const { cols, rows } = feature;
    const lines = [];

    // Horizontal lines (each row left→right)
    for (let r = 0; r < rows; r++) {
      const row = [];
      for (let c = 0; c < cols; c++) {
        const { x: wx, z: wz } = this._gridPointWorld(feature, r, c);
        row.push(new Vector3(wx, this._ownHeightAt(feature, wx, wz) + GIZMO_LINE_CLEARANCE, wz));
      }
      lines.push(row);
    }

    // Vertical lines (each column top→bottom)
    for (let c = 0; c < cols; c++) {
      const col = [];
      for (let r = 0; r < rows; r++) {
        const { x: wx, z: wz } = this._gridPointWorld(feature, r, c);
        col.push(new Vector3(wx, this._ownHeightAt(feature, wx, wz) + GIZMO_LINE_CLEARANCE, wz));
      }
      lines.push(col);
    }

    const ls = MeshBuilder.CreateLineSystem('mgLines', { lines }, this.scene);
    ls.color       = LINE_COLOR_MESH_GRID;
    ls.isPickable  = false;
    this.lineSystems.push(ls);
  }

  /**
   * Refresh sphere positions (rotation/height aware) and rebuild grid lines.
   * Called after height, position, angle or size changes before rebuildTerrain.
   */
  /** Re-sample gizmo heights after a terrain rebuild (EditorController sweep). */
  refreshGizmoHeights() {
    this._updateGizmoPositions();
  }

  _updateGizmoPositions() {
    for (const p of this.pointMeshes) {
      const { x: wx, z: wz } = this._gridPointWorld(p.feature, p.r, p.c);
      p.mesh.position.x = wx;
      p.mesh.position.z = wz;
      p.mesh.position.y = this._ownHeightAt(p.feature, wx, wz) + GIZMO_CLEARANCE;
    }
    for (const c of this.centerGizmos) c.mesh.position = this._centerHandleWorld(c.feature);
    for (const ls of this.lineSystems) ls.dispose();
    this.lineSystems = [];
    for (const feature of this._features()) this._buildLineSystem(feature);
  }

  // ─── Selection ────────────────────────────────────────────────────────────

  selectPoint(pointData) {
    // Switching to a point on a different mesh makes that mesh active.
    if (pointData.feature !== this.activeFeature) {
      this.activeFeature = pointData.feature;
      this._syncToStore(this.activeFeature);
    }
    this.deselect();
    this.selectedPoint = pointData;
    this.selectedPoints = [pointData];
    pointData.mesh.material = this.highlightMat;
    this._updatePointVisibility();
    this._syncPointToStore();
    // Show panel when a corner point is clicked (corners are the entry point
    // to the tool; inner points are only reachable once the panel is already open).
    const { cols, rows } = pointData.feature;
    const isCorner = (pointData.r === 0 || pointData.r === rows - 1) &&
                     (pointData.c === 0 || pointData.c === cols - 1);
    if (isCorner) this._syncToStore(pointData.feature);
  }

  /** Shift+click: add a point of the active mesh to the selection, or drop it. */
  _togglePoint(pointData) {
    if (this.selectedPoints.includes(pointData)) {
      this.selectedPoints = this.selectedPoints.filter(p => p !== pointData);
      pointData.mesh.material = this.normalMat;
    } else {
      this.selectedPoints.push(pointData);
      pointData.mesh.material = this.highlightMat;
    }
    this.selectedPoint = this.selectedPoints.at(-1) ?? null;
    this._updatePointVisibility();
    this._syncPointToStore();
  }

  _selectCenter(center) {
    this.deselect();
    this.selectedCenter = center;
    this.activeFeature = center.feature;
    this.ec._rawDragPos = { x: center.feature.centerX, z: center.feature.centerZ };
    center.mesh.material = this.highlightMat;
    this._updatePointVisibility();
    this._syncToStore(center.feature);
  }

  /** What EditorController moves as a whole feature (see BridgeMeshEditor). */
  get selected() { return this.selectedCenter; }

  /** Uniform sub-editor interface (EditorController.deselectAll). */
  deselect() {
    if (this.selectedCenter) {
      this.selectedCenter.mesh.material = this.normalMat;
      this.selectedCenter = null;
      this.ec._rawDragPos = null;
    }
    this.deselectPoint();
  }

  deselectPoint() {
    for (const p of this.selectedPoints) p.mesh.material = this.normalMat;
    this.selectedPoint = null;
    this.selectedPoints = [];
    this._updatePointVisibility();
    this._syncPointToStore();
  }

  // ─── Height adjustment ────────────────────────────────────────────────────

  adjustHeight(delta) {
    if (!this.selectedPoint) return;
    const { feature } = this.selectedPoint;
    const changes = [];
    for (const { r, c } of this.selectedPoints) {
      const idx = r * feature.cols + c;
      const next = clampPointHeight(feature.heights[idx] + delta);
      if (next != null && next !== feature.heights[idx]) changes.push([idx, next]);
    }
    // All already at the limit (or invalid) → nothing to do.
    if (changes.length === 0) return;
    this.ec.saveSnapshot(true);
    for (const [idx, next] of changes) feature.heights[idx] = next;
    this._updateGizmoPositions();
    this._syncPointToStore();
    rebuild.terrain?.(feature);
  }

  /** Move the whole mesh (its centre handle is selected). Returns the applied delta. */
  move(movement) {
    if (!this.selectedCenter || (movement.x === 0 && movement.z === 0)) return new Vector3(0, 0, 0);
    this.ec.saveSnapshot(true);
    const { feature } = this.selectedCenter;
    if (!this.ec._rawDragPos) this.ec._rawDragPos = { x: feature.centerX, z: feature.centerZ };
    const raw = this.ec._rawDragPos;
    raw.x += movement.x;
    raw.z += movement.z;
    const prevX = feature.centerX, prevZ = feature.centerZ;
    feature.centerX = this.ec._snap(raw.x, 'x');
    feature.centerZ = this.ec._snap(raw.z, 'z');
    this._updateGizmoPositions();
    rebuild.terrain?.(feature);
    return new Vector3(feature.centerX - prevX, 0, feature.centerZ - prevZ);
  }

  // ─── X/Z movement (drag; called from EditorController via moveSelectedPoint) ─

  /** Lazily create the per-point x/z offset arrays for a feature. */
  _ensureOffsets(feature) {
    const n = feature.cols * feature.rows;
    if (!feature.offsetsX) feature.offsetsX = new Array(n).fill(0);
    if (!feature.offsetsZ) feature.offsetsZ = new Array(n).fill(0);
  }

  /**
   * Move the selected control points in the X/Z plane by a world-space delta.
   * The delta is rotated into the mesh's local frame and stored as a per-point
   * offset, clamped to under half a cell so warped quads never fold. Returns the
   * last-clicked point's applied world delta so the camera can follow, mirroring polyHill.
   */
  moveSelectedPoint(dx, dz) {
    if (!this.selectedPoint) return { x: 0, z: 0 };
    const { feature } = this.selectedPoint;
    this.ec.saveSnapshot(true);
    this._ensureOffsets(feature);

    // World delta → local (undo the mesh rotation).
    const a = (feature.angle ?? 0) * Math.PI / 180;
    const cosA = Math.cos(a), sinA = Math.sin(a);
    const ldx =  dx * cosA + dz * sinA;
    const ldz = -dx * sinA + dz * cosA;

    const stepX = feature.cols > 1 ? feature.width / (feature.cols - 1) : 0;
    const stepZ = feature.rows > 1 ? feature.depth / (feature.rows - 1) : 0;
    const limX = stepX * 0.49, limZ = stepZ * 0.49;
    let adx = 0, adz = 0; // applied (clamped) delta; selectedPoint comes last
    for (const { r, c } of this.selectedPoints) {
      const idx = r * feature.cols + c;
      const prevX = feature.offsetsX[idx], prevZ = feature.offsetsZ[idx];
      const newX = Math.max(-limX, Math.min(limX, prevX + ldx));
      const newZ = Math.max(-limZ, Math.min(limZ, prevZ + ldz));
      feature.offsetsX[idx] = newX;
      feature.offsetsZ[idx] = newZ;
      adx = newX - prevX;
      adz = newZ - prevZ;
    }

    this._updateGizmoPositions();
    rebuild.terrain?.(feature);

    // Report the applied (clamped) delta back in world space for camera follow.
    return { x: adx * cosA - adz * sinA, z: adx * sinA + adz * cosA };
  }

  /** Force an immediate terrain + texture rebuild when the x/z drag ends. */
  endDrag() {
    const feature = (this.selectedPoint ?? this.selectedCenter)?.feature;
    if (!feature) return;
    rebuild.terrain?.(feature);
    rebuild.terrainTexture?.();
  }

  _onWheel(event) {
    // Shift turns the wheel sideways on a Mac, leaving deltaY at 0.
    if (!this.selectedPoint || !event.deltaY) return;
    // Only intercept when over the 3-D canvas, not the UI panel
    if (event.target && event.target.closest('#mesh-grid-panel')) return;
    event.preventDefault();
    const delta = event.deltaY < 0 ? this.stepSize : -this.stepSize;
    this.adjustHeight(delta);
  }

  // ─── Pointer / key event delegation ─────────────────────────────────────

  /**
   * Pick the control-point sphere under the cursor, considering only this
   * tool's own (visible, pickable) spheres. The coarse ground mesh is pickable
   * and the spheres sit on the terrain surface, so a normal closest-hit pick
   * frequently returns the ground instead of a half-buried sphere — restricting
   * the pick to the handles makes them reliably clickable. Returns the sphere
   * mesh or null.
   */
  pickControlPoint() {
    if (!this.scene) return null;
    const pick = this.scene.pick(
      this.scene.pointerX,
      this.scene.pointerY,
      (m) => m.isPickable && (this.pointMeshes.some(p => p.mesh === m) || this.centerGizmos.some(c => c.mesh === m)),
    );
    return pick?.hit ? pick.pickedMesh : null;
  }

  /**
   * Call from EditorController's handlePointerDown BEFORE other entity checks.
   * Returns true if this tool consumed the click.
   */
  onPointerDown(pickedMesh, { shiftKey = false } = {}) {
    const center = this.centerGizmos.find(c => c.mesh === pickedMesh);
    if (center) {
      if (this.selectedCenter !== center) this._selectCenter(center);
      return true;
    }
    for (const p of this.pointMeshes) {
      if (pickedMesh === p.mesh) {
        if (shiftKey && this.selectedPoint && p.feature === this.activeFeature) {
          this._togglePoint(p);
        } else if (this.selectedPoint !== p) {
          this.selectPoint(p);
        }
        return true;
      }
    }
    // Missed all control points: keep the current selection so the grid's
    // gizmos stay visible until the feature itself is deselected. A terrain
    // click no longer deselects; EditorController treats the miss as a
    // camera-pan candidate.
    return false;
  }

  /**
   * Call from EditorController's handleKeyDown.
   * Returns true if this tool consumed the key event.
   */
  onKeyDown(event) {
    if (!this.selectedPoint) return false;

    if (event.key === 'ArrowDown' || event.key === '[') {
      this.adjustHeight(-this.stepSize);
      return true;
    }
    if (event.key === 'ArrowUp' || event.key === ']') {
      this.adjustHeight(this.stepSize);
      return true;
    }
    return false;
  }

  // ─── Called by _applySnapshot (undo / redo) ───────────────────────────────

  /**
   * After undo/redo restores features[], tear down old gizmos and rebuild
   * from whatever meshGrid features now exist in the track.
   */
  onSnapshotRestored() {
    this.deselect();
    const features = this._features();
    // Keep the active mesh if it survived the restore, else fall back to first.
    if (!features.includes(this.activeFeature)) {
      this.activeFeature = features[0] ?? null;
    }
    this.rebuildGizmos();
    if (this.activeFeature) {
      this._syncToStore(this.activeFeature);
    } else {
      const s = this.ec._editorStore;
      if (s) s.selectedType = null;
    }
  }

  // ─── Store sync (replaces the old DOM panel) ─────────────────────────────────────

  /** Push feature properties to the Pinia store and open the Vue panel. */
  _syncToStore(feature) {
    const s = this.ec._editorStore;
    if (!s) return;
    const trackWidth = this.track.width ?? 160;
    const trackDepth = this.track.depth ?? 160;
    s.meshGrid.cols      = feature.cols;
    s.meshGrid.rows      = feature.rows;
    s.meshGrid.width     = feature.width;
    s.meshGrid.depth     = feature.depth;
    s.meshGrid.maxWidth  = Math.max(trackWidth, feature.width);
    s.meshGrid.maxDepth  = Math.max(trackDepth, feature.depth);
    s.meshGrid.smoothing = feature.smoothing ?? 0;
    s.meshGrid.angle     = feature.angle ?? 0;
    s.meshGrid.falloff   = feature.falloff ?? REGIONAL_DEFAULT.falloff;
    s.meshGrid.regional  = !!feature.regional;
    s.selectedType       = 'meshGrid';
  }

  /** Push the currently selected point's height (or clear selection) to the store. */
  _syncPointToStore() {
    const s = this.ec._editorStore;
    if (!s) return;
    if (this.selectedPoint) {
      const { r, c, feature } = this.selectedPoint;
      s.meshGrid.pointHeight  = feature.heights[r * feature.cols + c];
      s.meshGrid.hasSelection = true;
    } else {
      s.meshGrid.hasSelection = false;
      s.meshGrid.pointHeight  = 0;
    }
  }

  /** Called by the bridge when the Vue height input commits a value. */
  setPointHeightFromStore(v) {
    if (!this.selectedPoint) return;
    const clamped = clampPointHeight(v);
    // Reject non-numeric input (e.g. a cleared field): revert the panel to the
    // point's current height rather than writing NaN.
    if (clamped == null) { this._syncPointToStore(); return; }
    this.ec.saveSnapshot(true);
    const { feature } = this.selectedPoint;
    for (const { r, c } of this.selectedPoints) feature.heights[r * feature.cols + c] = clamped;
    this._updateGizmoPositions();
    const s = this.ec._editorStore;
    // Mirror the clamped value back so an out-of-range entry snaps into range.
    if (s) s.meshGrid.pointHeight = clamped;
    rebuild.terrain?.(feature);
  }

  /** Set the active mesh's rotation (degrees). Repositions gizmos live. */
  setAngle(v) {
    if (!this.activeFeature) return;
    this.ec.saveSnapshot(true);
    this.activeFeature.angle = v;
    this._updateGizmoPositions();
    rebuild.terrain?.(this.activeFeature);
  }

  /**
   * Regional meshes fade out past their edges; the others carry their edge
   * heights across the rest of the track.
   */
  setRegional(on) {
    if (!this.activeFeature) return;
    this.ec.saveSnapshot();
    this.activeFeature.regional = on;
    if (on) this.activeFeature.falloff ??= REGIONAL_DEFAULT.falloff;
    this._updateGizmoPositions();
    rebuild.terrain?.();
  }

  /** Set the active region's edge-blend band width. */
  setFalloff(v) {
    if (!this.activeFeature) return;
    this.ec.saveSnapshot(true);
    this.activeFeature.falloff = v;
    rebuild.terrain?.(this.activeFeature);
  }
}
