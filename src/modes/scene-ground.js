import { RawTexture, Texture } from "@babylonjs/core";
import { bakeShoreMask } from "../world/shoreline.js";
import { resolveBorderWall } from "../objects/BorderWall.js";
import { OUTSKIRTS_MATERIAL_NAME } from "../objects/Outskirts.js";
import { bakeOutskirts, outskirtsGrid } from "../world/outskirts-map.js";
import {
  buildTerrainIdTexturePixelData,
  buildTerrainWearOverlayPixelData,
  buildBridgeDeckWearOverlayPixelData,
  releaseWearBake,
  buildTerrainTypePropertyTexturePixelData,
} from "../world/terrain-utils.js";

// Pixels per side of the baked ground textures. Need not divide evenly by
// terrainManager.cellsPerSide — that count varies per track anyway, so it rarely
// did. The cell painters snap their rects to whole pixels instead (see
// _fillTerrainCell in ground-shader.js), which is what keeps the raster from
// seaming.
const TEX_SIZE = 2024;

function createDataTexture(scene, { data, width, height }, samplingMode) {
  const texture = RawTexture.CreateRGBATexture(data, width, height, scene, false, false, samplingMode);
  texture.wrapU = Texture.CLAMP_ADDRESSMODE;
  texture.wrapV = Texture.CLAMP_ADDRESSMODE;
  texture.gammaSpace = false;
  return texture;
}

/**
 * Bake the terrain textures and dress the ground mesh in them. `terrain` is
 * buildSimTerrain()'s result; `editable` keeps what the editor needs to rebake.
 *
 * Returns the textures the calling mode updates, the outskirt plain's material,
 * and the terrain-blend config that bridge/driveBox decks take.
 */
export async function createGroundVisuals(scene, track, terrain, { editable = false } = {}) {
  const { terrainManager, ground, groundWidth, groundDepth } = terrain;

  const {
    createCompositeNormalMap,
    createTerrainMaterial,
    createWaterDepthOverlayTexture,
    updateWaterDepthOverlayTexture,
    createTerrainDetailTextureArray,
    createTerrainDetailNormalArray,
    TerrainBlendPlugin,
    getTerrainTypeIndexByName,
  } = await import('../shaders/ground-shader.js');

  // Compiles the puddles into the ground shader. The editor always has them, so
  // painting the first one doesn't stall on a recompile. In winter the same mask
  // is the snow.
  scene.metadata.hasPuddles = !track.isWinter && (editable || track.hasPuddles);
  bakeShoreMask(terrainManager, track);
  const terrainIdTex = createDataTexture(
    scene, buildTerrainIdTexturePixelData(terrainManager), Texture.NEAREST_SAMPLINGMODE);

  const terrainTypePropertyData = buildTerrainTypePropertyTexturePixelData();
  const terrainPropertyTex = createDataTexture(
    scene, terrainTypePropertyData, Texture.NEAREST_SAMPLINGMODE);

  const bakeWear = () => buildTerrainWearOverlayPixelData(track, TEX_SIZE, groundWidth, groundDepth);
  const terrainWearOverlayTex = createDataTexture(scene, bakeWear(), Texture.BILINEAR_SAMPLINGMODE);

  // Deck-only wear (racing line where it's ON a bridge deck). Bridge deck
  // materials sample this instead of the terrain overlay, so a path running
  // under a deck doesn't smear its ruts onto the deck above.
  // Only the editor rebakes, so only it needs a full-size texture when blank.
  const bakeDeckWear = () => buildBridgeDeckWearOverlayPixelData(
    track, TEX_SIZE, groundWidth, groundDepth, { fixedSize: editable });
  const bridgeDeckWearOverlayTex = createDataTexture(scene, bakeDeckWear(), Texture.BILINEAR_SAMPLINGMODE);

  // Per-type detail textures, tiled in world space by the shader. Static across
  // tracks and never rebaked — unlike the overlays above, its resolution does not
  // depend on the track's size.
  const terrainDetailTex = await createTerrainDetailTextureArray(scene);
  const terrainDetailNormalTex = await createTerrainDetailNormalArray(scene);

  // -- Normal map with decals for surface detail (divots, holes, bumps) --
  const normalMapDecals = track.getFeatures().filter(f => f.type === 'normalMapDecal');
  const compositeNormalMap = await createCompositeNormalMap(scene, normalMapDecals, terrainManager, track, TEX_SIZE, groundWidth, groundDepth);
  if (!editable) releaseWearBake(); // the colour overlays and ruts are all built
  const waterDepthOverlayTex = await createWaterDepthOverlayTexture(scene, terrainManager, TEX_SIZE, groundWidth, groundDepth);

  // `wear: false` skips the AI-path wear bake (independent of terrain types);
  // `overlays: false` skips the grid-driven water overlay (independent of the
  // aiPath). Default rebakes everything. Per-type surface texture is no longer
  // baked at all — the shader tiles it live from the detail array.
  const rebakeTerrainTexture = (opts = null) => {
    if (opts?.wear ?? true) {
      terrainWearOverlayTex.update(bakeWear().data);
      bridgeDeckWearOverlayTex.update(bakeDeckWear().data);
    }
    if (opts?.overlays ?? true) {
      updateWaterDepthOverlayTexture(waterDepthOverlayTex, terrainManager, groundWidth, groundDepth);
    }
  };

  // StandardMaterial handles CSM shadow receiving, lighting, and normal mapping.
  // The TerrainBlendPlugin injects 8-neighbor terrain blending per-fragment.
  const createMaterial = ({ idTexture, cells, halfWidth, halfDepth, ...options }) => createTerrainMaterial(
    scene,
    idTexture,
    terrainPropertyTex,
    waterDepthOverlayTex,
    terrainWearOverlayTex,
    terrainDetailTex,
    terrainTypePropertyData.width,
    cells,
    halfWidth,
    halfDepth,
    { ...options, detailNormalTexture: terrainDetailNormalTex }
  );

  const groundMat = createMaterial({
    idTexture: terrainIdTex,
    cells: terrainManager.cellsPerSide,
    halfWidth: groundWidth / 2,
    halfDepth: groundDepth / 2,
  });
  // Night tracks can stack several floodlights plus the player headlight over
  // one patch of ground; raise the per-material light cap above the default 4.
  groundMat.maxSimultaneousLights = 9;
  groundMat.bumpTexture = compositeNormalMap;
  // Composite normals are now baked in track-aligned world space, so sample
  // full [0,1] UVs (with V flip for orientation) instead of square->rect crop.
  groundMat.bumpTexture.uScale = 1;
  groundMat.bumpTexture.uOffset = 0;
  groundMat.bumpTexture.vScale = -1;
  groundMat.bumpTexture.vOffset = 1;
  groundMat.bumpTexture.level = 0.75;
  groundMat.invertNormalMapY = true;

  // Same terrain shader for the outskirt plain, so the join with the ground is
  // invisible: identical colour blend, detail tiling and specular. Deliberately
  // no bumpTexture — the composite normal map is a whole-track bake addressed by
  // the ground mesh's own UVs, which would smear across the plain's quads.
  // Its terrain comes from a wider grid of its own, where the track's stops being
  // any use. Past that it is all border terrain.
  const outskirts = outskirtsGrid(terrainManager);
  const outskirtsIdTex = createDataTexture(scene, {
    data: new Uint8Array(outskirts.size ** 2 * 4), width: outskirts.size, height: outskirts.size,
  }, Texture.NEAREST_SAMPLINGMODE);
  // Rework the plain to match the track. Returns its map, or null while the
  // perimeter wall is up and there is no plain.
  const refreshOutskirts = () => {
    if (resolveBorderWall(track).enabled) return null;
    const map = bakeOutskirts(terrainManager, track);
    outskirtsIdTex.update(map.data);
    return map;
  };
  const borderTerrainName =
    track.borderTerrainType?.name ?? track.defaultTerrainType?.name ?? 'packed_dirt';
  const outskirtsMaterial = createMaterial({
    idTexture: outskirtsIdTex,
    cells: outskirts.size,
    halfWidth: outskirts.halfWidth,
    halfDepth: outskirts.halfDepth,
    groundHalfWidth: groundWidth / 2,
    groundHalfDepth: groundDepth / 2,
    outsideTerrainTypeIndex: getTerrainTypeIndexByName(borderTerrainName),
  });
  // Named so the editor's in-place perimeter rebuild can find it again — it has
  // no terrain textures on hand to build a replacement. Named even when the wall
  // is on and no plain is built, since the wall can be toggled off later.
  outskirtsMaterial.name = OUTSKIRTS_MATERIAL_NAME;

  ground.material = groundMat;
  ground.metadata = {
    ...(ground.metadata ?? {}),
    terrainIdTexture: terrainIdTex,
    terrainPropertyTexture: terrainPropertyTex,
    terrainWaterOverlayTexture: waterDepthOverlayTex,
    terrainWearOverlayTexture: terrainWearOverlayTex,
    terrainDetailTexture: terrainDetailTex,
    surfaceDecalTarget: true, // DecalManager projects flat decals onto this by downward ray
  };
  // The ground receives shadows (object/wall/hill shadows land on it) but is
  // NOT a shadow caster: a large flat caster self-shadows under the single
  // shadow-casting key light, which left the terrain stuck in its own shadow
  // and unresponsive to that light.
  ground.receiveShadows = true;

  return {
    rebakeTerrainTexture,
    terrainIdTex,
    terrainPropertyTex,
    terrainWearOverlayTex,
    bridgeDeckWearOverlayTex,
    pixelsPerCell: TEX_SIZE / terrainManager.cellsPerSide,
    compositeNormalMap,
    outskirtsMaterial,
    refreshOutskirts,
    bridgeBlendConfig: {
      pluginClass: TerrainBlendPlugin,
      resolveTerrainTypeIndex: getTerrainTypeIndexByName,
      terrainIdTexture: terrainIdTex,
      terrainPropertyTexture: terrainPropertyTex,
      terrainWaterOverlayTexture: waterDepthOverlayTex,
      terrainWearOverlayTexture: terrainWearOverlayTex,
      terrainDeckWearOverlayTexture: bridgeDeckWearOverlayTex,
      terrainDetailTexture: terrainDetailTex,
      terrainDetailNormalTexture: terrainDetailNormalTex,
      terrainTypeCount: terrainTypePropertyData.width,
      terrainCellCount: terrainManager.cellsPerSide,
      terrainWorldHalfWidth: groundWidth / 2,
      terrainWorldHalfDepth: groundDepth / 2,
    },
  };
}
