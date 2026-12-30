import { SNOW_PRESSED_AT, SNOW_RESPONSE } from "../managers/TireMarkField.js";

const TIRE_HALF_WIDTH = 0.5;   // of the groove, metres, walls included
const TIRE_AHEAD = 0.3;        // a tire presses the snow this far in front of its axle
const MIN_TRAVEL = 0.1;        // metres between stamps
const MAX_TRAVEL = 5;          // further than this in one go is a respawn
const BELLY_HEIGHT = 0.3;      // snow deeper than this is flattened by the chassis
const MIN_DEPTH = 0.01;

/**
 * One truck's tracks through deep snow: each wheel presses a groove right down
 * to the ground, and in snow deeper than its clearance the chassis levels what is
 * between them. Drawn by stamping the TireMarkField, which snow-shader.js reads.
 */
export class SnowTracks {
  /** @param wheels wheel hubs in truck space, `{ x, z, isFront }` */
  constructor(wheels, halfWidth) {
    this._wheels = wheels.map(({ x, z, isFront }) => ({ x, z: isFront ? z + TIRE_AHEAD : z, last: null }));
    this._bellyHalfWidth = halfWidth;
    this._belly = { x: 0, z: Math.max(...wheels.map((w) => w.z)) - halfWidth + 0.6, last: null };
  }

  /** `down` is whether the truck is on open ground. */
  update(field, snow, position, heading, down) {
    if (!field) return;
    const sin = Math.sin(heading), cos = Math.cos(heading);
    for (const wheel of this._wheels) {
      this._press(field, wheel, position, sin, cos, down, (x, z) => (snow.depthAt(x, z) > MIN_DEPTH ? 1 : 0),
        TIRE_HALF_WIDTH);
    }
    this._press(field, this._belly, position, sin, cos, down,
      (x, z) => SNOW_PRESSED_AT * Math.max(0, 1 - BELLY_HEIGHT / Math.max(snow.depthAt(x, z), MIN_DEPTH)),
      this._bellyHalfWidth, { flat: 0.8, lip: false });
  }

  _press(field, part, position, sin, cos, down, strengthAt, halfWidth, options) {
    if (!down) {
      part.last = null;
      return;
    }
    const x = position.x + cos * part.x + sin * part.z;
    const z = position.z - sin * part.x + cos * part.z;
    const last = part.last;
    const travel = last ? Math.hypot(x - last.x, z - last.z) : Infinity;
    if (travel < MIN_TRAVEL) return;
    const node = { x, z, strength: strengthAt(x, z), response: SNOW_RESPONSE };
    // Touching down, or parked at the start: a dab, so the truck isn't buried.
    const from = travel < MAX_TRAVEL ? last : { ...node, x: x - sin * 0.05, z: z - cos * 0.05 };
    if (node.strength > 0 || from.strength > 0) field.stampSegment(from, node, halfWidth, options);
    part.last = node;
  }
}
