/**
 * Custom ground shader with support for normal map decals
 * 
 * Uses a simpler approach: dynamically generates a combined normal map texture
 * by compositing multiple normal map decals onto a canvas, then applies it
 * to the standard material's bump texture.
 */

import { RawTexture, RawTexture2DArray, Texture, MaterialPluginBase, StandardMaterial, Color3, Constants } from "@babylonjs/core";
import { TERRAIN_TYPES } from "../world/terrain.js";
import { _smoothstep, _getTerrainSlopeDegAt as _getTerrainSlopeDeg } from "../world/terrain-utils.js";
import { bakeAiPathWear } from "../world/terrain-utils.js";
import { resampleWrapped } from "../world/terrain-blend-utils.js";
import { PUDDLE_EDGE } from "../world/puddles.js";
import { SNOW_SPARKLE_GLSL } from "./snow-sparkle.js";
import { SNOW_EDGE } from "../world/snow.js";
import { TUNNEL_BORE_DISCARD_ABOVE } from "../world/tunnel-geometry.js";

const _terrainTypeList = Object.values(TERRAIN_TYPES);
const _terrainTypeIndexByName = new Map(_terrainTypeList.map((terrainType, index) => [terrainType?.name, index]));

// Albedo detail layers. A type's `diffuseTexture` may be an array of variants:
// its first image sits at the type's own index (so a terrain id still doubles as
// the layer index), the rest are appended after the last type.
const _diffuseVariants = _terrainTypeList.map((terrainType) => {
  const d = terrainType?.diffuseTexture;
  return Array.isArray(d) ? d : (d ? [d] : []);
});
const _detailLayerSources = _diffuseVariants.map((variants) => variants[0] ?? null);
const _detailVariantLayers = _diffuseVariants.map((variants, index) => [
  index,
  ...variants.slice(1).map((name) => _detailLayerSources.push(name) - 1),
]);

export function getTerrainTypeIndexByName(name) {
  if (typeof name !== 'string' || name.length === 0) return -1;
  return _terrainTypeIndexByName.get(name) ?? -1;
}

const STEEP_DIRT_NORMAL_MAP = 'normals/7733-normal.jpg';
const STEEP_DIRT_SLOPE_START = 10;
const STEEP_DIRT_SLOPE_END = 24;
const STEEP_DIRT_SAMPLE_DISTANCE = 2.5;
const STEEP_DIRT_TILE_WORLD_UNITS = 10;
const STEEP_GRASS_NORMAL_MAP = TERRAIN_TYPES.LOAMY_DIRT.normalMap || 'normals/6481-normal.jpg';
const STEEP_GRASS_SLOPE_START = 24;
const STEEP_GRASS_SLOPE_END = 36;
const STEEP_GRASS_SAMPLE_DISTANCE = 6.5;
const STEEP_GRASS_TILE_WORLD_UNITS = 10;

// Lakebed shimmer (WATER_REACTIVE.md Phase 3). The wake field's own texel size
// — duplicated from WakeFieldManager.js rather than imported, matching how
// water-shader.js already keeps its own copy of this constant.
const TERRAIN_WAKE_TEX_SIZE = 256;
// Raw per-texel wake differences are small; this converts them into a UV
// offset large enough to read as a wobble without overshooting into the
// neighbouring cell's overlay.
const TERRAIN_WAKE_WOBBLE_STRENGTH = 0.35;

const _normalMapModules = import.meta.glob('../assets/normals/*', { eager: true, query: '?url', import: 'default' });
const _normalMapUrls = {};
for (const [path, url] of Object.entries(_normalMapModules)) {
  const relativePath = path.replace('../assets/', '');
  const filename = path.split('/').at(-1);
  _normalMapUrls[relativePath] = url;
  _normalMapUrls[filename] = url;
}

/**
 * Pre-scale a source texture into a tile canvas of whole-pixel size, for use as
 * a repeating pattern.
 *
 * `createPattern` + `setTransform` resamples the source at every repeat, and the
 * filter cannot wrap across a tile edge. With a fractional tile size — 2000/180
 * × 10 = 111.111px — each repeat also lands on a different subpixel phase, so
 * the mismatch shows up as a line at every tile: a grid at the tiling spacing,
 * even when the source texture itself is perfectly seamless.
 *
 * Scaling once into an integer-sized canvas and tiling that 1:1 removes both:
 * the pattern repeats on exact pixel boundaries with no resampling at all.
 * Cached, since the same texture and tile size recur across cells and rebuilds.
 */
// A track uses under a dozen (texture, tile size) pairs, but each new track size
// mints fresh keys, so the map is bounded rather than left to grow for the life
// of the session. Tiles are small and cheap to rebuild; dropping the oldest is
// enough, no need for real LRU accounting.
const TILE_CACHE_LIMIT = 32;
const _tileCanvasCache = new Map();

function _cacheTile(cache, key, canvas) {
  if (cache.size >= TILE_CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(key, canvas);
  return canvas;
}
function _scaledTilePixels(img, tileWidth, tileHeight) {
  const sw = img.naturalWidth;
  const sh = img.naturalHeight;
  const source = document.createElement('canvas');
  source.width = sw;
  source.height = sh;
  const sourceCtx = source.getContext('2d', { willReadFrequently: true });
  sourceCtx.drawImage(img, 0, 0);
  const pixels = sourceCtx.getImageData(0, 0, sw, sh).data;
  return resampleWrapped(pixels, sw, sh, tileWidth, tileHeight);
}

function _buildScaledTileCanvas(img, tileWidth, tileHeight) {
  const w = Math.max(1, Math.round(tileWidth));
  const h = Math.max(1, Math.round(tileHeight));
  const key = `${img.src}|${w}x${h}`;
  const cached = _tileCanvasCache.get(key);
  if (cached) return cached;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const tileCtx = canvas.getContext('2d');
  const scaled = tileCtx.createImageData(w, h);
  scaled.data.set(_scaledTilePixels(img, w, h));
  tileCtx.putImageData(scaled, 0, 0);

  return _cacheTile(_tileCanvasCache, key, canvas);
}

const _textureMapModules = import.meta.glob('../assets/textures/*', { eager: true, query: '?url', import: 'default' });
const _textureMapUrls = {};
for (const [path, url] of Object.entries(_textureMapModules)) {
  const relativePath = path.replace('../assets/', '');
  const filename = path.split('/').at(-1);
  _textureMapUrls[relativePath] = url;
  _textureMapUrls[filename] = url;
}

/**
 * Load and cache normal map images by filename.
 * @private
 */
const _normalMapCache = new Map();
async function _loadNormalMap(filename) {
  if (_normalMapCache.has(filename)) return _normalMapCache.get(filename);
  const url = _normalMapUrls[filename];
  if (!url) {
    console.warn(`[GroundShader] normal map not found: ${filename}`);
    _normalMapCache.set(filename, null);
    return null;
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((resolve) => {
    img.onload = resolve;
    img.onerror = resolve;
    img.src = url;
  });
  _normalMapCache.set(filename, img);
  return img;
}

const _textureMapCache = new Map();
async function _loadTextureMap(filename) {
  if (_textureMapCache.has(filename)) return _textureMapCache.get(filename);
  const url = _textureMapUrls[filename];
  if (!url) {
    console.warn(`[GroundShader] texture not found: ${filename}`);
    _textureMapCache.set(filename, null);
    return null;
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((resolve) => {
    img.onload = resolve;
    img.onerror = resolve;
    img.src = url;
  });
  _textureMapCache.set(filename, img);
  return img;
}

function _getCellWorldCenter(terrainManager, col, row, worldWidth, worldDepth = worldWidth) {
  const n = terrainManager.cellsPerSide;
  const x = ((col + 0.5) / n) * worldWidth - worldWidth / 2;
  const z = ((row + 0.5) / n) * worldDepth - worldDepth / 2;
  return { x, z };
}

async function _paintSteepTerrainOverlay(
  ctx,
  track,
  terrainManager,
  textureSize,
  worldWidth,
  worldDepth,
  {
    normalMap,
    sourceTerrainNames,
    slopeStart,
    slopeEnd,
    sampleDistance,
    worldUnitsPerTile,
  }
) {
  if (!track) return;

  const img = await _loadNormalMap(normalMap);
  if (!img || img.naturalWidth <= 0) return;

  const n = terrainManager.cellsPerSide;
  const tileSizeX = (textureSize / worldWidth) * worldUnitsPerTile;
  const tileSizeY = (textureSize / worldDepth) * worldUnitsPerTile;

  // One pixel per cell holding its blend as alpha. Upscaled bilinearly below,
  // so the overlay fades between cell centres instead of stamping a hard square
  // per steep cell (which read as a checkerboard on banks and lakebeds).
  const mask = document.createElement('canvas');
  mask.width = n;
  mask.height = n;
  const maskCtx = mask.getContext('2d');
  const maskImage = maskCtx.createImageData(n, n);
  let any = false;
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const cell = terrainManager.grid[row * n + col];
      if (!sourceTerrainNames.includes(cell?.name ?? '')) continue;

      const { x, z } = _getCellWorldCenter(terrainManager, col, row, worldWidth, worldDepth);
      const slopeDeg = _getTerrainSlopeDeg(track, x, z, sampleDistance * terrainManager.cellSize);
      const blend = _smoothstep(slopeStart, slopeEnd, slopeDeg);
      if (blend <= 0) continue;

      maskImage.data[(row * n + col) * 4 + 3] = Math.round(Math.min(1, blend) * 255);
      any = true;
    }
  }
  if (!any) return;
  maskCtx.putImageData(maskImage, 0, 0);

  const layer = document.createElement('canvas');
  layer.width = textureSize;
  layer.height = textureSize;
  const layerCtx = layer.getContext('2d');
  const pattern = layerCtx.createPattern(_buildScaledTileCanvas(img, tileSizeX, tileSizeY), 'repeat');
  if (!pattern) return;
  layerCtx.fillStyle = pattern;
  layerCtx.fillRect(0, 0, textureSize, textureSize);
  layerCtx.globalCompositeOperation = 'destination-in';
  layerCtx.imageSmoothingEnabled = true;
  layerCtx.imageSmoothingQuality = 'high';
  layerCtx.drawImage(mask, 0, 0, textureSize, textureSize);

  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(layer, 0, 0);
  ctx.restore();
}

async function _paintSteepDirtOverlay(ctx, track, terrainManager, textureSize, worldWidth, worldDepth) {
  return _paintSteepTerrainOverlay(ctx, track, terrainManager, textureSize, worldWidth, worldDepth, {
    normalMap: STEEP_DIRT_NORMAL_MAP,
    sourceTerrainNames: ['packed_dirt', 'loose_dirt'],
    slopeStart: STEEP_DIRT_SLOPE_START,
    slopeEnd: STEEP_DIRT_SLOPE_END,
    sampleDistance: STEEP_DIRT_SAMPLE_DISTANCE,
    worldUnitsPerTile: STEEP_DIRT_TILE_WORLD_UNITS,
  });
}

async function _paintSteepGrassOverlay(ctx, track, terrainManager, textureSize, worldWidth, worldDepth) {
  return _paintSteepTerrainOverlay(ctx, track, terrainManager, textureSize, worldWidth, worldDepth, {
    normalMap: STEEP_GRASS_NORMAL_MAP,
    sourceTerrainNames: ['grass'],
    slopeStart: STEEP_GRASS_SLOPE_START,
    slopeEnd: STEEP_GRASS_SLOPE_END,
    sampleDistance: STEEP_GRASS_SAMPLE_DISTANCE,
    worldUnitsPerTile: STEEP_GRASS_TILE_WORLD_UNITS,
  });
}

const _waterTileCache = new Map();
function _buildWaterDepthTileCanvas(img, tileWidthPx, tileHeightPx, waterCfg) {
  const tileWidth = Math.max(4, Math.round(tileWidthPx));
  const tileHeight = Math.max(4, Math.round(tileHeightPx));
  // Cached like the other tiles: this runs from rebakeTerrainTexture, which
  // fires on every terrain edit, and the result only changes with the track's
  // dimensions. The water config is a module constant, so it needs no key.
  const cacheKey = `${img.src}|${tileWidth}x${tileHeight}`;
  const cached = _waterTileCache.get(cacheKey);
  if (cached) return cached;

  const canvas = document.createElement('canvas');
  canvas.width = tileWidth;
  canvas.height = tileHeight;
  const ctx = canvas.getContext('2d');

  // Same wrap-preserving downscale the other tiles use — drawImage would clamp
  // at the border and leave this tile seaming against itself when repeated.
  const image = ctx.createImageData(tileWidth, tileHeight);
  image.data.set(_scaledTilePixels(img, tileWidth, tileHeight));
  const data = image.data;

  const deepColor = waterCfg.diffuseDepthColor ?? new Color3(0.10, 0.30, 0.55);
  const deepR = Math.round((deepColor.r ?? 0.10) * 255);
  const deepG = Math.round((deepColor.g ?? 0.30) * 255);
  const deepB = Math.round((deepColor.b ?? 0.55) * 255);
  const threshold = waterCfg.diffuseDepthThreshold ?? 0.45;
  const softness = Math.max(0.01, waterCfg.diffuseDepthSoftness ?? 0.18);
  const opacity = Math.max(0, Math.min(1, waterCfg.diffuseTextureOpacity ?? 0.62));
  const gain = Math.max(0.1, waterCfg.diffuseDepthGain ?? 1.8);
  const minBlend = Math.max(0, Math.min(1, waterCfg.diffuseDepthMinBlend ?? 0.12));

  // Normalize luminance per tile so subtle source maps still produce visible depth contrast.
  let minLum = 1;
  let maxLum = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] / 255;
    const g = data[i + 1] / 255;
    const b = data[i + 2] / 255;
    const luminance = r * 0.299 + g * 0.587 + b * 0.114;
    if (luminance < minLum) minLum = luminance;
    if (luminance > maxLum) maxLum = luminance;
  }
  const lumRange = Math.max(1e-4, maxLum - minLum);

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] / 255;
    const g = data[i + 1] / 255;
    const b = data[i + 2] / 255;
    const rawLum = r * 0.299 + g * 0.587 + b * 0.114;
    const luminance = (rawLum - minLum) / lumRange;
    // Use darkness (not brightness) so thresholds are intuitive for "deep" regions.
    const depthSignal = 1 - luminance;
    let depthMask = Math.max(0, Math.min(1,
      _smoothstep(threshold, threshold + softness, depthSignal) * gain
    ));
    if (depthMask > 0) depthMask = minBlend + (1 - minBlend) * depthMask;
    const alpha = Math.round(depthMask * opacity * 255);

    data[i] = deepR;
    data[i + 1] = deepG;
    data[i + 2] = deepB;
    data[i + 3] = alpha;
  }

  ctx.putImageData(image, 0, 0);
  return _cacheTile(_waterTileCache, cacheKey, canvas);
}

async function _paintWaterDepthOverlay(ctx, terrainManager, textureSize, worldWidth, worldDepth = worldWidth) {
  const waterCfg = TERRAIN_TYPES.WATER;
  const waterTextureName = _textureMapUrls[waterCfg.diffuseTexture] ? waterCfg.diffuseTexture : waterCfg.normalMap;
  if (!waterTextureName) return;

  const img = await (_textureMapUrls[waterTextureName] ? _loadTextureMap(waterTextureName) : _loadNormalMap(waterTextureName));
  if (!img || img.naturalWidth <= 0) return;

  const worldUnitsPerTile = waterCfg.diffuseTextureWorldUnitsPerTile ?? 12;
  // Per axis, like every other tiling pass — averaging the two stretches the
  // repeat on a non-square track.
  const tileSizeX = (textureSize / worldWidth) * worldUnitsPerTile;
  const tileSizeY = (textureSize / worldDepth) * worldUnitsPerTile;
  const waterTile = _buildWaterDepthTileCanvas(img, tileSizeX, tileSizeY, waterCfg);
  const pattern = ctx.createPattern(waterTile, 'repeat');
  if (!pattern) return;

  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1.0;
  ctx.fillStyle = pattern;

  // Pattern only — the shader masks it to water cells (_waterCoverage).
  ctx.fillRect(0, 0, textureSize, textureSize);

  ctx.restore();
}

// Per-terrain-type detail textures, packed into one sampler2DArray.
//
// These used to be baked into a single 2000px canvas stretched over the whole
// ground, which capped detail at ~10 texels per metre on a 200m track — grass
// blades and dirt grain washed out into flat mush, and the cap got worse as
// tracks got bigger. Sampling the source textures per-fragment instead, tiled by
// world position, makes detail independent of track size.
//
// A 2D array (not an atlas) because the layer index can be non-uniform per
// fragment without the UV-wrap seams an atlas would need textureGrad to avoid.
// Layers are index-aligned with TERRAIN_TYPES, so the terrain id sampled from
// the grid doubles as the layer index.
const DETAIL_TILE_PIXELS = 1024;
// Normal maps tile every ~10 world units against the diffuse's ~40, so a quarter
// of the pixels already gives finer relief than the albedo has colour.
const DETAIL_NORMAL_TILE_PIXELS = 512;

/**
 * Pack one image per entry of `sources` into a texture array; the first
 * TERRAIN_TYPES.length entries are index-aligned with the types so a terrain id
 * doubles as the layer index. Missing images (or files that failed to load) get
 * `emptyFill`, chosen so the shader's use of that layer is a no-op.
 * @private
 */
async function _buildTypeTextureArray(scene, { size, sources, loadImage, emptyFill }) {
  const layers = sources.length;
  const bytesPerLayer = size * size * 4;
  const data = new Uint8Array(layers * bytesPerLayer);

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  for (let i = 0; i < layers; i++) {
    ctx.globalCompositeOperation = 'copy';
    ctx.fillStyle = emptyFill;
    ctx.fillRect(0, 0, size, size);

    const name = sources[i];
    if (name) {
      const img = await loadImage(name);
      if (img && img.naturalWidth > 0) ctx.drawImage(img, 0, 0, size, size);
    }
    data.set(ctx.getImageData(0, 0, size, size).data, i * bytesPerLayer);
  }

  const array = new RawTexture2DArray(
    data,
    size,
    size,
    layers,
    Constants.TEXTUREFORMAT_RGBA,
    scene,
    true,   // mip maps — the plain runs to the horizon, so minification matters
    false,
    Texture.TRILINEAR_SAMPLINGMODE
  );
  array.wrapU = Texture.WRAP_ADDRESSMODE;
  array.wrapV = Texture.WRAP_ADDRESSMODE;
  array.anisotropicFilteringLevel = 8;
  // Sampled straight in the plugin rather than through a material texture slot,
  // like the other raw terrain textures — no gamma conversion on the way in.
  array.gammaSpace = false;
  return array;
}

/**
 * Build the per-type albedo detail array. Static across tracks — the terrain type
 * list never changes at runtime — so it is built once per scene.
 * @param {Scene} scene
 * @returns {Promise<RawTexture2DArray>}
 */
export async function createTerrainDetailTextureArray(scene) {
  return _buildTypeTextureArray(scene, {
    size: DETAIL_TILE_PIXELS,
    sources: _detailLayerSources,
    loadImage: _loadTextureMap,
    // White is the identity for the multiply the shader does, so a type with no
    // texture renders as its flat colour.
    emptyFill: '#ffffff',
  });
}

/**
 * Build the per-type detail NORMAL array — the relief counterpart of the albedo
 * array, and for the same reason: the composite bake could only afford ~10
 * texels/m for grain that repeats every 10 world units.
 * @param {Scene} scene
 * @returns {Promise<RawTexture2DArray>}
 */
export async function createTerrainDetailNormalArray(scene) {
  return _buildTypeTextureArray(scene, {
    size: DETAIL_NORMAL_TILE_PIXELS,
    sources: _terrainTypeList.map((terrainType) => terrainType?.normalMap),
    loadImage: _loadNormalMap,
    // Flat normal: decodes to (0,0,1), i.e. no perturbation at all.
    emptyFill: 'rgb(128,128,255)',
  });
}

/**
 * GLSL for the per-type detail lookup: world units per tile in x, texture
 * opacity in y. Generated rather than uniform-bound because the values are
 * compile-time constants of the terrain type table.
 * @private
 */
function _buildDetailParamsGlsl() {
  const lines = _terrainTypeList.map((terrainType, index) => {
    const tile = Number(terrainType?.diffuseTextureWorldUnitsPerTile ?? 20).toFixed(1);
    // No texture for this type: opacity 0 leaves the flat colour untouched.
    const opacity = Number(terrainType?.diffuseTexture ? (terrainType?.diffuseTextureOpacity ?? 1) : 0).toFixed(3);
    // Normal maps carry their own tiling — finer than the diffuse — and their own
    // strength. Intensity 0 for a type with no map leaves the surface flat.
    const normalTile = Number(terrainType?.normalMapWorldUnitsPerTile ?? 10).toFixed(1);
    const normalIntensity = Number(terrainType?.normalMap ? (terrainType?.normalMapIntensity ?? 1) : 0).toFixed(3);
    return `      if (typeIndex < ${(index + 0.5).toFixed(1)}) return vec4(${tile}, ${opacity}, ${normalTile}, ${normalIntensity});`;
  });
  lines.push('      return vec4(20.0, 0.0, 10.0, 0.0);');
  return lines.join('\n');
}

/** GLSL for how each type's edge looks (TERRAIN_TYPES.edgeCrumbs / edgeDust / edgeShade). */
function _buildEdgeParamsGlsl() {
  return _terrainTypeList
    .map((t, i) => `      if (typeIndex < ${(i + 0.5).toFixed(1)}) return vec3(${[t?.edgeCrumbs, t?.edgeDust, t?.edgeShade].map((v) => Number(v ?? 0).toFixed(3)).join(', ')});`)
    .concat('      return vec3(0.0);')
    .join('\n');
}

/** GLSL for each type's winter snow cover (TERRAIN_TYPES.snowCover). */
function _buildSnowCoverGlsl() {
  return _terrainTypeList
    .map((t, i) => `      if (typeIndex < ${(i + 0.5).toFixed(1)}) return ${Number(t?.snowCover ?? 0).toFixed(3)};`)
    .concat('      return 0.0;')
    .join('\n');
}

// Half-width, in noise units (0–1), of the crossfade between two variants.
const DETAIL_VARIANT_FADE = 0.03;

/**
 * GLSL for picking a type's albedo variant from a 0–1 noise value: returns
 * (layer A, layer B, mix t). Each variant owns a band of the noise range sized by
 * its weight (n - i for index i, so earlier images are more common), and
 * neighbouring bands crossfade. The noise is smooth value noise, which clusters
 * around 0.5, so bands are laid out middle-out — the most likely variant in the
 * middle — and the clustering further favours it.
 * @private
 */
function _buildDetailVariantGlsl() {
  const f = DETAIL_VARIANT_FADE;
  const lines = [];
  _detailVariantLayers.forEach((layers, index) => {
    if (layers.length < 2) return;
    const n = layers.length;
    const order = [0];
    for (let i = 1; i < n; i++) i % 2 ? order.push(i) : order.unshift(i);
    const total = n * (n + 1) / 2;
    const bounds = [];
    let acc = 0;
    for (let j = 0; j < n - 1; j++) bounds.push(acc += (n - order[j]) / total);
    const layer = (j) => layers[order[j]].toFixed(1);
    lines.push(`      if (abs(typeIndex - ${index.toFixed(1)}) < 0.5) {`);
    for (let j = 0; j < n - 1; j++) {
      const c = bounds[j];
      const pair = `vec3(${layer(j)}, ${layer(j + 1)}, smoothstep(${(c - f).toFixed(4)}, ${(c + f).toFixed(4)}, noise))`;
      // Switch pairs halfway through the band between this boundary and the next.
      if (j < n - 2) lines.push(`        if (noise < ${((c + bounds[j + 1]) / 2).toFixed(4)}) return ${pair};`);
      else lines.push(`        return ${pair};`);
    }
    lines.push('      }');
  });
  lines.push('      return vec3(typeIndex, typeIndex, 0.0);');
  return lines.join('\n');
}

export async function createWaterDepthOverlayTexture(scene, terrainManager, textureSize = 2048, worldWidth = 160, worldDepth = worldWidth) {
  const canvas = document.createElement('canvas');
  canvas.width = textureSize;
  canvas.height = textureSize;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, textureSize, textureSize);
  await _paintWaterDepthOverlay(ctx, terrainManager, textureSize, worldWidth, worldDepth);

  const imageData = ctx.getImageData(0, 0, textureSize, textureSize);
  const rawTexture = RawTexture.CreateRGBATexture(
    imageData.data,
    textureSize,
    textureSize,
    scene,
    false,
    false,
    Texture.BILINEAR_SAMPLINGMODE
  );
  rawTexture.wrapU = Texture.CLAMP_ADDRESSMODE;
  rawTexture.wrapV = Texture.CLAMP_ADDRESSMODE;
  rawTexture.gammaSpace = false;
  return rawTexture;
}

export async function updateWaterDepthOverlayTexture(rawTexture, terrainManager, worldWidth = 160, worldDepth = worldWidth) {
  const textureSize = rawTexture.getSize().width;
  const canvas = document.createElement('canvas');
  canvas.width = textureSize;
  canvas.height = textureSize;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, textureSize, textureSize);
  await _paintWaterDepthOverlay(ctx, terrainManager, textureSize, worldWidth, worldDepth);
  const imageData = ctx.getImageData(0, 0, textureSize, textureSize);
  rawTexture.update(imageData.data);
}

/**
 * Lay the flat-normal base the composite normal map is built on.
 *
 * The per-terrain-type grain used to be painted here, at whatever resolution the
 * whole-track bake could afford (~10 texels/m). The shader now tiles each type's
 * normal map live from terrainDetailNormalSampler, so painting it here too would
 * apply the same relief twice — once sharp, once blurred. What stays baked is
 * everything world-positioned that tiling cannot express: the steep-slope
 * overlays, the AI-path ruts, and normal-map decals, all composited over this.
 * @private
 */
async function _paintTerrainNormalBase(ctx, _terrainManager, textureSize) {
  ctx.save();
  ctx.globalAlpha = 1.0;
  ctx.fillStyle = 'rgb(128,128,255)';
  ctx.fillRect(0, 0, textureSize, textureSize);
  ctx.restore();
}

/**
 * Paint normal-map decals onto the composite canvas.
 *
 * Each decal is a rotated rect repeated `repeatU × repeatV` times across itself.
 * Whole repeats come from a pre-scaled, wrap-preserving tile so they meet
 * seamlessly — the same treatment the terrain passes get. A fractional trailing
 * repeat is a deliberate partial tile, so it is cropped from the source rather
 * than squeezed into a smaller draw, which would distort it against its
 * neighbours.
 */
async function _paintNormalMapDecals(ctx, normalMapDecals, textureSize, worldWidth, worldDepth) {
  if (!normalMapDecals || normalMapDecals.length === 0) return;

  const pixelsPerUnitX = textureSize / worldWidth;
  const pixelsPerUnitY = textureSize / worldDepth;

  const decalImages = await Promise.all(
    normalMapDecals.map(async (decal) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      const normalMapPath = new URL(`../assets/${decal.normalMap}`, import.meta.url).href;
      return new Promise((resolve) => {
        img.onload = () => resolve({ decal, img });
        img.onerror = () => resolve({ decal, img: null });
        img.src = normalMapPath;
      });
    })
  );

  for (const { decal, img } of decalImages) {
    if (!img || img.naturalWidth <= 0) continue;
    const { centerX, centerZ, width, depth, angle = 0, repeatU = 1, repeatV = 1, intensity = 0.5 } = decal;

    const canvasCenterX = (centerX + worldWidth / 2) * pixelsPerUnitX;
    const canvasCenterY = (centerZ + worldDepth / 2) * pixelsPerUnitY;
    const canvasWidth = width * pixelsPerUnitX;
    const canvasHeight = depth * pixelsPerUnitY;
    const tilePixelWidth = canvasWidth / repeatU;
    const tilePixelHeight = canvasHeight / repeatV;

    const tile = _buildScaledTileCanvas(img, tilePixelWidth, tilePixelHeight);

    ctx.save();
    ctx.translate(canvasCenterX, canvasCenterY);
    ctx.rotate(angle * Math.PI / 180);
    ctx.scale(-1, 1); // Flip horizontally in local space to match texture orientation
    ctx.globalAlpha = intensity;
    ctx.globalCompositeOperation = 'source-over';

    for (let ty = 0; ty < Math.ceil(repeatV); ty++) {
      for (let tx = 0; tx < Math.ceil(repeatU); tx++) {
        const x = -canvasWidth / 2 + tx * tilePixelWidth;
        const y = -canvasHeight / 2 + ty * tilePixelHeight;
        const fracU = (tx === Math.floor(repeatU) && repeatU % 1 !== 0) ? repeatU % 1 : 1;
        const fracV = (ty === Math.floor(repeatV) && repeatV % 1 !== 0) ? repeatV % 1 : 1;
        ctx.drawImage(
          tile,
          0, 0, tile.width * fracU, tile.height * fracV,
          x, y, tilePixelWidth * fracU, tilePixelHeight * fracV
        );
      }
    }

    ctx.restore();
  }
}


/**
 * Create a composite normal map texture from multiple decals
 * @param {Scene} scene - Babylon scene
 * @param {Array} normalMapDecals - Array of decal feature objects from track
 * @param {TerrainManager} terrainManager - Terrain manager (provides per-cell normal maps)
 * @param {number} textureSize - Size of the generated texture (power of 2)
 * @param {number} worldWidth - Width of world space the texture covers
 * @param {number} worldDepth - Depth of world space the texture covers
 * @returns {Promise<RawTexture>}
 */
// Tire-rut relief: composite the pre-baked rut layer onto the normal map. The
// layer is rasterized in terrain-utils from the SAME stamps as the wear colour
// overlay — one pass feeds both — and arrives premultiplied with its own
// coverage, so laying it down here is a single blend per pixel.
function _paintAiPathRutNormals(ctx, track, textureSize, worldWidth, worldDepth) {
  const { width, height, rut, hasRuts } = bakeAiPathWear(track, textureSize, worldWidth, worldDepth);
  if (!hasRuts) return;

  const imageData = ctx.getImageData(0, 0, width, height);
  const px = imageData.data;

  for (let base = 0; base < px.length; base += 4) {
    const coverage = rut[base + 3];
    if (coverage <= 0) continue;
    const keep = 1 - coverage;
    px[base]     = px[base]     * keep + rut[base];
    px[base + 1] = px[base + 1] * keep + rut[base + 1];
    px[base + 2] = px[base + 2] * keep + rut[base + 2];
  }

  ctx.putImageData(imageData, 0, 0);
}

export async function createCompositeNormalMap(scene, normalMapDecals, terrainManager, track, textureSize = 2048, worldWidth = 160, worldDepth = worldWidth) {
  const canvas = document.createElement('canvas');
  canvas.width = textureSize;
  canvas.height = textureSize;
  const ctx = canvas.getContext('2d');
  await _paintTerrainNormalBase(ctx, terrainManager, textureSize, worldWidth, worldDepth);
  await _paintSteepDirtOverlay(ctx, track, terrainManager, textureSize, worldWidth, worldDepth);
  await _paintSteepGrassOverlay(ctx, track, terrainManager, textureSize, worldWidth, worldDepth);
  _paintAiPathRutNormals(ctx, track, textureSize, worldWidth, worldDepth);

  // No decals is not a special case: the painter no-ops and the texture is built
  // from the passes above exactly the same way.
  await _paintNormalMapDecals(ctx, normalMapDecals, textureSize, worldWidth, worldDepth);

  const imageData = ctx.getImageData(0, 0, textureSize, textureSize);
  const rawTexture = RawTexture.CreateRGBATexture(
    imageData.data,
    textureSize,
    textureSize,
    scene,
    false,
    true,
    Texture.BILINEAR_SAMPLINGMODE
  );
  rawTexture.wrapU = Texture.CLAMP_ADDRESSMODE;
  rawTexture.wrapV = Texture.CLAMP_ADDRESSMODE;
  rawTexture.gammaSpace = false;
  return rawTexture;
}

/**
 * Update an existing composite normal map with new decals
 * This is more efficient than recreating from scratch
 * @param {RawTexture} rawTexture - Existing composite texture
 * @param {Scene} scene - Babylon scene
 * @param {Array} normalMapDecals - Array of decal feature objects
 * @param {TerrainManager} [terrainManager]
 * @param {number} [worldWidth]
 * @param {number} [worldDepth]
 * @returns {Promise<void>}
 */
export async function updateCompositeNormalMap(rawTexture, scene, normalMapDecals, terrainManager, track, worldWidth = 160, worldDepth = worldWidth) {
  const textureSize = rawTexture.getSize().width;
  const canvas = document.createElement('canvas');
  canvas.width = textureSize;
  canvas.height = textureSize;
  const ctx = canvas.getContext('2d');
  await _paintTerrainNormalBase(ctx, terrainManager, textureSize, worldWidth, worldDepth);
  await _paintSteepDirtOverlay(ctx, track, terrainManager, textureSize, worldWidth, worldDepth);
  await _paintSteepGrassOverlay(ctx, track, terrainManager, textureSize, worldWidth, worldDepth);
  _paintAiPathRutNormals(ctx, track, textureSize, worldWidth, worldDepth);

  await _paintNormalMapDecals(ctx, normalMapDecals, textureSize, worldWidth, worldDepth);

  const imageData = ctx.getImageData(0, 0, textureSize, textureSize);
  rawTexture.update(imageData.data);
}

// ---------------------------------------------------------------------------
// TerrainBlendPlugin — MaterialPluginBase that injects 8-neighbor terrain
// blending into a StandardMaterial at Babylon's standard CUSTOM_FRAGMENT_*
// injection points.  The StandardMaterial keeps all lighting, CSM shadow
// receiving, and normal-map processing — the plugin only overrides the
// per-pixel diffuse colour and specular intensity.
// ---------------------------------------------------------------------------

const _TERRAIN_BLEND_GLSL_DEFS = `
  // Terrain samplers — declared here because Babylon's plugin getSamplers() only
  // registers the names for binding; the GLSL declaration must be explicit.
  uniform sampler2D terrainIdSampler;
  uniform sampler2D terrainPropertySampler;
  uniform sampler2D terrainWaterOverlaySampler;
  uniform sampler2D terrainWearOverlaySampler;
  // Wake field (WakeFieldManager.js), shared with the water surface itself —
  // see terrainWakeBounds below and _TERRAIN_BLEND_UPDATE_DIFFUSE's lakebed
  // shimmer for how it's used.
  #ifdef TERRAIN_HAS_WAKE
  uniform sampler2D terrainWakeSampler;
  #endif
  // Tunnel bores (TunnelManager): RGBA float texels over the tunnels' bounding
  // box, r = floor Y, g = roof Y, b = inside; see terrainBoreBounds below.
  #ifdef TERRAIN_HAS_BORE
  uniform sampler2D terrainBoreSampler;
  #endif
  // Tire marks pressed into the ground (TireMarkField.js): r = groove depth,
  // g = raised lip, b = darkening, a = gloss.
  #ifdef TERRAIN_HAS_MARKS
  uniform sampler2D terrainMarksSampler;
  // Height of a full-depth groove in metres, as shaded (not displaced). The one
  // dial for how strongly marks catch the light.
  const float terrainMarkRelief = 0.08;
  const float terrainMarkLip = 0.6;     // lip height relative to groove depth
  const float terrainMarkDarken = 0.35; // darkening at b = 1
  const float terrainMarkGloss = 0.25;  // specular added at a = 1
  #endif
  // Per-type detail textures, one layer per terrain type, tiled in world space.
  // The precision qualifier is required: ESSL3 gives sampler2DArray no default
  // one (unlike sampler2D), and omitting it fails to compile.
  uniform highp sampler2DArray terrainDetailSampler;
  // Matching per-type relief, tiled the same way.
  uniform highp sampler2DArray terrainDetailNormalSampler;

  // How far past the terrain grid its edge value survives before
  // the surrounding border terrain has fully taken over, in metres. The outskirts
  // have a wider grid of their own (outskirts-map.js), so for them this is only
  // the far edge of that.
  const float terrainOutsideFade = 60.0;

  // How hard the tiled per-type relief tilts the surface normal, on top of each
  // type's own normalMapIntensity. Turn down if the ground reads too crunchy.
  const float terrainDetailNormalStrength = 0.4;

  // Size of the patches a type's diffuse variants are mixed in, in texture
  // tiles. Around a tile or two breaks up the repeat without looking blotchy.
  const float terrainDetailVariantScale = 1.5;

  // Compile-time constants injected from JS.
  const float terrainTypeCount = __TERRAIN_TYPE_COUNT__;
  const float terrainCellCount = __TERRAIN_CELL_COUNT__;
  const float terrainWorldHalfWidth = __TERRAIN_WORLD_HALF_WIDTH__;
  const float terrainWorldHalfDepth = __TERRAIN_WORLD_HALF_DEPTH__;
  // Half-extents of the ground mesh, which the water and wear overlays and the tire
  // marks cover. The same as the grid's, except in the outskirts.
  const vec2 terrainGroundHalf = __TERRAIN_GROUND_HALF__;
  const float terrainOutsideDarkFade = 45.0; // metres to darkness, see terrainOutsideDark
  const float terrainForcedTypeIndex = __TERRAIN_FORCED_TYPE_INDEX__;
  const float terrainOutsideTypeIndex = __TERRAIN_OUTSIDE_TYPE_INDEX__;

  // Declared as module-level so both CUSTOM_FRAGMENT_UPDATE_DIFFUSE and the
  // specularColor override can access the result.
  vec4 _terrainBlendResult;
  // Blended detail texture for this fragment: rgb = tiled texture, a = how much
  // of the flat terrain colour it replaces.
  vec4 _terrainDetailResult;
  // Blended detail relief: tangent-space xy slope, already scaled by the type's
  // normal intensity. z is unused — the surface is near-horizontal and the
  // perturbation below rebuilds it.
  vec2 _terrainDetailNormalResult;

  // Screen-space derivatives of world XZ, taken once at the top of the fragment.
  // The detail arrays are sampled with textureGrad from these because the
  // fetches sit in branches, where implicit mip derivatives are undefined.
  vec2 _terrainDx;
  vec2 _terrainDy;
  // The 3x3 block of terrain ids _computeTerrainBlend read, and the cell it was
  // centred on, kept so _waterCoverage needn't fetch them again.
  float _terrainIds[9];
  vec2 _terrainIdsCell = vec2(-1.0);

  #ifdef TERRAIN_WINTER
  // Lit albedo of snow. Well under 1: winter daylight sums to about 1.8, so
  // anything brighter clips to flat white and loses its shading.
  const vec3 terrainSnowColor = vec3(0.50, 0.53, 0.57);
  const float terrainSnowRelief = 0.22;     // lit thickness of lying snow, metres
  const float terrainSnowMarkRelief = 0.24; // groove depth of a track in it
  // Blended winter ground for this fragment: x = snow depth (snow lies from
  // SNOW_EDGE up, see snow.js), y = share of ice.
  vec2 _terrainWinter = vec2(0.0);
  float _snowCover(float typeIndex) {
__TERRAIN_SNOW_COVER__
  }
  #endif
  #ifdef TERRAIN_PUDDLES
  const float terrainWetDarken = 0.68; // wet ground's brightness against dry
  const float terrainWetGloss = 0.14;  // specular added by the wet film
  // Lit colour of the sky mirrored in puddles: overcast in rain, blue otherwise.
  #ifdef TERRAIN_RAIN
  const vec3 terrainPuddleSky = vec3(0.40, 0.45, 0.50);
  #else
  const vec3 terrainPuddleSky = vec3(0.36, 0.47, 0.60);
  #endif
  // Blended puddle strength for this fragment; the shore is at PUDDLE_EDGE.
  float _terrainPuddle = 0.0;
  #endif
  // Blended nearness to the edge of water or mud, 1 on it (see shoreline.js).
  float _terrainShore = 0.0;
  float _decodeTerrainId(vec4 encoded) {
      return floor(encoded.r * 255.0 + 0.5);
  }
  vec4 _sampleTypeProps(float typeIndex) {
      float u = (typeIndex + 0.5) / terrainTypeCount;
      return texture2D(terrainPropertySampler, vec2(u, 0.5)); // nearest, no mips: safe in a branch
  }
  // Per-type detail tiling (x = world units per tile) and texture opacity (y),
  // generated from the terrain type table.
  vec4 _detailParams(float typeIndex) {
__TERRAIN_DETAIL_PARAMS__
  }
  // World-space tiling, so detail stays the same size no matter how big the
  // track is. Layer index is the terrain id; array layers avoid the wrap seams
  // an atlas would have at tile boundaries.
  // NOTE: textureGrad(), not a texture2D() spelling like the samplers above. Babylon rewrites
  // texture2D( -> texture( when it migrates this shader to ESSL3 for WebGL2,
  // which is why the ES1 spelling works elsewhere in here — but there is no
  // texture2D overload taking a sampler2DArray to spell in the first place, so
  // this one is written as the ES3 call it ends up being. The plugin only runs
  // on WebGL2, so that migration always happens.
  //
  // Never write the literal version pragma in here, not even in a comment:
  // ProcessShaderConversion treats any source containing it as already migrated
  // and skips the pass entirely, after which the varyings fail to compile.
  // Albedo variant for a type (see _buildDetailVariantGlsl): layer A, layer B,
  // and how far to mix toward B. Single-image types return their own layer twice.
  vec3 _detailVariant(float typeIndex, float noise) {
__TERRAIN_DETAIL_VARIANTS__
  }
  float _variantHash(vec2 p) {
      return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  // Smooth 0–1 value noise on a lattice of terrainDetailVariantScale tiles,
  // decorrelated per type, choosing which variant shows where.
  float _variantNoise(vec2 p, float typeIndex) {
      vec2 i = floor(p);
      vec2 f = p - i;
      f = f * f * (3.0 - 2.0 * f);
      vec2 o = vec2(typeIndex * 17.0, typeIndex * 31.0);
      return mix(
          mix(_variantHash(i + o), _variantHash(i + o + vec2(1.0, 0.0)), f.x),
          mix(_variantHash(i + o + vec2(0.0, 1.0)), _variantHash(i + o + vec2(1.0, 1.0)), f.x),
          f.y);
  }
  #ifdef TERRAIN_RAIN
  // Surface slope of raindrop rings: two layers of cells, each growing one ring
  // at a time from a spot that moves every cycle.
  vec2 _rainRipples(vec2 worldXZ) {
      vec2 slope = vec2(0.0);
      for (int i = 0; i < 2; i++) {
        vec2 p = worldXZ * 1.5 + float(i) * 7.3;
        vec2 cell = floor(p);
        float t = terrainTime * 1.25 + _variantHash(cell + float(i) * 31.0);
        float cycle = floor(t);
        t -= cycle;
        vec2 centre = 0.3 + 0.4 * vec2(_variantHash(cell + cycle * 0.37), _variantHash(cell + cycle * 0.73 + 5.1));
        vec2 d = p - cell - centre;
        float r = length(d);
        float x = (r - t * 0.3) / 0.05;
        slope += d / max(r, 0.001) * x * exp(-x * x) * (1.0 - t);
      }
      return slope;
  }
  #endif
  #ifdef TERRAIN_WINTER
  // Two octaves of value noise, 0–1. scale = patches per metre.
  float _winterNoise(vec2 p, float scale) {
      return _variantNoise(p * scale, 3.0) * 0.65 + _variantNoise(p * scale * 3.7, 5.0) * 0.35;
  }
  // Snow depth for a cover amount, as snow.js: for the outskirts, past the grid.
  float _snowDepth(float amount, vec2 worldXZ) {
      if (amount <= 0.0) return 0.0;
      return clamp(${SNOW_EDGE.toFixed(3)} + (_winterNoise(worldXZ, 0.22) - mix(1.12, -0.12, amount)) * 2.5, 0.0, 1.0);
  }
${SNOW_SPARKLE_GLSL}
  // Ice: cloudy blue, crossed by pale cracks along the borders of warped
  // Voronoi plates.
  vec3 _iceColor(vec3 base, vec2 worldXZ) {
      vec2 p = worldXZ / 7.0 + (_winterNoise(worldXZ, 0.35) - 0.5) * 0.5;
      vec2 cell = floor(p);
      float d1 = 8.0;
      float d2 = 8.0;
      for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
          vec2 c = cell + vec2(float(x), float(y));
          float d = distance(p, c + vec2(_variantHash(c), _variantHash(c + 19.7)));
          if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
        }
      }
      // At least a pixel wide, fading as it is stretched past its real width.
      float width = max(0.02, (length(_terrainDx) + length(_terrainDy)) / 7.0);
      float crack = (1.0 - smoothstep(0.0, width, d2 - d1)) * min(1.0, 0.04 / width);
      vec3 rgb = base * mix(0.75, 1.2, _winterNoise(worldXZ + 40.0, 0.12));
      return mix(rgb, terrainSnowColor, crack * 0.7);
  }
  #endif
  vec4 _sampleDetail(float typeIndex, vec2 worldXZ, vec2 worldDx, vec2 worldDy) {
      vec4 params = _detailParams(typeIndex);
      vec2 uv = worldXZ / params.x;
      vec3 v = _detailVariant(typeIndex, _variantNoise(uv / terrainDetailVariantScale, typeIndex));
      vec2 dx = worldDx / params.x;
      vec2 dy = worldDy / params.x;
      // Most fragments sit wholly inside one variant's band, so fetch only the
      // layers the mix actually uses.
      vec3 rgb = vec3(0.0);
      if (v.z < 1.0) rgb += textureGrad(terrainDetailSampler, vec3(uv, v.x), dx, dy).rgb * (1.0 - v.z);
      if (v.z > 0.0) rgb += textureGrad(terrainDetailSampler, vec3(uv, v.y), dx, dy).rgb * v.z;
      return vec4(rgb, params.y);
  }
  vec4 _sampleDetail(float typeIndex, vec2 worldXZ) {
      return _sampleDetail(typeIndex, worldXZ, _terrainDx, _terrainDy);
  }
  // How a type meets its neighbours, from the terrain type table: x = crumbs
  // broken off its edge, y = dust it spreads beyond it, z = shadow it casts there.
  vec3 _edgeParams(float typeIndex) {
__TERRAIN_EDGE_PARAMS__
  }
  // Tangent-space slope from the type's normal map, tiled in world XZ. Because
  // the tiling IS world XZ, the tangent frame is world X and world Z — no TBN to
  // reconstruct, and it works the same on the ground mesh and the flat plain.
  // Green is negated to match invertNormalMapY on the baked composite map, so
  // both relief sources agree on which way is up. If bumps read as dents, this
  // is the sign to flip.
  vec2 _sampleDetailNormal(float typeIndex, vec2 worldXZ) {
      vec4 params = _detailParams(typeIndex);
      if (params.w <= 0.0) return vec2(0.0);
      vec3 n = textureGrad(terrainDetailNormalSampler, vec3(worldXZ / params.z, typeIndex), _terrainDx / params.z, _terrainDy / params.z).xyz * 2.0 - 1.0;
      return vec2(n.x, -n.y) * params.w;
  }
    // Smoothed 0–1 share of water cells around this fragment, with the same
    // cell-centre Gaussian as the type blend. The water overlay's pattern is
    // painted everywhere and masked by this, rather than blurring the pattern
    // itself: shifting a detailed texture by whole cells and re-weighting it
    // jumps at every cell edge, which showed as a checkerboard at the shore.
    float _waterCoverage(vec2 coord) {
      float n  = terrainCellCount;
      float nm = n - 1.0;
      vec2 cell = floor(coord);
      // Same block the type blend read, unless a wake wobbled the lookup into
      // another cell (or a forced type skipped the blend).
      bool reuse = cell == _terrainIdsCell;
      float accum = 0.0;
      float totalW = 0.0;
      const float sigma = 0.65;
      const float invTwoSigma2 = 1.0 / (2.0 * sigma * sigma);
      for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
          vec2 nc = clamp(cell + vec2(float(dx), float(dy)), vec2(0.0), vec2(nm));
          vec2 delta = nc + 0.5 - coord;
          float w = exp(-dot(delta, delta) * invTwoSigma2);
          float nId = reuse
            ? _terrainIds[(dy + 1) * 3 + dx + 1]
            : _decodeTerrainId(texture2D(terrainIdSampler, (nc + 0.5) / n));
          accum += (abs(nId - ${_terrainTypeList.indexOf(TERRAIN_TYPES.WATER).toFixed(1)}) < 0.5 ? 1.0 : 0.0) * w;
          totalW += w;
        }
      }
      return accum / max(totalW, 1e-5);
    }
    // Where two terrain types meet. Each has a share of the ground here, from a
    // smooth kernel over the 5x5 cells around a lookup that noise pushes about, so
    // the edge wanders instead of following the cells. Whichever type stands
    // higher then wins the pixel, by its share plus its own texture's bright
    // detail: grass blades reach over a road, gravel ends stone by stone.
  vec4 _blendTerrainEdge(vec2 coord, vec2 worldXZ) {
      vec2 wobble = vec2(_variantNoise(worldXZ * 0.45, 1.0), _variantNoise(worldXZ * 0.45, 3.0)) * 0.8
                  + vec2(_variantNoise(worldXZ * 1.6, 2.0), _variantNoise(worldXZ * 1.6, 4.0)) * 0.35 - 0.575;
      coord += wobble;
      vec2 cell = floor(coord);
      float ids[4];   // up to four types meeting in one spot, any more are dropped
      float share[4];
      int count = 0;
      float total = 0.0;
      for (int dy = -2; dy <= 2; dy++) {
        for (int dx = -2; dx <= 2; dx++) {
          vec2 c = cell + vec2(float(dx), float(dy));
          vec2 d = c + 0.5 - coord;
          vec2 k = exp(-d * d * 0.965) * pow(1.0 - min(d * d / 6.25, 1.0), vec2(2.0));
          float w = k.x * k.y;
          vec2 nc = clamp(c, vec2(0.0), vec2(terrainCellCount - 1.0));
          float id = _decodeTerrainId(texture2D(terrainIdSampler, (nc + 0.5) / terrainCellCount));
          int slot = 0;
          while (slot < count && ids[slot] != id) slot++;
          if (slot == 4) continue;
          if (slot == count) {
            ids[slot] = id;
            share[slot] = 0.0;
            count++;
          }
          share[slot] += w;
          total += w;
        }
      }

      // Metres per pixel: from far off the detail is too fine to show, so the
      // edge softens rather than shimmering.
      float pixel = max(max(length(_terrainDx), length(_terrainDy)), 0.0001);
      vec2 wideDx = vec2(max(pixel, 0.5), 0.0);
      vec4 detail[4];
      vec3 edge[4];
      float score[4];
      float top = -10.0;
      const vec3 luma = vec3(0.3, 0.59, 0.11);
      for (int i = 0; i < count; i++) {
        share[i] /= total;
        edge[i] = _edgeParams(ids[i]);
        detail[i] = _sampleDetail(ids[i], worldXZ);
        // Brightness against the texture's own average over half a metre.
        float average = dot(_sampleDetail(ids[i], worldXZ, wideDx, wideDx.yx).rgb, luma);
        float height = clamp(dot(detail[i].rgb, luma) / max(average, 0.02) - 1.0, -0.5, 0.5) * 0.5;
        height += (_variantNoise(worldXZ * 3.1, ids[i]) - 0.5) * 0.21;
        height += (_variantNoise(worldXZ * 9.0, ids[i]) - 0.5) * 2.0 * edge[i].x * min(1.0, 0.05 / pixel);
        score[i] = share[i] + height * smoothstep(0.0, 0.3, share[i]);
        top = max(top, score[i]);
      }

      float depth = 0.12 + pixel * 1.5;
      // The edges of water and mud are soaked instead, and stay soft.
      float soft = smoothstep(0.2, 0.7, _terrainShore);
      float weight[4];
      float sum = 0.0;
      for (int i = 0; i < count; i++) {
        weight[i] = max(score[i] - top + depth, 0.0) * smoothstep(0.06, 0.25, share[i]);
        sum += weight[i];
      }
      float shade = 0.0;
      float dustNoise = 0.2 + 1.2 * _variantNoise(worldXZ * 2.3, 7.0);
      float dustSum = 0.0;
      for (int i = 0; i < count; i++) {
        weight[i] = mix(weight[i] / max(sum, 1e-5), share[i], soft);
        shade += edge[i].z * smoothstep(0.2, 0.5, share[i]) * (1.0 - weight[i]) * (1.0 - soft);
        weight[i] += edge[i].y * smoothstep(0.08, 0.6, share[i]) * dustNoise * (1.0 - weight[i]) * (1.0 - soft);
        dustSum += weight[i];
      }

      vec4 props = vec4(0.0);
      _terrainDetailResult = vec4(0.0);
      _terrainDetailNormalResult = vec2(0.0);
      for (int i = 0; i < count; i++) {
        float w = weight[i] / max(dustSum, 1e-5);
        if (w <= 0.0) continue;
        // Only the ground beside it is in its shadow.
        vec4 lit = vec4(vec3(edge[i].z > 0.0 ? 1.0 : 1.0 - shade), 1.0);
        props += _sampleTypeProps(ids[i]) * lit * w;
        _terrainDetailResult += detail[i] * lit * w;
        _terrainDetailNormalResult += _sampleDetailNormal(ids[i], worldXZ) * w;
      }
      return props;
  }
    // Reads the 3x3 cells around the fragment: the weather and shore masks are
    // smoothed over them with a Gaussian. Where they are all one terrain type,
    // which is nearly everywhere, that is sampled once; otherwise the types are
    // blended by _blendTerrainEdge.
  vec4 _computeTerrainBlend(vec2 tUV, vec2 worldXZ) {
      if (terrainForcedTypeIndex >= 0.0) {
        _terrainDetailResult = _sampleDetail(terrainForcedTypeIndex, worldXZ);
        _terrainDetailNormalResult = _sampleDetailNormal(terrainForcedTypeIndex, worldXZ);
        return _sampleTypeProps(terrainForcedTypeIndex);
      }
      float n  = terrainCellCount;
      float nm = n - 1.0;
      vec2 coord = clamp(tUV * n, vec2(0.001), vec2(nm + 0.999));
      vec2 cell  = floor(coord);
      float weights[9];
      float totalW = 0.0;
      bool uniformType = true;
      const float sigma = 0.75;
      const float invTwoSigma2 = 1.0 / (2.0 * sigma * sigma);
      for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
          int k = (dy + 1) * 3 + dx + 1;
          vec2 nc = clamp(cell + vec2(float(dx), float(dy)), vec2(0.0), vec2(nm));
          vec2 delta = nc + 0.5 - coord;
          weights[k] = exp(-dot(delta, delta) * invTwoSigma2);
          vec4 texel = texture2D(terrainIdSampler, (nc + 0.5) / n);
          _terrainIds[k] = _decodeTerrainId(texel);
          if (_terrainIds[k] != _terrainIds[0]) uniformType = false;
          totalW += weights[k];
          _terrainShore += weights[k] * texel.b;
          #ifdef TERRAIN_PUDDLES
          _terrainPuddle += weights[k] * texel.g;
          #endif
          #ifdef TERRAIN_WINTER
          _terrainWinter += weights[k] * vec2(
            texel.g,
            abs(_terrainIds[k] - ${_terrainTypeList.indexOf(TERRAIN_TYPES.ICE).toFixed(1)}) < 0.5 ? 1.0 : 0.0);
          #endif
        }
      }
      _terrainIdsCell = cell;
      _terrainShore /= totalW;
      #ifdef TERRAIN_PUDDLES
      _terrainPuddle /= totalW;
      #endif
      #ifdef TERRAIN_WINTER
      _terrainWinter /= totalW;
      #endif

      if (!uniformType) return _blendTerrainEdge(coord, worldXZ);
      _terrainDetailResult = _sampleDetail(_terrainIds[0], worldXZ);
      _terrainDetailNormalResult = _sampleDetailNormal(_terrainIds[0], worldXZ);
      return _sampleTypeProps(_terrainIds[0]);
  }
`;

// terrain UV from world position: maps [-halfSize, +halfSize] → [0, 1]
// Uses vPositionW (always available in StandardMaterial fragment shader).
const _TERRAIN_BLEND_UPDATE_DIFFUSE = `
  _terrainDx = dFdx(vPositionW.xz);
  _terrainDy = dFdy(vPositionW.xz);
  // Tunnel mouths: drop the ground inside a tunnel bore, between its floor and
  // its roof. Inside the hill the terrain is above the roof, so this only ever
  // removes the ground across each portal — the mesh's smear of the cut's
  // vertical portal face, behind the headwall. Ground at the floor itself (the
  // cutting, and under the tunnel's lifted slab) is kept; see
  // TUNNEL_BORE_DISCARD_ABOVE in tunnel-geometry.js.
  // Ground only — bridge decks share this plugin as a forced-type surface.
  // Outside the bores' box the lookup clamps to an empty border texel.
  #ifdef TERRAIN_HAS_BORE
  if (terrainForcedTypeIndex < 0.0) {
    vec4 _bore = texture2D(terrainBoreSampler, (vPositionW.xz - terrainBoreBounds.xy) * terrainBoreBounds.zw);
    if (_bore.b > 0.5 && vPositionW.y > _bore.r + ${TUNNEL_BORE_DISCARD_ABOVE.toFixed(3)} && vPositionW.y < _bore.g) discard;
  }
  #endif
  vec2 _tUV = vec2(
    vPositionW.x / (terrainWorldHalfWidth * 2.0) + 0.5,
    vPositionW.z / (terrainWorldHalfDepth * 2.0) + 0.5
  );
  vec2 _coord = clamp(_tUV * terrainCellCount, vec2(0.001), vec2((terrainCellCount - 1.0) + 0.999));
  _terrainBlendResult = _computeTerrainBlend(_tUV, vPositionW.xz);
  // Outside the terrain grid, hand over to the track's
  // border terrain so the grid's clamped edge cells don't run to the horizon.
  // Zero everywhere on the ground itself, and skipped for a forced-type surface
  // (bridge decks), which are one type by definition.
  if (terrainForcedTypeIndex < 0.0) {
    vec2 _outside = max(
      abs(vPositionW.xz) - vec2(terrainWorldHalfWidth, terrainWorldHalfDepth),
      vec2(0.0)
    );
    float _outsideT = smoothstep(0.0, 1.0, clamp(length(_outside) / terrainOutsideFade, 0.0, 1.0));
    if (_outsideT > 0.0) {
      _terrainBlendResult = mix(_terrainBlendResult, _sampleTypeProps(terrainOutsideTypeIndex), _outsideT);
      _terrainDetailResult = mix(_terrainDetailResult, _sampleDetail(terrainOutsideTypeIndex, vPositionW.xz), _outsideT);
      _terrainDetailNormalResult = mix(_terrainDetailNormalResult, _sampleDetailNormal(terrainOutsideTypeIndex, vPositionW.xz), _outsideT);
      _terrainShore *= 1.0 - _outsideT;
      #ifdef TERRAIN_PUDDLES
      _terrainPuddle *= 1.0 - _outsideT;
      #endif
      #ifdef TERRAIN_WINTER
      _terrainWinter = mix(_terrainWinter, vec2(_snowDepth(_snowCover(terrainOutsideTypeIndex), vPositionW.xz), 0.0), _outsideT);
      #endif
    }
  }
  // Lakebed shimmer: the wake field's gradient at this fragment offsets where
  // the water-tint overlay is sampled, so the visible lakebed wobbles wherever
  // a truck's wake has passed over it. Only the overlay sample moves — not
  // _terrainBlendResult/_terrainDetailResult above, which would mean re-running
  // the 3x3 blend at a second UV for a distortion nobody would see once it's
  // under the water tint anyway. Outside the wake field's bounds this reads the
  // permanently-zero padded border, so dry terrain costs three taps and no
  // visible change.
  vec2 _wkWobble = vec2(0.0);
  #ifdef TERRAIN_HAS_WAKE
  vec2 _wkUv = (vPositionW.xz - terrainWakeBounds.xy) * terrainWakeBounds.zw;
  float _wk  = texture2D(terrainWakeSampler, _wkUv).r;
  float _wkX = texture2D(terrainWakeSampler, _wkUv + vec2(${(1 / TERRAIN_WAKE_TEX_SIZE).toFixed(8)}, 0.0)).r;
  float _wkZ = texture2D(terrainWakeSampler, _wkUv + vec2(0.0, ${(1 / TERRAIN_WAKE_TEX_SIZE).toFixed(8)})).r;
  _wkWobble = vec2(_wkX - _wk, _wkZ - _wk) * ${TERRAIN_WAKE_WOBBLE_STRENGTH.toFixed(3)};
  #endif
  // The overlays only cover the ground. Past it there is no wear, and the water's
  // pattern repeats.
  vec2 _groundUV = vPositionW.xz / (terrainGroundHalf * 2.0) + 0.5;
  bool _pastGround = any(greaterThan(abs(vPositionW.xz), terrainGroundHalf + 0.01));
  vec2 _overlayUV = _pastGround ? fract(_groundUV) : clamp(_groundUV + _wkWobble, vec2(0.0), vec2(1.0));
  vec2 _tUVWobbled = clamp(_tUV + _wkWobble, vec2(0.0), vec2(1.0));
  vec2 _coordWobbled = clamp(_tUVWobbled * terrainCellCount, vec2(0.001), vec2((terrainCellCount - 1.0) + 0.999));
  vec4 _waterOverlay = texture2D(terrainWaterOverlaySampler, _overlayUV);
  float _waterCover = _waterCoverage(_coordWobbled);
  _waterOverlay.a *= _waterCover;
  vec4 _wearOverlay = _pastGround ? vec4(0.0) : texture2D(terrainWearOverlaySampler, _groundUV);
  float _wearLighten = _wearOverlay.r;
  float _wearDarken  = _wearOverlay.g;
  vec3 _terrainRgb = mix(_terrainBlendResult.rgb, _waterOverlay.rgb, _waterOverlay.a);
  // Straight lerp from the flat terrain colour to the tiled texture, weighted by
  // the type's diffuseTextureOpacity. That is the one dial on how photographic a
  // surface looks: 0 leaves the plain palette, 1 is all texture. (It used to
  // multiply a white-bleached tint instead, which darkened as you turned it down
  // rather than fading toward the flat colour, making the parameter useless for
  // exactly the tuning it is named for.)
  _terrainRgb = mix(_terrainRgb, _terrainDetailResult.rgb, _terrainDetailResult.a);
  // Wear rides on top of the detail so ruts still read through the texture.
  _terrainRgb = clamp(_terrainRgb * (1.0 + _wearLighten * 0.22), 0.0, 1.0);
  _terrainRgb = clamp(_terrainRgb * (1.0 - _wearDarken  * 0.22), 0.0, 1.0);
  _terrainBlendResult.a = clamp(_terrainBlendResult.a + max(_wearLighten, _wearDarken) * 0.06, 0.0, 1.0);
  // Soaked ground round water and mud, as round a puddle.
  {
    #ifdef TERRAIN_RAIN
    const float soakDarken = 0.25; // everything is dark already
    #else
    const float soakDarken = 0.38;
    #endif
    float _soak = smoothstep(0.2, 0.7, _terrainShore + (_variantNoise(vPositionW.xz * 1.3, 9.0) - 0.5) * 0.15);
    _terrainRgb *= 1.0 - soakDarken * _soak;
    _terrainBlendResult.a = clamp(_terrainBlendResult.a + 0.14 * _soak, 0.0, 1.0);
  }
  float _puddle = 0.0;
  #ifdef TERRAIN_PUDDLES
  {
    // A little noise roughens the shoreline; the band just outside it is soaked.
    float _pd = _terrainPuddle + (_variantNoise(vPositionW.xz * 1.3, 9.0) - 0.5) * 0.12;
    _puddle = smoothstep(${(PUDDLE_EDGE - 0.02).toFixed(3)}, ${(PUDDLE_EDGE + 0.05).toFixed(3)}, _pd) * (1.0 - _waterCover);
    float _soaked = smoothstep(${(PUDDLE_EDGE - 0.2).toFixed(3)}, ${PUDDLE_EDGE.toFixed(3)}, _pd);
    #ifdef TERRAIN_RAIN
    float _wet = 1.0 - _waterCover;
    #else
    float _wet = (1.0 - _waterCover) * _soaked; // only the puddle and its rim
    #endif
    _terrainRgb *= mix(1.0, terrainWetDarken * (1.0 - 0.25 * _soaked), _wet);
    _terrainBlendResult.a += terrainWetGloss * _wet * (1.0 + _soaked);
    // Puddles mirror more sky the flatter you look across them.
    float _mirror = 0.3 + 0.6 * pow(1.0 - clamp(viewDirectionW.y, 0.0, 1.0), 3.0);
    _terrainRgb = mix(_terrainRgb, mix(_terrainRgb * 0.7, terrainPuddleSky, _mirror), _puddle);
    _terrainBlendResult.a = clamp(mix(_terrainBlendResult.a, 0.8, _puddle), 0.0, 1.0);
  }
  #endif
  #ifdef TERRAIN_WINTER
  if (_terrainWinter.y > 0.0) _terrainRgb = mix(_terrainRgb, _iceColor(_terrainRgb, vPositionW.xz), _terrainWinter.y);
  // A little noise breaks up the blended cells' edges.
  float _snowD = _terrainWinter.x + (_winterNoise(vPositionW.xz, 0.9) - 0.5) * 0.24;
  float _snow = smoothstep(${(SNOW_EDGE - 0.07).toFixed(3)}, ${(SNOW_EDGE + 0.07).toFixed(3)}, _snowD);
  vec3 _bareRgb = _terrainRgb;
  // World-space slope of the snow's surface, so patches have rounded banks and a
  // blanket rolls gently.
  vec2 _snowSlope = vec2(0.0);
  {
    float h = terrainSnowRelief * smoothstep(${(SNOW_EDGE - 0.07).toFixed(3)}, 1.0, _snowD);
    float hx = dFdx(h);
    float hy = dFdy(h);
    float det = _terrainDx.x * _terrainDy.y - _terrainDx.y * _terrainDy.x;
    if (abs(det) > 1e-9) {
      _snowSlope = vec2(hx * _terrainDy.y - hy * _terrainDx.y, hy * _terrainDx.x - hx * _terrainDy.x) / det;
      _snowSlope *= min(1.0, 0.8 / max(length(_snowSlope), 1e-4));
    }
  }
  _terrainRgb = mix(_terrainRgb, terrainSnowColor * mix(0.92, 1.04, _winterNoise(vPositionW.xz, 0.5)), _snow);
  _terrainBlendResult.a = mix(_terrainBlendResult.a, 0.04, _snow);
  // Snow fills in the fine grain below it.
  _terrainDetailNormalResult *= 1.0 - 0.8 * _snow;
  #endif
  vec2 _markSlope = vec2(0.0);
  #ifdef TERRAIN_HAS_MARKS
  {
    vec2 _mkSize = vec2(textureSize(terrainMarksSampler, 0));
    vec2 _mkWorld = 2.0 * terrainGroundHalf;
    vec2 _mkUv = vPositionW.xz / _mkWorld + 0.5;
    vec2 _mkPx = 0.75 / _mkSize;
    vec4 _mkL = texture2D(terrainMarksSampler, _mkUv - vec2(_mkPx.x, 0.0));
    vec4 _mkR = texture2D(terrainMarksSampler, _mkUv + vec2(_mkPx.x, 0.0));
    vec4 _mkD = texture2D(terrainMarksSampler, _mkUv - vec2(0.0, _mkPx.y));
    vec4 _mkU = texture2D(terrainMarksSampler, _mkUv + vec2(0.0, _mkPx.y));
    float _mkDry = (1.0 - _waterCover) * (1.0 - _puddle);
    // The field stops at the ground's edge; don't smear its border texels out
    // over the outskirts.
    _mkDry *= step(max(abs(_mkUv.x - 0.5), abs(_mkUv.y - 0.5)), 0.5);
    vec2 _mkRise = vec2(
      (_mkR.g - _mkL.g) * terrainMarkLip - (_mkR.r - _mkL.r),
      (_mkU.g - _mkD.g) * terrainMarkLip - (_mkU.r - _mkD.r)
    );
    float _mkRelief = terrainMarkRelief;
    #ifdef TERRAIN_WINTER
    _mkRelief = mix(terrainMarkRelief, terrainSnowMarkRelief, _snow);
    #endif
    _markSlope = -_mkRise * _mkRelief / (2.0 * _mkPx * _mkWorld) * _mkDry;
    vec4 _mk = (_mkL + _mkR + _mkD + _mkU) * 0.25 * _mkDry;
    #ifdef TERRAIN_WINTER
    // Tires press through toward the ground below.
    _terrainRgb = mix(_terrainRgb, _bareRgb, _mk.r * _snow * 0.4);
    #endif
    _terrainRgb *= 1.0 - _mk.b * terrainMarkDarken;
    _terrainBlendResult.a = clamp(_terrainBlendResult.a + _mk.a * terrainMarkGloss, 0.0, 1.0);
  }
  #endif
  #ifdef TERRAIN_WINTER
  // Packed snow in the tracks glints less than fresh.
  _terrainRgb += _snowSparkle(vPositionW.xz, viewDirectionW, max(length(_terrainDx), length(_terrainDy))) * _snow * 0.6;
  #endif
  if (terrainOutsideDark > 0.0) {
    float _pastWall = length(max(abs(vPositionW.xz) - terrainGroundHalf, vec2(0.0)));
    float _lit = 1.0 - terrainOutsideDark * 0.93 * smoothstep(0.0, terrainOutsideDarkFade, _pastWall);
    _terrainRgb *= _lit;
    _terrainBlendResult.a *= _lit;
  }
  baseColor = vec4(_terrainRgb, 1.0);
  // Tilt the surface normal by the tiled per-type relief. This block runs after
  // Babylon's bumpFragment, so normalW already carries the baked composite map
  // (ruts, decals, steep-slope overlays) and this adds the fine grain the bake
  // is too coarse to hold. Tangent frame is world X/Z, matching how the detail
  // is tiled, so the two just add.
  // Fade the grain out under water: the surface above carries the ripples, and
  // bed relief that doesn't move with them reads as a second, wrong skin.
  normalW = normalize(normalW + vec3(_terrainDetailNormalResult.x, 0.0, _terrainDetailNormalResult.y) * terrainDetailNormalStrength * (1.0 - _waterCover) + vec3(_markSlope.x, 0.0, _markSlope.y));
  #ifdef TERRAIN_WINTER
  normalW = normalize(normalW - vec3(_snowSlope.x, 0.0, _snowSlope.y));
  #endif
  #ifdef TERRAIN_PUDDLES
  // Standing water lies flat, broken only by raindrops.
  if (_puddle > 0.0) {
    #ifdef TERRAIN_RAIN
    vec2 _ripple = _rainRipples(vPositionW.xz) * 0.35;
    #else
    vec2 _ripple = vec2(0.0);
    #endif
    normalW = normalize(mix(normalW, vec3(_ripple.x, 1.0, _ripple.y), _puddle));
  }
  #endif
`;

// Per-pixel specular intensity is now injected via a regex replacement
// of the specularColor declaration line — see getCustomCode() below.

/**
 * MaterialPlugin that injects terrain blending into StandardMaterial.
 * StandardMaterial keeps CSM shadow receiving, lighting, and normal mapping.
 */
export class TerrainBlendPlugin extends MaterialPluginBase {
  constructor(material, terrainIdTex, terrainPropertyTex, terrainWaterOverlayTex, terrainWearOverlayTex, terrainDetailTex, terrainTypeCount, terrainCellCount, terrainWorldHalfWidth, terrainWorldHalfDepth, options = {}) {
    // Per-track dimensions (cell count, world half-extents) are baked into the
    // shader SOURCE via getCustomCode(). Babylon's effect cache is keyed by the
    // defines string, NOT by injected custom-code, so two ground materials with
    // identical defines can share one compiled shader — and a freshly-built
    // material for a different-aspect track would silently reuse the previous
    // track's baked-in dimensions (mesh correct, UV mapping stale). That surfaced
    // as an intermittent "terrain stretched when loading a different-aspect track"
    // bug. Registering these values as numeric plugin defines folds them into the
    // effect cache key (see prepareDefines), so a track with different dimensions
    // always compiles its own effect. The defines themselves are unused in GLSL.
    super(material, "TerrainBlend", 200, {
      TERRAIN_CELLCOUNT_KEY: 0,
      TERRAIN_HALFWIDTH_KEY: 0,
      TERRAIN_HALFDEPTH_KEY: 0,
      TERRAIN_GROUNDWIDTH_KEY: 0,
      TERRAIN_GROUNDDEPTH_KEY: 0,
      TERRAIN_OUTSIDETYPE_KEY: 0,
      TERRAIN_HAS_WAKE: false,
      TERRAIN_HAS_BORE: false,
      TERRAIN_HAS_MARKS: false,
      TERRAIN_WINTER: false,
      TERRAIN_RAIN: false,
      TERRAIN_PUDDLES: false,
    });
    this._hasWake = false;
    this._hasBore = false;
    // Opt-in: the marks are addressed by world XZ, so a bridge deck using this
    // plugin would show the marks on the ground beneath it.
    this._usesMarks = options?.tireMarks === true;
    this._hasMarks = false;
    this._terrainIdTex        = terrainIdTex;
    this._terrainPropertyTex  = terrainPropertyTex;
    this._terrainWaterOverlayTex = terrainWaterOverlayTex;
    this._terrainWearOverlayTex = terrainWearOverlayTex;
    this._terrainDetailTex = terrainDetailTex;
    // Lakebed shimmer stand-in, before the track's wake field exists or between
    // an editor water rebuild disposing one and creating the next — same
    // pattern as WaterSurfacePlugin's _emptyWake in water-shader.js. Reads
    // zero, so the wobble terms fall out with no branch and no define to
    // recompile against.
    const scene = material.getScene();
    this._scene = scene;
    this._emptyWake = RawTexture.CreateRTexture(
      new Uint8Array(1), 1, 1, scene, false, false,
      Texture.NEAREST_SAMPLINGMODE, Constants.TEXTURETYPE_UNSIGNED_BYTE
    );
    this._emptyWake.wrapU = Texture.CLAMP_ADDRESSMODE;
    this._emptyWake.wrapV = Texture.CLAMP_ADDRESSMODE;
    this._emptyWake.gammaSpace = false;
    // Same stand-in for the tunnel bore texture (scene.metadata.tunnelBore) on a
    // track without tunnels: one empty texel, so nothing is ever discarded.
    this._emptyBore = RawTexture.CreateRGBATexture(
      new Float32Array(4), 1, 1, scene, false, false,
      Texture.NEAREST_SAMPLINGMODE, Constants.TEXTURETYPE_FLOAT
    );
    this._emptyBore.wrapU = Texture.CLAMP_ADDRESSMODE;
    this._emptyBore.wrapV = Texture.CLAMP_ADDRESSMODE;
    // Passed via options rather than another positional argument — the list is
    // long enough. Falls back to the albedo array so an un-updated caller binds
    // *something* rather than leaving the sampler unbound (which reads black,
    // i.e. a normal of (-1,-1,-1)).
    this._terrainDetailNormalTex = options?.detailNormalTexture ?? terrainDetailTex;
    this._terrainTypeCount    = terrainTypeCount;
    this._terrainCellCount    = terrainCellCount;
    this._terrainWorldHalfWidth = terrainWorldHalfWidth;
    this._terrainWorldHalfDepth = terrainWorldHalfDepth;
    this._groundHalfWidth = options?.groundHalfWidth ?? terrainWorldHalfWidth;
    this._groundHalfDepth = options?.groundHalfDepth ?? terrainWorldHalfDepth;
    this._forcedTerrainTypeIndex = Number.isFinite(options?.forcedTerrainTypeIndex)
      ? Math.max(-1, Math.round(options.forcedTerrainTypeIndex))
      : -1;
    // Which type the terrain fades to beyond the ground mesh. Baked into the
    // shader source like the other per-track values rather than bound as a
    // uniform: this material does not use uniform buffers, and a plugin uniform
    // declared through getUniforms() never reaches the GLSL on that path.
    this._outsideTerrainTypeIndex = Number.isFinite(options?.outsideTerrainTypeIndex)
      ? Math.max(0, Math.round(options.outsideTerrainTypeIndex))
      : 0;
    this._enable(true);
  }

  /** Retarget the outside fade. Recompiles the effect (the index is baked in). */
  setOutsideTerrainTypeIndex(index) {
    if (!Number.isFinite(index) || index < 0) return;
    const next = Math.round(index);
    if (next === this._outsideTerrainTypeIndex) return;
    this._outsideTerrainTypeIndex = next;
    this.markAllDefinesAsDirty();
  }

  // Fold the per-track dimensions into the material defines so the effect cache
  // key differs whenever they do — preventing a stale-shader reuse across tracks
  // of different size/aspect. Values are unused by the GLSL; only their presence
  // in the defines string (the effect key) matters.
  prepareDefines(defines) {
    defines.TERRAIN_CELLCOUNT_KEY = this._terrainCellCount ?? 0;
    defines.TERRAIN_HALFWIDTH_KEY = this._terrainWorldHalfWidth ?? 0;
    defines.TERRAIN_HALFDEPTH_KEY = this._terrainWorldHalfDepth ?? 0;
    defines.TERRAIN_GROUNDWIDTH_KEY = this._groundHalfWidth ?? 0;
    defines.TERRAIN_GROUNDDEPTH_KEY = this._groundHalfDepth ?? 0;
    defines.TERRAIN_OUTSIDETYPE_KEY = this._outsideTerrainTypeIndex ?? 0;
    // The wake and bore fields exist only on tracks with water / tunnels. Their
    // samplers and fetches compile in only then, freeing two texture units (of
    // 16) and two-to-four fetches per pixel everywhere else. Presence is
    // re-checked each bind; see bindForSubMesh.
    const md = this._scene?.metadata;
    this._hasWake = !!md?.wakeField;
    this._hasBore = !!md?.tunnelBore;
    defines.TERRAIN_HAS_WAKE = this._hasWake;
    defines.TERRAIN_HAS_BORE = this._hasBore;
    this._hasMarks = this._usesMarks && !!md?.tireMarkField;
    defines.TERRAIN_HAS_MARKS = this._hasMarks;
    defines.TERRAIN_WINTER = md?.weather === 'winter';
    defines.TERRAIN_RAIN = md?.weather === 'rain';
    defines.TERRAIN_PUDDLES = defines.TERRAIN_RAIN || !!md?.hasPuddles;
  }

  getSamplers(samplers) {
    samplers.push("terrainIdSampler", "terrainPropertySampler", "terrainWaterOverlaySampler", "terrainWearOverlaySampler", "terrainDetailSampler", "terrainDetailNormalSampler", "terrainWakeSampler", "terrainBoreSampler", "terrainMarksSampler");
  }

  // terrainWakeBounds is a genuine uniform, not baked source — see the note on
  // this._emptyWake above. Declared through both routes because exactly one of
  // them is actually in the compiled source on any given path (see
  // WaterSurfacePlugin.getUniforms in water-shader.js, which traced this down
  // for the same StandardMaterial UBO machinery this plugin also rides on).
  getUniforms() {
    return {
      ubo: [
        { name: "terrainWakeBounds", size: 4, type: "vec4" },
        { name: "terrainBoreBounds", size: 4, type: "vec4" },
        { name: "terrainTime", size: 1, type: "float" }, // seconds, for the rain ripples
        { name: "terrainOutsideDark", size: 1, type: "float" }, // 1 = the land past the wall fades to black
      ],
      fragment: "uniform vec4 terrainWakeBounds;\nuniform vec4 terrainBoreBounds;\nuniform float terrainTime;\nuniform float terrainOutsideDark;",
    };
  }

  bindForSubMesh(uniformBuffer, scene) {
    // Looked up per frame, not held: the material is cached for the life of
    // the scene, while an editor water edit disposes the field and builds a
    // new one with different bounds — a stored reference would go dangling.
    const wake = scene.metadata?.wakeField;
    const bore = scene.metadata?.tunnelBore;

    // Wrapped to keep float precision; the ripples run whole cycles per wrap.
    uniformBuffer.updateFloat("terrainTime", (performance.now() * 0.001) % 600);

    uniformBuffer.updateFloat("terrainOutsideDark", scene.metadata?.outsideDark ? 1 : 0);

    const marks = this._usesMarks ? scene.metadata?.tireMarkField : null;

    // A water/tunnel edit published or removed a field after the effect was
    // compiled: recompile with the matching defines (takes effect next frame).
    if (!!wake !== this._hasWake || !!bore !== this._hasBore || !!marks !== this._hasMarks) this.markAllDefinesAsDirty();

    if (scene.texturesEnabled) {
      uniformBuffer.setTexture("terrainIdSampler", this._terrainIdTex);
      uniformBuffer.setTexture("terrainPropertySampler", this._terrainPropertyTex);
      uniformBuffer.setTexture("terrainWaterOverlaySampler", this._terrainWaterOverlayTex);
      uniformBuffer.setTexture("terrainWearOverlaySampler", this._terrainWearOverlayTex);
      uniformBuffer.setTexture("terrainDetailSampler", this._terrainDetailTex);
      uniformBuffer.setTexture("terrainDetailNormalSampler", this._terrainDetailNormalTex);
      uniformBuffer.setTexture("terrainWakeSampler", wake?.texture ?? this._emptyWake);
      uniformBuffer.setTexture("terrainBoreSampler", bore?.texture ?? this._emptyBore);
      if (marks) uniformBuffer.setTexture("terrainMarksSampler", marks.texture);
    }

    if (bore) {
      const { minX, minZ, sizeX, sizeZ } = bore.bounds;
      uniformBuffer.updateFloat4("terrainBoreBounds", minX, minZ, 1 / sizeX, 1 / sizeZ);
    } else {
      uniformBuffer.updateFloat4("terrainBoreBounds", 0, 0, 0, 0);
    }

    if (wake) {
      const { minX, minZ, sizeX, sizeZ } = wake.bounds;
      uniformBuffer.updateFloat4("terrainWakeBounds", minX, minZ, 1 / sizeX, 1 / sizeZ);
    } else {
      uniformBuffer.updateFloat4("terrainWakeBounds", 0, 0, 0, 0);
    }
  }

  dispose() {
    // The 1×1 placeholder is this plugin's own; the wake field itself is
    // scene-owned (WakeFieldManager) and not this plugin's to dispose.
    this._emptyWake?.dispose();
    this._emptyWake = null;
    this._emptyBore?.dispose();
    this._emptyBore = null;
  }

  getCustomCode(shaderType) {
    if (shaderType !== "fragment") return null;

    const terrainTypeCount = Number(this._terrainTypeCount || 1).toFixed(1);
    const terrainCellCount = Number(this._terrainCellCount || 1).toFixed(1);
    const terrainWorldHalfWidth = Number(this._terrainWorldHalfWidth || 80).toFixed(4);
    const terrainWorldHalfDepth = Number(this._terrainWorldHalfDepth || 80).toFixed(4);
    const terrainForcedTypeIndex = Number(this._forcedTerrainTypeIndex ?? -1).toFixed(1);
    const defs = _TERRAIN_BLEND_GLSL_DEFS
      .replace("__TERRAIN_TYPE_COUNT__", terrainTypeCount)
      .replace("__TERRAIN_CELL_COUNT__", terrainCellCount)
      .replace("__TERRAIN_WORLD_HALF_WIDTH__", terrainWorldHalfWidth)
      .replace("__TERRAIN_WORLD_HALF_DEPTH__", terrainWorldHalfDepth)
      .replace("__TERRAIN_GROUND_HALF__", `vec2(${Number(this._groundHalfWidth || 80).toFixed(4)}, ${Number(this._groundHalfDepth || 80).toFixed(4)})`)
      .replace("__TERRAIN_FORCED_TYPE_INDEX__", terrainForcedTypeIndex)
      .replace("__TERRAIN_OUTSIDE_TYPE_INDEX__", Number(this._outsideTerrainTypeIndex ?? 0).toFixed(1))
      .replace("__TERRAIN_DETAIL_PARAMS__", _buildDetailParamsGlsl())
      .replace("__TERRAIN_EDGE_PARAMS__", _buildEdgeParamsGlsl())
      .replace("__TERRAIN_SNOW_COVER__", _buildSnowCoverGlsl())
      .replace("__TERRAIN_DETAIL_VARIANTS__", _buildDetailVariantGlsl());

    return {
      "CUSTOM_FRAGMENT_DEFINITIONS": defs,
      "CUSTOM_FRAGMENT_UPDATE_DIFFUSE": _TERRAIN_BLEND_UPDATE_DIFFUSE,
      // Replace the specularColor declaration line so per-pixel terrain
      // specular intensity overrides the material uniform.
      // The default shader line is: float glossiness=vSpecularColor.a;vec3 specularColor=vSpecularColor.rgb;
      "!float glossiness=vSpecularColor\\.a;vec3 specularColor=vSpecularColor\\.rgb;":
        "float glossiness=vSpecularColor.a;vec3 specularColor=vec3(_terrainBlendResult.a);",
    };
  }
}

/**
 * Create a StandardMaterial with TerrainBlendPlugin for the ground mesh.
 * Receives CSM shadows and hemisphere+directional lighting automatically.
 * Normal mapping uses StandardMaterial.bumpTexture (set by caller).
 *
 * @param {Scene}      scene
 * @param {RawTexture} terrainIdTex         cellsPerSide×cellsPerSide, R = type index
 * @param {RawTexture} terrainPropertyTex   numTypes×1, RGBA = (r,g,b,specular)
 * @param {RawTexture} terrainWaterOverlayTex world-space RGBA water tint/opacity overlay
 * @param {RawTexture} terrainWearOverlayTex  world-space RGBA wear mask overlay
 * @param {number}     terrainTypeCount     number of terrain types
 * @param {number}     terrainCellCount     grid cells per side
 * @param {number}     terrainWorldHalfWidth half of terrain world width (metres)
 * @param {number}     terrainWorldHalfDepth half of terrain world depth (metres)
 * @param {object}     [options]             { outsideTerrainTypeIndex } — the type the
 *                                           terrain fades to beyond the grid
 *                                           (see setTerrainOutsideType);
 *                                           { groundHalfWidth, groundHalfDepth } — the
 *                                           ground mesh, when the grid is wider than it;
 *                                           { detailNormalTexture } — per-type relief
 *                                           array (see createTerrainDetailNormalArray)
 * @returns {StandardMaterial}
 */
export function createTerrainMaterial(scene, terrainIdTex, terrainPropertyTex, terrainWaterOverlayTex, terrainWearOverlayTex, terrainDetailTex, terrainTypeCount, terrainCellCount, terrainWorldHalfWidth, terrainWorldHalfDepth = terrainWorldHalfWidth, options = {}) {
  const mat = new StandardMaterial("groundMat", scene);
  mat.specularColor = new Color3(1, 1, 1);
  mat.specularPower = 48;

  const webglVersion = scene?.getEngine?.()?.webGLVersion ?? 2;
  const supportsTerrainBlendPlugin = webglVersion >= 2;

  if (supportsTerrainBlendPlugin) {
    new TerrainBlendPlugin(
      mat,
      terrainIdTex,
      terrainPropertyTex,
      terrainWaterOverlayTex,
      terrainWearOverlayTex,
      terrainDetailTex,
      terrainTypeCount,
      terrainCellCount,
      terrainWorldHalfWidth,
      terrainWorldHalfDepth,
      {
        outsideTerrainTypeIndex: options?.outsideTerrainTypeIndex,
        detailNormalTexture: options?.detailNormalTexture,
        groundHalfWidth: options?.groundHalfWidth,
        groundHalfDepth: options?.groundHalfDepth,
        tireMarks: true,
      }
    );
  } else {
    // WebGL1 fallback: use a stable flat color material
    const fallback = TERRAIN_TYPES.PACKED_DIRT?.color;
    mat.diffuseColor = fallback?.clone ? fallback.clone() : new Color3(0.47, 0.36, 0.25);
    mat.specularColor = new Color3(0.08, 0.08, 0.08);
    mat.specularPower = 24;
    console.warn("[GroundShader] TerrainBlendPlugin disabled: WebGL2 unavailable (fallback material active).");
  }

  return mat;
}

/**
 * Point a terrain material's outside-fade at a terrain type by name — what the
 * surface becomes past the ground mesh, once the grid's clamped edge cells have
 * faded out. Call when the track's border terrain changes; it binds as a uniform,
 * so there is no shader recompile.
 * @param {StandardMaterial} material
 * @param {string} terrainTypeName
 */
export function setTerrainOutsideType(material, terrainTypeName) {
  const plugin = material?.pluginManager?.getPlugin?.("TerrainBlend");
  plugin?.setOutsideTerrainTypeIndex?.(getTerrainTypeIndexByName(terrainTypeName));
}
