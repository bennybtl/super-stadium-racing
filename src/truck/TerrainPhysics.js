import { Vector3 } from "@babylonjs/core";
import { GROUNDEDNESS } from "../constants.js";
import { normalizeOr } from "./surface-math.js";
import { clamp01 } from "../utils/math-utils.js";

const GRAVITY    = -20;           // m/s²
const DEG_TO_RAD = Math.PI / 180;
const RAY_OFFSET = 0.1;           // vertical offset above truck centre for raycasts (m)
const UP         = new Vector3(0, 1, 0);  // world-up — reused to avoid per-frame allocation
// Shared "no continuity hint" result; callers only read it.
const EMPTY_CONTINUITY = Object.freeze({});

// =============================================================================
// Tunable constants
// =============================================================================

/**
 * Terrain steeper than this has a real Havok box collider from
 * SteepSlopeColliderManager (maxSlopeDeg: 60 there — keep the two in sync) —
 * past this limit the game doesn't consider the terrain climbable at all, so
 * nothing in this heuristic layer should treat it as ordinary drivable ground.
 *
 * Past it, the vertical gap under the truck is a bad proxy for contact: a truck
 * airborne beside a steep face can have its XZ over the tall part of the hill,
 * reading a small gap or a deep overlap while touching nothing. So:
 *
 *   - the downhill boost (DOWNHILL_BOOST) skips these faces outright;
 *   - the spring, the velocity strip and wheel contact ignore them once the
 *     overlap passes SPRING.depenetrationMinDepth. Smaller overlaps are
 *     ordinary close contact, steep descents included.
 */
const STEEP_COLLIDER_MIN_NORMAL_Y = 0.5; // cos(60°)

/** Suspension compression: converts penetration depth + velocity into a 0–1 value. */
const SUSPENSION = {
  velCompressionFactor: 0.03,  // downward velocity contribution to compression
  compressionBaseScale: 0.06,  // scale applied to base compression
  smoothing:            0.25,   // exponential smoothing factor (0–1, higher = snappier)
  maxCompression:       0.25,  // maximum suspension compression value
  groundednessRef:      0.08,  // compression at which groundedness reaches 1.0
};

/**
 * Keeps a truck counted as grounded while it follows a descending slope: it
 * floats a little above the ground there, so the spring alone reads airborne.
 * The velocity strip then turns its fall into speed along the slope; without
 * this, descents and the jumps after them lose speed.
 */
const DOWNHILL_BOOST = {
  maxGap:       0.4,   // max gap above terrain to still check boost (m)
  vertVelMin:  -0.1,   // must be descending faster than this (m/s)
  minSpeed:     2,     // minimum truck speed to check (m/s)
  lookAhead:    2.0,   // look-ahead distance for boost check (m)
  heightDrop:   0.1,   // terrain must drop at least this much to apply boost (m)
  groundedness: 0.8,   // groundedness clamped to at least this when tracking
};

/**
 * Terrain spring and slope-tunneling depenetration.
 *
 * At high speed the truck can penetrate a steep slope face by several metres before
 * the spring reacts. A pure depth threshold can't distinguish this from a fast hill
 * climb (both reach 1.2–1.9 m). Instead we check slope direction at the truck's
 * position: tunneling places it on the far side of the face, so the slope reads
 * downhill in the direction of travel.
 */
const SPRING = {
  proximityThreshold:    0.2,   // spring fires when penetration > -this (m)
  compressionNorm:       0.2,   // penetration depth that saturates base compression (m)
  maxImpulsePerFrame:    3.5,   // max vertical velocity added by spring per frame (m/s)
  rideHeight:            0.08,  // keep chassis slightly above sampled floor (m)
  // How much of the climb the damper lets through (0–1). At 0 it treats driving
  // uphill as bounce and drags the truck back; higher climbs faster and jumps
  // further, and past ~0.4 upgraded trucks overshoot landings on several tracks.
  climbEase:             0.3,

  // Slope-tunneling depenetration
  depenetrationMinDepth: 1.2,   // minimum penetration before running tunneling check (m)
  tunnelingSlope:       -5,     // slope below this (degrees) confirms tunneling
  depenetrationSpeed:    18,    // max Y correction speed during depenetration (m/s)
  bleedRatePerMetre:     0.10,  // horizontal speed fraction bled per metre of excess penetration
  bleedCap:              0.30,  // max horizontal speed fraction bled per frame
};

/**
 * Wheel contact for steering, grip and throttle, from the gap under the truck:
 * full up to fullGap, fading to none at noneGap. fullGap covers how far the
 * truck floats off the ground driving down a slope (up to ~0.4 m on 15°); any
 * less and steering fades there.
 */
const CONTACT = {
  fullGap: 0.4,  // m
  noneGap: 0.6,  // m
};

/** Roll on the ground. */
const ORIENTATION = {
  fastSmoothingRate:     6,     // exp smoothing rate for roll transitions (s⁻¹)
  maxRoll:               Math.PI / 4,  // steepest side slope the truck leans to
  groundednessThreshold: GROUNDEDNESS.TERRAIN,  // min groundedness to run terrain orientation
};

/** Pitch on the ground, and how the flight path steers it in the air. */
const PITCH = {
  smoothingRate:         8,     // exp smoothing rate when grounded (s⁻¹)
  maxAngle:              1.10,  // clamp to ±63° — above the steepest climbable slope (speedBleedMaxDeg=60°)
  minPitchSpeed:         2,     // below this hSpeed (m/s), pitch effect fades to zero
  pitchSpeedRamp:        6,     // hSpeed at which pitch reaches full effect
};

/**
 * Rotation in the air. A truck leaves the ground with whatever pitch and roll
 * rate the ground was giving it and keeps turning, so an uneven takeoff shows.
 */
const AIR_SPIN = {
  leaveSpeed: 1,    // speed away from the ground that counts as taking off (m/s)
  maxRate:    1.5,  // fastest spin carried off the ground (rad/s)
  rateSmooth: 12,   // smoothing for the measured ground rate (s⁻¹)
  drag:       1.2,  // spin lost to the air (s⁻¹); total turn is about rate / drag
  nosePull:   1.1,  // pull of the nose toward the flight path (rad/s² per rad)
};

/**
 * Landing at a bad angle to the ground: the truck settles slowly, slides and
 * loses speed until it's back on its wheels. `state.crooked` runs from 0 (within
 * `slack`, a clean landing) to 1 (`full` or worse), then fades.
 */
const LANDING = {
  minAirTime: 0.3,   // shorter hops always land clean (s)
  slack:      0.45,  // pitch or roll off the ground's angle that costs nothing (rad, ~26°)
  full:       1.0,   // angle with the full cost (rad, ~57°)
  recovery:   2.5,   // how fast the truck gathers itself (s⁻¹)
  gripLoss:   0.7,   // grip lost at worst (0–1)
  speedLoss:  0.8,   // speed scrubbed off at worst (s⁻¹)
  slowSettle: 0.6,   // how much slower the truck levels at worst (0–1)
};

/**
 * Flipping: a landing leaning past `angle` while sliding toward its low side
 * tips the truck over. It rolls along the ground like a wheel, in the direction
 * and at the speed it slides, without steering or throttle, until it's back on
 * its wheels. `state.flipping` is the roll direction (±1), 0 when upright.
 */
const FLIP = {
  angle:     1.0,  // roll off the ground's angle that can tip the truck over (rad, ~57°)
  minSlide:  5,    // sideways speed that carries it over (m/s)
  radius:    1,    // body radius it rolls on (m): roll speed = sideways speed / radius
  minRate:   2.5,  // slowest roll, so a flip always finishes (rad/s)
  maxRate:   8,    // fastest roll (rad/s)
  speedLoss: 0.9,  // speed scrubbed off while rolling (s⁻¹)
  done:      0.6,  // roll left when the wheels are back down (rad)
};

/** Wrap an angle to ±π. */
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/** Vertical jitter impulses over rough terrain. */
const ROUGHNESS = {
  minGroundedness:  GROUNDEDNESS.TERRAIN,   // minimum groundedness to apply bumps
  bumpInterval:     0.25,  // base time between bumps (s); divided by roughness
  vertImpulseScale: 3.6,   // max vertical velocity impulse per bump (m/s)
};

/**
 * Traction loss from vertical bounce. The into-surface velocity strip removes
 * only the downward component, so the chassis spring's rebound (out-of-surface)
 * velocity survives and rings after a landing or bump — its size and decay set
 * by the chassis springStrength/damping. Unloaded tires grip less; a stiffer,
 * better-damped suspension settles the ring faster and regains grip sooner, so
 * the suspension upgrade is felt directly as composure after jumps and over
 * rough ground.
 */
const PLANT = {
  vRef:      4.0,   // out-of-surface speed (m/s) at which grip loss saturates
  minGrip:   0.35,  // grip multiplier floor while fully bouncing
  smoothing: 12,    // s⁻¹ smoothing so grip fades/returns instead of pulsing at bounce freq
};

// Far AI trucks use a lower cadence for full normal sampling to reduce raycast load.
const LOW_DETAIL_NORMAL_SAMPLE_INTERVAL = 0.25;

// ─── Grip-input smoothing ────────────────────────────────────────────────────
// Raw surface samples step at slope breaks (and at the AI sample cadence), and
// the grip model multiplies/reframes by them — so every step was a one-frame
// traction jump. The published values are low-passed; collision response and
// visual orientation keep using the raw values.

/** Exp smoothing rate (s⁻¹) for the published state.surfaceNormal. */
const SURFACE_NORMAL_SMOOTHING_RATE = 15;
/** Exp smoothing rate (s⁻¹) for the returned groundedness. */
const GROUNDEDNESS_SMOOTHING_RATE = 12;
/** Snap-to-target band — keeps exact 0 (airborne) and 1 (grounded) endpoints,
 *  which downstream checks like applyDrag's `groundedness <= 0` rely on. */
const GROUNDEDNESS_SNAP_EPS = 0.01;

/**
 * Handles terrain-related physics: gravity, suspension, and slope collision.
 */
export class TerrainPhysics {
  constructor(state, halfHeight, terrainQuery, options = null) {
    this.state = state;
    this.halfHeight = halfHeight;
    this._bumpAccumulator = 0;
    // Roughness-bump randomness; RaceSimulation swaps in a seeded stream (sim/rng.js).
    this.random = Math.random;
    this._terrainQuery    = terrainQuery;
    // Cached results from the most recent castDown — used by updateTerrainOrientation
    // so the normal is available without a second raycast.
    this._lastFloorNormal = UP.clone();
    // Last resolved floor Y — exposed so Truck can feed it to TruckBody.
    this.lastFloorY = 0;
    // Smoothed visual pitch derived from velocity vector.
    this._forward = new Vector3();
    this._right = new Vector3();
    this._travelDirection = new Vector3();

    // 0 = sample terrain normal every frame. >0 = sample at fixed cadence.
    this._normalSampleInterval = Math.max(0, options?.normalSampleInterval ?? 0);
    this._normalSampleTimer = 0;
    this._smoothedGroundedness = 0;
    this._plantedness = 1;
    this._multiProbeSurfaceSampling = options?.multiProbeSurfaceSampling === true;
    this._multiProbeHalfTrack = Math.max(0, options?.multiProbeHalfTrack ?? 0.45);
    this._multiProbeMaxLift = Math.max(0, options?.multiProbeMaxLift ?? 0.35);
    this._lastFloorSurface = null;
    // Reused by _buildSurfaceContinuityOptions; see the note there.
    this._continuityOptions = {
      transitionLock: {
        mode: "prefer",
        // Keep continuity only when candidate hits are nearly tied.
        // This avoids sticky behavior when climbing ramps/bridge decks.
        maxDistanceDelta: 0.08,
        surfaceId: 0,
      },
    };
  }

  /**
   * Forget the smoothed ground state, as for a truck just placed. Snapshots don't
   * carry it, so a client's predicted truck only matches the server's after a
   * respawn if both start from here.
   */
  reset() {
    this.state.surfaceNormal.set(0, 1, 0);
    this.state.plantedness = this._plantedness = 1;
    this._smoothedGroundedness = 0;
    this.state.flightPitch = this.state.terrainRoll = 0;
    this.state.pitchRate = this.state.rollRate = 0;
    this.state.airTime = this.state.crooked = this.state.flipping = 0;
    this._bumpAccumulator = 0;
    this._normalSampleTimer = 0;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Most-recently resolved terrain surface normal (world space, unit length). */
  get floorNormal() { return this._lastFloorNormal; }
  get floorSurface() { return this._lastFloorSurface ?? this._terrainQuery?.getLastResolvedSurface?.() ?? null; }

  update(mesh, deltaTime, track, options = null) {
    const lowDetail = options?.lowDetail === true;
    const useMultiProbe = this._multiProbeSurfaceSampling || options?.forceMultiProbe === true;
    this.state.velocity.y += GRAVITY * deltaTime;

    // Resolve the floor height + surface + normal for this frame.
    const fromY = mesh.position.y + RAY_OFFSET;
    const { floorY, centerY } = this._resolveFloor(mesh, fromY, deltaTime, lowDetail, useMultiProbe);
    this.lastFloorY = floorY;

    const truckBottomY = floorY + this.halfHeight + SPRING.rideHeight;
    const penetration  = truckBottomY - mesh.position.y;

    this._applySpring(mesh, deltaTime, track, penetration, truckBottomY, lowDetail);

    // Compute forward vector and horizontal speed once — reused by _updateSuspension and pitch.
    const hSpeed = Math.sqrt(
      this.state.velocity.x * this.state.velocity.x +
      this.state.velocity.z * this.state.velocity.z
    );
    const forward = this._forwardVector();

    const { groundedness, steepFalseReading } = this._updateSuspension(mesh, track, penetration, hSpeed, lowDetail, centerY);

    // Publish the surface normal for other systems (Controls drive direction,
    // DriftPhysics grip frame), low-passed so slope breaks re-aim the grip
    // model over ~100 ms instead of one frame. The into-surface velocity strip
    // below keeps using the raw normal so contact response stays exact.
    const nf = 1 - Math.exp(-SURFACE_NORMAL_SMOOTHING_RATE * deltaTime);
    const sn = this.state.surfaceNormal;
    sn.x += (this._lastFloorNormal.x - sn.x) * nf;
    sn.y += (this._lastFloorNormal.y - sn.y) * nf;
    sn.z += (this._lastFloorNormal.z - sn.z) * nf;
    normalizeOr(sn, 0, 1, 0);

    const isGrounded = !steepFalseReading && groundedness > ORIENTATION.groundednessThreshold;

    // While grounded, project velocity onto the surface tangent plane.
    // This strips the into-surface component, naturally giving the correct velocity.y
    // for any slope angle — and draining excess as the slope flattens.
    // At liftoff the velocity is already correct; no special crest handling needed.
    if (isGrounded) {
      const normal = this._lastFloorNormal;
      const vIntoSurface = this.state.velocity.dot(normal);
      if (vIntoSurface < 0) {
        // Truck is moving into the surface — remove that component
        this.state.velocity.x -= normal.x * vIntoSurface;
        this.state.velocity.y -= normal.y * vIntoSurface;
        this.state.velocity.z -= normal.z * vIntoSurface;
      }
    }

    // Plantedness: how loaded the tires are right now. The strip above leaves
    // the rebound (out-of-surface) velocity, so its component along the normal
    // measures the bounce; grip fades with it and returns as the spring ring
    // decays. Only while grounded — airborne grip is already gated by
    // groundedness, and off-contact bounce shouldn't count.
    const bounceSpeed = isGrounded ? Math.max(0, this.state.velocity.dot(this._lastFloorNormal)) : 0;
    const plantTarget = isGrounded
      ? Math.max(PLANT.minGrip, 1 - bounceSpeed / PLANT.vRef) * (1 - LANDING.gripLoss * this.state.crooked)
      : 1;
    const plf = 1 - Math.exp(-PLANT.smoothing * deltaTime);
    this._plantedness += (plantTarget - this._plantedness) * plf;
    this.state.plantedness = this._plantedness;

    this._updateTilt(deltaTime, forward, hSpeed, penetration);

    // Low-pass the published groundedness. The compression path is already
    // smooth, but the downhill boost steps it to 0.8 and back. Snap
    // inside the epsilon band so exact 0/1 endpoints survive for downstream
    // `<= 0` airborne checks.
    const gf = 1 - Math.exp(-GROUNDEDNESS_SMOOTHING_RATE * deltaTime);
    this._smoothedGroundedness += (groundedness - this._smoothedGroundedness) * gf;
    if (Math.abs(groundedness - this._smoothedGroundedness) < GROUNDEDNESS_SNAP_EPS) {
      this._smoothedGroundedness = groundedness;
    }

    // What grip, steering and throttle multiply by: is there ground under the
    // wheels, not how compressed the spring is. The velocity strip above keeps
    // the compression-based value: with this wider one it holds a landing truck
    // up in the air.
    const contact = steepFalseReading || this.state.flipping
      ? 0
      : clamp01((penetration + CONTACT.noneGap) / (CONTACT.noneGap - CONTACT.fullGap));

    return {
      groundedness: this._smoothedGroundedness,
      controlGroundedness: contact,
      penetration,
    };
  }

  /**
   * Keep a truck on a tunnel floor under the roof: its top no higher than the
   * roof above its centre, and no upward speed once it gets there — jumping
   * into the roof should land as a thud. Call after the position integrates,
   * with where the truck was before: one that was over the roof (coming off the
   * hill above a mouth) stays over it.
   */
  clampToTunnelRoof(mesh, prevX, prevY, prevZ) {
    if (this.floorSurface?.kind !== "tunnel") return;
    const ceilingY = this._terrainQuery?.tunnelBoreAt?.(mesh.position.x, mesh.position.z)?.ceilingY;
    if (ceilingY == null) return;
    // The roof arches, so compare against its height where the truck was.
    const prevCeilingY = this._terrainQuery.tunnelBoreAt(prevX, prevZ)?.ceilingY ?? ceilingY;
    if (prevY >= prevCeilingY) return;
    const maxY = ceilingY - this.halfHeight;
    if (mesh.position.y <= maxY) return;
    mesh.position.y = maxY;
    if (this.state.velocity.y > 0) this.state.velocity.y = 0;
  }

  /**
   * The tunnel bore the truck is in (`{ floorY, ceilingY, depth, tunnel }`,
   * depth in m along it from the nearer end of the lining), or null when it
   * isn't in one — inside a bore's footprint and under its roof, so a truck on
   * the hill above doesn't count.
   */
  tunnelBore(mesh) {
    const bore = this._terrainQuery?.tunnelBoreAt?.(mesh.position.x, mesh.position.z);
    return bore && mesh.position.y < bore.ceilingY ? bore : null;
  }

  /**
   * Resolve the drivable floor for this frame: floor height, the truck's
   * surface (`_lastFloorSurface`), and its normal (`_lastFloorNormal`).
   *
   * The downward ray fires from just above the truck centre, so its origin Y
   * naturally selects the right surface layer:
   *   • on a bridge deck → origin above the deck → hits the deck
   *   • under a bridge   → origin below the deck → hits the ground
   *   • open terrain     → hits the ground mesh
   *
   * @returns {{ floorY: number, centerY: number }}
   *   floorY  — the floor height the truck rides on (multi-probe lifted).
   *   centerY — the unlifted centre height, reused by the suspension passes.
   */
  _resolveFloor(mesh, fromY, deltaTime, lowDetail, useMultiProbe) {
    const continuityOptions = this._buildSurfaceContinuityOptions();
    const fallbackFloor = Number.isFinite(this.lastFloorY) ? this.lastFloorY : 0;

    // 1. Resolve the centre floor once (height + surface). Reused below for the
    //    multi-probe lift comparison and by the downhill boost.
    const center = this._sampleFastSurface(
      mesh.position.x,
      mesh.position.z,
      fromY,
      fallbackFloor,
      continuityOptions
    );
    let floorY = center.y;
    let centerY = center.y;

    // 2. Height: multi-probe lifts the truck onto the highest nearby surface
    //    (keeps it on bridge edges/ramps); otherwise the centre height is used.
    if (useMultiProbe) {
      const probe = this._sampleFloorFromProbes(mesh, fromY, center, continuityOptions);
      floorY = probe.y;
      this._lastFloorSurface = probe.surface ?? null;
    } else {
      this._lastFloorSurface = center.surface ?? null;
    }

    // 3. Normal: sampled at a throttled cadence (every frame for players and near
    //    bridges). When sampled, castDown also yields a precise centre height
    //    that supersedes the cheap centre/probe height above.
    if (this._shouldSampleNormal(deltaTime, lowDetail, useMultiProbe)) {
      const hit = this._terrainQuery.castDown(mesh.position.x, mesh.position.z, fromY, continuityOptions);
      if (hit) {
        floorY = hit.y;
        centerY = hit.y;
        this._lastFloorNormal.copyFrom(hit.normal ?? UP);
      } else {
        this._lastFloorNormal.copyFrom(UP);
      }
    }

    return { floorY, centerY };
  }

  /**
   * Advance the normal-sample timer and decide whether to run a full normal
   * sample this frame. Players (interval 0) and trucks near bridges
   * (`useMultiProbe`) sample every frame; throttled AI sample on a cadence.
   */
  _shouldSampleNormal(deltaTime, lowDetail, useMultiProbe) {
    this._normalSampleTimer -= deltaTime;
    const interval = lowDetail
      ? Math.max(this._normalSampleInterval, LOW_DETAIL_NORMAL_SAMPLE_INTERVAL)
      : this._normalSampleInterval;
    const should = interval <= 0 || this._normalSampleTimer <= 0 || useMultiProbe;
    if (should) this._normalSampleTimer = interval;
    return should;
  }

  /**
   * Apply vertical/visual jitter impulses when driving over rough terrain.
   * @param {number} roughness    - terrain roughness 0–1
   * @param {number} speed        - current horizontal speed (m/s)
   * @param {number} groundedness
   * @param {number} deltaTime
   */
  applyRoughnessBumps(roughness, speed, groundedness, deltaTime) {
    if (roughness <= 0 || groundedness < ROUGHNESS.minGroundedness) {
      this._bumpAccumulator = 0;
      return;
    }

    this._bumpAccumulator += deltaTime;

    const interval = ROUGHNESS.bumpInterval / roughness;
    if (this._bumpAccumulator < interval) return;

    // Drop any backlog: coming off smooth ground (a long interval) onto rough (a
    // short one) would otherwise fire a kick every step until it drained, and
    // launch the truck.
    this._bumpAccumulator %= interval;
    // Vertical impulse only — the body's heave spring reads this as acceleration
    // and turns bumps into coherent bounce. (Roll jitter used to be injected into
    // terrainRoll here, but that shook the chassis/wheels incoherently and fought
    // the sprung-mass roll; removed in favour of the acceleration-driven model.)
    this.state.velocity.y += roughness * ROUGHNESS.vertImpulseScale * (0.5 + this.random() * 0.5);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Unit vector pointing in the truck's current heading direction. */
  _forwardVector() {
    this._forward.set(Math.sin(this.state.heading), 0, Math.cos(this.state.heading));
    return this._forward;
  }

  /** Horizontal travel direction derived from the current velocity vector. */
  _travelDirectionVector() {
    const vx = this.state.velocity.x;
    const vz = this.state.velocity.z;
    const speedSq = vx * vx + vz * vz;
    if (speedSq > 1e-6) {
      const invSpeed = 1 / Math.sqrt(speedSq);
      this._travelDirection.set(vx * invSpeed, 0, vz * invSpeed);
      return this._travelDirection;
    }

    this._travelDirection.set(Math.sin(this.state.heading), 0, Math.cos(this.state.heading));
    return this._travelDirection;
  }

  /**
   * True when the ground drops away down the fall line (steepest descent) from
   * the truck. Not measured along travel: a truck turning across a slope would
   * miss the drop and briefly count as airborne.
   */
  _groundDropsAway(mesh, track, heightHere, fromY) {
    const EPS = 0.75; // gradient probe distance (m)
    const { x, z } = mesh.position;
    const dx = heightHere - this._sampleFloorYAt(x + EPS, z, fromY, track, heightHere);
    const dz = heightHere - this._sampleFloorYAt(x, z + EPS, fromY, track, heightHere);
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) return false;
    const reach = DOWNHILL_BOOST.lookAhead;
    const heightAhead = this._sampleFloorYAt(
      x + (dx / len) * reach, z + (dz / len) * reach, fromY, track, heightHere
    );
    return heightAhead < heightHere - DOWNHILL_BOOST.heightDrop;
  }

  /**
   * Fast height-only surface sampler for high-frequency visual systems.
   */
  sampleSurfaceYFastAt(x, z, fromY, track, fallback = 0) {
    return this._sampleFloorYAt(x, z, fromY, track, fallback);
  }

  /**
   * Resolve drivable floor height at XZ, preferring the raycast (which sees
   * bridge decks and other layered surfaces) and falling back to the analytic
   * heightfield where no registered surface covers the point.
   *
   * The fallback is the point of this function: raycasts only find registered
   * surface meshes, so open terrain misses (TerrainQuery.surfaceHeightAt owns
   * that decision). `fallback` only applies when there is no track either.
   */
  _sampleFloorYAt(x, z, fromY, track, fallback = 0) {
    return this._terrainQuery.surfaceHeightAt(x, z, track, {
      fromY,
      fast: true,
      fallback,
      continuity: this._buildSurfaceContinuityOptions(),
    });
  }

  _buildSurfaceContinuityOptions() {
    const surfaceId = this.floorSurface?.surfaceId;
    if (!Number.isFinite(surfaceId)) return EMPTY_CONTINUITY;

    // Reused per truck — this is called on every height sample, several times
    // per frame, and only `surfaceId` ever varies. Consumers read it and don't
    // retain it.
    this._continuityOptions.transitionLock.surfaceId = surfaceId;
    return this._continuityOptions;
  }

  // `center` is the already-resolved centre sample ({ y, surface }) from update();
  // only the offset probes (left/right/forward) are sampled here.
  _sampleFloorFromProbes(mesh, fromY, center, continuityOptions) {
    this._right.set(Math.cos(this.state.heading), 0, -Math.sin(this.state.heading));
    const offsetX = this._right.x * this._multiProbeHalfTrack;
    const offsetZ = this._right.z * this._multiProbeHalfTrack;

    const left = this._sampleFastSurface(
      mesh.position.x - offsetX,
      mesh.position.z - offsetZ,
      fromY,
      center.y,
      continuityOptions
    );
    const right = this._sampleFastSurface(
      mesh.position.x + offsetX,
      mesh.position.z + offsetZ,
      fromY,
      center.y,
      continuityOptions
    );

    const samples = [center, left, right];

    const hSpeed = Math.sqrt(
      this.state.velocity.x * this.state.velocity.x +
      this.state.velocity.z * this.state.velocity.z
    );
    if (hSpeed >= 6) {
      const forward = this._travelDirectionVector();
      const lookAhead = Math.min(3.5, Math.max(0.5, hSpeed * 0.08));
      const forwardSample = this._sampleFastSurface(
        mesh.position.x + forward.x * lookAhead,
        mesh.position.z + forward.z * lookAhead,
        fromY,
        center.y,
        continuityOptions
      );
      const forwardLeft = this._sampleFastSurface(
        mesh.position.x + forward.x * lookAhead - offsetX,
        mesh.position.z + forward.z * lookAhead - offsetZ,
        fromY,
        center.y,
        continuityOptions
      );
      const forwardRight = this._sampleFastSurface(
        mesh.position.x + forward.x * lookAhead + offsetX,
        mesh.position.z + forward.z * lookAhead + offsetZ,
        fromY,
        center.y,
        continuityOptions
      );
      samples.push(forwardSample, forwardLeft, forwardRight);
    }

    const highest = samples.reduce((best, sample) => (sample.y > best.y ? sample : best), center);
    if (highest === center) return center;

    const allowFullRise = highest.surface?.kind === "deck";
    const targetY = allowFullRise
      ? highest.y
      : Math.min(highest.y, center.y + this._multiProbeMaxLift);

    return { y: targetY, surface: highest.surface };
  }

  // Deliberately does NOT fall back to the analytic heightfield: these are the
  // wheel probes either side of the centre sample, used to keep the truck level
  // across a bridge-deck edge. A probe that misses the deck should inherit the
  // centre height (what callers pass as `fallback`), not drop to the ground
  // under the bridge.
  _sampleFastSurface(x, z, fromY, fallback, continuityOptions) {
    const y = this._terrainQuery.tryHeightAtFast(x, z, fromY, continuityOptions);
    return {
      y: y ?? fallback,
      surface: this._terrainQuery.getLastResolvedSurface?.() ?? null,
    };
  }

  /**
   * Sample signed slope angle along a horizontal unit direction from floor probes.
   */
  _sampleSlopeDegAt(x, z, direction, fwdSlopeDist, offset, fromY, track) {
    const dirX = direction.x;
    const dirZ = direction.z;
    const ox  = x + dirX * offset;
    const oz  = z + dirZ * offset;
    const hx  = ox + dirX * fwdSlopeDist;
    const hz  = oz + dirZ * fwdSlopeDist;
    const hbx = ox - dirX * fwdSlopeDist;
    const hbz = oz - dirZ * fwdSlopeDist;

    const hAhead = this._sampleFloorYAt(hx,  hz,  fromY, track, 0);
    const hBack  = this._sampleFloorYAt(hbx, hbz, fromY, track, 0);

    const slopeRad = Math.atan2(hAhead - hBack, fwdSlopeDist * 2);
    return slopeRad / DEG_TO_RAD;
  }

  /**
   * Apply terrain spring force and slope-tunneling depenetration.
   * Mutates verticalVelocity and mesh.position.y.
   */
  _applySpring(mesh, deltaTime, track, penetration, truckBottomY, lowDetail = false) {
    if (penetration <= -SPRING.proximityThreshold) return;
    // Large penetration on a face steeper than the climbable limit means the
    // reading isn't real contact — a Havok collider already owns that terrain
    // (see STEEP_COLLIDER_MIN_NORMAL_Y above). Small penetration is left alone
    // regardless of steepness: that's ordinary close contact, steep downhill
    // driving included.
    if (penetration > SPRING.depenetrationMinDepth && this._lastFloorNormal.y < STEEP_COLLIDER_MIN_NORMAL_Y) return;

    let effectivePenetration = penetration;

    if (!lowDetail && penetration > SPRING.depenetrationMinDepth) {
      effectivePenetration = this._applyDepenetration(mesh, deltaTime, track, penetration, truckBottomY);
    }

    // Spring pushes up only when penetrating.
    const springForce   = Math.max(0, effectivePenetration) * this.state.springStrength;
    const springImpulse = Math.min(springForce * deltaTime, SPRING.maxImpulsePerFrame);
    this.state.velocity.y += springImpulse;

    // Damping: apply across the full proximity zone to kill oscillation.
    // When penetrating: damp in both directions (standard spring damping).
    // When in proximity but NOT penetrating: only damp downward velocity
    // (velocity.y < 0) so the truck isn't dragged back when cresting.
    if (effectivePenetration > 0 || this.state.velocity.y < 0) {
      const v = this.state.velocity;
      const n = this._lastFloorNormal;
      // Upward speed that is just the truck following the slope. A normal this
      // far over is a bad reading at a ramp's lip (as in _updateTilt).
      const slopeSpeed = n.y < 0.25 ? 0 : -(v.x * n.x + v.z * n.z) / n.y;
      const climb = Math.max(0, Math.min(slopeSpeed, v.y));
      v.y -= (v.y - climb * SPRING.climbEase) * this.state.damping * deltaTime;
    }
  }

  /**
   * Detect and smoothly correct slope-face tunneling.
   * Returns the effective penetration remaining after the position correction.
   */
  _applyDepenetration(mesh, deltaTime, track, penetration, truckBottomY) {
    const travelDirection = this._travelDirectionVector();
    const slopeAtPos  = this._sampleSlopeDegAt(
      mesh.position.x,
      mesh.position.z,
      travelDirection,
      1,
      3,
      mesh.position.y + RAY_OFFSET,
      track
    );
    if (slopeAtPos >= SPRING.tunnelingSlope) return penetration; // legitimate hill climb

    // Move toward the surface at a capped speed — avoids a single-frame jump.
    const frameCorrection = Math.min(penetration, SPRING.depenetrationSpeed * deltaTime);
    mesh.position.y += frameCorrection;
    const remaining = Math.max(0, truckBottomY - mesh.position.y);

    // Bleed horizontal velocity: slope face resists forward motion.
    const excess      = penetration - SPRING.depenetrationMinDepth;
    const bleedFactor = Math.min(SPRING.bleedCap, excess * SPRING.bleedRatePerMetre);
    this.state.velocity.scaleInPlace(1 - bleedFactor);

    if (this.state.velocity.y < 0) this.state.velocity.y = 0;

    return remaining;
  }

  /**
   * Pitch and roll (state.flightPitch / terrainRoll). On the ground they follow
   * the slope; in the air they carry on at the rate they had at takeoff.
   * DriftPhysics.updateRoll puts them on the mesh.
   *
   * Airborne is judged from the ground gap, not groundedness: that lags liftoff
   * by a few frames, long enough to level the truck and lose its launch angle.
   * Driving down a slope floats a truck up to ~0.4 m without leaving it, so a
   * small gap only counts while the truck is pulling away from the surface.
   */
  _updateTilt(deltaTime, forward, hSpeed, penetration) {
    const st = this.state;

    const gap = -penetration;
    const leaving = st.velocity.dot(this._lastFloorNormal) > AIR_SPIN.leaveSpeed;
    if (gap > CONTACT.fullGap || (gap > SPRING.proximityThreshold && leaving)) {
      // The nose is drawn toward the flight path (away from it in reverse),
      // fading out at low speed so a straight drop doesn't lurch.
      const fwdSign = st.velocity.dot(forward) >= 0 ? 1 : -1;
      const weight = clamp01((hSpeed - PITCH.minPitchSpeed) / (PITCH.pitchSpeedRamp - PITCH.minPitchSpeed));
      const pathPitch = Math.atan2(st.velocity.y, Math.max(hSpeed, 0.1)) * fwdSign * weight;
      const keep = Math.exp(-AIR_SPIN.drag * deltaTime);
      st.pitchRate = (st.pitchRate + (pathPitch - st.flightPitch) * AIR_SPIN.nosePull * deltaTime) * keep;
      st.rollRate *= keep;
      st.flightPitch += st.pitchRate * deltaTime;
      st.terrainRoll += st.rollRate * deltaTime;
      st.airTime += deltaTime;
      return;
    }

    // Past ~76° the normal is likely a bad reading: level the nose, hold the roll.
    const normal = this._lastFloorNormal;
    const badNormal = normal.y < 0.25;
    this._right.set(Math.cos(st.heading), 0, -Math.sin(st.heading));
    const slopeAngle = (dir, max) => Math.max(-max, Math.min(max, Math.atan2(-normal.dot(dir), normal.y)));
    const pitch = badNormal ? 0 : slopeAngle(forward, PITCH.maxAngle);
    const roll = badNormal ? st.terrainRoll : slopeAngle(this._right, ORIENTATION.maxRoll);

    if (st.airTime >= LANDING.minAirTime && !badNormal && !st.flipping) {
      const rollOff = st.terrainRoll - roll;
      const off = Math.max(Math.abs(pitch - st.flightPitch), Math.abs(rollOff));
      st.crooked = clamp01((off - LANDING.slack) / (LANDING.full - LANDING.slack));
      if (Math.abs(rollOff) > FLIP.angle) st.flipping = this._flipDirection(rollOff);
    }
    st.airTime = 0;
    if (st.flipping) {
      this._rollOver(deltaTime, badNormal ? 0 : roll, pitch);
      return;
    }
    if (st.crooked > 0) {
      st.velocity.scaleInPlace(Math.exp(-LANDING.speedLoss * st.crooked * deltaTime));
      st.crooked *= Math.exp(-LANDING.recovery * deltaTime);
      if (st.crooked < 0.01) st.crooked = 0;
    }

    const settle = deltaTime * (1 - LANDING.slowSettle * st.crooked);
    const dPitch = (pitch - st.flightPitch) * (1 - Math.exp(-PITCH.smoothingRate * settle));
    const dRoll = (roll - st.terrainRoll) * (1 - Math.exp(-ORIENTATION.fastSmoothingRate * settle));
    st.flightPitch += dPitch;
    st.terrainRoll += dRoll;

    const blend = 1 - Math.exp(-AIR_SPIN.rateSmooth * deltaTime);
    const carried = (rate, delta) => {
      const target = Math.max(-AIR_SPIN.maxRate, Math.min(AIR_SPIN.maxRate, delta / deltaTime));
      return rate + (target - rate) * blend;
    };
    st.pitchRate = carried(st.pitchRate, dPitch);
    st.rollRate = carried(st.rollRate, dRoll);
  }

  /** Roll that goes with the truck's sideways slide (rad/s): sliding right (+x) rolls negative. */
  _slideRoll() {
    return -this.state.velocity.dot(this._right) / FLIP.radius;
  }

  /**
   * Which way a truck leaning `rollOff` off the ground's angle goes over (±1), or
   * 0 to drop back onto its wheels: friction only carries it over while it slides
   * toward its low side. Past its side it goes with the slide, or keeps going.
   */
  _flipDirection(rollOff) {
    const roll = this._slideRoll();
    const lean = Math.sign(rollOff);
    const slides = Math.abs(roll) * FLIP.radius >= FLIP.minSlide;
    if (Math.abs(rollOff) > Math.PI / 2) return slides ? Math.sign(roll) : this.state.flipping || lean;
    return slides && Math.sign(roll) === lean ? lean : 0;
  }

  /** One step of a flip: roll with the slide until the wheels come round to the ground. */
  _rollOver(deltaTime, groundRoll, groundPitch) {
    const st = this.state;
    const rollOff = wrapAngle(st.terrainRoll - groundRoll);
    // On the last quarter, with the wheels coming down, it always finishes.
    const comingDown = rollOff * st.flipping < 0 && Math.abs(rollOff) < Math.PI / 2;
    if (!comingDown) st.flipping = this._flipDirection(rollOff);
    if (!st.flipping) {
      st.crooked = 1; // fell back onto its wheels
      return;
    }

    st.crooked = 0;
    st.rollRate = st.flipping * Math.max(FLIP.minRate, Math.min(FLIP.maxRate, this._slideRoll() * st.flipping));
    st.pitchRate = 0;
    st.terrainRoll = wrapAngle(st.terrainRoll + st.rollRate * deltaTime);
    st.flightPitch += (groundPitch - st.flightPitch) * (1 - Math.exp(-PITCH.smoothingRate * deltaTime));
    st.velocity.scaleInPlace(Math.exp(-FLIP.speedLoss * deltaTime));

    // Past the roof the roll left to go has the opposite sign to the direction.
    const left = -wrapAngle(st.terrainRoll - groundRoll) * st.flipping;
    if (left > 0 && left < FLIP.done) st.flipping = st.rollRate = 0;
  }

  /**
   * Low-pass state.suspensionCompression toward `targetCompression` and return
   * the raw (pre-publish) groundedness it implies.
   *
   * The exponential decay after liftoff never reaches zero on its own, so once
   * it drops below the published snap band it is clamped to exactly 0. That
   * exact zero matters: applyDrag's airborne test and applyGripAndDrift's
   * early-out both check `<= 0`, and a leftover 1e-6 kept the ground drag and
   * the lateral-velocity scrub (whose low-speed damp and grip-zone bite are
   * fixed rates, not scaled by grip) running for the whole flight — enough to
   * swing an airborne truck's momentum around toward whatever its nose was
   * pointing at.
   */
  _smoothCompression(targetCompression) {
    let c = this.state.suspensionCompression;
    c += (targetCompression - c) * SUSPENSION.smoothing;
    c = Math.max(0, Math.min(SUSPENSION.maxCompression, c));
    if (targetCompression <= 0 && c < SUSPENSION.groundednessRef * GROUNDEDNESS_SNAP_EPS) c = 0;
    this.state.suspensionCompression = c;
    return Math.min(1, c / SUSPENSION.groundednessRef);
  }

  /**
   * Update suspension compression and the groundedness it implies: how loaded
   * the suspension is, used by the velocity strip in update(), body tilt,
   * roughness bumps and effects. Steering, grip and throttle use the gap under
   * the truck instead — see CONTACT.
   *
   * `steepFalseReading` marks an overlap that isn't real contact (see
   * STEEP_COLLIDER_MIN_NORMAL_Y).
   *
   * @param {number} heightHere  floor height at the truck's XZ, from _resolveFloor
   * @returns {{ groundedness: number, steepFalseReading: boolean }}
   */
  _updateSuspension(mesh, track, penetration, speed, lowDetail, heightHere) {
    const steepFalseReading = penetration > SPRING.depenetrationMinDepth && this._lastFloorNormal.y < STEEP_COLLIDER_MIN_NORMAL_Y;

    const overlap = Math.max(0, Math.min(1, penetration / SPRING.compressionNorm));
    const targetCompression = overlap > 0
      ? overlap * SUSPENSION.compressionBaseScale +
        Math.max(0, -this.state.velocity.y * SUSPENSION.velCompressionFactor)
      : 0;
    let groundedness = this._smoothCompression(targetCompression);

    if (
      !lowDetail &&
      groundedness < DOWNHILL_BOOST.groundedness &&
      penetration > -DOWNHILL_BOOST.maxGap &&
      this.state.velocity.y < DOWNHILL_BOOST.vertVelMin &&
      speed > DOWNHILL_BOOST.minSpeed &&
      this._lastFloorNormal.y >= STEEP_COLLIDER_MIN_NORMAL_Y &&
      this._groundDropsAway(mesh, track, heightHere, mesh.position.y + RAY_OFFSET)
    ) {
      groundedness = DOWNHILL_BOOST.groundedness;
    }

    return { groundedness, steepFalseReading };
  }
}
