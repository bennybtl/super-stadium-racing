import { clamp } from "../utils/math-utils.js";
import { resolveHandling } from "./DriftTuning.js";

const rate = (value, min, max) => clamp((value - min) / (max - min), 0.05, 1);

/**
 * 0..1 bars for the truck selection screen, read from the vehicle definition so
 * they follow any retune. Min/max are the ends of the bars, a little wider than
 * the shipped trucks.
 *
 * Stability is how well the truck resists sliding. The raw `grip` stat would
 * mislead here: whether a truck slides is mostly its handling knobs against how
 * hard it turns (Rodeo has the most grip and still slides more than Gila).
 */
export function vehicleRatings({ params = {}, handling = {} } = {}) {
  const { maxSpeed = 30, acceleration = 16, turnSpeed = 3 } = params;
  const h = resolveHandling(handling);
  const stability = h.lateralRetention * h.gripZoneCorrection * h.driftThreshold / turnSpeed;
  return [
    { label: 'Speed',        value: rate(maxSpeed, 25, 37) },
    { label: 'Acceleration', value: rate(acceleration, 17, 29) },
    { label: 'Stability',    value: rate(stability, 0.010, 0.022) },
    { label: 'Agility',      value: rate(turnSpeed, 3.4, 5) },
  ];
}
