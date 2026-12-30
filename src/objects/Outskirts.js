import {
  Mesh,
  MeshBuilder,
  VertexData,
  Vector3,
  PhysicsAggregate,
  PhysicsShapeType,
} from "@babylonjs/core";
import { resolveBorderWall } from "./BorderWall.js";

/**
 * Outskirts — the flat plain that carries the terrain off toward the horizon.
 *
 * The ground mesh ends a few metres past the editable area, and this ring of four
 * slabs continues the surface outward, flat at y = 0. With no perimeter wall the
 * ground's outer strip already sits there (see the jitter note in
 * Track.getHeightAt) and the plain is drivable. With the wall on it is only scenery:
 * no physics, and not built at all for a headless race.
 *
 * The slabs render with the SAME terrain material as the ground, which is what
 * makes the join invisible: the terrain types come from a wider grid that lines up
 * with the ground's (world/outskirts-map.js) and carries on the track's own mix of
 * terrain, and the detail texture is tiled in world space on both. Its plants are
 * OutskirtsPlants. An earlier version
 * built a lookalike StandardMaterial here and the seam was plainly visible —
 * same texture, different lighting path.
 *
 * A ring rather than one big plane: the play area dips below y = 0 in valleys
 * and water, and a slab spanning the middle would poke up through it.
 */

// How far past the ground mesh the plain extends, in metres. Far enough to read
// as "terrain to the horizon" from the chase camera without the outer edge
// drifting past the point lights' range into unlit black.
export const OUTSKIRTS_EXTENT = 600;

// Slab thickness; only the top face is ever seen.
const SLAB_THICKNESS = 6;

const OUTSKIRTS_NAMES = ["outskirtsNorth", "outskirtsSouth", "outskirtsEast", "outskirtsWest", "outskirtsBank"];

/** Scene name scene-ground.js gives the plain's material, so a later in-place
 *  rebuild (which has no textures to build one from) can find it again. */
export const OUTSKIRTS_MATERIAL_NAME = "outskirtsMat";

/** Dispose the outskirt slabs. The material is shared across rebuilds and kept. */
export function disposeOutskirts(scene) {
  for (const name of OUTSKIRTS_NAMES) {
    scene.getMeshByName(name)?.dispose();
  }
}

/**
 * (Re)build the outskirt plain. Existing slabs are disposed first, so this
 * doubles as the editor's in-place refresh.
 *
 * `material` is the terrain material to render with; SceneBuilder passes one
 * built from the same textures as the ground. The editor's in-place refresh
 * omits it and the material already in the scene is reused.
 */
export function buildOutskirts(scene, track, driveSurfaceManager = null, material = null) {
  disposeOutskirts(scene);
  const wall = resolveBorderWall(track);
  const slabMaterial = material ?? scene.getMaterialByName(OUTSKIRTS_MATERIAL_NAME);
  if (wall.enabled && !slabMaterial) return; // nobody to see it

  const { width: groundWidth, depth: groundDepth } = track.getGroundLattice();
  const halfW = groundWidth / 2;
  const halfD = groundDepth / 2;
  const ext = OUTSKIRTS_EXTENT;

  const create = (name, x, z, width, depth) => {
    const slab = MeshBuilder.CreateBox(
      name,
      { width, height: SLAB_THICKNESS, depth },
      scene
    );
    // Top face flush with the ground mesh's flat outer strip.
    slab.position = new Vector3(x, -SLAB_THICKNESS / 2, z);
    if (slabMaterial) slab.material = slabMaterial;

    // Nothing out here casts a shadow, and the slabs are large enough that
    // receiving would sample the shadow map across the whole plain for nothing.
    slab.receiveShadows = false;

    if (wall.enabled) {
      slab.isPickable = false;
      return;
    }
    new PhysicsAggregate(slab, PhysicsShapeType.BOX, { mass: 0 }, scene);
    // Registering makes the plain a real drive surface: TerrainQuery's raycasts
    // resolve height on it, so trucks drive out here instead of falling through.
    driveSurfaceManager?.register(slab, { kind: "ground" });
  };

  const spanX = groundWidth + ext * 2;
  create("outskirtsNorth", 0,  halfD + ext / 2, spanX, ext);
  create("outskirtsSouth", 0, -halfD - ext / 2, spanX, ext);
  create("outskirtsEast",  halfW + ext / 2, 0, ext, groundDepth);
  create("outskirtsWest", -halfW - ext / 2, 0, ext, groundDepth);

  if (wall.enabled) buildBank(scene, track, Math.min(wall.thickness, 3), slabMaterial);
}

/**
 * The outer side of the dirt piled against the wall, from the ground's raised edge
 * down to the plain. It stands inside the wall, which hides it until the wall fades
 * out for a camera outside; without it that camera sees in under the ground.
 */
function buildBank(scene, track, run, material) {
  const { width, depth, subdivisions } = track.getGroundLattice();
  const halfW = width / 2;
  const halfD = depth / 2;
  // Once round the ground's edge, on the same points as its mesh.
  const corners = [[-halfW, -halfD], [halfW, -halfD], [halfW, halfD], [-halfW, halfD]];
  const positions = [];
  const indices = [];
  corners.forEach(([ax, az], side) => {
    const [bx, bz] = corners[(side + 1) % 4];
    for (let i = 0; i < subdivisions; i++) {
      const t = i / subdivisions;
      const x = ax + (bx - ax) * t;
      const z = az + (bz - az) * t;
      const out = i === 0 ? [Math.sign(x), Math.sign(z)] : [[0, -1], [1, 0], [0, 1], [-1, 0]][side];
      positions.push(x, track.getHeightAt(x, z), z, x + out[0] * run, 0, z + out[1] * run);
    }
  });
  const count = positions.length / 3;
  for (let i = 0; i < count; i += 2) {
    const next = (i + 2) % count;
    indices.push(i, i + 1, next, next, i + 1, next + 1);
  }
  const normals = [];
  VertexData.ComputeNormals(positions, indices, normals);
  const bank = new Mesh("outskirtsBank", scene);
  Object.assign(new VertexData(), { positions, indices, normals }).applyToMesh(bank);
  bank.material = material;
  bank.isPickable = false;
}
