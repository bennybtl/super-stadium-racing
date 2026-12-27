import { Checkpoint } from "../objects/Checkpoint.js";

/**
 * How far past each barrel still counts as passing the gate, in world units.
 *
 * The test measures the truck's ORIGIN against the gate's half width, and the
 * barrels stand exactly at that half width — so a truck whose flank clips a
 * barrel has its centre outside the band and reads as a miss, which is the
 * "barely missed" case that feels unfair.
 *
 * Trucks are only ~1.2–1.65 wide, so 3 units is well past merely forgiving a
 * clipped barrel: the truck can clear a barrel entirely and still score. That is
 * deliberate — generous gates read as fun, and the gate still has to be crossed
 * within 2 units of its line and in the right direction. Turn it down if a gate
 * sitting close to the racing line starts scoring drive-bys.
 */
const PASS_MARGIN = 3;

/**
 * CheckpointManager - Creates and manages racing checkpoints.
 *
 * Construction and disposal of individual gates is handled by the Checkpoint
 * object class. This manager is responsible for spawning gates from track
 * features, running per-frame passage detection, and reset/dispose lifecycle.
 */
export class CheckpointManager {
  constructor(scene, track, shadows) {
    this.scene = scene;
    this.track = track;
    this.shadows = shadows;
    this.checkpointMeshes = []; // array of Checkpoint instances
    this._maxCheckpointNumber = 0;
    this._activeCheckpointNumber = null;
    // Joker gates a truck has already driven through this race. Unlike
    // `passedBy` this survives lap resets, so each joker counts only once.
    this._jokerUsed = new Map(); // feature -> Set<truckId>
    // Truck the highlight and arrow are for: joker gates it has used stay dark.
    this.playerId = null;
  }

  createCheckpoints(reverse = false) {
    // Collect checkpoints in track order and group them into sequential steps.
    // Consecutive checkpoints flagged `alternative` (or `jokerLap`) share the
    // previous step — passing any gate of a step advances the lap ("one or
    // the other"). A `jokerLap` gate counts once per race for each truck, on
    // any lap; finishing without it costs JOKER_PENALTY_MS (RaceSimulation).
    const cpFeatures = this.track.features.filter(f => f.type === "checkpoint");
    const groups = CheckpointManager.groupIntoSteps(cpFeatures);

    // Build the step order for this run. Reverse keeps each group intact and
    // keeps the finish group last: (last-1 … first, last).
    let orderedGroups;
    if (reverse && groups.length > 0) {
      orderedGroups = [...groups.slice(0, -1).reverse(), groups[groups.length - 1]];
    } else {
      orderedGroups = groups;
    }

    const maxCheckpointNumber = orderedGroups.length;
    this._maxCheckpointNumber = maxCheckpointNumber;

    orderedGroups.forEach((group, gi) => {
      const step = gi + 1;
      const isFinish = step === maxCheckpointNumber;
      group.forEach((f, ai) => {
        // Reverse runs on clones so the source features keep their forward
        // heading; forward runs number the features in place.
        const feature = reverse
          ? { ...f, heading: f.heading + Math.PI, passedBy: new Set() }
          : f;
        feature.checkpointNumber = step;
        feature._altIndex = ai;         // position within the step (0 => 'a')
        feature._altCount = group.length; // >1 means alternatives share this step
        this.createSingleCheckpoint(feature, isFinish);
      });
    });

    this._applyActiveCheckpointHighlight();
  }

  /**
   * Group ordered checkpoint features into steps. Each checkpoint starts a new
   * step unless it is flagged `alternative` or `jokerLap` (then it joins the
   * previous step). The first checkpoint always starts step 1. Returns an
   * array of feature groups.
   */
  static groupIntoSteps(orderedCheckpointFeatures) {
    const groups = [];
    orderedCheckpointFeatures.forEach((f, i) => {
      const joinsPrevious = f.alternative || f.jokerLap;
      if (i === 0 || !joinsPrevious || groups.length === 0) groups.push([f]);
      else groups[groups.length - 1].push(f);
    });
    return groups;
  }

  /**
   * Check if truck has passed through any checkpoint
   * Returns: { passed: boolean, index: number, jokerGate?: number } or null
   * (jokerGate: which gate, for markJokerUsed, when it was a joker)
   * truckId: unique identifier for the truck (to track individually)
   */
  update(truckPosition, truckVelocity, lastCheckpointPassed, truckId = 'default') {
    for (let i = 0; i < this.checkpointMeshes.length; i++) {
      const checkpoint = this.checkpointMeshes[i];
      const feature = checkpoint.feature;
      
      // Initialize passedBy tracking if not exists or was deserialized from JSON as a plain object
      if (!(feature.passedBy instanceof Set)) {
        feature.passedBy = new Set();
      }
      
      // Skip if this truck already passed this checkpoint
      if (feature.passedBy.has(truckId)) continue;

      // A joker gate can only be taken once per race; after that the lap must
      // go through its sibling.
      if (this._isJokerSpent(feature, truckId)) continue;
      
      // Skip if not the next checkpoint in sequence (if numbered)
      if (feature.checkpointNumber !== null) {
        const expectedNext = lastCheckpointPassed + 1;
        if (feature.checkpointNumber !== expectedNext) {
          continue;
        }
      }
      
      // Check distance to checkpoint
      const dx = truckPosition.x - feature.centerX;
      const dz = truckPosition.z - feature.centerZ;
      
      // Check if truck is within checkpoint width (perpendicular distance)
      const perpX = Math.cos(feature.heading);
      const perpZ = -Math.sin(feature.heading);
      const perpDist = Math.abs(dx * perpX + dz * perpZ);
      
      // Check if truck is near the checkpoint line (along the heading direction)
      const forwardX = Math.sin(feature.heading);
      const forwardZ = Math.cos(feature.heading);
      const forwardDist = dx * forwardX + dz * forwardZ;
      
      // Check if truck is moving in the correct direction (forward through the checkpoint)
      const velocityDotForward = truckVelocity.x * forwardX + truckVelocity.z * forwardZ;
      
      // Trigger only if truck is within width, crosses the line, AND moving in correct direction
      // Where a joker shares the step, stay strictly between the posts: the margin
      // would let one route score the other's gate as it goes by.
      const margin = this._stepHasJoker(feature.checkpointNumber) ? 0 : PASS_MARGIN;
      if (perpDist < feature.width / 2 + margin && Math.abs(forwardDist) < 2 && velocityDotForward > 0) {
        feature.passedBy.add(truckId);
        const result = { passed: true, index: feature.checkpointNumber };
        if (this._isJoker(feature)) {
          this.markJokerUsed(i, truckId);
          result.jokerGate = i;
        }
        return result;
      }
    }
    
    return null;
  }

  reset() {
    this._jokerUsed.clear();
    for (const cp of this.checkpointMeshes) {
      cp.feature.passedBy = new Set();
    }
    this.clearPlayerCheckpointHighlight();
  }

  dispose() {
    for (const cp of this.checkpointMeshes) cp.dispose();
    this.checkpointMeshes = [];
    this._jokerUsed.clear();
    this._maxCheckpointNumber = 0;
    this._activeCheckpointNumber = null;
  }

  rebuild() {
    this.dispose();
    this.createCheckpoints(this._reverse ?? false);
  }

  /** A joker gate needs a normal gate before it in its step; the track's first gate can't be one. */
  _isJoker(feature) {
    return !!feature.jokerLap && feature._altIndex > 0;
  }

  _stepHasJoker(step) {
    return this.checkpointMeshes.some(({ feature }) => feature.checkpointNumber === step && this._isJoker(feature));
  }

  _isJokerSpent(feature, truckId) {
    return this._isJoker(feature) && !!this._jokerUsed.get(feature)?.has(truckId);
  }

  /** Spend a joker gate for a truck. Online clients call this from server events. */
  markJokerUsed(gateIndex, truckId) {
    const feature = this.checkpointMeshes[gateIndex]?.feature;
    if (!feature) return;
    if (!this._jokerUsed.has(feature)) this._jokerUsed.set(feature, new Set());
    this._jokerUsed.get(feature).add(truckId);
  }

  /** Whether this truck has taken its joker this race; null on a track without one. */
  isJokerDone(truckId) {
    if (!this.checkpointMeshes.some(cp => this._isJoker(cp.feature))) return null;
    return this.hasUsedJoker(truckId);
  }

  /** Whether this truck has driven any joker gate this race. */
  hasUsedJoker(truckId) {
    for (const used of this._jokerUsed.values()) if (used.has(truckId)) return true;
    return false;
  }

  /** Make every joker gate available again for a truck (new race). */
  resetJokersForTruck(truckId) {
    for (const used of this._jokerUsed.values()) used.delete(truckId);
  }

  resetForTruck(truckId) {
    for (const cp of this.checkpointMeshes) {
      if (cp.feature.passedBy instanceof Set) {
        cp.feature.passedBy.delete(truckId);
      }
    }
  }

  /** Number of sequential steps to complete a lap (alternatives share a step). */
  getTotalCheckpoints() {
    return this._maxCheckpointNumber;
  }

  updatePlayerCheckpointHighlight(lastCheckpointPassed) {
    if (this._maxCheckpointNumber <= 0) {
      this.clearPlayerCheckpointHighlight();
      return;
    }

    this._activeCheckpointNumber = lastCheckpointPassed >= this._maxCheckpointNumber
      ? 1
      : lastCheckpointPassed + 1;
    this._applyActiveCheckpointHighlight();
  }

  clearPlayerCheckpointHighlight() {
    this._activeCheckpointNumber = null;
    this._applyActiveCheckpointHighlight();
  }

  /**
   * World position of the player's current target gate, or null when there is
   * no active checkpoint (before the highlight is set, or after the race ends).
   * When a step has alternative gates, the one nearest `fromPosition` wins.
   * @param {{x:number, z:number}|null} fromPosition
   * @returns {import("@babylonjs/core").Vector3|null}
   */
  getActiveCheckpointPosition(fromPosition = null) {
    if (this._activeCheckpointNumber === null) return null;

    let best = null;
    let bestDistSq = Infinity;
    for (const checkpoint of this.checkpointMeshes) {
      if (!this._isPlayerTarget(checkpoint.feature)) continue;
      const position = checkpoint.container.position;
      if (!fromPosition) return position;

      const dx = position.x - fromPosition.x;
      const dz = position.z - fromPosition.z;
      const distSq = dx * dx + dz * dz;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        best = position;
      }
    }
    return best;
  }
  
  /**
   * Create a single checkpoint visual
   */
  createSingleCheckpoint(feature, isFinish = false) {
    const checkpoint = new Checkpoint(feature, isFinish, this.track, this.scene, this.shadows);
    this.checkpointMeshes.push(checkpoint);
    return checkpoint;
  }
  
  /**
   * Renumber all checkpoints into steps (alternatives share the previous step).
   */
  renumberCheckpoints() {
    const checkpointFeatures = this.track.features.filter(f => f.type === 'checkpoint');
    const checkpointByFeature = new Map(
      this.checkpointMeshes.map(checkpoint => [checkpoint.feature, checkpoint])
    );

    const groups = CheckpointManager.groupIntoSteps(checkpointFeatures);
    groups.forEach((group, gi) => {
      group.forEach((f, ai) => {
        f.checkpointNumber = gi + 1;
        f._altIndex = ai;
        f._altCount = group.length;
      });
    });

    const maxNum = groups.length;
    this.checkpointMeshes = checkpointFeatures
      .map(feature => checkpointByFeature.get(feature))
      .filter(Boolean);

    this._maxCheckpointNumber = maxNum;
    for (const checkpoint of this.checkpointMeshes) {
      const isFinish = maxNum > 0 && checkpoint.feature.checkpointNumber === maxNum;
      checkpoint.updateDecal(checkpoint.feature.checkpointNumber, isFinish);
    }

    this._applyActiveCheckpointHighlight();
  }

  _applyActiveCheckpointHighlight() {
    for (const checkpoint of this.checkpointMeshes) {
      checkpoint.setActive(this._isPlayerTarget(checkpoint.feature));
    }
  }

  /** Whether driving through this gate now would count for the player. */
  _isPlayerTarget(feature) {
    return this._activeCheckpointNumber !== null
      && feature.checkpointNumber === this._activeCheckpointNumber
      && !this._isJokerSpent(feature, this.playerId);
  }
}
