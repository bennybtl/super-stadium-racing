import {
  Color3, Constants, Mesh, RawTexture, RenderingGroup, StandardMaterial, Texture, Vector3, VertexBuffer, VertexData,
} from "@babylonjs/core";
import { SnowSurfacePlugin } from "../shaders/snow-shader.js";
import { SNOW_MAX_DEPTH } from "../world/snow.js";

/**
 * Winter's lying snow as real geometry over the ground mesh: one grid of
 * vertices, kept centred on what the camera is looking at, that snow-shader.js
 * drapes over the terrain. Fine enough near the middle to hold tire tracks,
 * coarser further out. Visual only: the depths come from `terrainManager.snow`,
 * and trucks drive on the ground below.
 */

// Vertex spacing out to a distance from the centre, metres. Spacings divide a
// metre, because the grid moves in whole metres so its vertices never slide over
// the snow.
const RINGS = [
  { spacing: 0.125, reach: 20, tracks: 1 },
  { spacing: 0.25, reach: 48, tracks: 1 },
  { spacing: 1, reach: 180, tracks: 0 },
];
const MAX_VIEW_DISTANCE = 120; // for a camera looking near the horizon

// Snow keeps this clear below the underside of a deck or ramp, metres.
const DECK_CLEARANCE = 0.15;

function buildGrid(maxReach) {
  const positions = [];
  const indices = [];
  let inner = 0;
  for (const ring of RINGS) {
    const reach = Math.max(inner + 1, Math.min(ring.reach, maxReach));
    const side = Math.round((2 * reach) / ring.spacing) + 1;
    const ids = new Int32Array(side * side).fill(-1);
    for (let j = 0; j < side; j++) {
      const z = j * ring.spacing - reach;
      for (let i = 0; i < side; i++) {
        const x = i * ring.spacing - reach;
        if (Math.abs(x) < inner && Math.abs(z) < inner) continue; // the finer ring's
        ids[j * side + i] = positions.length / 3;
        positions.push(x, ring.tracks, z);
      }
    }
    for (let j = 0; j < side - 1; j++) {
      for (let i = 0; i < side - 1; i++) {
        const mx = (i + 0.5) * ring.spacing - reach, mz = (j + 0.5) * ring.spacing - reach;
        if (Math.abs(mx) < inner && Math.abs(mz) < inner) continue;
        const a = ids[j * side + i], b = ids[j * side + i + 1];
        const c = ids[(j + 1) * side + i], d = ids[(j + 1) * side + i + 1];
        indices.push(a, b, c, b, d, c);
      }
    }
    inner = reach;
    if (reach >= maxReach) break;
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** Ground lattice as a texture: height, then slope along X and Z, j along +Z. */
function groundTexels(ground, subdivisions) {
  const positions = ground.getVerticesData(VertexBuffer.PositionKind);
  const normals = ground.getVerticesData(VertexBuffer.NormalKind);
  const n = subdivisions + 1;
  const data = new Float32Array(n * n * 4);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const from = ((subdivisions - j) * n + i) * 3; // CreateGround's row 0 is +Z
      const to = (j * n + i) * 4;
      const ny = Math.max(normals[from + 1], 0.05);
      data[to] = positions[from + 1];
      data[to + 1] = -normals[from] / ny;
      data[to + 2] = -normals[from + 2] / ny;
    }
  }
  return data;
}

/**
 * The field's depths with none where a deck, ramp or tunnel floor lies close
 * over the ground, or a tunnel mouth cuts it away: snow would poke through.
 */
export function drawnDepths(snow, layers) {
  const data = snow.data.slice();
  for (let j = 0; j < snow.height; j++) {
    const z = ((j + 0.5) / snow.height - 0.5) * snow.worldDepth;
    for (let i = 0; i < snow.width; i++) {
      const k = j * snow.width + i;
      if (data[k] === 0) continue;
      const x = ((i + 0.5) / snow.width - 0.5) * snow.worldWidth;
      const hits = layers.hitsAt(x, z);
      const ground = hits.find((h) => h.surface.kind === "ground");
      const top = (ground?.y ?? 0) + (data[k] / 255) * SNOW_MAX_DEPTH + DECK_CLEARANCE;
      if (!ground || hits.some((h) => h !== ground && h.y < top && h.y > ground.y - 0.5)) data[k] = 0;
    }
  }
  return data;
}

/** Call once the drive surfaces and the tire-mark field exist. */
export function createSnowSurface(scene, track, { terrainManager, ground, driveSurfaceManager }) {
  const snow = terrainManager.snow;
  if (!snow || (scene.getEngine().webGLVersion ?? 2) < 2) return null;
  const { subdivisions } = track.getGroundLattice();
  const { worldWidth, worldDepth } = snow;

  const depth = RawTexture.CreateRTexture(
    drawnDepths(snow, driveSurfaceManager.layers), snow.width, snow.height, scene, false, false,
    Texture.BILINEAR_SAMPLINGMODE, Constants.TEXTURETYPE_UNSIGNED_BYTE);
  const groundTexture = RawTexture.CreateRGBATexture(
    groundTexels(ground, subdivisions), subdivisions + 1, subdivisions + 1, scene, false, false,
    Texture.NEAREST_SAMPLINGMODE, Constants.TEXTURETYPE_FLOAT);
  for (const texture of [depth, groundTexture]) {
    texture.wrapU = Texture.CLAMP_ADDRESSMODE;
    texture.wrapV = Texture.CLAMP_ADDRESSMODE;
    texture.gammaSpace = false;
  }

  const material = new StandardMaterial("snowSurfaceMat", scene);
  material.specularColor = new Color3(0.04, 0.04, 0.04);
  material.specularPower = 48;
  material.backFaceCulling = false;
  new SnowSurfacePlugin(material, {
    depth,
    ground: groundTexture,
    halfWidth: worldWidth / 2,
    halfDepth: worldDepth / 2,
    subdivisions,
    marks: () => scene.metadata.tireMarkField.texture,
  });

  const { positions, indices } = buildGrid(Math.ceil(Math.max(worldWidth, worldDepth)));
  const mesh = new Mesh("snowSurface", scene);
  const vertexData = new VertexData();
  vertexData.positions = positions;
  vertexData.indices = indices;
  // Replaced in the shader, which only has a normal to replace if there is one.
  vertexData.normals = new Float32Array(positions.length).map((_, i) => (i % 3 === 1 ? 1 : 0));
  vertexData.applyToMesh(mesh);
  mesh.material = material;
  mesh.isPickable = false;
  mesh.receiveShadows = true;
  mesh.alwaysSelectAsActiveMesh = true; // its real shape exists only on the GPU

  // Draw it before the ground, whose costly shader is then skipped wherever snow
  // hides it. Everything else keeps Babylon's order, by material.
  const rank = (subMesh) => (subMesh.getMesh() === mesh ? 0 : 1);
  scene.setRenderingOrder(0, (a, b) => rank(a) - rank(b) || RenderingGroup.PainterSortCompare(a, b));

  // Keep the fine rings where the camera is looking.
  const observer = scene.onBeforeRenderObservable.add(() => {
    const camera = scene.activeCamera;
    if (!camera) return;
    const { x, y, z } = camera.globalPosition;
    const dir = camera.getDirection(Vector3.Forward());
    const below = y - track.getHeightAt(mesh.position.x, mesh.position.z);
    const reach = Math.min(MAX_VIEW_DISTANCE, dir.y < -0.01 ? Math.max(0, below / -dir.y) : MAX_VIEW_DISTANCE);
    mesh.position.x = Math.round(x + dir.x * reach);
    mesh.position.z = Math.round(z + dir.z * reach);
  });
  mesh.onDisposeObservable.addOnce(() => {
    scene.onBeforeRenderObservable.remove(observer);
    depth.dispose();
    groundTexture.dispose();
  });
  return mesh;
}
