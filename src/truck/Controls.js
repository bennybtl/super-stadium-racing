import { Vector3 } from "@babylonjs/core";
import { projectOnPlane } from "./surface-math.js";
import { GROUNDEDNESS } from "../constants.js";
import { lerp, smoothstep } from "../utils/math-utils.js";

const UP = new Vector3(0, 1, 0);

/**
 * Number of "gears". The [0, maxSpeed] range is split into this many equal
 * speed bands; acceleration drops by a fifth each band, so higher gears pull weaker and
 * the top gear takes the longest to climb through. Overridable per vehicle via
 * `state.gearCount`.
 */
const GEAR_COUNT = 4;

/**
 * Soft speed cap: holding throttle can push past maxSpeed up to this multiple,
 * but very slowly (one gear weaker than the top gear), before a hard ceiling.
 */
export const SOFT_CAP_FACTOR = 1.2;

/**
 * Terrain grip (see TERRAIN_TYPES) at which `braking` acts at face value: packed
 * dirt. Brakes bite harder on grippier ground and fade on slicker ground.
 */
const BRAKE_REF_GRIP = 2.0;

// ─── Power oversteer / launch break ─────────────────────────────────────────
/** How strongly throttle overwhelms tire grip from low speed (0 = off). */
const THROTTLE_BREAK_STRENGTH = 0.9;
/** The launch break fades to zero by this fraction of maxSpeed — it's a
 *  low-speed effect; above it the normal speed-based drift takes over. */
const LOW_SPEED_BREAK_RATIO = 0.7;
/** Cap on how much grip the power break may remove (keep some control). */
const MAX_THROTTLE_BREAK = 0.85;
/** Exp smoothing rate (s⁻¹) for throttleBreak — pressing/releasing throttle
 *  ramps the power break in/out (~63% in 125 ms) instead of stepping grip. */
const THROTTLE_BREAK_SMOOTHING_RATE = 8;

/**
 * Exponential bleed-off rate (s⁻¹) for yaw momentum once airborne. The truck
 * keeps the yaw rate it had at takeoff and eases it toward zero instead of
 * snapping to a dead stop — at ~2/s the spin fades to ~10% over roughly a second.
 */
const YAW_AIRBORNE_DECAY = 2.0;

// ─── Steering easing ─────────────────────────────────────────────────────────
/** How fast steering ramps toward full lock when a key is pressed (per second).
 *  4 ≈ 0 → full lock in 0.25s. Small taps only apply partial steering, which
 *  removes the twitchiness of instant full-rate turn-in. */
const STEER_RAMP_UP = 4;
/** How fast steering returns to center on release (per second). Faster than
 *  ramp-up so letting go straightens out promptly. */
const STEER_RAMP_DOWN = 7;

// ─── Steering authority vs. speed ───────────────────────────────────────────
// One curve for "how much of turnSpeed is available right now", computed once
// in calculateSpeedFactors(). Replaces two previously-separate speed-based
// multipliers (a stationary-spin ramp applied at delta-application time, and
// a flat high-speed understeer term applied earlier) that both scaled the
// same quantity and had to be tuned against each other. Authority rises from
// zero at a dead stop (no rotation in place) to its 1.0 peak by
// rampSpeed·maxSpeed — fast, so low/moderate-speed steering feels sharp well
// before top speed — then eases toward topSpeedAuthority by maxSpeed. Both
// come from state.rampSpeed / state.topSpeedAuthority (defaults in
// Truck.createState).

// ─── Weight-transfer steering / grip feel ────────────────────────────────────
// Gains in calculateSpeedFactors(). All scale with speedRatio; the throttle/brake
// ones also scale with the vehicle's `weightTransfer` stat. These are the primary
// "how does it corner" feel knobs — tweak here rather than in the formula.

/** Added understeer under throttle (weight shifts rearward, front lightens). */
const THROTTLE_UNDERSTEER_GAIN = 0.10;
/** Oversteer under braking (weight shifts forward, rear lightens). */
const BRAKE_OVERSTEER_GAIN = 0.15;
/** Exp rates (s⁻¹) for weight rolling between axles. Onset is fast — a brake
 *  tap must spike the rear unload almost immediately or the classic tap-to-
 *  drift entry stops working (a ~100 ms tap reaches ~90% at 22/s). Settling
 *  back on release is slower: that direction is where grip returning as a
 *  step used to feel jarring, so it ramps instead. */
const WEIGHT_SHIFT_ONSET_RATE = 22;
const WEIGHT_SHIFT_SETTLE_RATE = 6;
/** Default floor on steer authority after the weight-transfer term is
 *  applied, so a hard throttle understeer moment never removes turn-in
 *  entirely. Follows the base curve down where that sits below this floor
 *  (low speed) — see calculateSpeedFactors. */
const MIN_STEER_AUTHORITY = 0.40;
/** Lateral-grip taper with speed, and its floor (tire limit at speed). */
const LATERAL_GRIP_SPEED_TAPER = 0.30;
const MIN_LATERAL_GRIP_FACTOR = 0.50;
/** Rear-axle unload under throttle / braking, feeding the drift model. */
const THROTTLE_REAR_UNLOAD = 0.25;
const BRAKE_REAR_UNLOAD = 0.60;
/** Floor on rear traction factor. */
const MIN_REAR_TRACTION = 0.30;
/** Power-oversteer surface-looseness map: looseness = GAIN/grip − BIAS, clamped 0..1. */
const SURFACE_LOOSE_GAIN = 3.4;
const SURFACE_LOOSE_BIAS = 0.9;
const SURFACE_LOOSE_MIN_GRIP = 0.15;

/**
 * Share of turnSpeed, grip and throttle break that reaches the wheels at full
 * contact. All handling was tuned while flat ground read 0.39 "grounded"; this
 * keeps those numbers valid now that full contact reads 1.
 */
const CONTACT_SCALE = 0.39;

// ─── Handbrake ──────────────────────────────────────────────────────────────
// Lets the player start a slide on purpose: the rear lets go, the truck swings
// harder and scrubs speed. Only works from a forward roll; `state.handbrake`
// (0..1) is how much of it is in effect.
export const HANDBRAKE = {
  fadeLowSpeed: 3,   // m/s — no effect at or below this…
  fadeHighSpeed: 10, // …full effect from here up
  onsetRate: 15,     // s⁻¹ — how fast it bites
  releaseRate: 6,    // s⁻¹ — how fast grip comes back on release
  steerBoost: 0.6,   // extra turn rate at full effect
  slideDecay: 1.5,   // s⁻¹ — sideways speed dies no faster than this while held
  drag: 0.6,         // s⁻¹ — forward speed lost on packed dirt (scales with grip)
};

/**
 * Handles input processing and acceleration/braking
 */
export class Controls {
  constructor(state) {
    this.state = state;
    this._forward = new Vector3();
    this._surfaceFwd = new Vector3();
    this.reset();
  }

  /** Forget the eased inputs and collision lockouts, as for a truck just placed. */
  reset() {
    this.state.noDriveTimer = 0;
    this.state.noSteerTimer = 0;
    this.brakingToStop = false; // Track if we're holding brake at stop
    this.lastBackInput = false;  // Track back button state
    this._yawRate = 0; // last applied heading change rate (rad/s), carried when airborne
    this._steerAmount = 0; // eased steering position, -1 (left) .. 1 (right)
    this._throttleBreak = 0; // smoothed power-oversteer break, 0..MAX_THROTTLE_BREAK
    this.state.handbrake = 0; // how much handbrake is in effect, 0..1
    this._loadShift = 0; // smoothed weight-transfer direction, -1 (front/brake) .. 1 (rear/throttle)
  }

  updateSteering(input, effectiveTurnSpeed, controlGroundedness, deltaTime) {
    if (controlGroundedness > GROUNDEDNESS.STEER) {
      // Invert steering when reversing so the truck turns the natural direction
      this._forward.set(Math.sin(this.state.heading), 0, Math.cos(this.state.heading));
      const fwdSpeed = this.state.velocity.dot(this._forward);
      // (not mid-handbrake turn: there the truck is spinning, not reversing).
      const steerSign = fwdSpeed < 0 && !(this.state.handbrake > 0) ? -1 : 1;

      // After a head-on collision the truck bounces straight back; ignore steering
      // during that window so held input can't curve the rebound off-line.
      const steerSuppressed = this.state.noSteerTimer > 0;

      // Ease the steer amount toward the input target so turn-in ramps up
      // instead of snapping to full rate; taps produce small corrections.
      // Analog steer (-1..1) when the input supplies it (AI); otherwise derive
      // from the left/right keys, so the human keyboard path is unchanged.
      const steerTarget = steerSuppressed
        ? 0
        : (typeof input.steer === 'number'
            ? Math.max(-1, Math.min(1, input.steer))
            : (input.right ? 1 : 0) - (input.left ? 1 : 0));
      const rampRate = steerTarget === 0 ? STEER_RAMP_DOWN : STEER_RAMP_UP;
      const maxStep = rampRate * this.state.steerRampScale * deltaTime;
      const diff = steerTarget - this._steerAmount;
      this._steerAmount += Math.max(-maxStep, Math.min(maxStep, diff));

      // Snap steering dead-center while suppressed so heading holds through the bounce.
      if (steerSuppressed) this._steerAmount = 0;

      const delta = steerSign * effectiveTurnSpeed * controlGroundedness * deltaTime * this._steerAmount;
      this.state.heading += delta;

      // Remember the rate so it can carry over the moment the wheels leave the
      // ground — unscaled by contact, which fades over the last steps before that.
      this._yawRate = steerSign * effectiveTurnSpeed * this._steerAmount;
    } else {
      // Airborne: no steering authority, but let the yaw momentum from takeoff
      // continue and bleed off so a turn-in-progress eases out instead of stopping dead.
      this.state.heading += this._yawRate * deltaTime;
      this._yawRate *= Math.exp(-YAW_AIRBORNE_DECAY * deltaTime);
    }
  }

  updateAcceleration(input, forward, controlGroundedness, deltaTime, terrainGripMultiplier = BRAKE_REF_GRIP) {
    // Boost is treated as its own propulsion source: if active, keep driving
    // forward even when throttle is released (unless player/AI is braking).
    const boostProvidesThrottle = (this.state.boostActive || this.state.speedBoostActive) && !input.back;

    // Throttle signal (0..1) exposed for effects that key off the gas rather than
    // speed, e.g. the dirt rooster tail. Set every frame, before the grounded
    // gate below, so it never goes stale mid-air.
    this.state.throttle = (input.forward || boostProvidesThrottle) ? 1 : 0;

    if (controlGroundedness <= GROUNDEDNESS.STEER) return;

    // Clear brake-to-stop flag when back button is released
    if (!input.back && this.lastBackInput) {
      this.brakingToStop = false;
    }
    this.lastBackInput = input.back;

    if (input.forward || boostProvidesThrottle) {
      this.brakingToStop = false; // Clear if accelerating forward
      this.handleForwardInput(forward, deltaTime);
    } else if (input.back) {
      this.handleBackwardInput(forward, deltaTime, input.brake, terrainGripMultiplier);
    }

    if (this.state.handbrake > 0) this._applyHandbrakeDrag(forward, deltaTime, terrainGripMultiplier);
  }

  /** Locked rear wheels scrub speed along the heading; the slide itself is DriftPhysics' job. */
  _applyHandbrakeDrag(forward, deltaTime, terrainGripMultiplier) {
    const dir = this._surfaceDriveDir(forward);
    const v = this.state.velocity;
    const rate = HANDBRAKE.drag * this.state.handbrake * (terrainGripMultiplier / BRAKE_REF_GRIP);
    const lost = v.dot(dir) * (1 - Math.exp(-rate * deltaTime));
    v.x -= dir.x * lost;
    v.y -= dir.y * lost;
    v.z -= dir.z * lost;
  }

  /** Ease `state.handbrake` toward the key. It bites only from a forward roll, but
   *  once biting it holds through a spin, until the truck is nearly stopped. */
  _updateHandbrake(input, speed, fwdSpeed, controlGroundedness, deltaTime) {
    const current = this.state.handbrake;
    const held = !!input.handbrake && controlGroundedness > GROUNDEDNESS.STEER && (current > 0 || fwdSpeed > 0);
    const target = held ? smoothstep(HANDBRAKE.fadeLowSpeed, HANDBRAKE.fadeHighSpeed, speed) : 0;
    if (current === target) return;
    const rate = target > current ? HANDBRAKE.onsetRate : HANDBRAKE.releaseRate;
    const next = current + (target - current) * (1 - Math.exp(-rate * deltaTime));
    this.state.handbrake = target === 0 && next < 0.01 ? 0 : next;
  }

  /** Drive direction: heading projected onto the surface tangent plane so engine
   *  force follows the slope. Writes into and returns the reusable _surfaceFwd. */
  _surfaceDriveDir(forward) {
    const normal = this.state.surfaceNormal ?? UP;
    return projectOnPlane(this._surfaceFwd, forward, normal, forward);
  }

  handleForwardInput(forward, deltaTime) {
    if (this.state.noDriveTimer > 0) {
      // Currently in no-drive cooldown (e.g. after head-on collision), skip applying drive force
      return;
    }
    const accelDir = this._surfaceDriveDir(forward);

    const forwardSpeed = this.state.velocity.dot(forward);

    if (forwardSpeed < -1.5) {
      // Moving backward - brake and reverse direction
      const brakeScale = -5 * deltaTime;
      this.state.velocity.x += this.state.velocity.x * brakeScale;
      this.state.velocity.y += this.state.velocity.y * brakeScale;
      this.state.velocity.z += this.state.velocity.z * brakeScale;

      const accel = this.state.acceleration * 2 * deltaTime;
      this.state.velocity.x += accelDir.x * accel;
      this.state.velocity.y += accelDir.y * accel;
      this.state.velocity.z += accelDir.z * accel;
    } else {
      // Apply boost multipliers if active
      const baseAccel = this.getEffectiveAcceleration();
      const maxSpeed = this.getEffectiveMaxSpeed();
      const gearCount = Math.max(1, this.state.gearCount ?? GEAR_COUNT);

      // Gear model: split [0, maxSpeed] into `gearCount` bands and cut the
      // acceleration by a fifth each band, so higher gears pull progressively weaker and
      // the top gear takes the longest to reach.
      const ratio = maxSpeed > 0 ? Math.max(0, forwardSpeed) / maxSpeed : 0;
      let gear = Math.min(gearCount - 1, Math.floor(ratio * gearCount));
      // Soft cap: once past maxSpeed, keep accelerating but one gear weaker than
      // the top gear, crawling toward the SOFT_CAP_FACTOR × maxSpeed ceiling.
      if (forwardSpeed >= maxSpeed) gear = gearCount;
      const accelMult = Math.pow(0.8, gear);

      const accel = baseAccel * accelMult * deltaTime;
      this.state.velocity.x += accelDir.x * accel;
      this.state.velocity.y += accelDir.y * accel;
      this.state.velocity.z += accelDir.z * accel;

      // Hard ceiling at the soft-cap limit (maxSpeed × SOFT_CAP_FACTOR).
      const ceiling = maxSpeed * SOFT_CAP_FACTOR;
      const speedSq =
        this.state.velocity.x * this.state.velocity.x +
        this.state.velocity.y * this.state.velocity.y +
        this.state.velocity.z * this.state.velocity.z;
      if (speedSq > ceiling * ceiling) {
        const invLen = ceiling / Math.sqrt(speedSq);
        this.state.velocity.x *= invLen;
        this.state.velocity.y *= invLen;
        this.state.velocity.z *= invLen;
      }
    }
  }

  // brakeIntensity (0-1) scales braking g-force for AI drivers trimming toward
  // a target speed (see AIThrottleController) — full lock by default so player
  // input (which has no analog value) keeps its existing binary brake feel.
  handleBackwardInput(forward, deltaTime, brakeIntensity = 1, terrainGripMultiplier = BRAKE_REF_GRIP) {
    const accelDir = this._surfaceDriveDir(forward);

    const forwardSpeed = this.state.velocity.dot(forward);
    const speed = this.state.velocity.length();

    if (forwardSpeed > 0.5) {
      // Moving forward - apply brakes, as hard as the ground lets the tires hold
      const brakeGrip = terrainGripMultiplier / BRAKE_REF_GRIP;
      const brakeScale = -this.state.braking * brakeGrip * brakeIntensity * deltaTime;
      this.state.velocity.x += this.state.velocity.x * brakeScale;
      this.state.velocity.y += this.state.velocity.y * brakeScale;
      this.state.velocity.z += this.state.velocity.z * brakeScale;
      
      // Mark that we're braking to stop
      if (speed < 2) {
        this.brakingToStop = true;
      }
    } else if (speed < 0.3 && this.brakingToStop) {
      // Holding brake at stop - prevent any movement
      this.state.velocity.scaleInPlace(0);
      
      // Don't start reversing until brake is released and pressed again
      // (this state will be cleared when back input is released)
    } else if (!this.brakingToStop) {
      // Released brake after stop - now can accelerate backward
      const accel = this.state.acceleration * -2.5 * deltaTime;
      this.state.velocity.x += accelDir.x * accel;
      this.state.velocity.y += accelDir.y * accel;
      this.state.velocity.z += accelDir.z * accel;
      
      const reverseSpeed = this.state.velocity.dot(forward);
      if (reverseSpeed < this.state.maxReverseSpeed) {
        // Strip only the excess along-heading component so vertical/lateral
        // velocity (bounce, gravity, spring) survives the cap — zeroing the
        // whole vector here wiped upward velocity on every bounce, causing the
        // truck to slowly sink into rough terrain while holding reverse.
        const excess = reverseSpeed - this.state.maxReverseSpeed;
        this.state.velocity.x -= forward.x * excess;
        this.state.velocity.z -= forward.z * excess;
      }
    }
  }

  /** Eased steering position, -1 (left) .. 1 (right). */
  get steerAmount() {
    return this._steerAmount;
  }

  set steerAmount(amount) {
    this._steerAmount = amount;
  }

  /** Count down the head-on-collision drive/steer lockouts (sim seconds). */
  updateLockouts(deltaTime) {
    if (this.state.noDriveTimer > 0) this.state.noDriveTimer = Math.max(0, this.state.noDriveTimer - deltaTime);
    if (this.state.noSteerTimer > 0) this.state.noSteerTimer = Math.max(0, this.state.noSteerTimer - deltaTime);
  }

  updateBoost(deltaTime) {
    if (this.state.boostActive) {
      this.state.boostTimer -= deltaTime;
      if (this.state.boostTimer <= 0) {
        this.state.boostActive = false;
        this.state.boostTimer = 0;
      }
    }
    // Speed-boost zones arm a separate, timed boost that lingers after the truck
    // leaves the zone. While inside, the game loop re-arms speedBoostTimer.
    if (this.state.speedBoostActive) {
      this.state.speedBoostTimer -= deltaTime;
      if (this.state.speedBoostTimer <= 0) {
        this.state.speedBoostActive = false;
        this.state.speedBoostTimer = 0;
        this.state.speedBoostSpeedMult = 1;
        this.state.speedBoostAccelMult = 1;
      }
    }
  }

  /**
   * How much of turnSpeed is available at this speedRatio, before the
   * weight-transfer term. Rises from 0 at a dead stop to a 1.0 peak by
   * rampSpeed·maxSpeed, then eases toward topSpeedAuthority by maxSpeed.
   */
  _steerAuthority(speedRatio) {
    const { rampSpeed, topSpeedAuthority } = this.state;

    return speedRatio <= rampSpeed
      ? smoothstep(0, rampSpeed, speedRatio)
      : lerp(1, topSpeedAuthority, smoothstep(rampSpeed, 1, speedRatio));
  }

  getEffectiveAcceleration() {
    const nitro = this.state.boostActive ? this.state.boostAccelMult : 1.0;
    const zone  = this.state.speedBoostActive ? this.state.speedBoostAccelMult : 1.0;
    return this.state.acceleration * nitro * zone;
  }

  getEffectiveMaxSpeed() {
    const nitro = this.state.boostActive ? this.state.boostSpeedMult : 1.0;
    const zone  = this.state.speedBoostActive ? this.state.speedBoostSpeedMult : 1.0;
    const base = this.state.maxSpeed * nitro * zone * this.state.rubberBandSpeedMult;
    // Inside a slow zone the truck cannot accelerate past the zone limit, which
    // scales with the zone's slow strength (see DriveMode.applySlowZones).
    if (this.state.slowZoneActive) {
      const slowFraction = Math.min(1, (this.state.slowZoneActive.slowStrength ?? 3) / 10);
      return Math.min(base, this.state.maxSpeed * (1 - slowFraction));
    }
    return base;
  }

  calculateSpeedFactors(speed, terrainGripMultiplier, controlGroundedness, input, deltaTime = 1 / 60) {
    const speedRatio = Math.min(speed / this.state.maxSpeed, 1);
    const contact = controlGroundedness * CONTACT_SCALE;

    // Detect acceleration state for weight-transfer model.
    this._forward.set(Math.sin(this.state.heading), 0, Math.cos(this.state.heading));
    const fwdSpeed = this.state.velocity.dot(this._forward);
    this._updateHandbrake(input, speed, fwdSpeed, controlGroundedness, deltaTime);
    const isAccelerating = !!input.forward && fwdSpeed >= -0.5;
    const isDecelerating = !!input.back    && fwdSpeed >  0.5;

    // Weight transfer:
    //   Throttle on  → weight shifts to rear  → front loses grip → understeer,
    //                  and drive torque can still break the rear loose (mild).
    //   Brake on     → weight shifts to front → rear unloads → oversteer + big
    //                  rear traction loss.
    //   Coasting     → neutral, just the mild speed-based tapers for tire limits.
    // One signed, smoothed load-shift value (+rear/−front) feeds BOTH the
    // steering factor and the rear traction factor, so the steering model and
    // the drift model cannot disagree about where the weight is; the easing
    // rolls the load over on pedal changes instead of stepping both factors.
    // Magnitude scales with speed and the vehicle's weightTransfer stat.
    const wt = this.state.weightTransfer;
    const shiftTarget = isAccelerating ? 1 : isDecelerating ? -1 : 0;
    // Pedal pressed (or switched) → fast onset; pedals released → slow settle.
    const shiftRate = shiftTarget === 0 ? WEIGHT_SHIFT_SETTLE_RATE : WEIGHT_SHIFT_ONSET_RATE;
    const lsf = 1 - Math.exp(-shiftRate * deltaTime);
    this._loadShift += (shiftTarget - this._loadShift) * lsf;
    const load = this._loadShift * speedRatio * wt;
    const rearLoad  = Math.max(0, load);  // rearward shift (throttle)
    const frontLoad = Math.max(0, -load); // forward shift (braking)

    const baseAuthority = this._steerAuthority(speedRatio);
    // Floor scales down with the curve itself: at low speed the base authority
    // is under MIN_STEER_AUTHORITY (0 at a dead stop), so the weight-transfer
    // term is floored against the curve there rather than the default value.
    const steerAuthority = Math.max(Math.min(MIN_STEER_AUTHORITY, baseAuthority),
      baseAuthority
        - rearLoad * THROTTLE_UNDERSTEER_GAIN
        + frontLoad * BRAKE_OVERSTEER_GAIN);
    const effectiveTurnSpeed = this.state.turnSpeed * steerAuthority * CONTACT_SCALE
      * (1 + HANDBRAKE.steerBoost * this.state.handbrake);

    const lateralGripFactor = Math.max(MIN_LATERAL_GRIP_FACTOR, 1 - speedRatio * LATERAL_GRIP_SPEED_TAPER);
    const effectiveGrip = this.state.grip * lateralGripFactor * terrainGripMultiplier * contact * this.state.plantedness;

    const rearTractionFactor = Math.max(MIN_REAR_TRACTION,
      1.0 - rearLoad * THROTTLE_REAR_UNLOAD - frontLoad * BRAKE_REAR_UNLOAD);

    // Power oversteer / launch break: a high-power engine overwhelms tire grip
    // from low speed — strongest at a standstill and on low-grip surfaces, fading
    // out as speed builds (where the normal speed-based drift takes over). Kept
    // SEPARATE from rearTractionFactor so it doesn't disturb the throttle/brake
    // classification in the drift model; handed to applyGripAndDrift directly.
    //   surfaceLoose: ~0 on grippy asphalt (3.8), ~0.8 on packed dirt (2.0),
    //                 saturating to 1 on loose/muddy surfaces.
    const lowSpeedFactor = Math.max(0, 1 - speedRatio / LOW_SPEED_BREAK_RATIO);
    const surfaceLoose = Math.max(0, Math.min(1,
      SURFACE_LOOSE_GAIN / Math.max(SURFACE_LOOSE_MIN_GRIP, terrainGripMultiplier) - SURFACE_LOOSE_BIAS));
    const throttleBreakTarget = isAccelerating
      ? Math.min(MAX_THROTTLE_BREAK, lowSpeedFactor * surfaceLoose * THROTTLE_BREAK_STRENGTH * wt * contact)
      : 0;
    // Ease toward the target so key presses/releases ramp the break instead of
    // stepping the grip multiplier (and the drift-speed gate it also feeds).
    const tbf = 1 - Math.exp(-THROTTLE_BREAK_SMOOTHING_RATE * deltaTime);
    this._throttleBreak += (throttleBreakTarget - this._throttleBreak) * tbf;

    return { effectiveTurnSpeed, effectiveGrip, rearTractionFactor, throttleBreak: this._throttleBreak };
  }
}
