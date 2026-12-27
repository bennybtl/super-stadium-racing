import { Vector3 } from "@babylonjs/core";
import { TRUCK_HALF_HEIGHT } from "../constants.js";
import { PaintLayer } from "../world/paint-grid.js";
import { isPointInPolygon } from "../utils/polyline-utils.js";
import { gridSlotXZ, startGridSlot, DEFAULT_START_GRID, CHECKPOINT_GRID_BACK_OFFSET } from "../utils/start-grid.js";

/**
 * Race rules that act on truck state — action zones, out-of-bounds, respawn.
 * Pure (no UI, audio or rendering) so the same rules run in the browser and in
 * a headless race (see RaceSimulation, docs/MULTIPLAYER.md). DriveMode's
 * methods of the same names delegate here.
 *
 * `trucks` arguments accept Truck instances or truckData objects with `.truck`.
 */

/**
 * The zones of one `zoneType` (slowZone, outOfBounds, speedBoost, fireworks):
 * the track's action-zone features, after the painted layer if it has one.
 * Look them up with `zoneAt`.
 */
export function getActionZones(track, zoneType) {
  const placed = track.features.filter(f => f.type === "actionZone" && f.zoneType === zoneType);
  const painted = track.paint?.[zoneType];
  return painted && !painted.isEmpty ? [painted, ...placed] : placed;
}

/** The settings of the first of `zones` covering a point, or undefined. */
export function zoneAt(zones, x, z) {
  for (const zone of zones ?? []) {
    const hit = zone instanceof PaintLayer ? zone.at(x, z) : isPointInActionZone(x, z, zone) && zone;
    if (hit) return hit;
  }
  return undefined;
}

export function isPointInActionZone(x, z, zone) {
  if (!zone) return false;

  if (zone.shape === 'polygon' && Array.isArray(zone.points)) {
    return isPointInPolygon(x, z, zone.points);
  }

  const cx = zone.x ?? 0;
  const cz = zone.z ?? 0;
  const r = Math.max(0, zone.radius ?? 0);
  const dx = x - cx;
  const dz = z - cz;
  return (dx * dx + dz * dz) < r * r;
}

/**
 * Top speed inside a slow zone. slowStrength is the slow *amount* on a 0-10
 * scale (UI shows it ×10 as a %): higher = slower, so a low strength barely
 * slows and a high one forces a crawl.
 */
export function slowZoneSpeedLimit(zone, maxSpeed) {
  return maxSpeed * (1 - Math.min(1, (zone.slowStrength ?? 3) / 10));
}

/**
 * Clamp speed for trucks inside any slow zone. This slows a truck that arrives
 * fast; Controls.getEffectiveMaxSpeed uses the same limit to ease its throttle.
 */
export function applySlowZones(trucks, slowZones) {
  if (!slowZones || slowZones.length === 0) return;

  for (const truckOrData of trucks) {
    const truck = truckOrData?.truck ?? truckOrData;
    if (!truck?.mesh || !truck?.state) continue;

    const pos = truck.mesh.position;
    const zone = zoneAt(slowZones, pos.x, pos.z);

    truck.state.slowZoneActive = zone;
    if (!zone) continue;

    const limit = slowZoneSpeedLimit(zone, truck.state.maxSpeed);
    if (truck.state.velocity.length() > limit) {
      truck.state.velocity.normalize().scaleInPlace(limit);
    }
  }
}

/**
 * Arm a timed speed boost on any truck inside a speed-boost zone. The boost
 * re-arms each step while inside, then lingers for `boostDuration` seconds
 * after the truck leaves (a boost-pad feel). Strength scales top speed and
 * acceleration.
 */
export function applySpeedBoostZones(trucks, boostZones) {
  if (!boostZones || boostZones.length === 0) return;

  for (const truckOrData of trucks) {
    const truck = truckOrData?.truck ?? truckOrData;
    if (!truck?.mesh || !truck?.state) continue;

    const pos = truck.mesh.position;
    const zone = zoneAt(boostZones, pos.x, pos.z);
    if (!zone) continue;

    const strength = Math.max(1, zone.boostStrength ?? 1.5);
    truck.state.speedBoostActive = true;
    truck.state.speedBoostTimer = Math.max(0.05, zone.boostDuration ?? 1.5);
    truck.state.speedBoostSpeedMult = strength;
    // Acceleration gets a slightly punchier multiplier so the truck actually
    // reaches the raised top speed within the boost window.
    truck.state.speedBoostAccelMult = 1 + (strength - 1) * 1.5;
  }
}

export function isOutsideTrackBounds(x, z, track) {
  if (!track) return false;
  const halfWidth = (track.width ?? 0) / 2;
  const halfDepth = (track.depth ?? 0) / 2;
  return Math.abs(x) > halfWidth || Math.abs(z) > halfDepth;
}

/**
 * Per-truck out-of-bounds countdowns. A truck inside an out-of-bounds zone (or
 * past the track edge, when the track opts into `oobDeadSpace`) counts down;
 * at zero `onTimeout` fires (the caller respawns it) and the truck is immune
 * for a short grace so it can't re-trigger straight away.
 *
 * Runs on the time it is given: the grace counts down in the same `dt` steps
 * as the countdown, so pausing never eats into it.
 */
export class OutOfBoundsTracker {
  constructor() {
    this._stateById = new Map();
  }

  /**
   * Advance one truck's countdown. Returns remaining seconds (float) while
   * active, or null when inactive.
   */
  update({
    truckId,
    truck,
    outOfBoundsZones,
    track,
    dt,
    durationSec = 5,
    graceSecAfterRespawn = 1.5,
    onTimeout,
  }) {
    if (!truck?.mesh) return null;
    // Dead-space bounds are an opt-in per-track setting; explicit out-of-bounds
    // zones always apply. Bail early only when neither source is active.
    const deadSpaceEnabled = track?.oobDeadSpace === true;
    if (!outOfBoundsZones?.length && !deadSpaceEnabled) return null;

    let state = this._stateById.get(truckId);
    if (!state) {
      state = { remainingSec: durationSec, immuneSec: 0 };
      this._stateById.set(truckId, state);
    }

    const pos = truck.mesh.position;
    const inExplicitZone = !!zoneAt(outOfBoundsZones, pos.x, pos.z);
    // When enabled for the track, leaving the track perimeter (the dead space)
    // also counts as out of bounds.
    const inTrackDeadSpace = deadSpaceEnabled && isOutsideTrackBounds(pos.x, pos.z, track);

    if (state.immuneSec > 0) {
      state.immuneSec = Math.max(0, state.immuneSec - dt);
      state.remainingSec = durationSec;
      return null;
    }

    if (!inExplicitZone && !inTrackDeadSpace) {
      state.remainingSec = durationSec;
      return null;
    }

    state.remainingSec = Math.max(0, state.remainingSec - dt);
    if (state.remainingSec <= 0) {
      onTimeout?.();
      state.remainingSec = durationSec;
      state.immuneSec = graceSecAfterRespawn;
      return null;
    }

    return state.remainingSec;
  }
}

/**
 * Teleport a truck to a position/heading and flush the collision manager's
 * stale prevPos so the swept-AABB broadphase doesn't treat the teleport as
 * a wall-crossing trajectory. Use this for every respawn.
 */
export function respawnTruck(truck, position, heading, staticBodyCollisionManager) {
  truck.teleportTo(position, heading);
  staticBodyCollisionManager?.notifyTeleport(truck);
}

/**
 * Resolve the start/finish gate from a (possibly reversed) CheckpointManager.
 * The gate with the highest checkpointNumber is the finish; its heading already
 * reflects the traversal direction (reverse rebuilds flip it), so spawning
 * behind it works for both forward and reverse. Returns null if unnumbered.
 */
export function getStartFinishCheckpoint(checkpointManager) {
  const numbered = checkpointManager.checkpointMeshes
    .map(cp => cp.feature)
    .filter(f => f.checkpointNumber != null);
  if (numbered.length === 0) return null;
  return numbered.reduce(
    (max, f) => (f.checkpointNumber > max.checkpointNumber ? f : max),
    numbered[0],
  );
}

/**
 * Build a starting-grid spawn function. `index` is a race index: 0 is pole,
 * then back through the field. A `startPosition` marker places the slots (a
 * grid of its own shape, or hand-placed positions — see start-grid.js);
 * without one, slots are two-wide rows stacked behind the start/finish gate.
 *
 * The marker is ignored in a reverse race: it is only "behind the line" for the
 * forward direction, so a reversed run grids behind the gate, whose heading the
 * reverse rebuild has already flipped.
 *
 * Both are resolved per call so an edit — or a reverse rebuild — is picked up.
 *
 * @param {Track} track
 * @param {CheckpointManager} checkpointManager
 * @param {object} [fallbackCheckpoint] Used when no gate carries a number.
 * @returns {(index: number) => { pos: Vector3, heading: number }}
 */
export function makeGridSpawner(track, checkpointManager, fallbackCheckpoint = null) {
  const atGround = (x, z, heading) => ({
    pos: new Vector3(x, track.getHeightAt(x, z) + TRUCK_HALF_HEIGHT, z),
    heading,
  });

  return (index) => {
    const marker = checkpointManager?._reverse ? null : track.features.find(f => f.type === 'startPosition');
    if (marker) {
      const slot = startGridSlot(marker, index);
      return atGround(slot.x, slot.z, slot.heading);
    }

    const gate = getStartFinishCheckpoint(checkpointManager) ?? fallbackCheckpoint;
    if (!gate) return atGround((index % 2) * 3, Math.floor(index / 2) * 3, 0);

    const { x, z } = gridSlotXZ(index, {
      x: gate.centerX,
      z: gate.centerZ,
      heading: gate.heading,
      ...DEFAULT_START_GRID,
      backOffset: CHECKPOINT_GRID_BACK_OFFSET,
    });
    return atGround(x, z, gate.heading);
  };
}

/**
 * Teleport `truck` back to the last checkpoint it physically cleared: the
 * nearest gate carrying `lastCheckpointNumber` (so an alternative branch lands
 * on the gate the truck actually took), the start/finish line before the
 * first checkpoint, or `fallbackSpawn()` when the truck hasn't started or
 * nothing resolves. Gates come from the CheckpointManager, not raw track
 * features, so reverse races (flipped headings, renumbered sequence) work.
 *
 * @param {object} truck  a Truck instance
 * @param {object} o
 * @param {number}   o.lastCheckpointNumber
 * @param {boolean}  o.hasStarted
 * @param {object}   o.checkpointManager
 * @param {object}   o.track                     (for getHeightAt)
 * @param {object}   o.staticBodyCollisionManager
 * @param {object}   [o.fallbackCheckpoint]      used when no gate is numbered
 * @param {() => { pos: Vector3, heading: number }} o.fallbackSpawn
 */
export function respawnAtLastCheckpoint(truck, {
  lastCheckpointNumber, hasStarted, checkpointManager, track,
  staticBodyCollisionManager, fallbackCheckpoint = null, fallbackSpawn,
}) {
  const toSpawn = () => {
    const { pos, heading } = fallbackSpawn();
    respawnTruck(truck, pos, heading, staticBodyCollisionManager);
  };
  if (!hasStarted) return toSpawn();

  let cpFeature;
  if (lastCheckpointNumber > 0) {
    const gates = checkpointManager.checkpointMeshes
      .map(cp => cp.feature)
      .filter(f => f.checkpointNumber === lastCheckpointNumber);
    const px = truck.mesh.position.x;
    const pz = truck.mesh.position.z;
    cpFeature = gates.reduce((best, g) => {
      if (!best) return g;
      const bd = (best.centerX - px) ** 2 + (best.centerZ - pz) ** 2;
      const gd = (g.centerX - px) ** 2 + (g.centerZ - pz) ** 2;
      return gd < bd ? g : best;
    }, null);
  } else {
    cpFeature = getStartFinishCheckpoint(checkpointManager) ?? fallbackCheckpoint;
  }

  if (!cpFeature) return toSpawn();
  const y = track.getHeightAt(cpFeature.centerX, cpFeature.centerZ) + TRUCK_HALF_HEIGHT;
  respawnTruck(
    truck,
    new Vector3(cpFeature.centerX, y, cpFeature.centerZ),
    cpFeature.heading,
    staticBodyCollisionManager,
  );
}
