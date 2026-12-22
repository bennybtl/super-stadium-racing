import {
  MeshBuilder,
  Color3,
  Vector3,
  PhysicsAggregate,
  PhysicsShapeType,
  PhysicsMotionType,
  SpotLight,
} from "@babylonjs/core";
import { ParticleEffects } from "./ParticleEffects.js";
import { TireMarkWriter, tireMarkColorForTerrain } from "./TireMarks.js";
import { WakeRibbon } from "./WakeRibbon.js";
import { TerrainPhysics } from "./TerrainPhysics.js";
import { TerrainQuery } from "../managers/TerrainQuery.js";
import { DriftPhysics } from "./DriftPhysics.js";
import { DEFAULT_HANDLING, resolveHandling } from "./DriftTuning.js";
import { Controls } from "./Controls.js";
import { TruckBody } from "./TruckBody.js";
import { TRUCK_HEIGHT, TRUCK_WIDTH, TRUCK_DEPTH, TRUCK_COLLISION_STEP_LIFT } from "../constants.js"; // used as fallback defaults only
import { SPLASH_MIN_DEPTH } from "../constants.js";
import { UPGRADES } from "../managers/UpgradeStorage.js";
import { TERRAIN_TYPES } from "../world/terrain.js";
import { captureFields, restoreFields } from "../sim/sim-state.js";

// --- AI terrain-sampling LOD -------------------------------------------------
// AI trucks only need the expensive multi-probe floor sampling near bridges,
// where edge capture matters. On open ground a single probe suffices. These
// gate that decision (see Truck.update / AGENT.md "Performance").
const AI_BRIDGE_MULTIPROBE_RADIUS = 14;  // enable multi-probe within this of a deck (m)
const AI_BRIDGE_MULTIPROBE_STICKY_S = 1.0; // keep it on this long after leaving (s)
// AI surface normals (visual roll/pitch + slope grip) tolerate a lower cadence
// than the every-frame sampling player trucks use.
const AI_NORMAL_SAMPLE_INTERVAL = 1 / 30; // seconds between full normal samples
// Beyond this distance from the player, AI trucks run TerrainPhysics in
// lowDetail mode (sparser normal samples, no depenetration pass, cheap
// suspension). Matches the far tier of the body-visual LOD below; the isometric
// camera keeps trucks this far away offscreen. Never applied near bridges,
// where the full pass protects deck/ramp traversal.
const AI_TERRAIN_LOW_DETAIL_DIST = 75; // metres
// Yaw pivot offset (local +Z, metres). Rotating about the front axle instead of
// the mesh center makes the rear end swing out when the heading changes,
// reading as a drift. 0 restores center-pivot rotation.
const YAW_PIVOT_FORWARD = 1.5; // ≈ front axle (TruckBody frontAxle)
// Forward speed above which stamping on the brakes starts laying rubber (m/s).
const TIRE_MARK_BRAKE_SPEED = 7;
// Fixed wiring on the sim subsystems — never part of a captured state.
const SIM_STATE_SKIP = new Set(["state", "random", "_terrainQuery", "_continuityOptions"]);

/**
 * Main Truck class that coordinates all truck subsystems
 */
export class Truck {
  /**
   * @param {object} [options]
   * @param {boolean} [options.headless]  simulation only: no particles, lights,
   *   body puppet, tire marks or wake (a server race — docs/MULTIPLAYER.md).
   *   updatePresentation() is then a no-op.
   */
  constructor(scene, shadows, diffuseColor = null, driver = null, vehicleDef = null, upgrades = null, options = {}) {
    this.scene = scene;
    this.headless = options.headless === true;
    this.shadows = shadows;
    this.driver = driver; // Optional AI driver
    this.vehicleDef = vehicleDef; // Optional vehicle definition from VehicleLoader
    this.vehicleName = vehicleDef?.name ?? 'Truck';
    // Relative weight in truck-to-truck collisions (1 = average).
    this.mass = vehicleDef?.mass ?? 1;
    this.upgrades = upgrades ?? {}; // Player upgrades that modify truck stats

    // Color priority: explicit arg → vehicleDef defaultColor → built-in default
    const defColor = vehicleDef?.defaultColor;
    this.diffuseColor = diffuseColor
      ? diffuseColor
      : defColor
        ? new Color3(defColor[0], defColor[1], defColor[2])
        : new Color3(0.8, 0.2, 0.1);

    // Physics box dimensions — from vehicleDef, falling back to shared constants
    const box = vehicleDef?.physicsBox ?? {};
    this.width      = box.width  ?? TRUCK_WIDTH;
    this.height     = box.height ?? TRUCK_HEIGHT;
    this.depth      = box.depth  ?? TRUCK_DEPTH;
    this.halfHeight = this.height / 2;
    // Half-diagonal of the XZ footprint — used by wall and tire-stack collision
    this.radius     = Math.sqrt((this.width / 2) ** 2 + (this.depth / 2) ** 2);

    // The box the chassis presents to static track geometry (walls excepted —
    // those use the polyline path). Distinct from `halfHeight`, which stays the
    // ride datum TerrainPhysics anchors to and the size truck-truck contact
    // uses. STEP_LIFT raises this box's *bottom* off the ride datum so a truck
    // rides up low lips/seams instead of the flat bottom catching; the box top
    // is unchanged, and offsetY re-centres the now-shorter box.
    this.chassisBox = {
      halfHeight: this.halfHeight - TRUCK_COLLISION_STEP_LIFT / 2,
      offsetY:    TRUCK_COLLISION_STEP_LIFT / 2,
    };

    // Create mesh and physics
    this.mesh = this.createMesh();
    this.physics = this.createPhysics();
    // Surface the chassis box on the mesh so the debug overlay can draw it.
    this.mesh.metadata = { ...(this.mesh.metadata ?? {}), chassisBox: this.chassisBox };
    
    // Initialize state
    this.state = this.createState();
    
    // Initialize subsystems
    this.audioController = null;
    const terrainQuery = new TerrainQuery(scene);
    // Multi-probe geometry is always derived from this truck's footprint so the
    // probes match its actual width — AI trucks enable multi-probe per-frame via
    // forceMultiProbe (see update()), and must not fall back to the default track.
    const terrainPhysicsOptions = {
      // Player trucks sample normals every frame; AI throttle to a lower cadence
      // except when near a bridge (forced every-frame via forceMultiProbe).
      normalSampleInterval: this.driver ? AI_NORMAL_SAMPLE_INTERVAL : 0,
      // Player trucks run multi-probe continuously; AI force it per-frame only
      // near bridges (see update()).
      multiProbeSurfaceSampling: !this.driver,
      multiProbeHalfTrack: this.width * 0.42,
      multiProbeMaxLift: this.height * 0.35,
    };
    this.terrainPhysics = new TerrainPhysics(this.state, this.halfHeight, terrainQuery, terrainPhysicsOptions);

    // AI bridge-proximity gate state (see update()).
    this._driveSurfaceManager = scene?.metadata?.driveSurfaceManager ?? null;
    this._aiMultiProbeSticky = 0;
    this.driftPhysics = new DriftPhysics(this.state);
    this.controls = new Controls(this.state);

    // Reused hot-path temporaries (avoid per-frame allocations)
    this._forward = new Vector3();
    this._simFrame = {}; // last updateSim() result, reused (see updateSim)
    this._surfaceSampleTrack = null;
    this._surfaceSampleFallback = 0;
    this._surfaceSampler = (x, z, fromY, fallback = this._surfaceSampleFallback) =>
      this.terrainPhysics.sampleSurfaceYFastAt(x, z, fromY, this._surfaceSampleTrack, fallback);

    // AI trucks can run particle effect updates at a lower cadence.
    this._particleUpdateInterval = this.driver ? (1 / 30) : 0;
    this._particleUpdateAccumulator = 0;

    // AI visual puppet updates can run at a lower cadence with minimal gameplay impact.
    this._bodyUpdateInterval = this.driver ? (1 / 30) : 0;
    this._bodyUpdateIntervalMid = this.driver ? (1 / 20) : 0;
    this._bodyUpdateIntervalFar = this.driver ? (1 / 12) : 0;
    this._bodyUpdateAccumulator = 0;

    // Reused debug payload to avoid per-frame object allocation.
    this._debugInfo = {
      compression: 0,
      groundedness: 0,
      penetration: 0,
      verticalVelocity: 0,
      speed: 0,
      effectiveGrip: 0,
      slipAngle: 0,
      terrainGripMultiplier: 1,
      x: 0,
      y: 0,
      z: 0,
      surfaceId: '-',
      surfaceKind: '-',
      surfaceLevel: '-',
    };

    this.headlights = [];
    if (this.headless) {
      this.particles = null;
      this.body = null;
      this.tireMarks = null;
      this.wakeRibbon = null;
    } else {
      this._buildVisuals(scene, shadows, vehicleDef);
    }
  }

  /** Particles, headlights, body puppet, tire-mark writer, wake — presentation only. */
  _buildVisuals(scene, shadows, vehicleDef) {
    this.particles = new ParticleEffects(this.mesh, scene, {
      qualityScale: this.driver ? 0.45 : 1,
    });

    // Night races: every truck gets a pair of forward headlights, parented to
    // the physics box (whose rotation.y tracks heading) so they sweep for
    // free. These are bundled into the scene's ClusteredLightContainer (see
    // SceneBuilder.buildScene) rather than left as ordinary lights, since a
    // full grid's worth (~10 trucks × 2) would blow every material's
    // maxSimultaneousLights budget. Clustered lights can't cast shadows, so
    // these are never registered with the ShadowCasterGroup. If clustering
    // isn't supported on this GPU, only the player gets a real headlight.
    const vehicleLights = scene?.metadata?.vehicleLights ?? null;
    if (scene?.metadata?.night === true && (vehicleLights || !this.driver)) {
      const sideOffset = this.width * 0.45;
      for (const side of [-1, 1]) {
        const hl = new SpotLight(
          "truckHeadlight",
          new Vector3(side * sideOffset, 0.6, this.depth * 0.4), // local: nose, slightly raised
          new Vector3(0, -0.3, 1),                                // aim forward + a touch down
          Math.PI / 3.2,                                          // cone angle
          6,                                                      // edge falloff exponent
          scene
        );
        hl.parent = this.mesh;
        hl.range = 28;
        hl.intensity = 2.0;
        hl.diffuse = new Color3(1.0, 0.96, 0.85);
        hl.specular = new Color3(1.0, 0.96, 0.85);
        vehicleLights?.addLight(hl);
        this.headlights.push(hl);
      }
    }

    // Visual puppet — sits on top of the invisible physics box
    this.body = new TruckBody(this.mesh, scene, shadows, {
      body:   this.diffuseColor,
    }, vehicleDef ?? null, {
      // AI trucks (driver set) cast shadows per the "AI Truck Shadows" display
      // setting; the player truck always casts.
      aiTruck: !!this.driver,
    });

    // Built after the body so the marks can take the real rear-wheel placement
    // from it — the physics box is narrower and shorter than the actual track
    // and wheelbase, so deriving the spacing from it left the marks too close
    // together and too far forward.
    const rearWheels = this.body.rearWheelGeometry;
    // Local accumulator only — no mesh/buffers of its own. The actual shared
    // ring lives on the track (track._sharedTireMarks, see SceneBuilder.js);
    // this only tracks this truck's own in-progress streaks until they
    // complete and get handed off (see update()'s tireMarks.update() call).
    this.tireMarks = new TireMarkWriter({
      halfTrack: rearWheels.halfTrack,
      rearOffset: -rearWheels.axleZ,
    });
    // The wake V, laid from the same rear point as the marks — a wake trails
    // from where the truck displaces water, not from its centre.
    this.wakeRibbon = new WakeRibbon(scene, { rearOffset: -rearWheels.axleZ });
  }

  setAudioController(audioController) {
    this.audioController = audioController;
  }

  /**
   * Apply stored upgrades to the truck's state.
   * Called during construction and can be called again if upgrades change.
   */
  _applyUpgradesToState(state) {
    for (const upgrade of UPGRADES) {
      const level = this.upgrades[upgrade.id] ?? 0;
      if (level === 0) continue;
      if (upgrade.id === 'suspension') {
        // Suspension upgrades both spring strength and damping
        state.springStrength += 10 * level;
        state.damping        += 1.0 * level;
        state.turnSpeed       += 0.05 * level;
        state.weightTransfer    -= 0.05 * level;
        this._reduceLateralBias(state, 0.025 * level); // reduces sliding
      } else if (upgrade.id === 'tires') {
        // Tires scale the truck's own grip, so upgraded trucks keep their
        // relative character instead of converging on one big flat bonus.
        state.grip *= 1 + upgrade.statScale * level;
        state.turnSpeed       += 0.1 * level;
        state.driftThreshold  -= 0.02 * level;
        this._reduceLateralBias(state, 0.025 * level);  // reduces sliding
      } else if (upgrade.statKey) {
        state[upgrade.statKey] += upgrade.statDelta * level;
      }
    }
    // Apply persistent nitro pool
    state.boostCount = this.upgrades.nitroCount ?? state.boostCount;
    state.maxBoosts  = this.upgrades.nitroCount ?? state.maxBoosts;
  }

  /**
   * Plant the truck by lowering the lateralBias handling knob.
   *
   * Bias is a high-level knob rather than a raw stat, so it has to be re-expanded
   * into the drift-grip params it drives. Only those two are written back, leaving
   * the caller's own driftThreshold delta intact. `handling` is already resolved on
   * the state by the time upgrades run (see _buildState).
   */
  _reduceLateralBias(state, amount) {
    const handling = { ...DEFAULT_HANDLING, ...(state.handling ?? {}) };
    handling.lateralBias = Math.max(-1, Math.min(1, handling.lateralBias - amount));
    state.handling = handling;

    const resolved = resolveHandling(handling);
    state.lateralRetention = resolved.lateralRetention;
    state.gripZoneCorrection = resolved.gripZoneCorrection;
  }

  createMesh() {
    const mesh = MeshBuilder.CreateBox("truck", { width: this.width, height: this.height, depth: this.depth }, this.scene);
    mesh.position.y = this.halfHeight;
    // Force Euler rotation path. If a quaternion is present, Babylon ignores mesh.rotation.
    mesh.rotationQuaternion = null;
    mesh.isVisible = false;  // visual puppet replaces this
    // Lets the debug overlay find every truck's collision box (player + AI).
    mesh.metadata = { ...(mesh.metadata ?? {}), truckPhysicsBox: true };
    return mesh;
  }

  createPhysics() {
    const physics = new PhysicsAggregate(this.mesh, PhysicsShapeType.BOX, {
      mass: 10,
      restitution: 0.9,
      friction: 0.1
    }, this.scene);
    physics.body.setMotionType(PhysicsMotionType.ANIMATED);
    physics.body.disablePreStep = false;
    // The mesh is the sole authority on the truck's pose (updateSim integrates
    // it; preStep pushes it to Havok). Without this Havok writes the body back
    // onto the mesh after every physics step, float32-rounded — noise that made
    // a predicting client drift from the server, which steps Havok on a
    // different schedule (docs/MULTIPLAYER.md, Phase 6).
    physics.body.disableSync = true;
    
    return physics;
  }

  createState() {
    const base = {
      heading: 0,
      velocity: Vector3.Zero(),
      surfaceNormal: new Vector3(0, 1, 0),
      suspensionCompression: 0,
      plantedness: 1,
      terrainRoll: 0,
      flightPitch: 0,
      isDrifting: false,
      isSpinningOut: false,
      slipAngle: 0,
      boostActive: false,
      boostTimer: 0,

      // Control parameters that can be tweaked for different handling characteristics
      springStrength: 150,
      damping: 7,
      maxSpeed: 30,
      maxReverseSpeed: -10,
      acceleration: 16,
      braking: 1.0,
      turnSpeed: 3,
      grip: 0.145,
      // Drift-zone grip params (driftThreshold, maxDriftGrip, slipDropoffRate,
      // minSlipFactor, gripZoneCorrection, the driftFade speed band, and
      // lateralRetention) are derived from the high-level `handling` knobs below
      // via resolveHandling() — see DriftTuning.js. They are not set directly.
      dragCoasting: 0.45,
      // How dramatically weight shifts under acceleration/braking.
      // Higher = more understeer on throttle, more oversteer on brakes.
      // Tune per vehicle: heavy trucks ~1.5, light buggies ~0.6.
      weightTransfer: 1.45,
      // Steer authority curve (see Controls._steerAuthority): the fraction of
      // maxSpeed at which authority peaks, and the authority at maxSpeed after
      // easing down from that peak. Authority is always 0 at a dead stop (no
      // rotation in place). Tune per vehicle.
      rampSpeed: 0.22,
      topSpeedAuthority: 0.9,

      // Boost parameters
      boostCount: 5,
      maxBoosts: 9,
      boostDuration: 0.75,
      boostAccelMult: 1.75,
      boostSpeedMult: 1.25,

      // Slow zone — set each frame by the game loop to the active 'slowZone'
      // action zone (its slowStrength scales the speed cap), false when outside.
      slowZoneActive: false,

      // Speed-boost zone — armed each frame by the game loop while inside a
      // 'speedBoost' action zone, then lingers for speedBoostTimer seconds.
      speedBoostActive: false,
      speedBoostTimer: 0,
      speedBoostSpeedMult: 1,
      speedBoostAccelMult: 1,

      // Rubber-band catch-up — set each frame by the game loop for AI trucks
      // only, based on race-progress gap to the player (see ai/RubberBand.js).
      rubberBandSpeedMult: 1,

      // Multiplies the steering ramp rate. AI trucks steer on a slow, cached
      // left/right cadence, so the player-facing easing would keep them from
      // ever reaching lock — give them a near-instant ramp instead.
      steerRampScale: this.driver ? 5 : 1,

      // suspend driving / steering (set on head-on collisions so the truck
      // bounces straight back without drive force or steering overriding it)
      // (seconds remaining; counted down each updateSim)
      noDriveTimer: 0,
      noSteerTimer: 0,

      // Handbrake hold — set true while grid-lined up pre-race so a sloped
      // start doesn't let gravity's along-slope component (never cancelled by
      // the terrain spring, which only strips the into-surface component)
      // accumulate into a roll. See update()'s pre-integrate check.
      parked: false,
    };

    // Overlay any params supplied by the vehicle definition
    if (this.vehicleDef?.params) {
      Object.assign(base, this.vehicleDef.params);
    }

    // Expand the high-level handling knobs into the low-level drift-grip params.
    // Resolved after params so the knobs are authoritative for drift behaviour.
    const handling = { ...DEFAULT_HANDLING, ...(this.vehicleDef?.handling ?? {}) };
    base.handling = handling;
    Object.assign(base, resolveHandling(handling));

    // Apply upgrades to base stats
    this._applyUpgradesToState(base);

    return base;
  }



  /**
   * One step of the truck: simulation, then presentation. Callers that only
   * need the simulation (headless / server) call updateSim() alone.
   */
  update(input, deltaTime, terrainManager = null, track = null, collectDebugInfo = true, effectsFocusPosition = null, profiler = null) {
    this.updateSim(input, deltaTime, terrainManager, track, effectsFocusPosition, profiler);
    this.updatePresentation(deltaTime, terrainManager, track, effectsFocusPosition, profiler);

    if (!collectDebugInfo) return null;
    return profiler ? profiler.measure('truck.debugPayload', () => this.getDebugInfo()) : this.getDebugInfo();
  }

  /** The last updateSim()'s derived values (reused object — read, don't keep). */
  get simFrame() {
    return this._simFrame;
  }

  /**
   * Take the truck's state from a server snapshot sample (src/net/NetClient.js)
   * instead of simulating it: pose, velocity, chassis pitch/roll and the
   * handful of values the presentation reads (slip, throttle, steer, boost).
   * Fills `_simFrame` the way updateSim() would, so updatePresentation() runs
   * as normal afterwards. `s` uses the snapshot's short keys.
   */
  applyNetState(s, terrainManager = null) {
    const st = this.state;
    this.mesh.position.set(s.x, s.y, s.z);
    this.mesh.rotation.y = s.h;
    st.heading = s.h;
    st.velocity.set(s.vx, s.vy, s.vz);
    st.flightPitch = s.p ?? 0;
    st.terrainRoll = s.rl ?? 0;
    st.slipAngle = s.sl ?? 0;
    st.throttle = s.th ?? 0;
    st.boostActive = (s.flags & 2) !== 0;
    st.speedBoostActive = (s.flags & 8) !== 0;
    this.driftPhysics.updateRoll(this.mesh);
    this.syncPhysicsBody();

    const grounded = (s.flags & 1) !== 0;
    const hSpeed = Math.hypot(s.vx, s.vz);
    // As in updateSim(): on a bridge or ramp the paint below doesn't apply.
    const surface = this._driveSurfaceManager?.layers?.sample(s.x, s.z, s.y)?.surface;
    const onNaturalGround = (surface?.kind ?? 'ground') === 'ground';
    let terrain = null;
    if (grounded) {
      terrain = onNaturalGround
        ? (terrainManager?.getTerrainAt(this.mesh.position) ?? null)
        : (surface.terrain ?? TERRAIN_TYPES.PACKED_DIRT);
    }
    // The body puppet anchors to the floor under the truck.
    this.terrainPhysics.lastFloorY = s.y - this.halfHeight;
    const f = this._simFrame;
    f.input = { forward: st.throttle > 0, back: false, left: s.st < -0.1, right: s.st > 0.1 };
    f.speed = Math.hypot(hSpeed, s.vy);
    f.hSpeed = hSpeed;
    f.groundedness = grounded ? 1 : 0;
    f.controlGroundedness = f.groundedness;
    f.penetration = grounded ? 0 : -1;
    f.isGrounded = grounded;
    f.onNaturalGround = onNaturalGround;
    f.terrain = terrain;
    f.effectsTerrain = onNaturalGround || surface.terrain ? terrain : null;
    f.effectiveGrip = 1;
    f.terrainGripMultiplier = terrain?.gripMultiplier ?? 1;
  }

  /**
   * Everything updateSim() reads and writes about this truck, so a client can
   * rewind its predicted truck and replay inputs (src/net/Prediction.js).
   * Covers the pose, `state`, and the terrain / controls / drift internals —
   * including the two nested values mutated in place (the surface-continuity
   * lock and the terrain query's last surface) and the roughness RNG position.
   */
  captureSimState() {
    const tp = this.terrainPhysics;
    return {
      position: this.mesh.position.clone(),
      rotation: this.mesh.rotation.clone(),
      state: captureFields(this.state),
      terrain: captureFields(tp, SIM_STATE_SKIP),
      lockSurfaceId: tp._continuityOptions.transitionLock.surfaceId,
      querySurface: tp._terrainQuery?._lastResolvedSurface ?? null,
      rng: tp.random.getState?.() ?? null,
      controls: captureFields(this.controls, SIM_STATE_SKIP),
      drift: captureFields(this.driftPhysics, SIM_STATE_SKIP),
      aiMultiProbeSticky: this._aiMultiProbeSticky,
    };
  }

  /** Put back a captureSimState() result (and re-sync the physics body). */
  restoreSimState(s) {
    const tp = this.terrainPhysics;
    this.mesh.position.copyFrom(s.position);
    this.mesh.rotation.copyFrom(s.rotation);
    restoreFields(this.state, s.state);
    restoreFields(tp, s.terrain);
    tp._continuityOptions.transitionLock.surfaceId = s.lockSurfaceId;
    if (tp._terrainQuery) tp._terrainQuery._lastResolvedSurface = s.querySurface;
    if (s.rng !== null) tp.random.setState?.(s.rng);
    restoreFields(this.controls, s.controls);
    restoreFields(this.driftPhysics, s.drift);
    this._aiMultiProbeSticky = s.aiMultiProbeSticky;
    this.syncPhysicsBody();
  }

  /** Debug-overlay payload for the last updateSim() (reused object). */
  getDebugInfo() {
    const f = this._simFrame;
    const payload = this._debugInfo;
    payload.compression = this.state.suspensionCompression;
    payload.groundedness = f.groundedness;
    payload.controlGroundedness = f.controlGroundedness;
    payload.penetration = f.penetration;
    payload.verticalVelocity = this.state.velocity.y;
    payload.speed = f.speed;
    payload.effectiveGrip = f.effectiveGrip;
    payload.slipAngle = this.state.slipAngle;
    payload.terrainGripMultiplier = f.terrainGripMultiplier;
    payload.x = this.mesh.position.x;
    payload.y = this.mesh.position.y;
    payload.z = this.mesh.position.z;
    const floorSurface = this.terrainPhysics.floorSurface;
    payload.surfaceId = floorSurface?.surfaceId ?? '-';
    payload.surfaceKind = floorSurface?.kind ?? '-';
    payload.surfaceLevel = floorSurface?.level ?? '-';
    return payload;
  }

  /**
   * Advance the truck's physical state one step: AI input, terrain, controls,
   * drag/drift, integration, rotation, physics-body sync. Touches nothing
   * visual. Returns the step's derived values (also kept on `_simFrame`) for
   * updatePresentation() and the debug payload.
   */
  updateSim(input, deltaTime, terrainManager = null, track = null, effectsFocusPosition = null, profiler = null) {
    const profile = (label, fn) => {
      if (!profiler) return fn();
      return profiler.measure(label, fn);
    };

    // If AI driver, get input from driver
    if (this.driver) {
      profile('truck.aiInput', () => {
        this._forward.set(Math.sin(this.state.heading), 0, Math.cos(this.state.heading));
        const fwdSpeed = this.state.velocity.dot(this._forward);
        input = this.driver.getInput(this.mesh.position, this.state.heading, fwdSpeed, deltaTime);
      });
    }
    
    // Update boost timer
    profile('truck.controls.boost', () => this.controls.updateBoost(deltaTime));
    this.controls.updateLockouts(deltaTime);
    
    // Terrain physics (gravity, suspension, slopes)
    let terrainLowDetail = false;
    let forceMultiProbeTerrainSampling = false;

    if (this.driver) {
      // Multi-probe floor sampling is only needed near elevated surfaces, where
      // edge/ramp capture matters; on open ground a single probe is reliable and
      // far cheaper. Enable it when on or near a bridge, with a sticky timer so it
      // stays on briefly through approaches and exits.
      const onElevated = (this.terrainPhysics.floorSurface?.level ?? 0) > 0;
      const nearBridge = onElevated || (
        this._driveSurfaceManager?.hasElevatedSurfaceNear(
          this.mesh.position.x,
          this.mesh.position.z,
          AI_BRIDGE_MULTIPROBE_RADIUS
        ) ?? false
      );

      if (nearBridge) {
        this._aiMultiProbeSticky = AI_BRIDGE_MULTIPROBE_STICKY_S;
      } else if (this._aiMultiProbeSticky > 0) {
        this._aiMultiProbeSticky = Math.max(0, this._aiMultiProbeSticky - deltaTime);
      }

      forceMultiProbeTerrainSampling = this._aiMultiProbeSticky > 0;

      if (effectsFocusPosition && !forceMultiProbeTerrainSampling) {
        const dx = this.mesh.position.x - effectsFocusPosition.x;
        const dz = this.mesh.position.z - effectsFocusPosition.z;
        terrainLowDetail =
          dx * dx + dz * dz > AI_TERRAIN_LOW_DETAIL_DIST * AI_TERRAIN_LOW_DETAIL_DIST;
      }
    }

    const { groundedness, controlGroundedness, penetration } = profile(
      'truck.terrainPhysics',
      () => this.terrainPhysics.update(this.mesh, deltaTime, track, {
        lowDetail: terrainLowDetail,
        forceMultiProbe: forceMultiProbeTerrainSampling,
      })
    );
    
    // The terrain paint grid is XZ-only, so a naive lookup reports whatever is
    // painted on the ground below even when the truck is actually riding a
    // built surface (driveBox ramp, bridge deck) well above it.
    //
    // Asked by surface *kind*, not by layer: a driveBox registers its deck at
    // level 0 (deriveDriveBoxGrid defaults layerId to 0), so a level test reads
    // a ramp as natural ground and hands back whatever is painted underneath it.
    const floorSurface = this.terrainPhysics.floorSurface;
    const onNaturalGround = (floorSurface?.kind ?? 'ground') === 'ground';

    // Get terrain modifiers — only apply when wheels are actually on or near the ground
    let terrainGripMultiplier = 1.0;
    let terrainDragMultiplier = 1.0;
    let terrainRoughness = 0;
    let terrain = null;
    const isGrounded = penetration > -0.3;
    profile('truck.terrainSample', () => {
      if (!isGrounded) return;
      // Built drive surfaces render with packed-dirt texturing (see BridgeMesh's
      // terrainType) regardless of what's painted below — grip and drag should
      // match that, not the ground paint underneath, so a ramp built over grass
      // or mud doesn't inherit that terrain's grip. A surface can name its own
      // terrain instead (tunnel floors do).
      terrain = (onNaturalGround && terrainManager)
        ? terrainManager.getTerrainAt(this.mesh.position)
        : (floorSurface?.terrain ?? TERRAIN_TYPES.PACKED_DIRT);
      terrainGripMultiplier = terrain.gripMultiplier;
      terrainDragMultiplier = terrain.dragMultiplier;
      terrainRoughness = terrain.roughness ?? 0;
    });

    // `terrain` is already null while airborne; drop it too when riding a built
    // surface, otherwise crossing a bridge — or launching off a ramp at a
    // water's edge — sprays water off a deck the truck never left. A surface
    // with its own terrain raises that terrain's dust.
    const effectsTerrain = onNaturalGround || floorSurface?.terrain ? terrain : null;

    const speed = this.state.velocity.length();
    // Horizontal (XZ) speed for steering/grip calculations — excludes velocity.y
    // so that airborne Y velocity doesn't inflate speedRatio and cause extra understeer.
    const hSpeed = Math.sqrt(
      this.state.velocity.x * this.state.velocity.x +
      this.state.velocity.z * this.state.velocity.z
    );

    // Apply roughness bumps — vertical impulses + pitch/roll jitter scaled by terrain and speed
    profile('truck.roughnessBumps', () =>
      this.terrainPhysics.applyRoughnessBumps(terrainRoughness, hSpeed, groundedness, deltaTime)
    );
    this._forward.set(Math.sin(this.state.heading), 0, Math.cos(this.state.heading));
    
    // Calculate speed-based factors (use hSpeed so velocity.y doesn't inflate understeer)
    const { effectiveTurnSpeed, effectiveGrip, rearTractionFactor, throttleBreak } = profile(
      'truck.controls.speedFactors',
      () => this.controls.calculateSpeedFactors(
        hSpeed, terrainGripMultiplier, controlGroundedness, input, deltaTime
      )
    );

    // Handle input
    profile('truck.controls.steering', () =>
      this.controls.updateSteering(input, effectiveTurnSpeed, controlGroundedness, deltaTime)
    );
    profile('truck.controls.acceleration', () =>
      this.controls.updateAcceleration(input, this._forward, controlGroundedness, deltaTime)
    );

    // Apply drag
    profile('truck.drag', () =>
      this.driftPhysics.applyDrag(speed, input, deltaTime, terrainDragMultiplier, controlGroundedness)
    );

    // Apply grip and drift physics — rearTractionFactor encodes weight transfer:
    // throttle loosens rear (mild), braking unloads rear (significant).
    profile('truck.drift', () =>
      this.driftPhysics.applyGripAndDrift(this._forward, effectiveGrip, rearTractionFactor, deltaTime, throttleBreak)
    );
    
    // Handbrake hold takes effect after every other pass (terrain gravity,
    // drag, drift) has run this frame, so it wins over all of them.
    if (this.state.parked) {
      this.state.velocity.setAll(0);
    }

    // Movement - apply full 3D velocity (Y integration now handled here, not in TerrainPhysics)
    profile('truck.integrate', () => {
      const { x: prevX, y: prevY, z: prevZ } = this.mesh.position;
      this.mesh.position.x += this.state.velocity.x * deltaTime;
      this.mesh.position.y += this.state.velocity.y * deltaTime;
      this.mesh.position.z += this.state.velocity.z * deltaTime;
      this.terrainPhysics.clampToTunnelRoof(this.mesh, prevX, prevY, prevZ);
    });

    // Update rotation — pivot yaw about the front axle so the rear swings out.
    profile('truck.rotate', () => {
      const prevHeading = this.mesh.rotation.y;
      const newHeading = this.state.heading;
      // Keep the front-axle point fixed: pos + fwd(prev)*L == newPos + fwd(new)*L
      this.mesh.position.x += (Math.sin(prevHeading) - Math.sin(newHeading)) * YAW_PIVOT_FORWARD;
      this.mesh.position.z += (Math.cos(prevHeading) - Math.cos(newHeading)) * YAW_PIVOT_FORWARD;
      this.mesh.rotation.y = newHeading;
    });

    // Apply chassis terrain orientation before syncing the physics body so the
    // slope pitch/roll is live this frame. (Body lean/dive/bob is applied later
    // by the visual puppet's sprung-mass model in body.update.)
    profile('truck.roll', () =>
      this.driftPhysics.updateRoll(this.mesh)
    );

    // Sync physics body
    profile('truck.syncPhysics', () => this.syncPhysicsBody());

    const f = this._simFrame;
    f.input = input;
    f.speed = speed;
    f.hSpeed = hSpeed;
    f.groundedness = groundedness;
    f.controlGroundedness = controlGroundedness;
    f.penetration = penetration;
    f.isGrounded = isGrounded;
    f.onNaturalGround = onNaturalGround;
    f.terrain = terrain;
    f.effectsTerrain = effectsTerrain;
    f.effectiveGrip = effectiveGrip;
    f.terrainGripMultiplier = terrainGripMultiplier;
    return f;
  }

  /**
   * Visual/audio side of a step, driven by the last updateSim(): body puppet,
   * tunnel darkening, engine audio, particles, tire marks, wake.
   */
  updatePresentation(deltaTime, terrainManager = null, track = null, effectsFocusPosition = null, profiler = null) {
    if (this.headless) return;
    const profile = (label, fn) => {
      if (!profiler) return fn();
      return profiler.measure(label, fn);
    };
    const {
      input, speed, hSpeed, groundedness, penetration, isGrounded, onNaturalGround, terrain, effectsTerrain,
    } = this._simFrame;
    if (!input) return; // nothing simulated yet (e.g. a predicted truck's first frame)

    // Animate visual puppet — use the floor Y already resolved by TerrainPhysics this frame.
    // This is the effective surface (bridge deck or ground) rather than just raw terrain.
    const terrainY = track ? this.terrainPhysics.lastFloorY : null;
    this._surfaceSampleTrack = track;
    this._surfaceSampleFallback = terrainY ?? 0;
    let bodyUpdateInterval = this._bodyUpdateInterval;
    if (this.driver && effectsFocusPosition) {
      const dx = this.mesh.position.x - effectsFocusPosition.x;
      const dz = this.mesh.position.z - effectsFocusPosition.z;
      const distSq = dx * dx + dz * dz;
      const near = 35;
      const far = 75;
      if (distSq >= far * far) {
        bodyUpdateInterval = this._bodyUpdateIntervalFar;
      } else if (distSq >= near * near) {
        bodyUpdateInterval = this._bodyUpdateIntervalMid;
      }
    }

    this._bodyUpdateAccumulator += deltaTime;
    if (
      bodyUpdateInterval <= 0 ||
      this._bodyUpdateAccumulator >= bodyUpdateInterval
    ) {
      const bodyDt = this._bodyUpdateAccumulator;
      this._bodyUpdateAccumulator = 0;
      profile('truck.bodyVisual', () =>
        this.body.update(this.state, input, hSpeed, bodyDt, terrainY, groundedness, this._surfaceSampler, penetration)
      );
    }

    // Inside a tunnel: darken the truck and show it through the hill; the
    // player's truck also brings up that tunnel's wall hint.
    const bore = this.terrainPhysics.tunnelBore(this.mesh);
    this.body.setTunnelDepth?.(bore?.depth ?? null);
    if (!this.driver) this.scene?.metadata?.tunnelBore?.setFocus(bore);

    profile('truck.audio', () => {
      this.audioController?.update({
        state: this.state,
        speed,
        hSpeed,
        groundedness,
        deltaTime,
        maxSpeed: this.state.maxSpeed,
        mesh: this.mesh,
        track,
        currentTerrain: effectsTerrain,
        input,
      });
    });

    this._particleUpdateAccumulator += deltaTime;
    if (
      this._particleUpdateInterval <= 0 ||
      this._particleUpdateAccumulator >= this._particleUpdateInterval
    ) {
      const particleDt = this._particleUpdateAccumulator;
      this._particleUpdateAccumulator = 0;
      let effectScaleOverride = 1;
      if (this.driver && effectsFocusPosition) {
        // Distance-based AI VFX fade: full nearby, fade out toward far range.
        const dx = this.mesh.position.x - effectsFocusPosition.x;
        const dz = this.mesh.position.z - effectsFocusPosition.z;
        const distSq = dx * dx + dz * dz;
        const near = 45;
        const far = 110;
        if (distSq >= far * far) {
          effectScaleOverride = 0;
        } else if (distSq > near * near) {
          const dist = Math.sqrt(distSq);
          effectScaleOverride = 1 - (dist - near) / (far - near);
        }
      }

      profile('truck.particles', () => this.particles.update(
        this.state,
        hSpeed,
        groundedness,
        particleDt,
        effectsTerrain,
        effectScaleOverride
      ));

      // Tire marks: rubber scrubs off when the truck slides, and when it brakes
      // hard from speed. Unlike the particle scale, distance is a plain on/off
      // gate — marks persist, so a faint one laid at range would stay faint next
      // to the dark ones laid up close.
      profile('truck.tireMarks', () => {
        const driftMark = Math.min(1, Math.max(0, this.state.slipAngle - this.state.driftThreshold) * 4);
        const fwdSpeed = this.state.velocity.x * this._forward.x + this.state.velocity.z * this._forward.z;
        const brakeMark = input.back && fwdSpeed > TIRE_MARK_BRAKE_SPEED
          ? Math.min(1, (fwdSpeed - TIRE_MARK_BRAKE_SPEED) / 8)
          : 0;
        // Water leaves no rubber; bridge decks do, so this checks the painted
        // terrain only where the truck is actually on it.
        const onWater = onNaturalGround && terrain?.name === 'water';
        // groundedness alone isn't enough here: it's smoothed over several frames
        // (see TerrainPhysics.js) so grip/pitch don't flicker on bumps, but that
        // lag means it reads "grounded" for a beat after a real launch. sampleY()
        // then draws the mark onto whatever terrain sits under the truck's XZ,
        // even mid-arc over a ramp face it never touched. isGrounded is the same
        // instant, unlagged check used above for water spray — reuse it here.
        const canMark = groundedness > 0.35 && isGrounded && !onWater && effectScaleOverride > 0.05;

        this.tireMarks.update(track?._sharedTireMarks, {
          position: this.mesh.position,
          heading: this.state.heading,
          strength: canMark ? Math.max(driftMark, brakeMark) : 0,
          sampleY: this._surfaceSampler,
          // Resolved fresh per node rather than once per frame from `terrain`
          // — terrain colour is static, so this gives the identical result
          // and lets a replayed streak (see TireMarks.appendHistory) resolve
          // colour the same way with nothing extra to persist.
          colorForPoint: (x, z) => tireMarkColorForTerrain(terrainManager?.getTerrainAt?.({ x, z })?.color),
        });
      });

      // Wake V. Gated like the splash spray in ParticleEffects rather than like
      // tire marks: wading keeps groundedness low (~0.3) because the suspension
      // extends over the submerged bed, so the strict grounded test used above
      // would suppress the wake exactly when the truck is deepest. The depth
      // queries are XZ-only, so gate on being on the natural ground: not in the
      // air (`terrain` is null) nor on a built surface, which keeps a truck jumping
      // over a lake — or crossing a bridge above one — from drawing a wake. (`terrain` is packed dirt on a deck.)
      profile('truck.wakeRibbon', () => {
        // Mud pools get the same wake trail as real water — both read off the
        // scene's shared depth queries, so a truck wading through either one
        // leaves the same V behind it.
        const onGround = onNaturalGround && terrain;
        const waterDepth = onGround
          ? (this.scene?.metadata?.waterDepthAt?.(this.mesh.position.x, this.mesh.position.z) ?? 0)
          : 0;
        const mudDepth = onGround
          ? (this.scene?.metadata?.mudDepthAt?.(this.mesh.position.x, this.mesh.position.z) ?? 0)
          : 0;
        const liquidDepth = Math.max(waterDepth, mudDepth);
        this.wakeRibbon.update({
          position: this.mesh.position,
          heading: this.state.heading,
          speed: hSpeed,
          dt: particleDt,
          wading: liquidDepth > SPLASH_MIN_DEPTH && groundedness > 0.1 && hSpeed > 1,
          waterDepth: liquidDepth,
          sampleY: this._surfaceSampler,
        });
      });
      this._particleUpdateAccumulator = 0;
    }

  }

  syncPhysicsBody() {
    if (this.physics) {
      const node = this.physics.body.transformNode;
      node.position.copyFrom(this.mesh.position);

      // Keep physics transform in Euler mode to match `mesh.rotation` driven by heading.
      // Only copy heading for collision orientation; visual roll/pitch is purely cosmetic.
      node.rotationQuaternion = null;
      node.rotation.y = this.mesh.rotation.y;
    }
  }

  /**
   * Teleport the truck to a position and heading, zeroing all motion.
   * Use this for respawning — no need to destroy and recreate the truck.
   */
  teleportTo(position, heading) {
    this.mesh.position.copyFrom(position);
    this.state.heading = heading;
    this.mesh.rotation.y = heading;
    this.state.velocity.setAll(0);
    this.state.suspensionCompression = 0;
    this.state.boostActive = false;
    this.state.boostTimer = 0;
    this.state.speedBoostActive = false;
    this.state.speedBoostTimer = 0;
    this.controls.reset();
    const body = this.physics?.body;
    if (body) {
      body.setLinearVelocity(Vector3.Zero());
      body.setAngularVelocity(Vector3.Zero());
    }
    this.syncPhysicsBody();
  }

}
