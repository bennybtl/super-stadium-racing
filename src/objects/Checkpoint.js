import {
  MeshBuilder,
  StandardMaterial,
  Color3,
  Vector3,
  DynamicTexture,
  TransformNode,
} from "@babylonjs/core";
import { basicColors } from "../constants";
import { projectGroundDecal, makeDecalMaterial } from "../managers/groundDecal.js";
import { applyDecalWear } from "../managers/decalShapes.js";

// Gate posts are plain cylinders, same footprint/height as the old barrel
// model — visible only for the active/next gate (see setActive); every other
// gate shows nothing but its ground decal.
const POST_COLOR     = new Color3(0.25, 1.0, 0.25);
const POST_EMISSIVE  = new Color3(0.15, 0.45, 0.15);
// Joker gates get gold posts, matching their decal.
const JOKER_POST_COLOR    = new Color3(1.0, 0.84, 0.0);
const JOKER_POST_EMISSIVE = new Color3(0.45, 0.36, 0.0);
const POST_DIAMETER  = 1;
const POST_HEIGHT    = 1.3;
const HANDLE_HEIGHT = 2.5;
const HANDLE_DIAMETER = 1.25;

/**
 * Checkpoint — a single racing gate: two barrels and a ground decal.
 *
 * Owns all Babylon mesh/material creation and disposal.
 * The manager is responsible for collision detection and lifecycle orchestration.
 */
export class Checkpoint {
  /**
   * @param {object} feature   - track feature of type "checkpoint"
   * @param {boolean} isFinish - true if this is the final gate (finish line)
   * @param {Track} track      - used to sample terrain height
   * @param {BABYLON.Scene} scene
   * @param {BABYLON.ShadowGenerator} shadows
   */
  constructor(feature, isFinish, track, scene, shadows) {
    this.feature  = feature;
    this.isFinish = isFinish;
    this._scene   = scene;
    this._track   = track;

    const terrainHeight = track.getHeightAt(feature.centerX, feature.centerZ);

    // Parent container — children inherit position + heading rotation
    this.container = new TransformNode("checkpointContainer", scene);
    this.container.position = new Vector3(feature.centerX, terrainHeight, feature.centerZ);
    this.container.rotation.y = feature.heading;

    // Barrels at ±halfWidth along the local X axis,
    // each placed at the terrain height beneath them
    const halfWidth = feature.width / 2;
    this.barrel1 = this._createBarrel("barrel1",  halfWidth, feature, terrainHeight, track, scene, shadows);
    this.barrel2 = this._createBarrel("barrel2", -halfWidth, feature, terrainHeight, track, scene, shadows);

    // Center handle used for selection and dragging
    this.handle = this._createHandle(scene);

    // Ground decal (numbered or finish-line checkerboard)
    this.decal = feature.checkpointNumber !== null
      ? this._createDecal(feature, isFinish, scene)
      : null;
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /** Show this checkpoint's posts only when it is the player's next target. */
  setActive(isActive) {
    if (this._barrel1Mesh) this._barrel1Mesh.isVisible = isActive;
    if (this._barrel2Mesh) this._barrel2Mesh.isVisible = isActive;
  }

  /** Redraw the ground decal after a renumber or width change. */
  updateDecal(checkpointNumber, isFinish) {
    this.feature.checkpointNumber = checkpointNumber;
    this.isFinish = isFinish;
    if (!this.decal) return;
    this.decal.dispose();
    this.decal = this._createDecal(this.feature, isFinish, this._scene);
  }

  /** Reposition barrels and rebuild the decal after the gate width changes. */
  updateWidth(newWidth) {
    this.feature.width = newWidth;
    this.reseatBarrels();
    if (this.decal) this.updateDecal(this.feature.checkpointNumber, this.isFinish);
  }

  /**
   * Re-drop both barrels onto the terrain for the gate's current
   * center / heading / width. Each barrel sits at ±halfWidth along the local X
   * axis; its local Y offset is the terrain height at its own world position
   * relative to the container's center height, so barrels follow slopes.
   *
   * Must be called whenever the gate's position or heading changes on non-flat
   * terrain — otherwise barrels keep the offset baked in at creation time and
   * float or sink (the container Y alone only tracks the center).
   */
  reseatBarrels() {
    const f = this.feature;
    const halfWidth = f.width / 2;
    const containerTerrainY = this._track.getHeightAt(f.centerX, f.centerZ);
    const cos = Math.cos(f.heading);
    const sin = Math.sin(f.heading);

    // Barrel 1 (+halfWidth)
    const w1x = f.centerX + halfWidth * cos;
    const w1z = f.centerZ - halfWidth * sin;
    this.barrel1.position.x = halfWidth;
    this.barrel1.position.y = this._track.getHeightAt(w1x, w1z) - containerTerrainY;

    // Barrel 2 (-halfWidth)
    const w2x = f.centerX - halfWidth * cos;
    const w2z = f.centerZ + halfWidth * sin;
    this.barrel2.position.x = -halfWidth;
    this.barrel2.position.y = this._track.getHeightAt(w2x, w2z) - containerTerrainY;
  }

  dispose() {
    if (this.decal)    this.decal.dispose();
    if (this.handle)   this.handle.dispose();
    if (this.barrel1)  this.barrel1.dispose();
    if (this.barrel2)  this.barrel2.dispose();
    if (this._barrel1Mat) this._barrel1Mat.dispose();
    if (this._barrel2Mat) this._barrel2Mat.dispose();
    if (this._handleMat) this._handleMat.dispose();
    if (this.container) this.container.dispose();
  }

  // ─── Private: mesh construction ──────────────────────────────────────────

  _createBarrel(name, localX, feature, containerTerrainY, track, scene, shadows) {
    const barrelRoot = new TransformNode(name, scene);

    // Compute the barrel's world XZ from the container centre + heading offset
    const cos = Math.cos(feature.heading);
    const sin = Math.sin(feature.heading);
    const worldX = feature.centerX + localX * cos;
    const worldZ = feature.centerZ - localX * sin;

    // Sample terrain height at the barrel's own world position and convert
    // the difference back to local Y so the barrel sits on the ground
    const barrelTerrainY = track.getHeightAt(worldX, worldZ);
    const localYOffset   = barrelTerrainY - containerTerrainY;

    barrelRoot.position = new Vector3(localX, localYOffset, 0);
    barrelRoot.parent   = this.container;

    const barrelMat = new StandardMaterial(`${name}Mat`, scene);
    barrelMat.diffuseColor = (feature.jokerLap ? JOKER_POST_COLOR : POST_COLOR).clone();
    barrelMat.emissiveColor = (feature.jokerLap ? JOKER_POST_EMISSIVE : POST_EMISSIVE).clone();
    barrelMat.specularColor = new Color3(0.1, 0.1, 0.1);

    const mesh = MeshBuilder.CreateCylinder(`${name}Mesh`, {
      diameter: POST_DIAMETER,
      height:   POST_HEIGHT,
    }, scene);
    mesh.parent = barrelRoot;
    mesh.position.y = POST_HEIGHT / 2; // root sits at ground level; centre the post above it
    mesh.material = barrelMat;
    mesh.isVisible = false; // shown only for the active/next gate, see setActive
    mesh.isPickable = false;
    mesh.receiveShadows = true;
    if (shadows) shadows.addShadowCaster(mesh);

    if (name === "barrel1") { this._barrel1Mat = barrelMat; this._barrel1Mesh = mesh; }
    if (name === "barrel2") { this._barrel2Mat = barrelMat; this._barrel2Mesh = mesh; }

    return barrelRoot;
  }

  _createHandle(scene) {
    const handleMat = new StandardMaterial('checkpointHandleMat', scene);
    handleMat.diffuseColor = basicColors.gray.diffuse.clone();
    handleMat.specularColor = new Color3(0.12, 0.12, 0.12);
    handleMat.emissiveColor = basicColors.gray.emissive.clone();
    // Faint at rest so selecting it reads as an alpha jump to solid, matching
    // the hill/zone handle gizmos (EditorMaterials.handleSphere).
    handleMat.alpha = 0.50;

    const handle = MeshBuilder.CreateSphere('checkpointHandle', {
      diameter: HANDLE_DIAMETER,
      segments: 8,
    }, scene);
    handle.parent = this.container;
    handle.position = new Vector3(0, HANDLE_HEIGHT, 0);
    handle.material = handleMat;
    handle.isPickable = true;
    handle.isVisible = false;

    this._handleMat = handleMat;
    return handle;
  }

  _createDecal(feature, isFinish, scene) {
    // Finish: square texture + square decal.
    // Numbered: fixed-height texture/decal (8 world units); width scales with gate so
    // only the connector lines grow — the box and number stay the same size.
    const texH = 512;
    const fixedWorldH = 8;
    const texW   =  Math.max(texH, Math.round(texH * feature.width / fixedWorldH));
    const decalW = feature.width;
    const decalH = fixedWorldH;

    const decalTexture = new DynamicTexture("cpDecalTex", { width: texW, height: texH }, scene);
    const ctx          = decalTexture.getContext();

    ctx.clearRect(0, 0, texW, texH);
    if (isFinish) {
      this._drawFinishDecal(ctx, feature.checkpointNumber, texW, texH);
    } else {
      this._drawNumberedDecal(ctx, feature.checkpointNumber, this._decalLabel(feature), texW, texH);
    }
    // Applied here rather than inside the draw helpers so the decal's world
    // footprint is in scope — wear grain is sized in world units.
    applyDecalWear(ctx, texW, texH, {
      seed: feature.checkpointNumber,
      worldWidth: decalW,
      worldDepth: decalH,
    });
    decalTexture.update();

    // Find the ground mesh to project the decal onto
    const ground = scene.getMeshByName("ground");
    if (!ground) {
      // Fallback to flat plane if ground mesh not available
      return this._createFlatDecal(decalTexture, decalW, decalH, scene);
    }

    // World position on the terrain surface at the checkpoint center
    const terrainY = this._track.getHeightAt(feature.centerX, feature.centerZ);

    // Project the decal onto the ground mesh, rotated to face the gate heading.
    const decal = projectGroundDecal(ground, "cpDecal", {
      position: new Vector3(feature.centerX, terrainY, feature.centerZ),
      width: decalW,
      depth: decalH,
      angle: -feature.heading - Math.PI / 2,
    });
    decal.material = makeDecalMaterial(scene, "cpDecalMat", decalTexture);

    return decal;
  }

  /** Fallback flat plane decal when the ground mesh isn't available. */
  _createFlatDecal(decalTexture, decalW, decalH, scene) {
    const decal = MeshBuilder.CreatePlane("cpDecal", { width: decalW, height: decalH }, scene);
    decal.rotation.x = Math.PI / 2;
    decal.position   = new Vector3(0, 0.06, 0);
    decal.parent     = this.container;

    decal.material = makeDecalMaterial(scene, "cpDecalMat", decalTexture);
    return decal;
  }

  // ─── Private: decal drawing ───────────────────────────────────────────────
  _drawArrowDecal(ctx, texW, baseWidth = 240) {
    // Direction triangle — fixed size, centered horizontally
    const triCX   = texW / 2;
    const triTop  = 20;
    const triBase = 120;
    const triHalfW = baseWidth / 2;
    ctx.fillStyle = this.feature.jokerLap ? "#ffd700" : "white";
    ctx.beginPath();
    ctx.moveTo(triCX, triTop);
    ctx.lineTo(triCX - triHalfW, triBase);
    ctx.lineTo(triCX + triHalfW, triBase);
    ctx.closePath();
    ctx.fill();
  }

  _drawFinishDecal(ctx, checkpointNumber, texW, texH) {
    const rectW = texW;
    const rectX = 0;
    const rectY = 196;

    this._drawArrowDecal(ctx, texW, 240);

    const cols = Math.max(2, Math.round(rectW / 38));
    const rows = 3;
    const cellW = rectW / cols;
    const cellH = cellW;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        ctx.fillStyle = (r + c) % 2 === 0 ? "white" : "transparent";
        ctx.fillRect(rectX + c * cellW, rectY + r * cellH, cellW, cellH);
      }
    }

  }

  /**
   * Decal text for a gate: the step number, plus an a/b/c… suffix when the step
   * has alternatives (e.g. "2a" / "2b" for two gates sharing step 2).
   */
  _decalLabel(feature) {
    const n = feature.checkpointNumber;
    let label = `${n}`;
    if (feature._altCount > 1 && feature._altIndex != null) {
      label += String.fromCharCode(97 + feature._altIndex);
    }
    if (feature.jokerLap) label = `${n}J`;
    return label;
  }

  _drawNumberedDecal(ctx, checkpointNumber, label, texW, texH) {
    this._drawArrowDecal(ctx, texW)

    // Joker-lap gates get a gold box/label instead of white — a branch that's
    // never required, only has to be taken once over the whole race.
    const markColor = this.feature.jokerLap ? "#ffd700" : "white";

    // Square border — fixed pixel dimensions, always centered horizontally
    const sqW = 240, sqH = 228;
    const sqLeft   = Math.round((texW - sqW) / 2);
    const sqRight  = sqLeft + sqW;
    const sqTop    = 148;
    const sqBottom = sqTop + sqH;
    ctx.strokeStyle = markColor;
    ctx.lineWidth   = 18;
    ctx.strokeRect(sqLeft, sqTop, sqW, sqH);

    // Horizontal lines from each barrel edge to the square, with padding on both ends
    const lineThick = 18;
    const linePad   = 64;
    const lineY     = Math.round((sqTop + sqBottom) / 2) - lineThick / 2;
    ctx.fillStyle   = markColor;
    ctx.fillRect(linePad,           lineY, sqLeft  - linePad * 2,          lineThick);
    ctx.fillRect(sqRight + linePad, lineY, texW - sqRight - linePad * 2,   lineThick);

    // Checkpoint label (number, plus a/b suffix for alternatives, plus "J" for
    // joker-lap gates). Shrink the font for multi-character labels so they
    // still fit the box.
    ctx.fillStyle    = markColor;
    ctx.font         = `bold ${label.length > 1 ? 150 : 210}px Arial`;
    ctx.textAlign    = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, texW / 2, (sqTop + sqBottom + 20) / 2);

  }
}
