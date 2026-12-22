import { Vector3 } from "@babylonjs/core";
import { TRUCK_HALF_HEIGHT as _DEFAULT_HALF_HEIGHT, GROUNDEDNESS } from "../constants.js";
import { normalizeOr } from "./surface-math.js";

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
 * Two different things key off this threshold, at two different bars:
 *
 *   - The downhill-follow passes below detect "still tracking the ground" via
 *     a *vertical* gap sampled straight down from the truck's own XZ. That's
 *     a bad proxy for distance-to-surface on a steep face: the truck can be
 *     genuinely airborne and pulling away from the slope along the surface
 *     normal while its XZ position still sits over the hill's tall
 *     cross-section, so the vertical gap stays deceptively small. Both passes
 *     skip faces steeper than this outright (their own gap tolerances are
 *     small — 15-40cm — so there's no legitimate-steep-descent case to
 *     protect below this same limit; SteepSlopeColliderManager's collider
 *     would intervene first anyway).
 *   - _applySpring and _updateSuspension's control-authority compression only
 *     distrust a steep reading when penetration has ALSO grown past
 *     SPRING.depenetrationMinDepth — the same "this is obviously not real
 *     contact" bar the tunneling check already uses. Small penetration (real
 *     close contact) is left alone regardless of steepness.
 *
 * Left unguarded, either downhill pass pushes groundedness (and, through it,
 * controlGroundedness) back up while truly airborne near a steep face —
 * authorizing the into-surface velocity strip, steering, and throttle using
 * the steep normal / the truck's current heading, not gravity.
 */
const STEEP_COLLIDER_MIN_NORMAL_Y = 0.5; // cos(60°)

/** Pass 1: detect downhill descent and inject fake compression to stay grounded. */
const DOWNHILL_FOLLOW = {
  maxGap:          0.15,  // max gap above terrain to still trigger following (m)
  minSpeed:        2,     // minimum truck speed to check (m/s)
  lookAhead:       1.0,   // look-ahead distance for height sample (m)
  heightDrop:      0.1,   // terrain must drop at least this much to trigger (m)
  vertVelMin:     -0.1,   // must be descending faster than this (m/s)
  fakeCompression: 0.5,   // suspension compression injected when following
};

/** Suspension compression: converts penetration depth + velocity into a 0–1 value. */
const SUSPENSION = {
  velCompressionFactor: 0.03,  // downward velocity contribution to compression
  compressionBaseScale: 0.06,  // scale applied to base compression
  smoothing:            0.25,   // exponential smoothing factor (0–1, higher = snappier)
  maxCompression:       0.25,  // maximum suspension compression value
  groundednessRef:      0.08,  // compression at which groundedness reaches 1.0
};

/** Pass 2: boost groundedness when clearly tracking a descending slope. */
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

  // Slope-tunneling depenetration
  depenetrationMinDepth: 1.2,   // minimum penetration before running tunneling check (m)
  tunnelingSlope:       -5,     // slope below this (degrees) confirms tunneling
  depenetrationSpeed:    18,    // max Y correction speed during depenetration (m/s)
  bleedRatePerMetre:     0.10,  // horizontal speed fraction bled per metre of excess penetration
  bleedCap:              0.30,  // max horizontal speed fraction bled per frame
};

/** Visual roll smoothing when grounded or airborne. */
const ORIENTATION = {
  fastSmoothingRate:     6,     // exp smoothing rate for roll transitions (s⁻¹)
  groundednessThreshold: GROUNDEDNESS.TERRAIN,  // min groundedness to run terrain orientation
};

/**
 * Pitch derived from the truck's velocity vector (vertical vs horizontal).
 * atan2(verticalVelocity, horizontalSpeed) gives the physical flight angle.
 */
const PITCH = {
  smoothingRate:         8,     // exp smoothing rate when grounded (s⁻¹)
  airborneSmoothingRate: 0.9,   // much slower rate when airborne — holds launch angle through the arc
  maxAngle:              1.10,  // clamp to ±63° — above the steepest climbable slope (speedBleedMaxDeg=60°)
  minPitchSpeed:         2,     // below this hSpeed (m/s), pitch effect fades to zero
  pitchSpeedRamp:        6,     // hSpeed at which pitch reaches full effect
};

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
  constructor(state, halfHeight = _DEFAULT_HALF_HEIGHT, terrainQuery = null, options = null) {
    this.state = state;
    this.halfHeight = halfHeight;
    this.gravity = GRAVITY;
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
    this._smoothedPitch = 0;
    this._forward = new Vector3();
    this._right = new Vector3();
    this._travelDirection = new Vector3();
    this._fallLine = new Vector3();

    // 0 = sample terrain normal every frame. >0 = sample at fixed cadence.
    this._normalSampleInterval = Math.max(0, options?.normalSampleInterval ?? 0);
    this._normalSampleTimer = 0;
    this._smoothedGroundedness = 0;
    // Smoothed controlGroundedness — see _updateSuspension's docstring for how
    // it's derived from the cosmetic value above.
    this._smoothedControlGroundedness = 0;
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

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Most-recently resolved terrain surface normal (world space, unit length). */
  get floorNormal() { return this._lastFloorNormal; }
  get floorSurface() { return this._lastFloorSurface ?? this._terrainQuery?.getLastResolvedSurface?.() ?? null; }

  update(mesh, deltaTime, track, options = null) {
    const lowDetail = options?.lowDetail === true;
    const useMultiProbe = this._multiProbeSurfaceSampling || options?.forceMultiProbe === true;
    this.state.velocity.y += this.gravity * deltaTime;

    // Resolve the floor height + surface + normal for this frame.
    const fromY = mesh.position.y + RAY_OFFSET;
    const { floorY, centerY } = this._resolveFloor(mesh, fromY, deltaTime, lowDetail, useMultiProbe, track);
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

    const { groundedness, controlGroundedness } = this._updateSuspension(mesh, track, penetration, forward, hSpeed, lowDetail, centerY);

    if (groundedness > ORIENTATION.groundednessThreshold && track) {
      this.updateTerrainOrientation(mesh, deltaTime);
    }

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

    // controlGroundedness, not the cosmetic groundedness above: this strip
    // affects the actual trajectory, so it must not be fooled by the downhill
    // passes' fake-grounded boost near steep terrain (see STEEP_COLLIDER_MIN_NORMAL_Y).
    const isGrounded = controlGroundedness > ORIENTATION.groundednessThreshold;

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
    const plantTarget = isGrounded ? Math.max(PLANT.minGrip, 1 - bounceSpeed / PLANT.vRef) : 1;
    const plf = 1 - Math.exp(-PLANT.smoothing * deltaTime);
    this._plantedness += (plantTarget - this._plantedness) * plf;
    this.state.plantedness = this._plantedness;

    this._updatePitch(deltaTime, forward, hSpeed, penetration);

    // Low-pass the published groundedness. The compression path is already
    // smooth, but the downhill-boost pass steps it to 0.8 and back. Snap
    // inside the epsilon band so exact 0/1 endpoints survive for downstream
    // `<= 0` airborne checks.
    const gf = 1 - Math.exp(-GROUNDEDNESS_SMOOTHING_RATE * deltaTime);
    this._smoothedGroundedness += (groundedness - this._smoothedGroundedness) * gf;
    if (Math.abs(groundedness - this._smoothedGroundedness) < GROUNDEDNESS_SNAP_EPS) {
      this._smoothedGroundedness = groundedness;
    }

    // Same low-pass, applied to controlGroundedness — the signal grip / steering
    // / throttle authority actually multiply by. Matched timing to the cosmetic
    // value above so the two don't feel offset from each other.
    this._smoothedControlGroundedness += (controlGroundedness - this._smoothedControlGroundedness) * gf;
    if (Math.abs(controlGroundedness - this._smoothedControlGroundedness) < GROUNDEDNESS_SNAP_EPS) {
      this._smoothedControlGroundedness = controlGroundedness;
    }
    // A gap under the truck deeper than either downhill pass can bridge means
    // no wheel is touching anything: control authority ends now, not ~0.4 s
    // later when the compression + publish low-passes finally tail off. Same
    // "trust the real gap, not the smoothed value" reasoning as _updatePitch.
    // Ordinary driving never sees this (the passes own gaps up to maxGap; the
    // suspension lag at speed is in the 15-40 cm range) and the cosmetic value
    // keeps its smoothing, so only genuine liftoff changes. Without it the
    // lateral scrub in applyGripAndDrift — a fixed rate, not scaled by grip —
    // kept working on the airborne truck through that tail, bleeding half its
    // launch momentum before the low-pass reached zero.
    if (penetration < -DOWNHILL_BOOST.maxGap) this._smoothedControlGroundedness = 0;

    return {
      groundedness: this._smoothedGroundedness,
      controlGroundedness: this._smoothedControlGroundedness,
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
  _resolveFloor(mesh, fromY, deltaTime, lowDetail, useMultiProbe, track) {
    // Analytical fallback when no TerrainQuery is available.
    if (!this._terrainQuery) {
      const floorY = this._sampleFloorYAt(mesh.position.x, mesh.position.z, fromY, track, 0);
      this._lastFloorNormal.copyFrom(UP);
      this._lastFloorSurface = null;
      return { floorY, centerY: floorY };
    }

    const continuityOptions = this._buildSurfaceContinuityOptions();
    const fallbackFloor = Number.isFinite(this.lastFloorY) ? this.lastFloorY : 0;

    // 1. Resolve the centre floor once (height + surface). Reused below for the
    //    multi-probe lift comparison and by the suspension downhill passes.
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
        this._lastFloorSurface = this._lastFloorSurface ?? this._terrainQuery.getLastResolvedSurface?.() ?? null;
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

  updateTerrainOrientation(mesh, deltaTime) {
    this._right.set(Math.cos(this.state.heading), 0, -Math.sin(this.state.heading));
    const normal = this._lastFloorNormal;

    // Guard: a surface normal with ny < 0.25 (> ~76° tilt) is likely a bad ray hit.
    if (normal.y < 0.25) return;

    const MAX_TILT = Math.PI / 4;
    const targetRoll = Math.max(-MAX_TILT, Math.min(MAX_TILT,
      Math.atan2(-normal.dot(this._right), normal.y)
    ));

    const factor = 1 - Math.exp(-ORIENTATION.fastSmoothingRate * deltaTime);
    this.state.terrainRoll += (targetRoll - this.state.terrainRoll) * factor;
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
   * Steepest-descent (fall-line) direction of the terrain at the truck's XZ,
   * derived from a small height gradient. Returns null on (near-)flat ground.
   *
   * The downhill follow/boost passes use this instead of the travel direction so
   * they detect the descending slope regardless of which way the truck points.
   * Sampling only along velocity meant a cross-slope heading mid-turn hid the
   * drop, the truck briefly read as airborne, and steering authority (scaled by
   * groundedness) cut out — the intermittent "stops turning downhill" feel.
   */
  _fallLineDirection(mesh, track, heightHere, fromY) {
    const EPS = 0.75; // gradient probe distance (m)
    const hX = this._sampleFloorYAt(mesh.position.x + EPS, mesh.position.z, fromY, track, heightHere);
    const hZ = this._sampleFloorYAt(mesh.position.x, mesh.position.z + EPS, fromY, track, heightHere);
    // Downhill is the negative gradient direction.
    const dx = -(hX - heightHere);
    const dz = -(hZ - heightHere);
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) return null;
    this._fallLine.set(dx / len, 0, dz / len);
    return this._fallLine;
  }

  /**
   * True when the terrain a `lookAhead` step down `fallLine` sits at least
   * `heightDrop` below `heightHere` — the shared descent test for both downhill
   * passes (they differ only in look-ahead distance, threshold, and effect).
   */
  _fallLineDrops(mesh, track, fallLine, heightHere, fromY, lookAhead, heightDrop) {
    const heightAhead = this._sampleFloorYAt(
      mesh.position.x + fallLine.x * lookAhead,
      mesh.position.z + fallLine.z * lookAhead,
      fromY,
      track,
      heightHere
    );
    return heightAhead < heightHere - heightDrop;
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
    if (!this._terrainQuery) return track ? track.getHeightAt(x, z) : fallback;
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
    if (!Number.isFinite(center.y) || this._multiProbeHalfTrack <= 0) {
      return center;
    }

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
      samples.push(forwardSample);

      if (this._multiProbeHalfTrack > 0) {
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
        samples.push(forwardLeft, forwardRight);
      }
    }

    const validSamples = samples.filter(sample => Number.isFinite(sample.y));
    if (validSamples.length === 0) return center;

    const highest = validSamples.reduce((best, sample) => (sample.y > best.y ? sample : best), center);
    if (!Number.isFinite(highest.y) || highest.y <= center.y) {
      return center;
    }

    const allowFullRise = highest.surface?.kind === "deck";
    const targetY = allowFullRise
      ? highest.y
      : Math.min(highest.y, center.y + this._multiProbeMaxLift);

    if (!Number.isFinite(targetY) || targetY <= center.y) {
      return center;
    }

    return {
      y: targetY,
      surface: highest.surface ?? center.surface ?? null,
    };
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
   * Sample signed slope angle in the given heading direction from floor probes.
   */
  _sampleSlopeDegAt(x, z, direction, fwdSlopeDist, offset, fromY, track) {
    const dirX = direction?.x ?? Math.sin(this.state.heading);
    const dirZ = direction?.z ?? Math.cos(this.state.heading);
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

    if (!lowDetail && penetration > SPRING.depenetrationMinDepth && (track || this._terrainQuery)) {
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
      this.state.velocity.y += -this.state.velocity.y * this.state.damping * deltaTime;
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
   * Update visual pitch from the velocity vector's vertical-vs-horizontal angle.
   * Nose-up on launch, nose-down on descent, level on flat ground.
   * Flipped when reversing so it reads correctly relative to direction of travel.
   */
  _updatePitch(deltaTime, forward, hSpeed, penetration) {
    let targetPitch;

    // Airborne detection uses the actual ground gap, not the smoothed
    // groundedness. groundedness lags ~5 frames behind liftoff (suspension
    // compression decays slowly), and during that lag the grounded branch below
    // would snap the nose to the flat terrain normal at the fast rate — killing
    // the ramp launch angle before the airborne branch ever runs. A real gap
    // under the truck (penetration past the spring's proximity) means no contact.
    const airborne = penetration < -SPRING.proximityThreshold;

    if (!airborne) {
      // Grounded: derive pitch from the terrain normal's forward component.
      // This mirrors how roll is derived, and correctly reads the hill slope
      // even when verticalVelocity is near-zero due to spring clamping.
      const normal = this._lastFloorNormal;
      if (normal.y >= 0.25) {
        const MAX_TILT = PITCH.maxAngle;
        targetPitch = Math.max(-MAX_TILT, Math.min(MAX_TILT,
          Math.atan2(-normal.dot(forward), normal.y)
        ));
      } else {
        targetPitch = 0;
      }
    } else {
      // Airborne: derive pitch from velocity vector's vertical-vs-horizontal angle.
      // Nose-up on launch, nose-down on descent. Flipped when reversing.
      const fwdSign = this.state.velocity.dot(forward) >= 0 ? 1 : -1;
      const rawPitch = Math.atan2(this.state.velocity.y, Math.max(hSpeed, 0.1)) * fwdSign;
      // Fade pitch out at low horizontal speeds — prevents violent lurches when the
      // truck drops vertically onto the track with near-zero forward velocity.
      const pitchWeight = Math.max(0, Math.min(1,
        (hSpeed - PITCH.minPitchSpeed) / (PITCH.pitchSpeedRamp - PITCH.minPitchSpeed)
      ));
      targetPitch = Math.max(-PITCH.maxAngle, Math.min(PITCH.maxAngle, rawPitch * pitchWeight));
    }

    // Grounded: snap pitch quickly so it tracks the slope.
    // Airborne: slow rate holds the launch angle through the arc rather than
    // immediately pitching down as gravity flips verticalVelocity negative.
    const rate = airborne
      ? PITCH.airborneSmoothingRate
      : PITCH.smoothingRate;
    const pitchFactor = 1 - Math.exp(-rate * deltaTime);
    this._smoothedPitch += (targetPitch - this._smoothedPitch) * pitchFactor;
    // Compute-only: the smoothed pitch is published to state and composed into the
    // mesh's rotation by DriftPhysics.updateRoll (the single orientation-apply).
    this.state.flightPitch = this._smoothedPitch;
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
   * Compute suspension compression and groundedness from the current penetration.
   * Handles both downhill terrain-following passes.
   *
   * Returns two groundedness values. `groundedness` (cosmetic — visual body
   * response, terrain-orientation snap, roughness bumps) is the direct result
   * of the compression pipeline below, including both downhill passes.
   *
   * `controlGroundedness` (steering/throttle authority, grip, the into-surface
   * velocity strip in update() — everything that actually moves the truck)
   * trusts that same value, with one exception: it's zeroed when penetration
   * is both large and on a face steeper than the climbable limit (see
   * STEEP_COLLIDER_MIN_NORMAL_Y) — a real Havok collider owns contact there,
   * and a multi-metre penetration reading on a near-vertical face means the
   * truck's XZ is over the tall part of it while genuinely airborne, not that
   * it's touching anything. Neither downhill pass would fire in that regime
   * anyway (both require penetration within a small negative-to-slightly-
   * positive band — see DOWNHILL_FOLLOW.maxGap / DOWNHILL_BOOST.maxGap), so
   * this is a narrow, orthogonal guard, not a general distrust of the passes:
   * both are already steepness-guarded (STEEP_COLLIDER_MIN_NORMAL_Y) against firing
   * falsely near a cliff, and at high speed on ordinary terrain the
   * suspension's one-frame lag routinely produces gaps in the 15-40cm range
   * that both passes exist to bridge — cutting control there (an earlier,
   * overly-broad version of this split did exactly that) breaks steering on
   * any fast descent, however gentle.
   *
   * @returns {{ groundedness: number, controlGroundedness: number }}
   */
  _updateSuspension(mesh, track, penetration, forward, speed, lowDetail = false, centerFloorY = null) {
    const hasSurfaceSampling = !!this._terrainQuery || !!track;
    // Base compression from current overlap depth.
    let baseCompression = Math.max(0, Math.min(1, penetration / SPRING.compressionNorm));
    // Zeroed when penetration is both large and on a face steeper than the
    // climbable limit — see STEEP_COLLIDER_MIN_NORMAL_Y. Small penetration
    // (real close contact — steep downhill driving included) is left as-is,
    // same as _applySpring, so this only cuts control authority for the
    // "obviously not real contact" case, not ordinary steep terrain.
    const steepFalseReading = penetration > SPRING.depenetrationMinDepth && this._lastFloorNormal.y < STEEP_COLLIDER_MIN_NORMAL_Y;

    if (lowDetail) {
      // Neither downhill pass runs in low detail, so there's nothing for
      // groundedness to trust beyond the steep-false-reading gate.
      const targetCompression = baseCompression > 0
        ? baseCompression * SUSPENSION.compressionBaseScale +
          Math.max(0, -this.state.velocity.y * SUSPENSION.velCompressionFactor)
        : 0;

      const g = this._smoothCompression(targetCompression);
      return { groundedness: g, controlGroundedness: steepFalseReading ? 0 : g };
    }

    const fromY = mesh.position.y + RAY_OFFSET;

    // Reuse the centre floor already resolved this frame (update() passes it in)
    // so the downhill passes don't re-query the truck's XZ.
    let sampledHeightHere = Number.isFinite(centerFloorY) ? centerFloorY : null;
    const sampleHeightHere = () => {
      if (sampledHeightHere !== null) return sampledHeightHere;
      sampledHeightHere = this._sampleFloorYAt(mesh.position.x, mesh.position.z, fromY, track, 0);
      return sampledHeightHere;
    };

    // The fall line (terrain gradient at the truck's XZ) is identical for both
    // downhill passes — sample it at most once per frame.
    let sampledFallLine; // undefined = not yet computed; then a Vector3 or null
    const fallLineDir = () => {
      if (sampledFallLine === undefined) {
        sampledFallLine = this._fallLineDirection(mesh, track, sampleHeightHere(), fromY);
      }
      return sampledFallLine;
    };

    // Pass 1: slightly above terrain but moving downhill — inject fake compression
    // so the truck stays "grounded" through the descent. Look down the terrain's
    // fall line (not travel direction) so it still fires while turning.
    if (
      hasSurfaceSampling &&
      penetration < 0 &&
      penetration > -DOWNHILL_FOLLOW.maxGap &&
      speed > DOWNHILL_FOLLOW.minSpeed &&
      this.state.velocity.y < DOWNHILL_FOLLOW.vertVelMin &&
      this._lastFloorNormal.y >= STEEP_COLLIDER_MIN_NORMAL_Y &&
      fallLineDir() &&
      this._fallLineDrops(mesh, track, fallLineDir(), sampleHeightHere(), fromY, DOWNHILL_FOLLOW.lookAhead, DOWNHILL_FOLLOW.heightDrop)
    ) {
      baseCompression = DOWNHILL_FOLLOW.fakeCompression;
    }

    const targetCompression = baseCompression > 0
      ? baseCompression * SUSPENSION.compressionBaseScale +
        Math.max(0, -this.state.velocity.y * SUSPENSION.velCompressionFactor)
      : 0;

    let groundedness = this._smoothCompression(targetCompression);

    // Pass 2: boost groundedness when clearly tracking a descending slope. Uses
    // the fall line too, so cornering across a downhill doesn't drop grounding.
    if (
      groundedness < DOWNHILL_BOOST.groundedness &&
      penetration > -DOWNHILL_BOOST.maxGap &&
      this.state.velocity.y < DOWNHILL_BOOST.vertVelMin &&
      hasSurfaceSampling &&
      speed > DOWNHILL_BOOST.minSpeed &&
      this._lastFloorNormal.y >= STEEP_COLLIDER_MIN_NORMAL_Y &&
      fallLineDir() &&
      this._fallLineDrops(mesh, track, fallLineDir(), sampleHeightHere(), fromY, DOWNHILL_BOOST.lookAhead, DOWNHILL_BOOST.heightDrop)
    ) {
      groundedness = Math.max(groundedness, DOWNHILL_BOOST.groundedness);
    }

    // controlGroundedness trusts both passes above — see the docstring for
    // why the steep-false-reading gate is the only thing that pulls it away
    // from the cosmetic value.
    const controlGroundedness = steepFalseReading ? 0 : groundedness;

    return { groundedness, controlGroundedness };
  }
}
