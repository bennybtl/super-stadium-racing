import { clamp } from "../utils/math-utils.js";
import { resolveHandling } from "./DriftTuning.js";
import { applyUpgradesToState } from "./upgrade-effects.js";

const rate = (value, min, max) => clamp((value - min) / (max - min), 0.05, 1);

/**
 * 0..1 bars for the truck selection screen, read from the vehicle definition so
 * they follow any retune. Min/max are the ends of the bars, wide enough that a
 * fully upgraded truck still fits.
 *
 * Stability is how well the truck resists sliding. The raw `grip` stat would
 * mislead here: whether a truck slides is mostly its handling knobs against how
 * hard it turns (Rodeo has the most grip and still slides more than Gila). Only
 * the grip that tires add counts, at a square root to keep it in proportion.
 *
 * @param {object} def         Vehicle definition (`params`, `handling`).
 * @param {object} [upgrades]  Purchased levels by upgrade id; none = stock.
 */
export function vehicleRatings({ params = {}, handling = {} } = {}, upgrades = {}) {
  const state = {
    maxSpeed: 30, acceleration: 16, turnSpeed: 3, grip: 1,
    ...params,
    handling,
    ...resolveHandling(handling),
  };
  const stockGrip = state.grip;
  applyUpgradesToState(state, upgrades);
  const stability = state.lateralRetention * state.gripZoneCorrection * state.driftThreshold
    / state.turnSpeed * Math.sqrt(state.grip / stockGrip);
  return [
    { label: 'Speed',        value: rate(state.maxSpeed, 15, 50) },
    { label: 'Acceleration', value: rate(state.acceleration, 10, 42) },
    { label: 'Stability',    value: rate(stability, 0.004, 0.036) },
    { label: 'Agility',      value: rate(state.turnSpeed, 3, 5.6) },
  ];
}
