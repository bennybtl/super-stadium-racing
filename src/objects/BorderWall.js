import {
  Mesh,
  MeshBuilder,
  VertexData,
  StandardMaterial,
  MultiMaterial,
  SubMesh,
  Color3,
  Vector3,
  Texture,
  PhysicsAggregate,
  PhysicsShapeType,
} from "@babylonjs/core";
import { buildStadiumWall, cornerLevel } from "./stadium-wall.js";
import { buildChainlinkFence } from "./poly-ribbon.js";
import { STRIPE_PALETTE, normalizeStripeColors } from "./stripeColors.js";
import { rngStream } from "../sim/rng.js";
import concreteSideUrl from "../assets/textures/concrete_2.texture.png?url";
import concreteTopUrl from "../assets/textures/concrete_3.texture.png?url";

/**
 * BorderWall - the walls that seal the track perimeter: four grey boxes, or
 * with `style: "stadium"` painted panels, pillars and gates (stadium-wall.js)
 * drawn in front of those same boxes, which stay as invisible colliders.
 *
 * These are not track features: they're derived from the track's size plus the
 * per-track `borderWall` settings (on/off, style, thickness, height, colours), so they
 * live here rather than in WallManager (which owns feature-spawned poly walls).
 * SceneBuilder calls this once at build time; the editor calls it again when a
 * setting changes so the change is visible without a full scene rebuild.
 */

export const DEFAULT_BORDER_WALL = {
  enabled: true,
  thickness: 2,
  // Height ABOVE the track surface. 12 matches what the original fixed wall
  // showed: a 24-tall box centred on y = 0, half of it buried.
  height: 12,
  style: "plain", // "plain" | "stadium"
  colors: ["red", "white", "blue"], // stadium paint, 1–3 palette names
};

// The concrete texture averages ~0.46 grey. Doubling it lets vertex colours
// come through at about their own brightness.
const STADIUM_TEXTURE_LEVEL = 2;

// World metres per concrete-texture repeat, on both the side and top faces.
const TEXTURE_TILE_METERS = 6;
// Local path to the shared normal map, kept alongside the concrete diffuse.
const WALL_NORMAL_URL = new URL("../assets/normals/8648-normal.jpg", import.meta.url).href;

// Gap between the editable track area and the wall's inner face. Matches
// GROUND_BORDER in track.js so the wall sits at the edge of the ground mesh.
const WALL_INSET = 10;

// How far the wall continues below y = 0. It stands just outside the ground
// mesh, so there is no terrain under it to meet — this skirt is what hides the
// void beneath. Anchoring the base here rather than centring the box on y = 0 is
// what keeps a short wall sitting on the track instead of floating above it.
const WALL_SKIRT = 3;

const WALL_NAMES = ["borderNorth", "borderSouth", "borderEast", "borderWest"];

/** Merge a track's stored settings over the defaults, clamping the numbers. */
export function resolveBorderWall(track) {
  const raw = track?.borderWall ?? {};
  return {
    enabled: raw.enabled !== false,
    thickness: clamp(raw.thickness, 0.5, 20, DEFAULT_BORDER_WALL.thickness),
    height: clamp(raw.height, 1, 40, DEFAULT_BORDER_WALL.height),
    style: raw.style === "stadium" ? "stadium" : "plain",
    colors: normalizeStripeColors(raw.colors ?? DEFAULT_BORDER_WALL.colors),
  };
}

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Dispose any existing border walls (meshes take their physics body with them). */
export function disposeBorderWalls(scene) {
  for (const name of WALL_NAMES) {
    const mesh = scene.getMeshByName(name);
    if (!mesh) continue;
    const panels = mesh.metadata?.panels;
    panels?.dispose(false, true); // with its fences, materials and textures
    const mat = mesh.material;
    mesh.dispose();
    // MultiMaterial.dispose() leaves its sub-materials (and their textures)
    // behind, so free those explicitly.
    for (const sub of mat?.subMaterials ?? []) sub?.dispose(true, true);
    mat?.dispose(true, true);
  }
}

/** The perimeter's inner faces, as distances from the track centre. */
function innerFaces(track) {
  return {
    halfX: (track?.width ?? 160) / 2 + WALL_INSET,
    halfZ: (track?.depth ?? 160) / 2 + WALL_INSET,
  };
}

// How far off a wall's inner face a decal may sit and still count as on it.
const DECAL_FACE_TOLERANCE = 0.5;

/**
 * True for a decal that faces the track from inside the perimeter wall, behind
 * the face it should be on. It can't be seen or picked there, only bleed
 * through the wall's top edge, so Track.fromJSON drops these on load.
 */
export function isBuriedInBorderWall(feature, track) {
  const settings = resolveBorderWall(track);
  if (!settings.enabled || feature.type !== "decal" || feature.attachTo) return false;
  if (!Array.isArray(feature.position) || !Array.isArray(feature.normal)) return false;
  const { halfX, halfZ } = innerFaces(track);
  const [x, , z] = feature.position, [nx, , nz] = feature.normal;
  const buried = (depth) => depth > DECAL_FACE_TOLERANCE && depth <= settings.thickness + 0.1;
  return (nx * Math.sign(x) < -0.9 && buried(Math.abs(x) - halfX))
    || (nz * Math.sign(z) < -0.9 && buried(Math.abs(z) - halfZ));
}

/** Stretches of a side that carry a wall decal, as [x0, x1] in wall-local x. */
function decalStretches(track, side) {
  const cos = Math.cos(side.rotation), sin = Math.sin(side.rotation);
  const flat = [];
  for (const f of track?.features ?? []) {
    if (f.type !== "decal" || f.attachTo || !f.position || !f.normal) continue;
    if (f.normal[0] * sin + f.normal[2] * cos > -0.9) continue; // not facing the track
    const dx = f.position[0] - side.x, dz = f.position[2] - side.z;
    if (Math.abs(dx * sin + dz * cos) > DECAL_FACE_TOLERANCE) continue;
    const along = dx * cos - dz * sin;
    const half = (f.width ?? 0) / 2;
    flat.push([along - half, along + half]);
  }
  return flat;
}

/** Draw the stadium-style walls over the four (hidden) collider boxes. */
function addStadiumPanels(scene, track, settings, { halfX, halfZ, spanX, spanZ }) {
  // Each side's inner-face centre, the rotation that turns local +Z outward, and
  // the sides it meets at its local -x and +x ends.
  const sides = {
    borderNorth: { x: 0, z: halfZ, rotation: 0, length: spanX, towers: true, meets: ["borderWest", "borderEast"] },
    borderSouth: { x: 0, z: -halfZ, rotation: Math.PI, length: spanX, towers: true, meets: ["borderEast", "borderWest"] },
    borderEast: { x: halfX, z: 0, rotation: Math.PI / 2, length: spanZ, towers: false, meets: ["borderNorth", "borderSouth"] },
    borderWest: { x: -halfX, z: 0, rotation: -Math.PI / 2, length: spanZ, towers: false, meets: ["borderSouth", "borderNorth"] },
  };
  // One seed per track, restarted for every use, so all four sides agree.
  const makeRng = () => rngStream(0, `${track?.id ?? ""}:borderWall`);

  for (const side of Object.values(sides)) side.flat = decalStretches(track, side);
  for (const [name, side] of Object.entries(sides)) {
    const corners = side.meets.map(other => cornerLevel([side.flat, sides[other].flat], makeRng()));
    const box = scene.getMeshByName(name);
    box.isVisible = false;
    box.metadata.panels = createStadiumPanels(scene, settings, { ...side, name, corners }, makeRng());
  }
}

/** The visible stadium-style wall for one side (see addStadiumPanels). */
function createStadiumPanels(scene, settings, side, rng) {
  const built = buildStadiumWall({
    length: side.length,
    thickness: settings.thickness,
    height: settings.height,
    colors: settings.colors.map(name => STRIPE_PALETTE[name]),
    flat: side.flat,
    corners: side.corners,
    towers: side.towers,
    rng,
  });

  const mesh = new Mesh(`${side.name}Panels`, scene);
  const data = new VertexData();
  data.positions = built.positions;
  data.normals = built.normals;
  data.uvs = built.uvs;
  data.colors = built.colors;
  data.indices = built.indices;
  data.applyToMesh(mesh);
  mesh.position.set(side.x, 0, side.z);
  mesh.rotation.y = side.rotation;
  mesh.isPickable = false;

  const mat = new StandardMaterial(`${side.name}PanelsMat`, scene);
  mat.specularColor = new Color3(0.08, 0.08, 0.08);
  mat.diffuseTexture = new Texture(concreteSideUrl, scene);
  mat.diffuseTexture.level = STADIUM_TEXTURE_LEVEL;
  mat.bumpTexture = new Texture(WALL_NORMAL_URL, scene);
  mat.bumpTexture.level = 0.4;
  mat.invertNormalMapY = true;
  mesh.material = mat;

  for (const span of built.fences) {
    for (const part of createFence(scene, span, settings.thickness / 2)) part.parent = mesh;
  }
  return mesh;
}

const FENCE_STEP = 4; // sample spacing; posts land on every other sample

/** Chain-link along the top of a low run, in the wall's local frame. */
function createFence(scene, { x0, x1, bottom, top }, z) {
  const total = x1 - x0;
  const spans = Math.max(1, Math.round(total / FENCE_STEP));
  const s = Array.from({ length: spans + 1 }, (_, i) => (total * i) / spans);
  const all = (value) => s.map(() => value);
  return buildChainlinkFence({
    xs: s.map(d => x0 + d), zs: all(z), s, step: total / spans, total,
    nx: all(0), nz: all(-1), smooth: all(0), closed: false, scene, bottom, top,
  });
}

/**
 * (Re)build the four perimeter walls from the track's settings. Existing walls
 * are disposed first, so this doubles as the editor's in-place refresh.
 *
 * `wallManager` is optional: SceneBuilder passes it so the walls also register
 * as AI wall descriptors; the editor refresh omits it.
 */
export function buildBorderWalls(scene, track, wallManager = null) {
  disposeBorderWalls(scene);

  const settings = resolveBorderWall(track);
  if (!settings.enabled) return settings;

  const trackWidth = track?.width ?? 160;
  const trackDepth = track?.depth ?? 160;
  const t = settings.thickness;
  // Inner faces sit at the ground-mesh edge; the north/south spans run long
  // enough to close the corners against the east/west walls.
  const { halfX: paddingX, halfZ: paddingZ } = innerFaces(track);
  const spanX = trackWidth + WALL_INSET * 2 + t * 2;
  const spanZ = trackDepth + WALL_INSET * 2;

  const wallHeight = settings.height + WALL_SKIRT;
  const stadium = settings.style === "stadium";

  const applyConcrete = (wall, longSpan, shortSpan) => {
    // Concrete: `concrete_2` on the four sides, `concrete_3` on the top, tiled
    // to a fixed world scale so long and short walls read the same. Faces of a
    // Babylon box run [front, back, right, left] then top then bottom, six
    // indices each — so the sides are indices 0..23, the top 24..29.
    const makeConcrete = (suffix, diffuseUrl, uScale, vScale) => {
      const m = new StandardMaterial(wall.name + suffix, scene);
      m.specularColor = new Color3(0.08, 0.08, 0.08);
      const diffuse = new Texture(diffuseUrl, scene);
      diffuse.uScale = uScale;
      diffuse.vScale = vScale;
      m.diffuseTexture = diffuse;
      const bump = new Texture(WALL_NORMAL_URL, scene);
      bump.uScale = uScale;
      bump.vScale = vScale;
      bump.level = 0.7;
      m.bumpTexture = bump;
      m.invertNormalMapY = true;
      return m;
    };
    // Side faces (box ±Z): U runs the long axis, V runs the height.
    const sideMat = makeConcrete(
      "SideMat",
      concreteSideUrl,
      longSpan / TEXTURE_TILE_METERS,
      wallHeight / TEXTURE_TILE_METERS,
    );
    // Top face (box +Y): Babylon maps U → box depth (the thickness) and
    // V → box width (the long axis) — the reverse of the side faces.
    const topMat = makeConcrete(
      "TopMat",
      concreteTopUrl,
      shortSpan / TEXTURE_TILE_METERS,
      longSpan / TEXTURE_TILE_METERS,
    );

    const vertexCount = wall.getTotalVertices();
    wall.subMeshes = [];
    new SubMesh(0, 0, vertexCount, 0, 24, wall);  // 4 sides
    new SubMesh(1, 0, vertexCount, 24, 6, wall);  // top (+Y)
    new SubMesh(2, 0, vertexCount, 30, 6, wall);  // bottom (buried)

    const mat = new MultiMaterial(wall.name + "Mat", scene);
    mat.subMaterials = [sideMat, topMat, sideMat];
    wall.material = mat;
  };

  const create = (name, x, z, width, depth) => {
    // Build every wall long-axis along local X and rotate the vertical
    // (east/west) ones 90°, so all four share one box UV layout — tiling the
    // side texture the same way regardless of orientation. (Building them
    // axis-aligned instead maps U to Y on the ±X faces and streaks the
    // texture.)
    const vertical = depth > width;
    const longSpan = vertical ? depth : width;
    const shortSpan = vertical ? width : depth;

    const wall = MeshBuilder.CreateBox(
      name,
      { width: longSpan, height: wallHeight, depth: shortSpan },
      scene
    );
    // Base pinned at -WALL_SKIRT, top at `height` above the track: adjusting the
    // height only moves the top.
    wall.position = new Vector3(x, settings.height / 2 - WALL_SKIRT / 2, z);
    if (vertical) wall.rotation.y = Math.PI / 2;
    wall.metadata = {
      ...(wall.metadata ?? {}),
      truckCollider: true,
      truckColliderFriction: 0.9,
      decalTarget: true, // wall decals project onto these
    };

    if (!stadium) applyConcrete(wall, longSpan, shortSpan);

    new PhysicsAggregate(wall, PhysicsShapeType.BOX, { mass: 0 }, scene);

    // Also add to wallManager so they show up on the track editor grid and can be optionally hidden
    wallManager?._walls.push({
      segments: [{
        position: { x, z },
        heading: vertical ? Math.PI / 2 : 0,
        halfLength: longSpan / 2,
        halfThick: shortSpan / 2,
        friction: 0.1,
      }],
      dispose() {},   // no Babylon meshes — required by WallManager.dispose()
    });
  };

  create("borderNorth", 0,  paddingZ + t / 2, spanX, t);
  create("borderSouth", 0, -paddingZ - t / 2, spanX, t);
  create("borderEast",  paddingX + t / 2,  0, t, spanZ);
  create("borderWest", -paddingX - t / 2,  0, t, spanZ);

  if (stadium) addStadiumPanels(scene, track, settings, { halfX: paddingX, halfZ: paddingZ, spanX, spanZ });

  return settings;
}
