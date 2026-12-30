import { Color3 } from "@babylonjs/core";
import { TERRAIN_COLORS } from "../constants";

// Terrain types with their properties.
// `snowCover` is winter mode's snow: 1 is a full blanket, anything less is
// patches (closing up away from the racing line), missing is none.
// Where a type meets another (ground-shader.js): `edgeCrumbs` breaks its edge into
// bits, `edgeDust` spreads a film of it over its neighbour, and `edgeShade` darkens
// the neighbour beside it, for types that stand up like grass. All 0–1.
export const TERRAIN_TYPES = {
  ASPHALT: {
    name: "asphalt",
    snowCover: 0.45,
    edgeCrumbs: 0.1,
    gripMultiplier: 3.8,    // Best grip
    color: TERRAIN_COLORS.asphalt,
    smokeColor: new Color3(0.9, 0.9, 0.9), // Light gray smoke
    dustIntensity: 0,        // Paved — no cruising dust
    diffuseTexture: 'textures/asphalt_2.texture.png',
    diffuseTextureWorldUnitsPerTile: 10,
    diffuseTextureOpacity: 0.5,
    dragMultiplier: 0.3,
    roughness: 0,            // Perfectly smooth
    normalMap: 'normals/616-normal.jpg',
    normalMapIntensity: 0.6, // Subtle road surface texture
    specular: 0.18,          // Slightly shiny pavement
  },
  PACKED_DIRT: {
    name: "packed_dirt",
    snowCover: 0.55,
    edgeCrumbs: 0.3,
    edgeDust: 0.8,
    gripMultiplier: 2.0,    // Baseline
    color: TERRAIN_COLORS.packed_dirt,
    dustIntensity: 0.25,     // Compacted — light haze
    diffuseTexture: 'textures/packed_dirt.texture.png',
    diffuseTextureWorldUnitsPerTile: 20,
    diffuseTextureOpacity: 0.5,
    dragMultiplier: 0.5,
    roughness: 0.1,          // Very slight — compacted surface
    normalMap: 'normals/cloud_h-normal.png',
    normalMapIntensity: 0.8, // Moderate dirt texture
    specular: 0.06,          // Matte dry dirt
  },
  LOAMY_DIRT: {
    name: "loamy_dirt",
    snowCover: 0.55,
    edgeCrumbs: 0.25,
    edgeDust: 0.8,
    gripMultiplier: 0.75,    // Slides much more
    color: TERRAIN_COLORS.loamy_dirt,
    dustIntensity: 0.35,      // Loose soil — kicks up readily
    roosterTail: 1.0,        // Tires throw a rooster tail under throttle
    diffuseTexture: 'textures/loamy-soil.texture.png',
    diffuseTextureWorldUnitsPerTile: 20,
    diffuseTextureOpacity: 0.5,
    dragMultiplier: 1.1,
    roughness: 0.25,         // Noticeable ruts and loose clumps
    normalMap: 'normals/6481-normal.jpg',
    normalMapIntensity: 1.0, // Full intensity — rough loose surface
    specular: 0.03,          // Matte dry dirt
  },
  LOOSE_DIRT: {
    name: "loose_dirt",
    snowCover: 0.55,
    edgeCrumbs: 0.2,
    edgeDust: 0.6,
    gripMultiplier: 1.5,    // Slides more
    color: TERRAIN_COLORS.loose_dirt,
    dustIntensity: 0.35,      // Loose — kicks up readily
    roosterTail: 0.9,        // Tires throw a rooster tail under throttle
    diffuseTexture: 'textures/dirt.texture.png',
    diffuseTextureWorldUnitsPerTile: 15,
    diffuseTextureOpacity: 0.5,
    dragMultiplier: 0.7,
    roughness: 0.15,         // Noticeable ruts and loos6e clumps
    normalMap: 'normals/6481-normal.jpg',
    normalMapIntensity: 1.0, // Full intensity — rough loose surface
    specular: 0,          // Matte dry dirt
  },
  MUD: {
    name: "mud",
    gripMultiplier: 0.15,    // Very slippery
    color: TERRAIN_COLORS.mud,
    dustIntensity: 0,        // Wet — uses the mud-splash spray instead
    diffuseTexture: 'textures/mud.texture.png',
    diffuseTextureWorldUnitsPerTile: 20,
    diffuseTextureOpacity: 0.7,
    dragMultiplier: 2.9,    // Slows you down
    roughness: 0.15,         // Sloppy but soft — low-impact bumps
    normalMap: 'normals/mud.normal.png',
    normalMapIntensity: 0.5, // Deep muddy surface detail
    specular: 0.2,          // Glistening wet mud
  },
  WATER: {
    name: "water",
    gripMultiplier: 0.3,     // Low grip
    color: TERRAIN_COLORS.water,
    smokeColor: new Color3(0.8, 0.9, 1.0), // Light blue smoke
    dustIntensity: 0,        // Uses the water-splash spray instead
    roosterTail: 0.5,        // Tires throw a rooster tail under throttle
    dragMultiplier: 6.0,     // Very high drag
    roughness: 0,            // Smooth surface — drag is the hazard
    // diffuseTexture: 'textures/water.texture.jpg',
    diffuseTextureWorldUnitsPerTile: 12,
    diffuseTextureOpacity: 0.3,
    diffuseDepthThreshold: 0.35,
    diffuseDepthSoftness: 0.28,
    diffuseDepthGain: 1.2,
    diffuseDepthMinBlend: 0.1,
    diffuseDepthColor: new Color3(0.05, 0.36, 0.72),
    normalMap: 'normals/water.normal.jpg',
    normalMapIntensity: 0.5, // Gentle ripple detail
    specular: 0,             // Matte bed: the water surface mesh carries the glints
  },
  ROCKY: {
    name: "rocky",
    snowCover: 0.55,
    edgeCrumbs: 0.1,
    gripMultiplier: 1.0,     // Unpredictable rocky surface
    color: TERRAIN_COLORS.rocky, // Dark reddish-brown rock
    dustIntensity: 0.2,      // Grit and rock powder
    diffuseTexture: 'textures/rocky.texture.png',
    diffuseTextureWorldUnitsPerTile: 20,
    diffuseTextureOpacity: 0.7,
    dragMultiplier: 0.8,     // Slowing — holes catch and drag the truck
    roughness: 0.75,         // Very rough — hard impacts and significant jostling
    normalMap: 'normals/rocky.normal.jpg',
    normalMapIntensity: 1.5, // Strong rocky surface detail
    specular: 0.14,          // Matte rock
  },
  GRASS: {
    name: "grass",
    snowCover: 1,
    edgeCrumbs: 0.05,
    edgeShade: 0.45,
    gripMultiplier: 0.15,     // Slippery, especially when wet
    color: TERRAIN_COLORS.grass, // Green grass
    dustIntensity: 0.12,     // Light clippings/haze
    // An array mixes the images across the ground in soft patches to break up
    // the tiling, weighted toward the front: the first is most common.
    diffuseTexture: [
      'textures/grass_1.texture.jpg',
      'textures/grass_4.texture.jpg',
      'textures/grass_5.texture.jpg',
      'textures/grass_2.texture.jpg',
      'textures/grass_3.texture.jpg',
    ],
    diffuseTextureWorldUnitsPerTile: 20,
    diffuseTextureOpacity: 0.7,
    dragMultiplier: 1.2,     // Slightly slows down
    roughness: 0.3,          // Slightly rough — soft impacts
    // normalMap: 'normals/grass.normal.jpg',
    // normalMapIntensity: 1.5, // Strong grass surface detail
    specular: 0.04,          // Matte grass
  },
  WEEDYGRASS: {
    name: "weedy_grass",
    snowCover: 1,
    edgeCrumbs: 0.05,
    edgeShade: 0.45,
    gripMultiplier: 1.00,     // Not as slick as grass.
    color: TERRAIN_COLORS.loose_dirt,
    roosterTail: 0.5,        // Tires throw a rooster tail under throttle
    diffuseTexture: 'textures/weeds.texture.jpg',
    diffuseTextureWorldUnitsPerTile: 20,
    diffuseTextureOpacity: 0.9,
    dustIntensity: 0.35,      // Loose — kicks up readily
    dragMultiplier: 1.1,     // Slightly slows down
    roughness: 0.3,          // Slightly rough — soft impacts
    specular: 0.04,          // Matte grass
  },
  // Frozen water. Winter only (see Track.setWeather), never painted. Last,
  // so the other types keep their texture indices.
  ICE: {
    name: "ice",
    snowCover: 0.3,          // Drifts blown across it
    gripMultiplier: 0.3,     // Slick
    color: TERRAIN_COLORS.ice,
    smokeColor: new Color3(0.9, 0.95, 1.0), // Ice shavings
    dustIntensity: 0.05,
    dragMultiplier: 0.3,     // Nothing slows you down
    roughness: 0,
    specular: 0.5,           // Glossy
  },

};

// How rain changes a terrain. Puddles, rained or painted, are slicker still, and
// drag at the wheels.
const WET_GRIP = 0.82;
const PUDDLE_GRIP = 0.55;
const PUDDLE_DRAG = 0.8;

const _wetTerrains = new Map([[false, new WeakMap()], [true, new WeakMap()]]);

/**
 * The rained-on version of a terrain type, or of a puddle lying on it. Same name
 * as the original, so lookups by name still work. Water is wet already.
 */
export function wetTerrain(type, puddle = false) {
  if (type.name === "water") return type;
  const cache = _wetTerrains.get(puddle);
  let wet = cache.get(type);
  if (!wet) {
    wet = {
      ...type,
      gripMultiplier: type.gripMultiplier * (puddle ? PUDDLE_GRIP : WET_GRIP),
      // For the AI's corner speeds. Puddles count as plain wet ground: they are
      // too short to brake for.
      dryGrip: type.gripMultiplier,
      weatherGrip: WET_GRIP,
      dragMultiplier: type.dragMultiplier + (puddle ? PUDDLE_DRAG : 0),
      dustIntensity: 0,
      roosterTail: puddle ? 0 : type.roosterTail,
      smokeColor: type.smokeColor ?? type.color.scale(0.6),
      puddle,
    };
    cache.set(type, wet);
  }
  return wet;
}

// Lying snow. The cap is because what is buried stops mattering: asphalt under
// snow is no grippier than dirt under snow. The floor keeps grass, slick already,
// climbable.
const SNOW_GRIP = 0.6;
const SNOW_MAX_GRIP = 1.0;
const SNOW_MIN_GRIP = 0.12;
const SNOW_DRAG = 0.1;           // packed flat
/** Drag added per metre of loose snow the wheels plough through (SnowField.powderAt). */
export const POWDER_DRAG = 7;
const SNOW_SPRAY_COLOR = new Color3(0.92, 0.95, 1.0);

const _snowTerrains = new WeakMap();

/** A terrain type under snow. Same name as the original. Snow on ice is only a dusting. */
export function snowTerrain(type) {
  if (type === TERRAIN_TYPES.ICE) return type;
  let snowy = _snowTerrains.get(type);
  if (!snowy) {
    const gripMultiplier = Math.max(SNOW_MIN_GRIP, Math.min(type.gripMultiplier * SNOW_GRIP, SNOW_MAX_GRIP));
    snowy = {
      ...type,
      gripMultiplier,
      dryGrip: type.gripMultiplier,
      weatherGrip: gripMultiplier / type.gripMultiplier,
      dragMultiplier: type.dragMultiplier + SNOW_DRAG,
      dustIntensity: 0.6, // powder haze and landing poofs
      roosterTail: 0,     // the snow spray replaces it
      smokeColor: SNOW_SPRAY_COLOR,
      snow: true,
    };
    _snowTerrains.set(type, snowy);
  }
  return snowy;
}

export class TerrainManager {
  constructor(gridSize = 80, cellSize = 2, worldWidth = gridSize, worldDepth = gridSize) {
    this.gridSize = gridSize;
    this.cellSize = cellSize;
    this.cellsPerSide = Math.floor(gridSize / cellSize);
    this.worldWidth = worldWidth;
    this.worldDepth = worldDepth;
    
    // Create a grid of terrain cells
    this.grid = [];
    for (let i = 0; i < this.cellsPerSide * this.cellsPerSide; i++) {
      // Default everything to packed dirt
      this.grid[i] = TERRAIN_TYPES.PACKED_DIRT;
    }
  }

  // Set terrain type for a specific cell by grid coordinates
  setTerrainCell(col, row, terrainType) {
    if (col >= 0 && col < this.cellsPerSide && row >= 0 && row < this.cellsPerSide) {
      const index = row * this.cellsPerSide + col;
      this.grid[index] = terrainType;
    }
  }

  // Get terrain type at a world position
  getTerrainAt(position) {
    // Convert world position to nearest cell center in worldWidth/worldDepth space.
    const halfWorldW = this.worldWidth / 2;
    const halfWorldD = this.worldDepth / 2;
    const x = Math.round(((position.x + halfWorldW) / this.worldWidth) * this.cellsPerSide - 0.5);
    const z = Math.round(((position.z + halfWorldD) / this.worldDepth) * this.cellsPerSide - 0.5);
    
    // Bounds check
    if (x < 0 || x >= this.cellsPerSide || z < 0 || z >= this.cellsPerSide) {
      return TERRAIN_TYPES.PACKED_DIRT;
    }
    
    const index = z * this.cellsPerSide + x;
    return this.grid[index] || TERRAIN_TYPES.PACKED_DIRT;
  }

}
