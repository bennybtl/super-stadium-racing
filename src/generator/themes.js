/**
 * The kinds of place a generated track can be. `surface` is the terrain the track itself
 * is laid with, where that differs from the ground around it. `plants` are paint-layer
 * settings plus `from` (m behind the wall they start) and `spread` (0..1 of the ground).
 */
const DESERT_PLANTS = {
  cactus: { preset: "prickly_pear", color: "green", density: 0.15, scale: [0.7, 1.4], from: 3, spread: 0.45 },
  rock: { preset: "boulder", color: "brown", density: 0.12, scale: [0.6, 1.6], from: 2.5, spread: 0.4 },
};
const DIRT_WALLS = [["red", "white"], ["red", "white"], ["red", "white"], ["red", "yellow"], ["white"]];

export const THEMES = {
  desert: {
    label: "Desert", menu: "dirt", ground: "packed_dirt", border: "loose_dirt", density: 0.92, ponds: 0.15,
    walls: DIRT_WALLS, plants: DESERT_PLANTS,
    names: [["Rattler", "Coyote", "Cactus", "Dusty", "Sidewinder", "Scorpion", "Buzzard", "Tumbleweed"], ["Gulch", "Flats", "Canyon", "Run", "Mesa", "Wash", "Rumble", "Pass"]],
  },
  baja: {
    label: "Baja", menu: "dirt", ground: "loose_dirt", border: "loose_dirt", surface: "packed_dirt", density: 0.9, ponds: 0.3,
    walls: DIRT_WALLS, plants: DESERT_PLANTS,
    names: [["El Diablo", "Bandito", "Vaquero", "Baja", "Fuego", "Loco", "Durango", "Matador"], ["Dash", "Loop", "Scramble", "Rush", "Express", "Crossing", "Madness", "Trail"]],
  },
  woods: {
    label: "Woods", menu: "woods", ground: "grass", border: "grass", surface: "loamy_dirt", altSurface: "packed_dirt", density: 0.8, ponds: 0.45,
    walls: [["red", "white"], ["white"], ["brown"], ["blue", "white"]],
    plants: {
      tree: { preset: "oak_medium", color: "green", density: 0.35, scale: [0.7, 1.1], from: 5.5, spread: 0.5 },
      bush: { preset: "bush_1", color: "green", density: 0.2, scale: [0.7, 1.2], from: 3, spread: 0.45 },
      grass: { density: 0.3, scale: [0.8, 1.2], from: 1, spread: 1 },
    },
    names: [["Timber", "Muddy", "Hickory", "Black Bear", "Moose", "Cedar", "Bobcat", "Hollow"], ["Creek", "Ridge", "Run", "Hollow", "Bend", "Bottoms", "Scramble", "Fork"]],
  },
  quarry: {
    label: "Quarry", menu: "quarry", ground: "rocky", border: "loose_dirt", surface: "loose_dirt", density: 0.92, ponds: 0.4,
    walls: [["black", "yellow"], ["yellow"], ["red", "white"], ["gray"]],
    plants: { rock: { preset: "outcrop", color: "gray", density: 0.2, scale: [0.8, 2], from: 3, spread: 0.6 } },
    names: [["Gravel", "Granite", "Dynamite", "Boulder", "Slate", "Stone", "Blast", "Rubble"], ["Pit", "Quarry", "Drop", "Shelf", "Grinder", "Ledge", "Rumble", "Run"]],
  },
  road: {
    label: "Paved", menu: "road", ground: "grass", border: "grass", surface: "asphalt", density: 0.2, ponds: 0.4, paved: true,
    walls: [["red", "white"], ["yellow", "black"], ["white"]], curbs: ["white"],
    plants: {
      tree: { preset: "pine_medium", color: "green", density: 0.3, scale: [0.7, 1.1], from: 5.5, spread: 0.5 },
      bush: { preset: "bush_1", color: "green", density: 0.2, scale: [0.7, 1.2], from: 3, spread: 0.4 },
      grass: { density: 0.3, scale: [0.8, 1.2], from: 1, spread: 1 },
    },
    names: [["Slingshot", "Redline", "Apex", "Highway", "Thunder", "Turbo", "Lucky", "Velocity"], ["Speedway", "Circuit", "Bend", "Loop", "Ring", "Raceway", "Seven", "Parkway"]],
  },
};
