import { UPGRADES } from "../managers/UpgradeStorage.js";
import { DEFAULT_HANDLING, resolveHandling } from "./DriftTuning.js";

/**
 * Apply purchased upgrades ({ topSpeed: level, …, nitroCount }) to a truck
 * state. The truck builds its stats with this and the menu's rating bars read
 * it, so the bars show what the upgrades really do.
 */
export function applyUpgradesToState(state, upgrades) {
  for (const upgrade of UPGRADES) {
    const level = upgrades[upgrade.id] ?? 0;
    if (level === 0) continue;
    if (upgrade.id === 'suspension') {
      // Suspension upgrades both spring strength and damping
      state.springStrength += 10 * level;
      state.damping        += 1.0 * level;
      // Half as much against climbing: the full amount costs up to half the
      // airtime off a ramp, none makes trucks overshoot (Crossfire Canyon).
      state.climbDamping   += 0.5 * level;
      state.turnSpeed      += 0.05 * level;
      state.weightTransfer -= 0.05 * level;
      reduceLateralBias(state, 0.025 * level); // reduces sliding
    } else if (upgrade.id === 'tires') {
      // Tires scale the truck's own grip, so upgraded trucks keep their
      // relative character instead of converging on one big flat bonus.
      state.grip *= 1 + upgrade.statScale * level;
      // Small on purpose: more steering than the added grip can hold slides
      // the truck, the opposite of what tires are bought for.
      state.turnSpeed += 0.05 * level;
      reduceLateralBias(state, 0.025 * level); // reduces sliding
    } else if (upgrade.statKey) {
      state[upgrade.statKey] += upgrade.statDelta * level;
    }
  }
  // Apply persistent nitro pool
  state.boostCount = upgrades.nitroCount ?? state.boostCount;
  state.maxBoosts  = upgrades.nitroCount ?? state.maxBoosts;
}

/**
 * Plant the truck by lowering the lateralBias handling knob.
 *
 * Bias is a high-level knob rather than a raw stat, so it has to be re-expanded
 * into the drift-grip params it drives. Only the two that bias drives are
 * written back.
 */
function reduceLateralBias(state, amount) {
  const handling = { ...DEFAULT_HANDLING, ...(state.handling ?? {}) };
  handling.lateralBias = Math.max(-1, Math.min(1, handling.lateralBias - amount));
  state.handling = handling;

  const resolved = resolveHandling(handling);
  state.lateralRetention = resolved.lateralRetention;
  state.gripZoneCorrection = resolved.gripZoneCorrection;
}
