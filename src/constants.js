import { Color3 } from "@babylonjs/core";

// Water depth (metres, measured against the drawn water surface) at which the
// wheels start throwing spray, and at which the truck is wading deeply enough
// for the heavy splash. Shared so the effect and its sound agree on "deep".
export const SPLASH_MIN_DEPTH = 0.05;
export const DEEP_SPLASH_DEPTH = 0.35;

export const TRUCK_HEIGHT = 0.8; // full box height (0.8)
export const TRUCK_HALF_HEIGHT = TRUCK_HEIGHT / 2; // half of box height (0.8)
export const TRUCK_WIDTH = 3.0; // full box width (1.5)
export const TRUCK_DEPTH = 4.0; // full box depth (3.0)
export const TRUCK_RADIUS = Math.sqrt((TRUCK_WIDTH/2)**2 + (TRUCK_DEPTH/2)**2); // half-diagonal of 1.5×3.0 box, for collision purposes

// How far to lift the *bottom* of the static/truck-truck collision box off the
// truck's ride datum, keeping the box top fixed. The truck's flat box bottom
// otherwise sits at ride height and catches on any lip taller than a few cm —
// drive-box seams, curbs, low props — where the rounded tyres should just roll
// up. The ride height (where the truck visually sits, TerrainPhysics) and the
// visual model are unaffected; only the collision proxy moves.
// 0 = legacy behaviour (box bottom at ride height). At 0.3 the climbable step
// works out to ~0.38 m (wheel-radius scale) once the resolver's Minkowski
// inflation is accounted for.
export const TRUCK_COLLISION_STEP_LIFT = 0.3;

// Groundedness is a 0..1 wheel-contact factor. Systems engage at increasing
// contact along this ladder — kept here so the thresholds read consistently
// across Controls, DriftPhysics, and TerrainPhysics instead of scattered literals.
export const GROUNDEDNESS = {
  STEER:       0.1,  // minimal contact: steering + acceleration authority
  TERRAIN:     0.3,  // solid contact: terrain orientation + roughness bumps
};

export const basicColors = {
  black: { diffuse: new Color3(0.04, 0.04, 0.04), emissive: new Color3(0.0, 0.0, 0.0) },  // X
  gray: { diffuse: new Color3(0.38, 0.38, 0.38), emissive: new Color3(0.1, 0.1, 0.1) },  // X
  white: { diffuse: new Color3(0.80, 0.80, 0.80), emissive: new Color3(0.04, 0.04, 0.04) }, // X
  brown: { diffuse: new Color3(0.28, 0.22, 0.16), emissive: new Color3(0.08, 0.08, 0.08) },
  red: { diffuse: new Color3(0.62, 0.03, 0.03), emissive: new Color3(0.55, 0.10, 0.10) },  // X
  orange: { diffuse: new Color3(0.78, 0.26, 0.02), emissive: new Color3(1.0, 1, 1) },
  yellow: { diffuse: new Color3(0.82, 0.62, 0.08), emissive: new Color3(0.6, 0.4, 0.0) },  // X
  green: { diffuse: new Color3(0.13, 0.60, 0.18), emissive: new Color3(0.0, 0.5, 0.0) },  // X
  teal: { diffuse: new Color3(0.10, 0.66, 0.60), emissive: new Color3(0.05, 0.40, 0.35) }, // X
  blue: { diffuse: new Color3(0.02, 0.30, 0.70), emissive: new Color3(0.05, 0.15, 0.3) },  // X
  purple: { diffuse: new Color3(0.45, 0.05, 0.75), emissive: new Color3(0.15, 0.08, 0.18) }, // X
  magenta: { diffuse: new Color3(0.78, 0.20, 0.52), emissive: new Color3(0.4, 0.2, 0.4) }, // X
};

// A handful of foliage-appropriate greens for procedural plants (tree, bush,
// cactus) — narrower than basicColors' full hue wheel, since "purple foliage"
// isn't a look those decorations want to offer.
export const foliageColors = {
  green:  { diffuse: new Color3(0.16, 0.42, 0.18), emissive: new Color3(0.0, 0.0, 0.0) },
  forest: { diffuse: new Color3(0.07, 0.28, 0.11), emissive: new Color3(0.0, 0.0, 0.0) },
  olive:  { diffuse: new Color3(0.36, 0.38, 0.12), emissive: new Color3(0.0, 0.0, 0.0) },
  sage:   { diffuse: new Color3(0.42, 0.50, 0.40), emissive: new Color3(0.0, 0.0, 0.0) },
  lime:   { diffuse: new Color3(0.45, 0.62, 0.16), emissive: new Color3(0.0, 0.0, 0.0) },
  // Autumn — only offered on the tree (see TREE_FOLIAGE_COLOR_OPTIONS), not
  // bush/cactus, which don't have a "fall" look.
  fall:   { diffuse: new Color3(0.60, 0.30, 0.08), emissive: new Color3(0.0, 0.0, 0.0) },
};

// Editor dropdown options for a foliageColors-restricted color control.
export const FOLIAGE_COLOR_OPTIONS = [
  { value: 'green',  label: 'Green' },
  { value: 'forest', label: 'Forest' },
  { value: 'olive',  label: 'Olive' },
  { value: 'sage',   label: 'Sage' },
  { value: 'lime',   label: 'Lime' },
];

// Tree-only: the base foliage set plus autumn.
export const TREE_FOLIAGE_COLOR_OPTIONS = [
  ...FOLIAGE_COLOR_OPTIONS,
  { value: 'fall', label: 'Fall' },
];

// Stone-appropriate browns/tans/grays for the procedural rock — narrower than
// basicColors' full hue wheel, since "purple rock" isn't a look it wants to offer.
export const rockColors = {
  gray:      { diffuse: new Color3(0.32, 0.32, 0.32), emissive: new Color3(0.0, 0.0, 0.0) },
  slate:     { diffuse: new Color3(0.22, 0.24, 0.27), emissive: new Color3(0.0, 0.0, 0.0) },
  tan:       { diffuse: new Color3(0.55, 0.46, 0.32), emissive: new Color3(0.0, 0.0, 0.0) },
  brown:     { diffuse: new Color3(0.30, 0.22, 0.14), emissive: new Color3(0.0, 0.0, 0.0) },
  sandstone: { diffuse: new Color3(0.62, 0.54, 0.40), emissive: new Color3(0.0, 0.0, 0.0) },
};

// Editor dropdown options for a rockColors-restricted color control.
export const ROCK_COLOR_OPTIONS = [
  { value: 'gray',      label: 'Gray' },
  { value: 'slate',     label: 'Slate' },
  { value: 'tan',       label: 'Tan' },
  { value: 'brown',     label: 'Brown' },
  { value: 'sandstone', label: 'Sandstone' },
];

// Per-race weather (Track.setWeather).
export const WEATHERS = [
  { value: 'clear',  label: 'Clear' },
  { value: 'rain',   label: 'Rain' },
  { value: 'winter', label: 'Winter' },
];

export const TERRAIN_COLORS = {
  asphalt: new Color3(0.2, 0.2, 0.25),
  loamy_dirt: new Color3(0.39, 0.23, 0.13),
  packed_dirt: new Color3(0.47, 0.26, 0.11),
  loose_dirt: new Color3(0.67, 0.46, 0.31),
  mud: new Color3(0.34, 0.18, 0.08),
  water: new Color3(0.34, 0.18, 0.08),
  rocky: new Color3(0.42, 0.30, 0.22),
  grass: new Color3(0.05, 0.4, 0.1),
  ice: new Color3(0.27, 0.40, 0.49),
};

export const TRACK_SIGN_BRANDS = [
  { value: 'energizer-racing.png', label: 'Energizer Racing' },
  { value: 'lucky-dice.png', label: 'Lucky Dice' },
  { value: 'phoenix-auto.png', label: 'Phoenix Auto' },
  { value: 'power-lube.png', label: 'Power Lube' },
  { value: 'rally-master.png', label: 'Rally Master' },
  { value: 'rocket-gasoline.png', label: 'Rocket Gasoline' },
  { value: 'roll-fast.png', label: 'Roll Fast' },
  { value: 'solar.png', label: 'Solar' },
  { value: 'sonic-speed.png', label: 'Sonic Speed' },
  { value: 'speedhawk.png', label: 'Speed Hawk Performance' },
  { value: 'ssr-logo.png', label: 'Super Stadium Racing' },
  { value: 'top-boost.png', label: 'Top Boost' },
  { value: 'turbo-blend.png', label: 'Turbo Blend' },
  { value: 'turbo-king.png', label: 'Turbo King' },
  { value: 'ultra-grip.png', label: 'Ultra Grip' },
];
