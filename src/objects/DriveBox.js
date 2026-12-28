import { Matrix, MeshBuilder, PhysicsAggregate, PhysicsShapeType, Vector3, Quaternion, StandardMaterial, Color3 } from "@babylonjs/core";
import { BridgeMesh } from "./BridgeMesh.js";
import { bridgeDeckHeightAtLocal } from "../world/feature-geometry.js";

// Extra depth below the lowest terrain corner so a solid-base box never shows
// a gap between its sides and the ground.
const SOLID_BASE_MARGIN = 0.5;

// Cosmetic support legs along the two long (slope-direction) edges — see
// DriveBox._buildLegs. Purely decorative: the collider/solid base already
// handle physics, these just keep a tall ramp from reading as a floating slab.
const LEG_SPACING = 2.75;      // world units between legs along an edge
const LEG_ROW_SPACING = 4;     // world units between rows across a wide box — the
                                // two edges always get a row; a box wider than this
                                // fills in with evenly-spaced interior rows too
const LEG_MIN_RUN = LEG_SPACING * 1.5; // shorter than this, skip legs entirely
const LEG_MIN_HEIGHT = 0.4;    // shorter than this, a leg would look like a stub
const LEG_TOP_MARGIN = 0.3;    // tuck the top this far below the deck, so the
                                // post's own top corners never poke past the
                                // silhouette of the (possibly slanted) side face
const LEG_OUTSET = 0.05;       // nudge just past the face to avoid z-fighting
const LEG_WIDTH = 0.14;
const LEG_DEPTH = 0.18;
// Curved wedge: grid columns the profile is sampled at.
const CURVE_COLS = 13;
// Least depth a curved slab's collider ends are buried below the surface; any
// shallower and a truck's nose, dipping into the curve, catches on them.
const CURVE_COLLIDER_BURY = 0.6;

const LEG_COLOR = new Color3(0.16, 0.16, 0.17);

function _rotateVector(x, z, rotationDeg = 0) {
  const rad = rotationDeg * Math.PI / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: x * cos - z * sin,
    z: x * sin + z * cos,
  };
}

function _resolveHeights(feature) {
  const sloped = feature.heightAtMin !== undefined;
  const hLo = sloped ? (feature.heightAtMin ?? 0) : (feature.height ?? 2);
  const hHi = sloped ? (feature.heightAtMax ?? hLo) : (feature.height ?? 2);
  return { hLo, hHi };
}

/**
 * Curved-wedge profile: how far the surface sags below the straight wedge at
 * fraction `t` (0..1 along +X). A parabola, `sag`·t(1−t), so `curve` 1 leaves
 * the low edge level and doubles the straight slope at the high edge.
 */
function _resolveSag(feature) {
  if (feature.heightAtMin === undefined) return 0;
  const { hLo, hHi } = _resolveHeights(feature);
  return Math.abs(hHi - hLo) * Math.max(0, Math.min(1, feature.curve ?? 0));
}

/**
 * Derive a bridgeMesh-shaped feature from a driveBox feature: a 2×2 grid, or
 * 2 rows × CURVE_COLS for a curved wedge. The driveBox
 * stores terrain-relative heights (squareHill feel); the derived grid carries
 * the absolute world-Y heights BridgeMesh expects.
 *
 * Heights resolve against a plane fitted through the terrain at the four
 * footprint corners, not a single center sample, so a box sitting on a slope
 * tilts with the ground instead of staying level (which buried its uphill edge
 * and floated the downhill one). Averaging the corners is the least-squares fit
 * for four points on a rectangle, so local bumps don't drag the whole box. The
 * terrain part stays planar — a wedge's own rise and curve are added on top.
 */
export function deriveDriveBoxGrid(feature, track) {
  const {
    centerX, centerZ,
    width, depth,
    rotation = 0,
    solidBase = true,
    thickness = 0.4,
    layerId = 0,
  } = feature;

  const { hLo, hHi } = _resolveHeights(feature);
  const halfW = width / 2;
  const halfD = depth / 2;

  // Corner order matches a row-major 2×2 grid:
  // r0c0 (−X,−Z), r0c1 (+X,−Z), r1c0 (−X,+Z), r1c1 (+X,+Z).
  const localCorners = [[-halfW, -halfD], [halfW, -halfD], [-halfW, halfD], [halfW, halfD]];
  const centerTerrainY = track?.getHeightAt?.(centerX, centerZ) ?? 0;
  const cornerTerrainY = localCorners.map(([lx, lz]) => {
    const rotated = _rotateVector(lx, lz, rotation);
    return track?.getHeightAt?.(centerX + rotated.x, centerZ + rotated.z) ?? centerTerrainY;
  });

  const baseY = (cornerTerrainY[0] + cornerTerrainY[1] + cornerTerrainY[2] + cornerTerrainY[3]) / 4;
  const terrainGradX = width > 0
    ? ((cornerTerrainY[1] + cornerTerrainY[3]) - (cornerTerrainY[0] + cornerTerrainY[2])) / (2 * width)
    : 0;
  const terrainGradZ = depth > 0
    ? ((cornerTerrainY[2] + cornerTerrainY[3]) - (cornerTerrainY[0] + cornerTerrainY[1])) / (2 * depth)
    : 0;

  const sag = _resolveSag(feature);
  const cols = sag > 0 ? CURVE_COLS : 2;
  const heights = [];
  for (const lz of [-halfD, halfD]) {
    for (let c = 0; c < cols; c++) {
      const t = c / (cols - 1);
      const lx = -halfW + t * width;
      heights.push(
        baseY + terrainGradX * lx + terrainGradZ * lz + hLo + (hHi - hLo) * t - sag * t * (1 - t)
      );
    }
  }

  let resolvedThickness = Math.max(0.1, thickness);
  if (solidBase) {
    // Deep enough that the flat bottom clears the terrain at every corner, so
    // the sides visually extend into the ground. Now that the top tracks the
    // terrain plane this stays close to the box's own height instead of growing
    // with the slope.
    let maxDrop = 0;
    const cornerHeights = [heights[0], heights[cols - 1], heights[cols], heights[2 * cols - 1]];
    for (let i = 0; i < 4; i++) {
      maxDrop = Math.max(maxDrop, cornerHeights[i] - cornerTerrainY[i]);
    }
    resolvedThickness = Math.max(0.1, maxDrop + SOLID_BASE_MARGIN);
  }

  return {
    type: 'bridgeMesh',
    centerX, centerZ,
    width, depth,
    cols, rows: 2,
    heights,
    rotation,
    thickness: resolvedThickness,
    layerId,
    color: feature.color,
    sideColor: feature.sideColor,
  };
}

/**
 * DriveBox — a parametric drivable box or wedge (ramps, boxes, thin flat
 * bridges). Internally composes a BridgeMesh built from a derived grid,
 * inheriting its material, drive-surface registration and terrain seams —
 * plus an invisible side collider (see _buildCollider) matching the slab, so
 * trucks bump off the faces instead of being lifted onto the top by the floor
 * raycast.
 *
 * Feature format:
 *   {
 *     type:        'driveBox',
 *     centerX:     number,
 *     centerZ:     number,
 *     width:       number,   // local X extent (slope runs along X in wedge mode)
 *     depth:       number,   // local Z extent
 *     rotation:    number,   // yaw in degrees (bridgeMesh convention)
 *     height:      number,   // flat mode: clearance above the terrain plane
 *     heightAtMin: number,   // wedge mode (presence switches, like squareHill)
 *     heightAtMax: number,   //   clearance above terrain at the −X / +X edges
 *     curve:       number,   // wedge mode: 0 (default) straight … 1 fully concave
 *     solidBase:   boolean,  // true (default): base extends to terrain
 *     thickness:   number,   // slab thickness when solidBase is false
 *     layerId:     number,   // surface layer id (default 0)
 *     color:       string,   // top face: hex for flat diffuse, else terrain look
 *     sideColor:   string,   // sides + bottom; absent = same material as the top
 *   }
 */
export class DriveBox {
  constructor(feature, track, scene, shadows = null, driveSurfaceManager = null, terrainBlendConfig = null) {
    this.feature = feature;
    this._scene = scene;

    const derived = deriveDriveBoxGrid(feature, track);
    this._bridge = new BridgeMesh(derived, track, scene, shadows, driveSurfaceManager, terrainBlendConfig);
    this._buildCollider(feature, derived, scene);
    this._buildLegs(feature, derived, track, scene, shadows);
  }

  /**
   * Oriented box collider(s) matching the slab, rolled about local Z for a
   * wedge (roll applies before yaw in Babylon's YawPitchRoll order) so they hug
   * the ramp instead of walling off its bounding box.
   *
   * The collider spans the real slab — bottom to drive surface — with no inset.
   * "A truck that has reached the deck passes; one below it is blocked" comes
   * from the truck side now: StaticBodyCollisionManager resolves against the
   * chassis box (TRUCK_COLLISION_STEP_LIFT), whose lifted bottom clears a
   * surface the truck has climbed onto (or a low slab it can drive over) while
   * still catching the faces of anything genuinely taller than a wheel.
   *
   * A curved wedge takes several boxes, each topped by a tangent plane of the
   * curve. Tangents of a concave ramp never rise above it, so no box end sticks
   * out of the drive surface the way end-to-end strips' would.
   */
  _buildCollider(feature, derived, scene) {
    this._colliderMeshes = [];
    this._colliderAggregates = [];
    const { width, depth } = feature;
    const { heights, thickness, cols } = derived;
    if (thickness <= 0.05) return;

    // Read the finished top surface rather than the wedge rise alone, so the
    // collider follows the terrain tilt baked into `heights` too.
    const h00 = heights[0], h01 = heights[cols - 1], h10 = heights[cols], h11 = heights[2 * cols - 1];
    const gradX = width > 0 ? ((h01 + h11) - (h00 + h10)) / (2 * width) : 0;
    const gradZ = depth > 0 ? ((h10 + h11) - (h00 + h01)) / (2 * depth) : 0;
    const centroidY = (h00 + h01 + h10 + h11) / 4;

    const sag = _resolveSag(feature);
    if (!(sag > 0)) {
      this._addColliderBox(feature, { x0: -width / 2, x1: width / 2, gradX, gradZ, centerY: centroidY, height: thickness }, scene);
      return;
    }

    // The tangent at t0 drops sag·(t − t0)² below the surface at t.
    // A solid base can run every tangent the full width; an open slab clips
    // each one before it hangs far out of the slab's underside.
    const solid = feature.solidBase !== false;
    const reach = solid ? 1 : Math.sqrt(Math.max(thickness, CURVE_COLLIDER_BURY) / sag);
    const steps = Math.max(4, Math.ceil(1 / (2 * reach)));
    const { hLo, hHi } = _resolveHeights(feature);
    for (let i = 0; i <= steps; i++) {
      const s = i / steps; // from the low edge
      const t0 = hHi >= hLo ? s : 1 - s;
      const tMin = Math.max(0, t0 - reach);
      const tMax = Math.min(1, t0 + reach);
      const tMid = (tMin + tMax) / 2;
      const tangentGradX = gradX - sag * (1 - 2 * t0) / width;
      const surfaceY = centroidY + gradX * width * (tMid - 0.5) - sag * tMid * (1 - tMid);
      // The gentlest tangent carries the full depth of a solid base; the steeper
      // ones only need to reach the tangent below them, which keeps their
      // rolled bottoms from swinging out past the back face.
      const height = solid && i > 0
        ? Math.min(thickness, sag * (2 * (1 - s) + 1 / steps) / steps + SOLID_BASE_MARGIN)
        : thickness;
      this._addColliderBox(feature, {
        x0: (tMin - 0.5) * width,
        x1: (tMax - 0.5) * width,
        gradX: tangentGradX,
        gradZ,
        centerY: surfaceY - sag * (tMid - t0) ** 2,
        height,
      }, scene);
    }
  }

  /** One collider box spanning local X x0..x1, its top face centred on centerY. */
  _addColliderBox(feature, { x0, x1, gradX, gradZ, centerY, height }, scene) {
    const { centerX, centerZ, depth, rotation = 0 } = feature;

    // Babylon's rotation.y is the opposite sign of the _rotateVector convention.
    // Roll (about local Z) tilts the surface along local X; pitch (about local X)
    // tilts it along local Z — exact for either alone, a close approximation for
    // the combination (the chassis box's STEP_LIFT absorbs the small error).
    const yaw = -rotation * Math.PI / 180;
    const roll = Math.atan(gradX);
    const pitch = -Math.atan(gradZ);

    const box = MeshBuilder.CreateBox(
      `drive_box_collider_${centerX}_${centerZ}`,
      {
        width: (x1 - x0) * Math.hypot(1, gradX),
        height,
        depth: depth * Math.hypot(1, gradZ),
      },
      scene
    );
    box.isVisible = false;
    box.isPickable = false;
    box.rotation.set(pitch, yaw, roll);

    // Sit the box's top-center on the surface.
    const topOffset = Vector3.TransformNormal(
      new Vector3(0, height / 2, 0),
      Matrix.RotationYawPitchRoll(yaw, pitch, roll)
    );
    const mid = _rotateVector((x0 + x1) / 2, 0, rotation);
    box.position = new Vector3(
      centerX + mid.x - topOffset.x,
      centerY - topOffset.y,
      centerZ + mid.z - topOffset.z
    );

    // The top face is the deck: the collider handles the sides and underside.
    box.metadata = { truckCollider: true, truckColliderTopIsSurface: true };

    this._colliderMeshes.push(box);
    this._colliderAggregates.push(new PhysicsAggregate(box, PhysicsShapeType.BOX, { mass: 0 }, scene));
  }

  /**
   * Purely cosmetic support posts along the two long edges (the slope
   * direction, per the class doc), plus evenly-spaced interior rows once the
   * box is wide enough that a real ramp would need internal bracing too —
   * reads as "propped up on legs" instead of a plain slab, the way a real
   * loading ramp looks. One thin-instanced post per spot, so any number of
   * legs costs a single draw call.
   *
   * Each post spans from the actual ground to the deck height at that
   * point, so a wedge's low tip (near-zero clearance) naturally skips legs
   * via LEG_MIN_HEIGHT instead of needing separate wedge-vs-flat handling.
   */
  _buildLegs(feature, derived, track, scene, shadows) {
    if (feature.legs === false) return;
    const { centerX, centerZ, width, depth, rotation = 0, solidBase = true } = feature;
    if (width < LEG_MIN_RUN) return;
    const halfW = width / 2;
    const halfD = depth / 2;

    // Always the two edges — they sit just past the side faces, so they're
    // the only rows ever visible when solidBase fills the whole footprint
    // down to the ground. An interior row would land strictly inside that
    // solid mass with its top flush against the drivable surface: invisible
    // at best, a z-fighting speckle through the deck at worst. Only add
    // interior rows for a real hollow/thin deck (solidBase: false), where a
    // support actually spans open air under the surface.
    const rowCount = solidBase
      ? 2
      : Math.max(2, Math.round(depth / LEG_ROW_SPACING) + 1);
    const rowZs = [];
    for (let r = 0; r < rowCount; r++) {
      const t = rowCount > 1 ? r / (rowCount - 1) : 0.5;
      let lz = -halfD + t * depth;
      if (r === 0) lz -= LEG_OUTSET;
      if (r === rowCount - 1) lz += LEG_OUTSET;
      rowZs.push(lz);
    }

    const count = Math.max(2, Math.round(width / LEG_SPACING) + 1);
    const rot = Quaternion.RotationYawPitchRoll(-rotation * Math.PI / 180, 0, 0);
    const matrices = [];
    for (let i = 0; i < count; i++) {
      const lx = -halfW + (width * i) / (count - 1);
      for (const lz of rowZs) {
        const topY = bridgeDeckHeightAtLocal(derived, lx, lz) - LEG_TOP_MARGIN;
        const world = _rotateVector(lx, lz, rotation);
        const worldX = centerX + world.x;
        const worldZ = centerZ + world.z;
        const groundY = track?.getHeightAt?.(worldX, worldZ) ?? topY;
        const legHeight = topY - groundY;
        if (legHeight < LEG_MIN_HEIGHT) continue;

        matrices.push(Matrix.Compose(
          new Vector3(1, legHeight, 1),
          rot,
          new Vector3(worldX, groundY + legHeight / 2, worldZ)
        ));
      }
    }
    if (!matrices.length) return;

    const master = MeshBuilder.CreateBox(
      `drive_box_leg_${centerX}_${centerZ}`,
      { width: LEG_WIDTH, height: 1, depth: LEG_DEPTH },
      scene
    );
    const mat = new StandardMaterial(`drive_box_leg_mat_${centerX}_${centerZ}`, scene);
    mat.diffuseColor = LEG_COLOR;
    mat.specularColor = new Color3(0.08, 0.08, 0.08);
    master.material = mat;
    master.isPickable = false;
    master.receiveShadows = true;
    master.alwaysSelectAsActiveMesh = true; // thin instances span the whole box footprint

    const buf = new Float32Array(matrices.length * 16);
    matrices.forEach((m, i) => m.copyToArray(buf, i * 16));
    master.thinInstanceSetBuffer('matrix', buf, 16, true);
    shadows?.addShadowCaster(master, false);

    this._legsMesh = master;
    this._legsMat = mat;
  }

  dispose() {
    for (const aggregate of this._colliderAggregates) aggregate.dispose();
    this._colliderAggregates = [];
    for (const mesh of this._colliderMeshes) mesh.dispose();
    this._colliderMeshes = [];
    this._legsMesh?.dispose();
    this._legsMesh = null;
    this._legsMat?.dispose();
    this._legsMat = null;
    this._bridge.dispose();
    this._bridge = null;
  }
}
