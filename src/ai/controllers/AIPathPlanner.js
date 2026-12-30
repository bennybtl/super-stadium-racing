import { TERRAIN_TYPES } from "../../world/terrain.js";

// Corner-speed grip constants below were tuned against the default terrain
// (packed dirt) with no terrain awareness at all, so its gripMultiplier is
// the "no change" baseline: a waypoint on packed dirt scales by 1. See
// _setCornerSpeeds.
const BASELINE_GRIP = TERRAIN_TYPES.PACKED_DIRT.gripMultiplier;

// The terrain-grip scale factor is floored at 1 (never below baseline), so
// anything looser than packed dirt — loose/loamy dirt, rocky, mud, grass,
// water — bakes corner speed exactly as it did before terrain awareness
// existed, rather than compounding a new, more conservative target on top of
// already-low real grip. The truck's *real* physics grip there is still
// exactly as low as the terrain defines (see Controls.js's effectiveGrip);
// this floor only keeps the AI's planned pace from being more timid than the
// drift/slip model it's already built to handle. Only terrain grippier than
// packed dirt (asphalt) scales the target up above baseline.
const MIN_TERRAIN_GRIP_FACTOR = 1;

/**
 * Corner grip on a terrain relative to packed dirt. Rain and snow come off after
 * the floor, so rivals slow for them on every surface. Ice skips the floor: it is
 * far too slick to take at dirt pace.
 */
export function cornerGripFactor(terrain) {
  if (!Number.isFinite(terrain?.gripMultiplier)) return 1;
  if (terrain === TERRAIN_TYPES.ICE) return terrain.gripMultiplier / BASELINE_GRIP;
  const dry = Math.max(MIN_TERRAIN_GRIP_FACTOR, (terrain.dryGrip ?? terrain.gripMultiplier) / BASELINE_GRIP);
  return dry * (terrain.weatherGrip ?? 1);
}

// Extra corner speed per tire upgrade level. Far less than the grip the tires
// add: much more than this and rivals run wide into walls.
const CORNER_SPEED_PER_TIRE_LEVEL = 0.01;

export const DEFAULT_PATH_CONFIG = {
  lookBack: 5,
  lookAhead: 30,
  // Look-ahead floor (world units): how close the AI may aim in the tightest
  // corners. The aim point is shrunk toward the local path radius (see
  // findLookAheadPoint) so it tracks sweepers instead of ballooning wide; this
  // stops it getting so short that steering turns twitchy.
  minLookAhead: 8,
  // How far ahead curvature is allowed to pull the aim point in (world units).
  // Deliberately much shorter than the look-ahead itself — see findLookAheadPoint
  // for why a long scan makes the AI turn in late.
  radiusScanDistance: 9,
  waypointStep: 3,
  baseSpeedFactor: 28,
  // Floor is low enough that the grip limit below (not this clamp) sets the
  // speed for tight corners — hairpins need to drop well under the old 15.
  minSpeedFactor: 9,
  curveWindowUnits: 9,
  // Lateral grip budget (world units/s² per unit of skill pace). Corner
  // target speed is v = pace * sqrt(grip * radius): the fastest the truck
  // can hold that radius before sliding wide. But holdable grip isn't constant —
  // a sharp corner taken off a straight (turn-in transient, weight transfer)
  // holds less than a fast sweeper. So the budget tapers from `lateralAccel` on
  // gentle bends down to `lateralAccelSharp` on hairpins, by turn angle: fast
  // sweepers keep their pace while sharp corners slow disproportionately more.
  lateralAccel: 19,       // gentle-bend grip (fast sweepers)
  lateralAccelSharp: 11,  // hairpin grip (holds Zipper's ~68-90° apexes)

  // Per-driver "racing line" variety (see _varyLine) — without
  // it every AI bakes the exact same deterministic path.
  wanderAmplitude: 0.5,          // max sideways drift on straights (m)
  wanderWavelengthMin: 25,       // shortest per-driver wander cycle length (m)
  wanderWavelengthMax: 45,       // longest per-driver wander cycle length (m)
  cornerBiasMax: 1.3,            // max inside/outside shift through a hairpin (m)
  cornerFullAngle: Math.PI / 2,  // turn angle (rad) at which corner bias reaches full strength
};

// Waypoints either side of a gate's anchor to search for the racing line's
// crossing of that gate's plane. ~12 waypoints ≈ 36u, plenty either way.
const GATE_CROSS_SEARCH = 12;

// Ramp edges: a line along the side of a ramp or hill lifts one pair of wheels,
// and the truck leaves it rolling. See _avoidRampEdges.
const EDGE = {
  halfTrack: 1.2,   // m, wheel to centre line
  margin: 1.5,      // m a truck strays either side of its line
  maxTilt: 0.45,    // side slope worth avoiding (rise over run, ~24°)
  maxShift: 5,      // m the line may move sideways
  step: 0.5,        // m between the strips tried
  ease: 5,          // waypoints to move over and back
};

// Turn angle (rad) at which the grip budget reaches lateralAccelSharp; sharper
// turns stay there. 90° — Zipper's tightest apexes measure just under this.
const GRIP_TAPER_ANGLE = Math.PI / 2;

const samePoint = (a, b) => Math.abs(a.x - b.x) < 0.001 && Math.abs(a.z - b.z) < 0.001;

/**
 * How the path turns at waypoint `i`, measured `win` waypoints either side: the
 * vectors in and out, their lengths, and the angle between them (rad). Null
 * where either is too short to have a direction.
 */
function turnAt(path, i, win) {
  const a = path[Math.max(0, i - win)];
  const curr = path[i];
  const b = path[Math.min(path.length - 1, i + win)];
  const inX = curr.x - a.x, inZ = curr.z - a.z;
  const outX = b.x - curr.x, outZ = b.z - curr.z;
  const inLen = Math.sqrt(inX * inX + inZ * inZ);
  const outLen = Math.sqrt(outX * outX + outZ * outZ);
  if (!(inLen > 0.001 && outLen > 0.001)) return null;
  const dot = (inX * outX + inZ * outZ) / (inLen * outLen);
  return { inX, inZ, outX, outZ, inLen, outLen, angle: Math.acos(Math.max(-1, Math.min(1, dot))) };
}

/**
 * AIPathPlanner
 *
 * Owns authored/checkpoint path construction, telemetry path loading,
 * waypoint lookup/look-ahead targeting, and checkpoint path progression state.
 */
export class AIPathPlanner {
  constructor(driver, config = {}) {
    this.driver = driver;
    this.lookBack = config.lookBack ?? DEFAULT_PATH_CONFIG.lookBack;
    this.lookAhead = config.lookAhead ?? DEFAULT_PATH_CONFIG.lookAhead;
    this.minLookAhead = config.minLookAhead ?? DEFAULT_PATH_CONFIG.minLookAhead;
    this.radiusScanDistance = config.radiusScanDistance ?? DEFAULT_PATH_CONFIG.radiusScanDistance;
    this.waypointStep = config.waypointStep ?? DEFAULT_PATH_CONFIG.waypointStep;
    this.baseSpeedFactor = config.baseSpeedFactor ?? DEFAULT_PATH_CONFIG.baseSpeedFactor;
    this.minSpeedFactor = config.minSpeedFactor ?? DEFAULT_PATH_CONFIG.minSpeedFactor;
    this.curveWindowUnits = config.curveWindowUnits ?? DEFAULT_PATH_CONFIG.curveWindowUnits;
    this.lateralAccel = config.lateralAccel ?? DEFAULT_PATH_CONFIG.lateralAccel;
    this.lateralAccelSharp = config.lateralAccelSharp ?? DEFAULT_PATH_CONFIG.lateralAccelSharp;
    this.wanderAmplitude = config.wanderAmplitude ?? DEFAULT_PATH_CONFIG.wanderAmplitude;
    this.wanderWavelengthMin = config.wanderWavelengthMin ?? DEFAULT_PATH_CONFIG.wanderWavelengthMin;
    this.wanderWavelengthMax = config.wanderWavelengthMax ?? DEFAULT_PATH_CONFIG.wanderWavelengthMax;
    this.cornerBiasMax = config.cornerBiasMax ?? DEFAULT_PATH_CONFIG.cornerBiasMax;
    this.cornerFullAngle = config.cornerFullAngle ?? DEFAULT_PATH_CONFIG.cornerFullAngle;
  }

  getCheckpointPositions() {
    const checkpoints = [];
    const runtimeCheckpointFeatures = this.driver.checkpointManager?.checkpointMeshes
      ?.map(checkpoint => checkpoint.feature)
      ?.filter(feature => feature?.checkpointNumber != null);

    const sourceFeatures = Array.isArray(runtimeCheckpointFeatures) && runtimeCheckpointFeatures.length > 0
      ? runtimeCheckpointFeatures
      : this.driver.track.features.filter(
          feature => feature.type === "checkpoint" && feature.checkpointNumber != null
        );

    for (const feature of sourceFeatures) {
      checkpoints.push({
        x: feature.centerX,
        z: feature.centerZ,
        index: feature.checkpointNumber,
        heading: feature.heading,
        width: feature.width ?? 10,
        jokerLap: !!feature.jokerLap,
      });
    }

    checkpoints.sort((a, b) => a.index - b.index);

    // Collapse alternative gates to one representative per step so the rest of
    // the AI (which indexes this list by step number) stays valid. Branch-aware
    // choices (e.g. respawn) query the CheckpointManager for the step's gates.
    // The step's other gates hang off the representative as `alternatives`; a
    // route that runs through one of those swaps it in (see _pickGates).
    const byStep = new Map();
    for (const cp of checkpoints) {
      const rep = byStep.get(cp.index);
      if (!rep) byStep.set(cp.index, cp);
      else (rep.alternatives ??= []).push(cp);
    }
    return [...byStep.values()];
  }

  /** True when the track has both a joker-flagged AI branch and a joker gate to drive it through. */
  hasJokerBranch() {
    const d = this.driver;
    const aiPath = d.track.features?.find(f => f.type === "aiPath");
    return Boolean(aiPath?.branches?.some(b => b?.joker))
      && d.checkpoints.some(cp => cp.alternatives?.some(alt => alt.jokerLap));
  }

  /**
   * Roll this lap's route. Called as each lap begins: every junction rolls its
   * branch weights against staying on the main line, and the Joker branch is in
   * that pool only until it has been driven — on the last lap an unused Joker is
   * taken for certain. The racing line is re-baked from where the truck is, so
   * each lap can differ.
   */
  beginLap(truckId, isLastLap = false) {
    const d = this.driver;
    const jokerUsed = d.checkpointManager?.hasUsedJoker(truckId) ?? false;
    if (d._usingTelemetry || d.path.length === 0) return;
    const aiPath = d.track.features?.find(f => f.type === "aiPath");
    if (!aiPath?.branches?.length) return;

    d.jokerAllowed = !jokerUsed && this.hasJokerBranch();
    d.jokerForced = d.jokerAllowed && isLastLap;
    const from = d.path[d.currentPathIndex];
    this.calculateFullPath({ x: from.x, z: from.z, heading: from.heading });
  }

  calculateFullPath(startPosition = null) {
    const d = this.driver;
    // Restore the first gate for each step; the route re-picks below.
    d.checkpoints = this.getCheckpointPositions();
    if (d.checkpoints.length === 0) return;

    const authored = this._rollAuthoredRoute();
    this._layWaypoints(authored?.nodes ?? [...d.checkpoints, d.checkpoints[0]]);
    this._varyLine();
    this._avoidRampEdges();
    this._setCornerSpeeds();
    this._measureSegments();
    this.planSpeeds();

    d.jokerMode = authored?.tookJoker ?? false;
    this._pickGates();
    // Look-ahead targeting uses this to cap the aim point at the next required
    // gate so the truck can't steer straight across a tight loop and skip the
    // checkpoint inside it.
    d.checkpointNearestPathIndex = d.checkpoints.map(cp => this._nearestWaypoint(cp).index);
    d.checkpointGateLineOffset = d.checkpoints.map((cp, i) =>
      this._gateLineOffset(cp, d.checkpointNearestPathIndex[i]));

    d.currentCheckpointTarget = 0;
    d.currentPathIndex = startPosition ? this._startIndex(startPosition) : 0;

    const sourceLabel = authored
      ? `author aiPath (${authored.mainCount} main nodes, ${authored.branchCount} branches)`
      : `checkpoints (${d.checkpoints.length} nodes)`;
    console.debug(`[AIDriver] Path built from ${sourceLabel}: ${d.path.length} waypoints. idx=${d.currentPathIndex}`);

    if (d.debugEnabled && d.scene) {
      d.updateDebugVisualization();
    }
  }

  /**
   * The author's aiPath as a closed loop of nodes, with this lap's branches
   * rolled in and turned round for a reversed race. Null on a track without one.
   */
  _rollAuthoredRoute() {
    const d = this.driver;
    const aiPath = d.track.features?.find(f => f.type === "aiPath");
    const mainNodes = aiPath?.points;
    if (!(mainNodes?.length >= 2)) return null;

    const branches = (Array.isArray(aiPath.branches) ? aiPath.branches : []).filter((b) =>
      Array.isArray(b?.points) && b.points.length >= 2
      && Number.isInteger(b.fromMainIndex) && Number.isInteger(b.toMainIndex)
      && b.fromMainIndex >= 0 && b.toMainIndex > b.fromMainIndex && b.toMainIndex < mainNodes.length);
    // The joker branch only joins the pool until it has been driven.
    const usable = branches.filter(b => d.jokerAllowed || !b.joker);

    const nodes = [];
    const pushNode = ({ x, z }) => {
      if (nodes.length === 0 || !samePoint(nodes[nodes.length - 1], { x, z })) nodes.push({ x, z });
    };

    let tookJoker = false;
    let i = 0;
    while (i < mainNodes.length) {
      pushNode(mainNodes[i]);
      const here = usable.filter(b => b.fromMainIndex === i);
      const branch = (d.jokerForced && here.find(b => b.joker)) || this._rollBranch(here);
      if (branch) {
        if (branch.joker) tookJoker = true;
        // Its ends are the main points it joins, which may have moved since it was drawn.
        branch.points.slice(1, -1).forEach(pushNode);
        i = branch.toMainIndex;
      } else {
        i += 1;
      }
    }
    pushNode(nodes[0]); // close the loop

    // A reversed race runs the loop backwards, starting from its last node.
    if (d.checkpointManager?._reverse && nodes.length >= 3) {
      nodes.pop();
      nodes.reverse();
      nodes.push(nodes[0]);
    }
    return { nodes, tookJoker, mainCount: mainNodes.length, branchCount: branches.length };
  }

  /**
   * Pick one of a junction's branches by weight, or null to stay on the main
   * line. Staying always weighs 1, so a branch's weight is a preference, not an
   * unconditional trigger.
   */
  _rollBranch(branches) {
    if (branches.length === 0) return null;
    const weights = branches.map(b => (Number.isFinite(b.weight) ? Math.max(0, b.weight) : 1));
    let roll = this.driver.random() * (1 + weights.reduce((sum, w) => sum + w, 0)) - 1;
    if (roll <= 0) return null;
    for (let i = 0; i < branches.length; i++) {
      roll -= weights[i];
      if (roll <= 0) return branches[i];
    }
    return null;
  }

  /** Lay evenly spaced waypoints along the nodes, noting where each segment starts. */
  _layWaypoints(nodes) {
    const d = this.driver;
    d.path = [];
    d.checkpointPathIndices = [];
    for (let seg = 0; seg < nodes.length - 1; seg++) {
      d.checkpointPathIndices.push(d.path.length);
      const a = nodes[seg];
      const dx = nodes[seg + 1].x - a.x;
      const dz = nodes[seg + 1].z - a.z;
      const len = Math.sqrt(dx * dx + dz * dz);
      if (len < 0.001) continue;
      const steps = Math.max(1, Math.floor(len / this.waypointStep));
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        d.path.push({ x: a.x + dx * t, z: a.z + dz * t });
      }
    }
    d.path.push({ x: nodes[0].x, z: nodes[0].z });
  }

  /** How many waypoints either side of a corner to measure its turn over. */
  get _curveWindow() {
    return Math.max(2, Math.round(this.curveWindowUnits / this.waypointStep));
  }

  /**
   * Per-driver "racing line" variety: without this every AI drives the exact
   * same pixel-perfect line, since the rest of the bake is deterministic. A
   * gentle sideways wander on straights, plus a per-driver bias toward the
   * inside (tight) or outside (wide) of a corner scaled by how sharp it is,
   * breaks that up without needing authored branch geometry. Offsets are
   * computed from the untouched centerline first and applied afterward, so
   * a neighbour's curvature read is never corrupted by an already-shifted
   * point earlier in the same pass.
   */
  _varyLine() {
    const d = this.driver;
    const last = d.path.length - 1;
    // Rolled once per driver and reused on every re-bake, so a per-lap branch
    // re-roll changes the route but not the driver's line character.
    d._lineStyle ??= {
      wanderWavelength: this.wanderWavelengthMin +
        d.random() * (this.wanderWavelengthMax - this.wanderWavelengthMin),
      wanderPhase: d.random() * 2 * Math.PI,
      cornerBias: d.random() * 2 - 1, // -1 = wide, +1 = tight
    };
    const { wanderWavelength, wanderPhase, cornerBias } = d._lineStyle;
    const wanderFreq = (2 * Math.PI) / wanderWavelength;

    const offsets = d.path.slice(0, last).map((curr, i) => {
      const turn = turnAt(d.path, i, this._curveWindow);
      if (!turn) return null;
      const { inX, inZ, outX, outZ, outLen, angle } = turn;

      const rightX = outZ / outLen, rightZ = -(outX / outLen);
      const sharpness = Math.min(angle / this.cornerFullAngle, 1);

      // Signed turn direction: positive = turning left (CCW), so the curve's
      // inside is to the left of travel; negative = right turn, inside right.
      const cross = inX * outZ - inZ * outX;
      const insideSign = cross >= 0 ? 1 : -1;
      const insideX = -insideSign * rightX, insideZ = -insideSign * rightZ;

      // Wander fades out as the corner sharpens, so it doesn't fight the
      // deliberate corner bias right where that bias matters most.
      const wanderAmount = Math.sin(i * this.waypointStep * wanderFreq + wanderPhase)
        * this.wanderAmplitude * (1 - sharpness);
      const cornerAmount = cornerBias * sharpness * this.cornerBiasMax;

      const x = rightX * wanderAmount + insideX * cornerAmount;
      const z = rightZ * wanderAmount + insideZ * cornerAmount;

      // Never wander a waypoint into a wall/curb — drop the offset there.
      const grid = d.worldToGrid(curr.x + x, curr.z + z);
      return d.isBlocked(grid.x, grid.z) ? null : { x, z };
    });

    offsets.forEach((offset, i) => {
      if (!offset) return;
      d.path[i].x += offset.x;
      d.path[i].z += offset.z;
    });
    // Keep the loop-closing duplicate exactly matching the (now offset) start
    // rather than independently wandering — otherwise the lap seams visibly.
    d.path[last].x = d.path[0].x;
    d.path[last].z = d.path[0].z;
  }

  /**
   * Corner target speed from a lateral-grip limit: the fastest the truck can
   * hold this radius without sliding wide. We measure the path's turn angle
   * over a fixed-distance window (independent of how densely the corner was
   * authored) and convert it to a radius, then apply v = pace * sqrt(
   * grip * radius). The grip budget itself tapers from lateralAccel (sweepers)
   * down to lateralAccelSharp (hairpins) by the turn angle — but by the angle
   * over BOTH a local window and a wider "sweep" window, taking whichever reads
   * sharper. A long sweeping corner is locally gentle yet demands sustained
   * grip and drifts wide at sweeper speed, so the wide window pulls its target
   * down. planSpeeds turns these into early braking.
   *
   * The grip budget is also scaled by the painted terrain's real gripMultiplier
   * (relative to BASELINE_GRIP) so corner targets track what the truck can
   * actually carry there — without this, a track painted entirely in a
   * higher-grip surface (e.g. asphalt) bakes corner speeds as if it were still
   * packed dirt, leaving real speed on the table that a player exploits just by
   * driving the physics directly.
   */
  _setCornerSpeeds() {
    const d = this.driver;
    const maxSpeed = this.baseSpeedFactor * d.pace;
    const minSpeed = this.minSpeedFactor * d.pace;
    const tirePace = 1 + CORNER_SPEED_PER_TIRE_LEVEL * (d.truck?.upgrades?.tires ?? 0);
    const win = this._curveWindow;
    // Wider window (~24u) catches sustained curvature.
    const sweepWin = Math.max(win + 1, Math.round(24 / this.waypointStep));

    d.path.forEach((curr, i) => {
      const turn = turnAt(d.path, i, win);
      let speed = maxSpeed;
      let radius = Infinity;
      if (turn && turn.angle > 1e-3) {
        // Circular-arc estimate: tangent turns by `angle` over the arc length
        // spanning the window, so radius = arcLength / angle.
        radius = (turn.inLen + turn.outLen) / turn.angle;
        // Local sharpness (this apex) or sweep sharpness (sustained turn),
        // whichever reads sharper.
        const angle = Math.max(turn.angle, turnAt(d.path, i, sweepWin)?.angle ?? 0);
        const sharpness = Math.min(angle / GRIP_TAPER_ANGLE, 1);
        const baseGrip = this.lateralAccel + (this.lateralAccelSharp - this.lateralAccel) * sharpness;
        const terrainFactor = cornerGripFactor(d.terrainManager?.getTerrainAt({ x: curr.x, z: curr.z }));
        speed = d.pace * tirePace * Math.sqrt(baseGrip * terrainFactor * radius);
      }
      curr.cornerSpeed = Math.max(minSpeed, Math.min(maxSpeed, speed));
      // Cached for the look-ahead: how tightly the path curls here (see findLookAheadPoint).
      curr.radius = radius;
    });
  }

  /** Store each waypoint's distance and heading to the next one. */
  _measureSegments() {
    const { path } = this.driver;
    for (let i = 0; i < path.length - 1; i++) {
      const a = path[i];
      const dx = path[i + 1].x - a.x, dz = path[i + 1].z - a.z;
      a.segLen = Math.sqrt(dx * dx + dz * dz);
      a.heading = Math.atan2(dx, dz);
    }
    const last = path[path.length - 1];
    last.segLen = 0;
    last.heading = path[path.length - 2]?.heading ?? 0;
  }

  /** The waypoint closest to `point`, of those `accept` allows. Index -1 if none. */
  _nearestWaypoint(point, accept = null) {
    let index = -1;
    let distSq = Infinity;
    this.driver.path.forEach((p, i) => {
      const dx = p.x - point.x, dz = p.z - point.z;
      const candidate = dx * dx + dz * dz;
      if (candidate < distSq && (!accept || accept(p))) {
        distSq = candidate;
        index = i;
      }
    });
    return { index, distSq };
  }

  /**
   * Aim for the gates this lap's route runs through: of a step's alternatives,
   * whichever the racing line passes closest to. Joker gates only count on a lap
   * that takes the Joker branch.
   */
  _pickGates() {
    const d = this.driver;
    d.checkpoints = d.checkpoints.map(cp => {
      if (!cp.alternatives) return cp;
      let best = cp;
      let bestDistSq = this._nearestWaypoint(cp).distSq;
      for (const alt of cp.alternatives) {
        if (alt.jokerLap && !d.jokerMode) continue;
        const { distSq } = this._nearestWaypoint(alt);
        if (distSq < bestDistSq) { best = alt; bestDistSq = distSq; }
      }
      return best;
    });
  }

  /**
   * How far off a gate's centre the racing line actually crosses its plane.
   * The checkpoint steer-through guidance uses this to stay out of the way:
   * when the authored line already threads the gate, overriding the steering
   * with a "drive at the gate centre" target just drags the truck off its line
   * (badly so when the gate is offset from the apex of a corner).
   */
  _gateLineOffset(cp, anchor) {
    const { path } = this.driver;
    const fwdX = Math.sin(cp.heading), fwdZ = Math.cos(cp.heading);
    const perpX = fwdZ, perpZ = -fwdX;

    const from = Math.max(0, anchor - GATE_CROSS_SEARCH);
    const to = Math.min(path.length - 2, anchor + GATE_CROSS_SEARCH);

    let best = Infinity;
    for (let i = from; i <= to; i++) {
      const a = path[i];
      const b = path[i + 1];
      const alongA = (a.x - cp.x) * fwdX + (a.z - cp.z) * fwdZ;
      const alongB = (b.x - cp.x) * fwdX + (b.z - cp.z) * fwdZ;
      if ((alongA < 0) === (alongB < 0)) continue; // no plane crossing here

      const t = Math.abs(alongA) / (Math.abs(alongA) + Math.abs(alongB) || 1);
      const cx = a.x + (b.x - a.x) * t;
      const cz = a.z + (b.z - a.z) * t;
      best = Math.min(best, Math.abs((cx - cp.x) * perpX + (cz - cp.z) * perpZ));
    }
    return best;
  }

  /**
   * The waypoint a truck at `start` should join the line at. On a wide starting
   * grid a lateral slot can sit geometrically closer to a different loop of
   * track (e.g. a hairpin curling back past the start) than to the correct spot
   * on the start straight — pure nearest-distance then locks the AI onto that
   * wrong index and it drives backward to join it. So only waypoints the truck
   * is facing along count, unless there are none.
   */
  _startIndex(start) {
    if (typeof start.heading === 'number') {
      const fwdX = Math.sin(start.heading), fwdZ = Math.cos(start.heading);
      const { index } = this._nearestWaypoint(start, p =>
        Math.sin(p.heading) * fwdX + Math.cos(p.heading) * fwdZ > 0.5);
      if (index >= 0) return index;
    }
    return Math.max(0, this._nearestWaypoint(start).index);
  }

  /**
   * Target speed at each waypoint: its corner speed, held down at jumps the rival
   * remembers going wrong (AIJumpMemory), and low enough to brake for the points after it. The
   * brakes shed speed in proportion to speed (Controls.handleBackwardInput), so
   * full brake loses the same m/s over every metre: the truck's braking stat,
   * scaled by the terrain's grip relative to packed dirt.
   */
  planSpeeds() {
    const d = this.driver;
    const braking = d.truck?.state?.braking ?? 1;
    let next = null;
    for (let i = d.path.length - 1; i >= 0; i--) {
      const curr = d.path[i];
      curr.speed = Math.min(curr.cornerSpeed, d._jumpMemory?.limitAt(curr) ?? Infinity);
      if (next) {
        const dist = Math.hypot(next.x - curr.x, next.z - curr.z);
        const grip = d.terrainManager?.getTerrainAt({ x: curr.x, z: curr.z })?.gripMultiplier ?? BASELINE_GRIP;
        curr.speed = Math.min(curr.speed, next.speed + braking * (grip / BASELINE_GRIP) * dist);
      }
      next = curr;
    }
  }

  /**
   * Where the line runs along the side of a ramp or hill, slide that stretch to
   * the nearest strip a truck can take level. Ground with no level strip in
   * reach (a wide hillside) is left alone.
   */
  _avoidRampEdges() {
    const d = this.driver;
    const path = d.path;
    const layers = d.scene?.metadata?.driveSurfaceManager?.layers;
    if (!layers) return;

    const middle = Math.ceil((EDGE.maxShift + EDGE.margin + EDGE.halfTrack) / EDGE.step);
    const wheel = Math.round(EDGE.halfTrack / EDGE.step);
    const stray = Math.round(EDGE.margin / EDGE.step);

    // Per waypoint: its right-hand direction, and the steepest side slope a
    // truck meets on each strip across the line (index `middle` = on the line).
    let y = d.track.getHeightAt(path[0].x, path[0].z);
    const slices = path.map((p, i) => {
      const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)];
      const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      const rx = (b.z - a.z) / len, rz = -(b.x - a.x) / len;
      // Sampled from the line's own height, so a deck above or below is ignored.
      const heightAt = (o) => layers.sample(p.x + rx * o, p.z + rz * o, y + 1)?.y ?? y;
      y = heightAt(0);
      const heights = Array.from({ length: 2 * middle + 1 }, (_, k) => heightAt((k - middle) * EDGE.step));
      const tilt = heights.map((_, k) => Math.abs((heights[k + wheel] ?? NaN) - heights[k - wheel]) / (2 * wheel * EDGE.step));
      return { rx, rz, tilt };
    });
    const isLevel = (i, k) => {
      for (let j = k - stray; j <= k + stray; j++) if (!(slices[i].tilt[j] <= EDGE.maxTilt)) return false;
      return true;
    };
    const isFree = (i, shift) => {
      const grid = d.worldToGrid(path[i].x + slices[i].rx * shift, path[i].z + slices[i].rz * shift);
      return !d.isBlocked(grid.x, grid.z);
    };

    const shifts = new Array(path.length).fill(0);
    for (let i = 0; i < path.length; i++) {
      if (isLevel(i, middle)) continue;
      // The whole stretch moves together, bridging short level gaps.
      let end = i;
      for (let j = i + 1; j < path.length && j <= end + EDGE.ease; j++) if (!isLevel(j, middle)) end = j;
      const from = i - EDGE.ease, to = end + EDGE.ease;
      const easeAt = (j) => Math.min(1, 1 - (i - j) / EDGE.ease, 1 - (j - end) / EDGE.ease);

      const works = (shift) => {
        for (let j = i; j <= end; j++) if (!isLevel(j, middle + shift / EDGE.step)) return false;
        for (let j = from; j <= to; j++) if (!isFree(j, shift * easeAt(j))) return false;
        return true;
      };
      if (from >= 0 && to < path.length) {
        search: for (let shift = EDGE.step; shift <= EDGE.maxShift; shift += EDGE.step) {
          for (const side of [shift, -shift]) {
            if (!works(side)) continue;
            for (let j = from; j <= to; j++) {
              const eased = side * easeAt(j);
              if (Math.abs(eased) > Math.abs(shifts[j])) shifts[j] = eased;
            }
            break search;
          }
        }
      }
      i = end;
    }

    shifts.forEach((shift, i) => {
      path[i].x += slices[i].rx * shift;
      path[i].z += slices[i].rz * shift;
    });
  }

  onCheckpointPassed(checkpointIndex, currentPosition) {
    void currentPosition;
    const d = this.driver;
    d.lastCheckpointPassed = checkpointIndex;
    d.currentCheckpointTarget = checkpointIndex % d.checkpoints.length;
  }

  loadTelemetry(waypoints) {
    const d = this.driver;
    if (!waypoints || waypoints.length === 0) {
      d._usingTelemetry = false;
      console.debug("[AIDriver] No telemetry; using authored/checkpoint path.");
      return;
    }

    d.path = waypoints;
    this._measureSegments();
    d.currentPathIndex = 0;
    d._usingTelemetry = true;
    console.debug(`[AIDriver] Telemetry path loaded: ${waypoints.length} waypoints.`);
    if (d.debugEnabled && d.scene) {
      d.updateDebugVisualization();
    }
  }

  findLookAheadPoint(position) {
    const d = this.driver;
    if (d.path.length === 0) return null;

    const n = d.path.length;

    // The next required checkpoint's spot on the racing line caps how far the
    // *closest-point search* may advance while that gate is still ahead of us
    // this lap. That is what stops progress jumping across a tight loop to a
    // later part of the path (which skipped the checkpoint inside the loop).
    // The cap releases as soon as the checkpoint is physically passed
    // (currentCheckpointTarget advances) or it is behind us in path order.
    //
    // It deliberately does NOT cap the aim point any more. Pinning the aim to
    // the gate collapsed the effective look-ahead to zero as the truck arrived,
    // and pure pursuit with a vanishing look-ahead has unbounded gain: the truck
    // reached the gate with no anticipation of the corner past it, then snapped
    // to full lock. Walking the aim on past the gate still follows the path (it
    // is an arc-length walk, not a straight line), so the loop-skip it guarded
    // against is already covered by the index cap above plus the miss-detect
    // respawn in AICheckpointGuidanceController.
    const gateIndex = d.checkpointNearestPathIndex?.[d.currentCheckpointTarget];
    const gateCap = Number.isInteger(gateIndex) && gateIndex >= d.currentPathIndex
      ? gateIndex
      : null;

    let closestIndex = d.currentPathIndex;
    let closestDist = Infinity;

    const start = Math.max(0, d.currentPathIndex - this.lookBack);
    let end = Math.min(n - 1, d.currentPathIndex + this.lookAhead);
    if (gateCap !== null) end = Math.min(end, gateCap);

    for (let i = start; i <= end; i++) {
      const waypoint = d.path[i];
      const dx = position.x - waypoint.x;
      const dz = position.z - waypoint.z;
      const dist = dx * dx + dz * dz;
      if (dist < closestDist) {
        closestDist = dist;
        closestIndex = i;
      }
    }

    d.currentPathIndex = closestIndex;

    // Shrink the look-ahead toward the tightest path radius *near the truck*. A
    // fixed long look-ahead on a sustained sweeper aims across the arc, so the
    // truck under-turns and runs wide; matching it to the radius keeps the aim
    // on the line.
    //
    // The scan window has to stay local, though. Scanning the full look-ahead
    // meant a hairpin still ~20u away collapsed the aim point back to ~8u —
    // which lands on the *straight approach*, where the heading error is ~0. So
    // the AI drove straight at the corner and only turned in once the corner was
    // under it, overshooting and needing a big oversteer save. Limiting the scan
    // to `radiusScanDistance` keeps the aim long while a corner is still ahead,
    // so the aim point reaches into the corner and turn-in starts early; the
    // shrink then engages once the truck is actually at the arc.
    //
    // Radius is cached on the path by _setCornerSpeeds; telemetry paths lack
    // it, so we keep the full distance there.
    let adaptiveLookAhead = d.lookAheadDistance;
    const scanDist = Math.min(this.radiusScanDistance, d.lookAheadDistance);
    const scan = Math.max(1, Math.round(scanDist / (this.waypointStep || 3)));
    let minRadius = Infinity;
    for (let i = closestIndex; i < Math.min(n, closestIndex + scan); i++) {
      const r = d.path[i].radius;
      if (typeof r === 'number' && r < minRadius) minRadius = r;
    }
    if (Number.isFinite(minRadius)) {
      adaptiveLookAhead = Math.max(this.minLookAhead, Math.min(d.lookAheadDistance, minRadius));
    }

    const endIndex = n - 1;

    let accumulatedDist = 0;
    for (let i = closestIndex; i < endIndex; i++) {
      const p1 = d.path[i];
      const p2 = d.path[i + 1];
      const segmentDist = p1.segLen ?? Math.sqrt((p2.x - p1.x) ** 2 + (p2.z - p1.z) ** 2);

      if (accumulatedDist + segmentDist >= adaptiveLookAhead) {
        const t = (adaptiveLookAhead - accumulatedDist) / segmentDist;
        return {
          x: p1.x + (p2.x - p1.x) * t,
          z: p1.z + (p2.z - p1.z) * t,
        };
      }

      accumulatedDist += segmentDist;
    }

    if (d.currentPathIndex >= d.path.length - 10) {
      d.currentPathIndex = 0;
      return d.path[0];
    }

    return d.path[d.path.length - 1];
  }

  /**
   * Scan path ahead and return max heading delta (radians) over a distance window.
   */
  scanPathCurvature(fromIndex, maxDistance) {
    const d = this.driver;
    let accumulated = 0;
    let maxAngle = 0;
    for (let i = fromIndex; i < d.path.length - 2; i++) {
      const p0 = d.path[i];
      const p1 = d.path[i + 1];
      const p2 = d.path[i + 2];
      const segLen = Math.sqrt((p1.x - p0.x) ** 2 + (p1.z - p0.z) ** 2);
      accumulated += segLen;
      if (accumulated > maxDistance) break;

      const angle1 = Math.atan2(p1.x - p0.x, p1.z - p0.z);
      const angle2 = Math.atan2(p2.x - p1.x, p2.z - p1.z);
      let delta = Math.abs(angle2 - angle1);
      if (delta > Math.PI) delta = 2 * Math.PI - delta;
      if (delta > maxAngle) maxAngle = delta;
    }
    return maxAngle;
  }
}
