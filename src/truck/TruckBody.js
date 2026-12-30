import { MeshBuilder, StandardMaterial, Color3, Vector3, Matrix, TransformNode, DynamicTexture, Constants } from "@babylonjs/core";
import { OBJFileLoader } from "@babylonjs/loaders/OBJ/objFileLoader";
import truckTireUrl  from "../assets/models/truck-tire-v2.obj?url";
import { basicColors } from "../constants";
import { parseColorValue } from "../utils/mesh-color.js";
import { tunnelShadeAt } from "../world/tunnel-geometry.js";

// Skip MTL lookup — materials are applied programmatically
OBJFileLoader.MATERIAL_LOADING_FAILS_SILENTLY = true;
OBJFileLoader.SKIP_MATERIALS = true;

import { clamp } from "../utils/math-utils.js";
import { loadDisplaySettings } from "../settingsStorage.js";
import { cloneSharedModel } from "../utils/shared-models.js";

/** Whether AI trucks should cast real (cube-map) shadows, per display settings. */
function _aiTruckShadowsEnabled() {
  return loadDisplaySettings().aiTruckShadows !== false;
}

/**
 * Sprung-mass body dynamics — one coherent model for all visual body motion.
 *
 * The cab is a mass on soft suspension sitting on the wheels. Its three visual
 * degrees of freedom are each an underdamped spring whose *target* is set by the
 * chassis's acceleration in truck-local space — the same weight transfer a real
 * occupant feels:
 *   - heave (vertical bob) ← vertical accel   (landings, bumps)
 *   - pitch (dive / squat)  ← longitudinal accel (brake / throttle)
 *   - roll  (body lean)     ← lateral accel     (cornering)
 * The spring gives each its inertia, overshoot and settle. All three share one
 * frequency/damping family, so dive, lean and bob move together — which reads as
 * real suspension rather than a set of independent scripted tilts.
 *
 * Per DOF: freq = bounce speed (Hz); damping < 1 = underdamped (overshoot);
 *          gain = target deflection per m/s² of accel; max = clamp on deflection.
 */
const BODY_DYN = {
  heave: { freq: 1.8, damping: 0.30, gain: 0.0090, max: 0.14 }, // units
  pitch: { freq: 2.0, damping: 0.45, gain: 0.0130, max: 0.14 }, // radians
  roll:  { freq: 2.2, damping: 0.45, gain: 0.0190, max: 0.15 }, // radians
  maxDt: 1 / 30, // clamp per-substep dt so a frame spike can't destabilise a spring
};

/**
 * Chassis-attitude contribution from the four wheel contact heights.
 *
 * The accel-driven pitch/roll targets above never look at the ground, and the
 * physics-box terrain tilt (TerrainPhysics) reads a single ground normal at the
 * truck centre — so terrain that's uneven *under* the truck but doesn't swing
 * that centre normal (small bumps, ruts, a rock under one wheel) leaves the body
 * dead level while it heaves straight up. The front/rear and left/right deltas
 * of the already-sampled wheel positions are exactly that missing differential;
 * added into the pitch/roll spring targets they make the body rock over rough
 * ground. Gain < 1 keeps it arcade — even a hard one-wheel hit only leans the
 * body part way, and the springs turn it into a settle, not a 1:1 shake. On flat
 * ground and uniform slopes the four deltas are ~0, so this never double-counts
 * the box tilt.
 */
const CONTACT_ATTITUDE = {
  pitchGain: 0.55,
  rollGain:  0.50,
};

/**
 * Landing bounce. The accel-driven heaveTarget above can't catch a landing on
 * its own: the impact is a ~1-frame velocity kill (a one-frame target barely
 * moves an underdamped spring). So on the airborne→grounded transition we kick
 * the heave spring's velocity directly by the captured descent speed — the
 * spring turns that into a squat + rebound.
 *
 * The kick fires on the velocity arrest — the frame the fall is killed — not on
 * a fixed penetration threshold. The chassis is often caught ~0.3 m up (velocity
 * and downhill groundedness inflate the contact response), then eases in the
 * last stretch over several frames; waiting for a gap threshold there lags the
 * bounce ~130 ms behind the visible impact. Groundedness is avoided entirely: it
 * smooths/collapses too slowly to time a hard landing.
 */
const LAND = {
  contactGap:     0.20,  // gap below terrain (m) beyond which we track the fall speed
  minImpactSpeed: 1.0,   // min downward speed (m/s) to produce a bounce
  arrestFraction: 0.5,   // fire once the fall decelerates past this fraction of its peak
  kickPerSpeed:   1.0,   // heave-velocity kick per m/s of impact speed
  maxKick:        7.5,   // clamp on the heave-velocity kick
};

/**
 * Ground stop. The physics box may sink into the ground on a hard landing or a steep
 * climb, and the body springs push it further, so the visible body is held up: its
 * axles come no closer to the ground than their travel allows, and its nose, tail and
 * belly stay above it. Each end lifts by itself, so a nose meeting a hill pitches up,
 * slowly enough that it dips into a steep ramp for a moment rather than kicking up.
 */
const GROUND_STOP = {
  travel:    0.40, // how far an axle can squat from ride height, × suspensionTravel (m)
  clearance: 0.04, // gap kept under the nose, tail and belly (m)
  rise:      14,   // fastest the whole body is lifted (m/s)
  tilt:      2,    // fastest one end is lifted on its own (m/s)
  release:   10,   // how fast the body settles back off the stop (s⁻¹)
};
const RIDE_GAP = 0.08; // the physics box rides this far above the ground (TerrainPhysics SPRING.rideHeight)

// Widest points of the wheels, sides and roof (m, truck-local x/y), for resting
// a flipping truck on the ground. See _liftFlippedBody.
const FLIP_OUTLINE = [[1.25, -0.45], [-1.25, -0.45], [1.15, 0.9], [-1.15, 0.9], [0.75, 1.5], [-0.75, 1.5]];
const FLIP_LIFT_RATE = 18; // how fast the body rises onto / drops off that rest height (s⁻¹)

/**
 * TruckBody — builds a purely visual puppet parented to the physics box mesh.
 *
 * All parts are children of `parent` (the invisible physics box), so they
 * automatically follow its position, heading and roll for free.
 *
 * Per-frame call update(state, input, speed, dt) to animate:
 *   - wheel spin  (all four wheels, driven by speed)
 *   - front-wheel steer (turn angle driven by input + heading rate)
 *   - suspension travel (each corner samples state.suspensionCompression)
 */
export class TruckBody {
  /**
   * @param {Mesh}    parent  - the invisible physics box mesh
   * @param {Scene}   scene
   * @param {Object}  shadows - ShadowGenerator
   * @param {Object}  colors  - { body, cabin, wheel, detail }
   */
  constructor(parent, scene, shadows, colors = {}, vehicleDef = null, options = null) {
    this.parent  = parent;
    this.scene   = scene;
    this.shadows = shadows;
    this._disableDynamicShadows = options?.disableDynamicShadows === true;
    // Ghost mode: render the whole puppet as a translucent, unlit blue replay
    // truck (used by HotLapMode). Implies no dynamic shadows and no contact blob.
    this._ghost = options?.ghost === true;
    this._ghostAlpha = options?.ghostAlpha ?? 0.6;
    if (this._ghost) this._disableDynamicShadows = true;

    // AI trucks cast real shadows only when the "AI Truck Shadows" display
    // setting is on (it's a perf lever); the player truck always casts. A
    // forced-off truck (ghost / hot-lap) never casts regardless. `_castShadows`
    // is the live flag `_styleMesh` reads; it follows the setting at runtime.
    this._aiTruck = options?.aiTruck === true;
    this._castShadows = !this._disableDynamicShadows
      && (!this._aiTruck || _aiTruckShadowsEnabled());
    if (this._aiTruck && !this._disableDynamicShadows) {
      this._onDisplaySettingsChanged = () => this._setCastShadows(_aiTruckShadowsEnabled());
      window.addEventListener('offroad:display-settings-changed', this._onDisplaySettingsChanged);
      // Race trucks go down with their scene and never get dispose() called.
      scene.onDisposeObservable.addOnce(() => this._stopDisplaySettingsListener());
    }
    this.vehicleDef = vehicleDef;
    this._parentHalfHeight = parent.getBoundingInfo()?.boundingBox?.extendSize?.y ?? 0.4;

    // Wheel geometry — from vehicle def, falling back to defaults matching the OBJ model
    const g = vehicleDef?.wheels ?? {};
    const frontHalfTrack = (g.frontTrackWidth ?? g.trackWidth ?? 2.4) / 2;
    const rearHalfTrack  = (g.rearTrackWidth  ?? g.trackWidth ?? 2.4) / 2;
    const frontAxle      =  g.frontAxle  ?? 1.5;
    const rearAxle       =  g.rearAxle   ?? -1.2;
    const frontScale     =  g.frontScale ?? [1.2, 1.2, 1.2];
    const rearScale      =  g.rearScale  ?? [1.2, 1.2, 1.2];
    this._wheelRadius    =  g.radius ?? 0.36;
    this._wheelBaseY     = (g.baseYOffset ?? 0.20);
    this._wheelMaxDrop   = (g.maxDrop ?? 0.32);
    this._wheelMaxRise   = (g.maxRise ?? 0.15);
    this._wheelFollowMinGroundedness = (g.followMinGroundedness ?? 0.2);
    // Fallback trigger for wheel terrain-following, using raw (unsmoothed)
    // penetration instead of the twice-smoothed groundedness above. On a hard
    // landing or steep uphill entry, groundedness takes a few frames to ramp
    // through its low-pass filters, during which the wheels would otherwise sit
    // at their flat "hanging" pose while the chassis is already near the slope
    // — visible as the front tires sinking in for a moment before popping out.
    this._wheelFollowHoverGap = (g.followHoverGap ?? 0.35);

    // Body OBJ URL — resolved by VehicleLoader and stored on the def
    this._modelUrl = vehicleDef?.modelUrl ?? null;

    // Per-vehicle body mesh transform overrides (position, rotation, scaling)
    const bt = vehicleDef?.bodyTransform ?? {};
    this._bodyPosition = bt.position ?? [0, 0.66, 0.0];
    this._bodyRotation = bt.rotation ?? [-Math.PI / 2, 0, 0];
    this._bodyScaling  = bt.scaling  ?? [1, 1, 1];

    // Per-vehicle suspension travel: scales the body's max heave/pitch/roll
    // deflection (BODY_DYN.*.max). <1 = short vehicles with little travel,
    // >1 = long-travel rigs that lean and bob further. 1 = reference.
    this._suspensionTravel = vehicleDef?.suspensionTravel ?? 1;

    this._wheelDefs = [
      { id: "FL", x:  frontHalfTrack, z: frontAxle, isFront: true,  scale: frontScale },
      { id: "FR", x: -frontHalfTrack, z: frontAxle, isFront: true,  scale: frontScale },
      { id: "RL", x:  rearHalfTrack,  z: rearAxle,  isFront: false, scale: rearScale  },
      { id: "RR", x: -rearHalfTrack,  z: rearAxle,  isFront: false, scale: rearScale  },
    ];

    // Lever arms for the contact-plane attitude (see CONTACT_ATTITUDE): axle
    // separation and the front-track width the sampled wheel-height deltas are
    // divided by to get pitch / roll angles.
    this._contactWheelbase = Math.max(0.1, frontAxle - rearAxle);
    this._contactTrack     = Math.max(0.1, frontHalfTrack + rearHalfTrack);


    // Sprung-mass node: carries the body's heave/pitch/roll relative to the
    // chassis (driven by BODY_DYN). Sits between the physics box and the static
    // body transform so cab dynamics never touch collision or the model's own
    // orientation.
    this._bodyDynNode = new TransformNode("truckBodyDyn", scene);
    this._bodyDynNode.parent = parent;

    // Visual root for the body (chassis, cabin). Holds the static body transform
    // (ride height, model orientation, scale); parented to the dynamics node so
    // it inherits the sprung motion.
    this._visualRoot = new TransformNode("truckBodyRoot", scene);
    this._visualRoot.parent = this._bodyDynNode;

    // Wheel root gets the FULL terrain correction so wheels always
    // stay above the ground surface.
    this._wheelRoot = new TransformNode("truckWheelRoot", scene);
    this._wheelRoot.parent = parent;

    this.colors = {
      body:   colors.body   ?? basicColors.red.diffuse,
      cabin:  colors.cabin  ?? basicColors.black.diffuse,
      wheel:  colors.wheel  ?? basicColors.black.diffuse,
      rim:    colors.rim    ?? basicColors.white.diffuse,
      detail: colors.detail ?? basicColors.gray.diffuse,
    };

    this._parts = [];   // all meshes — for disposal
    // Tunnel interior (setTunnelDepth): each part material's own colours, the
    // shade currently applied, and the see-through-the-hill silhouettes.
    this._baseLook = new Map();   // material → { diffuse, specular }
    this._tunnelShade = 1;
    this._silhouettes = new Map(); // part mesh → silhouette clone
    this._silhouetteMat = null;
    this._silhouetteOn = false;
    this._wheels = [];  // { mesh, isFront, side: 'L'|'R', baseLocalY }
    this._sampledWheelBaseY = [];
    this._hasWheelSamples = false;

    // Reused temporaries for wheel anchor world transform (avoid per-frame allocs)
    this._tmpAnchorLocal = new Vector3();
    this._tmpAnchorWorld = new Vector3();
    this._tmpDesiredWorld = new Vector3();
    this._tmpDesiredLocal = new Vector3();
    this._tmpInvMatrix    = new Matrix();

    this._steerAngle = 0;  // current front-wheel steer angle (radians)
    this._wheelSpin  = 0;  // accumulated wheel-roll angle (radians)
    // Sprung-mass body dynamics state. See BODY_DYN / _updateBodyDynamics.
    this._dyn = {
      heave: { x: 0, v: 0 },  // vertical offset (units) + velocity
      pitch: { x: 0, v: 0 },  // nose dive/squat (rad) + velocity
      roll:  { x: 0, v: 0 },  // body lean (rad) + velocity
    };
    this._lastVx = 0; this._lastVy = 0; this._lastVz = 0; // prev chassis velocity
    this._dynInit = false;   // seed velocity on first frame before deriving accel
    this._airborneVy = 0;    // deepest downward chassis speed seen while airborne (0 = grounded)
    this._flipLift = 0;      // see _liftFlippedBody
    // See GROUND_STOP: lift at each end, and the body's lowest points (truck-local).
    this._stopFront = this._stopRear = 0;
    this._wheelFloorY = [];
    this._underside = { x: 0.8, nose: { y: 0.5, z: 2 }, tail: { y: 0.5, z: -2 }, belly: 0.5 };
    this._contactShadow = null;
    this._contactShadowMat = null;
    this._contactShadowTex = null;

    this._build();
  }

  // ─── Build ────────────────────────────────────────────────────────────────

  _build() {
    // Body loaded asynchronously from OBJ (falls back to boxes on failure)
    this._loadBody();

    // ── Wheels ───────────────────────────────────────────────────────────
    for (const def of this._wheelDefs) {
      const baseY = this._wheelBaseY;
      const entry = {
        mesh: null,
        isFront: def.isFront,
        side: def.x > 0 ? "L" : "R",
        baseLocalY: baseY,
        anchorX: def.x,
        anchorZ: def.z,
      };
      this._wheels.push(entry);
      this._loadTireMesh({ name: `wheel_${def.id}`, position: new Vector3(def.x, baseY, def.z), entry, scale: def.scale });
    }

    // Default to fully extended visual drop until first terrain sample.
    this._sampledWheelBaseY = this._wheels.map(w => w.baseLocalY - this._wheelMaxDrop);

    // Add a simple blob shadow so the truck always reads as grounded.
    // (Ghost replays skip it — a dark blob under a translucent truck looks off.)
    if (!this._ghost) this._createContactShadow();
  }

  /** Wheel hubs in truck space: `{ x, z, isFront }`. */
  get wheelHubs() {
    return this._wheelDefs;
  }

  /**
   * Rear wheel placement in truck-local metres, resolved from the vehicle def
   * with the same fallbacks the wheel meshes use. `axleZ` is negative (behind
   * the truck centre). Tire marks read this so they line up with the wheels
   * rather than the physics box, which is narrower than the real track.
   */
  get rearWheelGeometry() {
    const rear = this._wheelDefs.find(def => !def.isFront) ?? this._wheelDefs[0];
    return { halfTrack: Math.abs(rear.x), axleZ: rear.z };
  }

  _createContactShadow() {
    const shadow = MeshBuilder.CreateGround("truckContactShadow", {
      width: 3,
      height: 5,
      subdivisions: 1,
    }, this.scene);
    shadow.isPickable = false;
    shadow.receiveShadows = false;
    shadow.alwaysSelectAsActiveMesh = true;

    const tex = new DynamicTexture("truckContactShadowTex", { width: 128, height: 128 }, this.scene, false);
    const ctx = tex.getContext();
    const g = ctx.createRadialGradient(64, 64, 8, 64, 64, 64);
    g.addColorStop(0.0, "rgba(0,0,0,0.9)");
    g.addColorStop(0.45, "rgba(0,0,0,0.55)");
    g.addColorStop(0.8, "rgba(0,0,0,0.18)");
    g.addColorStop(1.0, "rgba(0,0,0,0)");
    ctx.clearRect(0, 0, 128, 128);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    tex.hasAlpha = true;
    tex.update();

    const mat = new StandardMaterial("truckContactShadowMat", this.scene);
    mat.disableLighting = true;
    mat.emissiveColor = new Color3(0, 0, 0);
    mat.diffuseColor = new Color3(0, 0, 0);
    mat.opacityTexture = tex;
    mat.alpha = 0.48;
    mat.backFaceCulling = false;
    shadow.material = mat;

    this._contactShadow = shadow;
    this._contactShadowMat = mat;
    this._contactShadowTex = tex;
  }

  async _loadBody() {
    if (!this._modelUrl) {
      console.warn('[TruckBody] No modelUrl on vehicleDef — using box fallback');
      this._buildBoxBody();
      return;
    }
    try {
      const meshes = await cloneSharedModel(this.scene, this._modelUrl, this._visualRoot);

      // Apply the overall body transform on the visual root so imported meshes
      // inherit the same orientation, scaling, and position.
      this._visualRoot.rotation = new Vector3(...this._bodyRotation);
      this._visualRoot.scaling  = new Vector3(...this._bodyScaling);
      this._visualRoot.position = new Vector3(...this._bodyPosition);

      for (const mesh of meshes) {
        const color = this._meshColorFor(mesh);
        this._styleMesh(mesh, color);
        mesh.receiveShadows = false; // prevents self-shadowing artifacts
        this._parts.push(mesh);
      }
      // Mud flaps bend, so they don't hold the body up.
      this._measureUnderside(meshes.filter((mesh) => !mesh.name.endsWith("_mud_flap")));
    } catch (err) {
      console.warn('[TruckBody] body mesh load failed — using box fallback:', err);
      this._buildBoxBody();
    }
  }

  /** Find the lowest points of the loaded body: its front and rear quarters, and between. */
  _measureUnderside(meshes) {
    const toTruck = Matrix.Invert(this._bodyDynNode.computeWorldMatrix(true));
    this._visualRoot.computeWorldMatrix(true);
    const points = meshes.flatMap((mesh) => {
      const matrix = mesh.computeWorldMatrix(true).multiply(toTruck);
      const data = mesh.getVerticesData("position") ?? [];
      return Array.from({ length: data.length / 3 }, (_, i) =>
        Vector3.TransformCoordinates(Vector3.FromArray(data, i * 3), matrix));
    });
    if (!points.length) return;
    let x = 0, front = -Infinity, rear = Infinity;
    for (const p of points) {
      x = Math.max(x, Math.abs(p.x));
      front = Math.max(front, p.z);
      rear = Math.min(rear, p.z);
    }
    const quarter = (front - rear) / 4;
    const lowest = (from, to) =>
      points.reduce((y, p) => (p.z >= from && p.z <= to ? Math.min(y, p.y) : y), Infinity);
    this._underside = {
      x: x * 0.8,
      nose: { y: lowest(front - quarter, front), z: front - quarter / 4 },
      tail: { y: lowest(rear, rear + quarter), z: rear + quarter / 4 },
      belly: lowest(rear + quarter, front - quarter),
    };
  }

  _buildBoxBody() {
    this._box("chassis",
      { width: 1.65, height: 0.8, depth: 4 },
      new Vector3(0, 0.9, 0),
      this.colors.body
    );
    this._box("cabin",
      { width: 1.38, height: 1, depth: 1.2 },
      new Vector3(0, 1.38, 0.38),
      this.colors.cabin
    );
  }

  /**
   * Loads a tyre OBJ and attaches it to the wheel root.
   * @param {string}          name      - mesh name (used for the cylinder fallback too)
   * @param {Vector3}         position  - local position on the parent root
   * @param {Vector3|null}    rotation  - optional rotation (null = upright wheel orientation)
   * @param {TransformNode}   root      - parent node (defaults to _wheelRoot)
   * @param {Object|null}     entry     - wheels array entry; entry.mesh is set when loaded
   */
  async _loadTireMesh({ name, position, rotation = null, root = this._wheelRoot, entry = null, scale = [1.2, 1.2, 1.2] }) {
    const wheelNode = new TransformNode(`${name}_root`, this.scene);
    wheelNode.parent = root;
    wheelNode.position.copyFrom(position);
    if (rotation) {
      wheelNode.rotation.x = rotation.x;
      wheelNode.rotation.y = rotation.y;
      wheelNode.rotation.z = rotation.z;
    }
    wheelNode.scaling.x = position.x > 0 ? -scale[0] : scale[0]; // mirror left-side wheels
    wheelNode.scaling.y = scale[1];
    wheelNode.scaling.z = scale[2];

    try {
      const visualMeshes = await cloneSharedModel(this.scene, this.vehicleDef?.wheels?.modelUrl ?? truckTireUrl, wheelNode); // [tyre, rim]
      this._styleMesh(visualMeshes[0], this.colors.wheel, {
        specularColor: new Color3(0.02, 0.02, 0.02),
        specularPower: 8,
      });
      this._styleMesh(visualMeshes[1], this.colors.rim);
      visualMeshes[0].receiveShadows = false;
      visualMeshes[1].receiveShadows = false;
      this._parts.push(...visualMeshes);

      if (entry) entry.mesh = wheelNode;
    } catch (err) {
      console.warn(`[TruckBody] tire mesh load failed for ${name} — using cylinder fallback:`, err);
      const tyre = MeshBuilder.CreateCylinder(name, {
        diameter: 1.1, height: 0.4, tessellation: 20,
      }, this.scene);
      if (rotation) {
        tyre.rotation = rotation.clone();
      } else {
        tyre.rotation.z = Math.PI / 2;
      }
      tyre.position.setAll(0);
      tyre.parent   = wheelNode;
      this._styleMesh(tyre, this.colors.wheel, {
        specularColor: new Color3(0.02, 0.02, 0.02),
        specularPower: 8,
      });
      tyre.receiveShadows = false;
      this._parts.push(tyre);
      if (entry) entry.mesh = wheelNode;
    }
  }

  // ─── Per-frame update ─────────────────────────────────────────────────────

  /**
   * @param {Object}  state   - truck.state
   * @param {Object}  input   - { forward, back, left, right }
   * @param {number}  speed   - current speed (units/s)
   * @param {number}  dt      - delta time (s)
   */
  update(state, input, speed, dt, terrainY = null, groundedness = 0, sampleSurfaceY = null, penetration = null) {
    // When the physics box dips below the terrain surface, push the wheel root
    // fully above ground so the wheels stay planted. The body's own vertical
    // motion is handled by the sprung-mass dynamics below, not this correction.
    if (terrainY !== null) {
      const physY = this.parent.position.y;
      const minY = terrainY + 0.4; // 0.4 = TRUCK_HALF_HEIGHT
      const deficit = minY - physY;

      // Wheels: full correction — always above terrain
      this._wheelRoot.position.y = deficit > 0 ? deficit : 0;

      // Keep a dark, stable contact shadow under the truck.
      if (this._contactShadow) {
        const hover = Math.max(0, physY - (terrainY + this._parentHalfHeight));
        this._contactShadow.position.set(this.parent.position.x, terrainY + 0.035, this.parent.position.z);
        this._contactShadow.rotation.y = this.parent.rotation.y;
        const radius = 1.45 + Math.min(0.55, hover * 0.8);
        this._contactShadow.scaling.set(radius * 1.35, 1, radius * 0.92);
        if (this._contactShadowMat) {
          this._contactShadowMat.alpha = Math.max(0.14, Math.min(0.56, 0.5 - hover * 0.42));
        }
        this._contactShadow.isVisible = true;
      }
    } else if (this._contactShadow) {
      this._contactShadow.isVisible = false;
    }

    // Body sprung-mass dynamics — heave/pitch/roll relative to the chassis.
    // (Wheels stay on _wheelRoot, which only follows the terrain, so the body
    // leans and bobs over planted wheels like real suspension.)
    this._updateBodyDynamics(state, groundedness, dt, penetration);

    this._liftFlippedBody(state, dt, terrainY);

    let sampledWheelBaseY = this._hasWheelSamples ? this._sampledWheelBaseY : null;
    const nearGround = penetration !== null && penetration > -this._wheelFollowHoverGap;
    if (sampleSurfaceY && !state.flipping && !state.tipping && (groundedness >= this._wheelFollowMinGroundedness || nearGround)) {
      const parentY = this.parent.position.y;
      const fromY = parentY + 2;
      const world = this.parent.computeWorldMatrix(true);

      // Invert the wheel root's world matrix once so we can convert a desired
      // world-space wheel position back to wheel-root local space.  This
      // correctly accounts for parent pitch, roll, and yaw — a plain
      // (floorY - parentY) arithmetic only works when the truck is flat.
      this._wheelRoot.getWorldMatrix().invertToRef(this._tmpInvMatrix);

      for (let i = 0; i < this._wheels.length; i++) {
        const w = this._wheels[i];
        this._tmpAnchorLocal.set(w.anchorX, 0, w.anchorZ);
        Vector3.TransformCoordinatesToRef(this._tmpAnchorLocal, world, this._tmpAnchorWorld);
        const floorY = sampleSurfaceY(this._tmpAnchorWorld.x, this._tmpAnchorWorld.z, fromY, terrainY ?? 0);

        this._wheelFloorY[i] = floorY;

        // Desired wheel-centre world position → wheel-root local space.
        this._tmpDesiredWorld.set(this._tmpAnchorWorld.x, floorY + this._wheelRadius, this._tmpAnchorWorld.z);
        Vector3.TransformCoordinatesToRef(this._tmpDesiredWorld, this._tmpInvMatrix, this._tmpDesiredLocal);

        this._sampledWheelBaseY[i] = this._tmpDesiredLocal.y;
      }
      this._applyGroundStop(dt, sampleSurfaceY, fromY, terrainY);

      this._wheels.forEach((w, i) => {
        // A wheel can rise as far again as its end of the body has been lifted.
        const maxBaseY = w.baseLocalY + this._wheelMaxRise + (w.isFront ? this._stopFront : this._stopRear);
        this._sampledWheelBaseY[i] =
          Math.max(w.baseLocalY - this._wheelMaxDrop, Math.min(maxBaseY, this._sampledWheelBaseY[i]));
      });

      sampledWheelBaseY = this._sampledWheelBaseY;
      this._hasWheelSamples = true;
    } else {
      this._hasWheelSamples = false;
      this._applyGroundStop(dt);
    }

    this._animateWheels(state, speed, dt, input, sampledWheelBaseY);
  }

  /** Hold the body off the ground (GROUND_STOP). With no sampler, just settle back. */
  _applyGroundStop(dt, sampleSurfaceY = null, fromY = 0, terrainY = null) {
    let front = 0, rear = 0;
    if (sampleSurfaceY) {
      const m = this.parent.getWorldMatrix().m;
      const { heave, pitch, roll } = this._dyn;
      const up = Math.max(0.5, m[5]);
      // How far a body point is below `floorY` (sampled under it when left out), along the truck's up.
      const depth = (x, y, z, floorY) => {
        const ly = y + heave.x - z * pitch.x + x * roll.x;
        const at = (k) => x * m[k] + ly * m[k + 4] + z * m[k + 8] + m[k + 12];
        return ((floorY ?? sampleSurfaceY(at(0), at(2), fromY, terrainY ?? 0)) - at(1)) / up;
      };
      const axleY = GROUND_STOP.travel * this._suspensionTravel - this._parentHalfHeight - RIDE_GAP;
      this._wheels.forEach((w, i) => {
        const d = depth(w.anchorX, axleY, w.anchorZ, this._wheelFloorY[i]);
        if (w.isFront) front = Math.max(front, d);
        else rear = Math.max(rear, d);
      });
      const { x, nose, tail, belly } = this._underside;
      const gap = GROUND_STOP.clearance;
      for (const side of [-x, x]) {
        front = Math.max(front, depth(side, nose.y - gap, nose.z));
        rear = Math.max(rear, depth(side, tail.y - gap, tail.z));
      }
      // Whatever the ends don't already lift the middle by.
      const more = terrainY === null ? 0 : depth(0, belly - gap, 0, terrainY) - (front + rear) / 2;
      if (more > 0) { front += more; rear += more; }
    }
    const ease = Math.exp(-GROUND_STOP.release * dt);
    const level = Math.min(front, rear);
    const follow = (lift, target) => Math.max(
      lift * ease,
      Math.min(level, lift + GROUND_STOP.rise * dt),
      Math.min(target, lift + GROUND_STOP.tilt * dt),
    );
    this._stopFront = follow(this._stopFront, front);
    this._stopRear = follow(this._stopRear, rear);
    if (front > 0 || rear > 0) this._dyn.heave.v = Math.max(0, this._dyn.heave.v);

    // Turn about the axles, so each end rises by its own lift.
    const slope = (this._stopFront - this._stopRear) / this._contactWheelbase;
    const { anchorZ } = this._wheels.find((w) => w.isFront);
    this._bodyDynNode.position.y += this._stopFront - slope * anchorZ;
    this._bodyDynNode.rotation.x -= Math.atan(slope);
  }

  /**
   * The physics box stays at ride height through a flip, so raise the visible
   * truck until its lowest corner (wheel or roof) rests on the ground.
   */
  _liftFlippedBody(state, dt, terrainY) {
    if (terrainY === null) return;
    let target = 0;
    const m = this.parent.getWorldMatrix().m;
    if (state.flipping || state.tipping) {
      let lowest = 0;
      for (const [x, y] of FLIP_OUTLINE) lowest = Math.min(lowest, x * m[1] + y * m[5]);
      target = Math.max(0, terrainY - lowest - this.parent.position.y);
    }
    this._flipLift += (target - this._flipLift) * (1 - Math.exp(-FLIP_LIFT_RATE * dt));
    if (this._flipLift < 1e-3) this._flipLift = 0;

    // World up in the truck's own axes.
    const lift = this._flipLift;
    this._bodyDynNode.position.x = this._wheelRoot.position.x = lift * m[1];
    this._bodyDynNode.position.z = this._wheelRoot.position.z = lift * m[9];
    this._bodyDynNode.position.y += lift * m[5];
    this._wheelRoot.position.y += lift * m[5];
  }

  /**
   * Underdamped spring toward targetY. The body lags then overshoots the rest
   * position and settles with a rebound, giving offroad "bounce". Purely visual
   * — only the body's local Y moves; wheels and collision are untouched.
   * @returns {number} the sprung Y to apply to the visual root
   */
  /**
   * Drive the body's heave/pitch/roll springs from the chassis's acceleration.
   * Acceleration is derived from the change in chassis velocity, decomposed into
   * truck-local forward/right/up, and faded by groundedness (weight transfer
   * only acts through the contact patch — no dive/lean/bob while airborne).
   */
  _updateBodyDynamics(state, groundedness, dt, penetration = null) {
    const v = state.velocity;
    if (!v || !(dt > 0)) return;

    // Seed velocity on the first frame so the first derived accel isn't a spike.
    if (!this._dynInit) {
      this._lastVx = v.x; this._lastVy = v.y; this._lastVz = v.z;
      this._dynInit = true;
      return;
    }

    // Chassis acceleration since the last body update (world space).
    const ax = (v.x - this._lastVx) / dt;
    const ay = (v.y - this._lastVy) / dt;
    const az = (v.z - this._lastVz) / dt;
    this._lastVx = v.x; this._lastVy = v.y; this._lastVz = v.z;

    // Decompose into truck-local forward/right (heading yaw). Forward = (sinH,
    // cosH); right = (cosH, -sinH) — matches the conventions used elsewhere.
    const h = state.heading ?? 0;
    const sinH = Math.sin(h), cosH = Math.cos(h);
    const fwdAccel   = ax * sinH + az * cosH;
    const rightAccel = ax * cosH - az * sinH;

    const g = clamp(groundedness, 0, 1);
    const H = BODY_DYN.heave, P = BODY_DYN.pitch, R = BODY_DYN.roll;
    // Per-vehicle suspension travel scales how far each DOF can deflect.
    const s = this._suspensionTravel;

    // Contact-plane attitude from the four sampled wheel heights (already in
    // wheel-root local space, so no heading math). Front wheels riding higher
    // than rear → nose up (negative rotation.x); right wheels higher than left
    // → body leans left (positive rotation.z) — both matching the sign
    // conventions of the accel targets and the box terrain tilt.
    let contactPitch = 0, contactRoll = 0;
    if (this._hasWheelSamples) {
      const wy = this._sampledWheelBaseY;
      const frontAvg = (wy[0] + wy[1]) * 0.5;
      const rearAvg  = (wy[2] + wy[3]) * 0.5;
      const leftAvg  = (wy[0] + wy[2]) * 0.5;
      const rightAvg = (wy[1] + wy[3]) * 0.5;
      contactPitch = -(frontAvg - rearAvg) / this._contactWheelbase;
      contactRoll  =  (rightAvg - leftAvg) / this._contactTrack;
    }

    // Sign: chassis thrown up (landing) → body squats down; braking (fwd accel
    // negative) → nose dives (+x); cornering → body leans out of the turn
    // (roll follows +rightAccel; the others follow -accel).
    const heaveTarget = g * clamp(-H.gain * ay,        -H.max * s, H.max * s);
    const pitchTarget = g * clamp(-P.gain * fwdAccel  + CONTACT_ATTITUDE.pitchGain * contactPitch, -P.max * s, P.max * s);
    const rollTarget  = g * clamp(R.gain * rightAccel + CONTACT_ATTITUDE.rollGain  * contactRoll,  -R.max * s, R.max * s);

    // Landing bounce: while there's a real gap under the truck, track the
    // deepest downward speed. Then kick the heave spring the instant that fall
    // is arrested — the true impact — rather than when penetration later creeps
    // past a fixed contact threshold. The strip can catch the truck ~0.3 m up
    // (velocity/downhill groundedness), after which the box eases the last
    // stretch in over ~8 frames; keying off the arrest skips that visible lag.
    // Chassis slammed up → body squats down → negative heave velocity.
    if (penetration !== null) {
      if (penetration < -LAND.contactGap && v.y < 0 && v.y < this._airborneVy) {
        this._airborneVy = v.y;
      }
      if (this._airborneVy < -LAND.minImpactSpeed && v.y > this._airborneVy * LAND.arrestFraction) {
        // Scaled by suspension travel too, so short vehicles bounce less.
        this._dyn.heave.v -= Math.min(LAND.maxKick, -this._airborneVy * LAND.kickPerSpeed) * s;
        this._airborneVy = 0;
      }
    }

    this._integrateDof(this._dyn.heave, heaveTarget, H, dt);
    this._integrateDof(this._dyn.pitch, pitchTarget, P, dt);
    this._integrateDof(this._dyn.roll,  rollTarget,  R, dt);

    this._bodyDynNode.position.y = this._dyn.heave.x;
    this._bodyDynNode.rotation.x = this._dyn.pitch.x;
    this._bodyDynNode.rotation.z = this._dyn.roll.x;
  }

  /**
   * Advance one underdamped spring DOF toward `target`. Substeps so a large dt
   * spike (LOD throttling, tab refocus) can't blow up the integrator.
   */
  _integrateDof(s, target, cfg, dt) {
    const omega = 2 * Math.PI * cfg.freq;
    const k = omega * omega;                 // stiffness
    const c = 2 * cfg.damping * omega;        // damping
    let remaining = dt;
    while (remaining > 0) {
      const step = Math.min(remaining, BODY_DYN.maxDt);
      const a = k * (target - s.x) - c * s.v;
      s.v += a * step;
      s.x += s.v * step;
      remaining -= step;
    }
  }

  _animateWheels(state, speed, dt, input, sampledWheelBaseY = null) {
    // Front wheel steer: lerp toward target angle
    const maxSteer = 0.52; // radians
    let targetSteer = input.left ? -maxSteer : input.right ? maxSteer : 0;
    this._steerAngle += (targetSteer - this._steerAngle) * Math.min(1, dt * 8);

    // Wheel roll: angular velocity = forward ground speed / radius (rolling
    // without slip), so the spin stays synced with the truck's engine-driven
    // speed and reverses when reversing. The forward velocity *component* is
    // used so a sideways slide doesn't spin the wheels.
    const h = state.heading ?? 0;
    const fwdSpeed = state.velocity.x * Math.sin(h) + state.velocity.z * Math.cos(h);
    const radius = this._wheelRadius || 0.36;
    const roll = (fwdSpeed / radius) * dt;
    this._wheelSpin = (this._wheelSpin + roll) % (Math.PI * 2);
    // The handbrake locks the rear wheels.
    if (!(state.handbrake > 0)) this._rearWheelSpin = ((this._rearWheelSpin ?? 0) + roll) % (Math.PI * 2);

    for (let i = 0; i < this._wheels.length; i++) {
      const w = this._wheels[i];
      if (!w.mesh) continue;
      // Suspension: bob each wheel down when compressed
      // suspensionCompression is 0 (full extend) to ~1 (full compress)
      const susTravel = state.suspensionCompression * 0.14;
      const baseY = sampledWheelBaseY?.[i] ?? (w.baseLocalY - this._wheelMaxDrop);
      w.mesh.position.y = baseY + susTravel;

      // Roll all wheels around their axle (local X).
      w.mesh.rotation.x = w.isFront ? this._wheelSpin : (this._rearWheelSpin ?? 0);

      // Steer front wheels around local Y
      if (w.isFront) {
        w.mesh.rotation.y = this._steerAngle;
      }
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  _box(name, size, position, color) {
    const mesh = MeshBuilder.CreateBox(name, size, this.scene);
    mesh.position = position;
    mesh.parent   = this.parent;
    this._styleMesh(mesh, color);
    this._parts.push(mesh);
    return mesh;
  }

  /**
   * A mesh named in the vehicleDef's `colorableMeshes` (OBJ group name) takes
   * the driver-selected colour; otherwise a colour baked into the OBJ's .mtl
   * (parsed by VehicleLoader into `meshDefaultColors`) is used; meshes with
   * neither also take the driver-selected colour.
   */
  _meshColorFor(mesh) {
    if (this.vehicleDef?.colorableMeshes?.includes(mesh.name)) return this.colors.body;
    const baked = this.vehicleDef?.meshDefaultColors?.[mesh.name];
    if (baked != null) {
      const color = parseColorValue(baked);
      if (color) return color;
    }
    return this.colors.body;
  }

  _styleMesh(mesh, color, options = {}) {
    const mat = new StandardMaterial(`${mesh.name}Mat`, this.scene);
    // Own copy: tunnel shading darkens it in place, and `color` is usually a
    // basicColors entry that track props share.
    mat.diffuseColor  = color.clone();
    mat.specularColor = options.specularColor ?? new Color3(0.9, 0.9, 0.9);
    mat.specularPower = options.specularPower ?? 32;
    // (Per-material light cap is lifted scene-wide — see the
    // onNewMaterialAddedObservable hook in SceneBuilder.buildScene.)
    if (this._ghost) {
      // Uniform translucent blue, unlit so it reads clearly as a ghost.
      mat.diffuseColor  = new Color3(0.45, 0.8, 1);
      mat.emissiveColor = new Color3(0.12, 0.28, 0.45);
      mat.specularColor = new Color3(0, 0, 0);
      mat.alpha = this._ghostAlpha;
      mat.disableLighting = true;
    }
    mesh.material     = mat;
    this._baseLook.set(mat, { diffuse: mat.diffuseColor.clone(), specular: mat.specularColor.clone() });
    if (this._tunnelShade !== 1) this._shadeMaterial(mat, this._tunnelShade);
    mesh.receiveShadows = !this._disableDynamicShadows && !this._ghost;
    if (this._ghost) mesh.isPickable = false;
    if (this._castShadows) {
      this.shadows?.addShadowCaster(mesh);
    }
  }

  /**
   * Toggle whether this truck's parts are registered as shadow casters. Used
   * live by the "AI Truck Shadows" display setting; parts load async, so this
   * also updates `_castShadows` for parts built later.
   */
  _setCastShadows(on) {
    if (!!on === this._castShadows) return;
    this._castShadows = !!on;
    for (const mesh of this._parts) {
      if (this._castShadows) this.shadows?.addShadowCaster(mesh);
      else this.shadows?.removeShadowCaster(mesh);
    }
  }

  // ─── Tunnels ──────────────────────────────────────────────────────────────

  /**
   * Called every frame with how far into a tunnel the truck is (null outside
   * one; see TUNNELS.md Phase 4). The terrain doesn't block light, so the truck
   * is darkened by hand with depth (tunnelShadeAt); and since the hill hides it
   * from the camera, a flat silhouette draws wherever something is in front.
   */
  setTunnelDepth(depth) {
    if (this._ghost) return;
    const shade = depth == null ? 1 : tunnelShadeAt(depth);
    if (shade !== this._tunnelShade && (Math.abs(shade - this._tunnelShade) > 0.01 || shade === 1)) {
      this._tunnelShade = shade;
      for (const mat of this._baseLook.keys()) this._shadeMaterial(mat, shade);
    }
    const show = depth != null;
    // Parts load asynchronously, so silhouette any that arrived since.
    if (show && this._silhouettes.size < this._parts.length) this._buildSilhouettes();
    if (show !== this._silhouetteOn) {
      this._silhouetteOn = show;
      for (const clone of this._silhouettes.values()) clone.setEnabled(show);
    }
  }

  _shadeMaterial(mat, shade) {
    const base = this._baseLook.get(mat);
    if (!base) return;
    base.diffuse.scaleToRef(shade, mat.diffuseColor);
    base.specular.scaleToRef(shade, mat.specularColor);
  }

  /**
   * A silhouette per part: a child sharing the part's geometry, drawn flat and
   * translucent only where it lies behind what's already drawn (depth test
   * GREATER, no depth write) — i.e. where the hill or the lining hides it.
   * Transparent, so it renders after the opaque scene.
   */
  _buildSilhouettes() {
    if (!this._silhouetteMat) {
      const mat = new StandardMaterial("truckSilhouetteMat", this.scene);
      const color = Color3.Lerp(this.colors.body, Color3.White(), 0.45);
      mat.disableLighting = true;
      mat.emissiveColor = color;
      mat.diffuseColor = Color3.Black();
      mat.specularColor = Color3.Black();
      mat.alpha = 0.6;
      mat.depthFunction = Constants.GREATER;
      mat.disableDepthWrite = true;
      mat.backFaceCulling = true;
      this._silhouetteMat = mat;
    }
    for (const part of this._parts) {
      if (this._silhouettes.has(part)) continue;
      const clone = part.clone(`${part.name}_silhouette`, part, true);
      clone.position.setAll(0);
      clone.rotationQuaternion = null;
      clone.rotation.setAll(0);
      clone.scaling.setAll(1);
      clone.material = this._silhouetteMat;
      clone.isPickable = false;
      clone.receiveShadows = false;
      clone.setEnabled(this._silhouetteOn);
      this._silhouettes.set(part, clone);
    }
  }

  // ─── Disposal ─────────────────────────────────────────────────────────────

  _stopDisplaySettingsListener() {
    if (!this._onDisplaySettingsChanged) return;
    window.removeEventListener('offroad:display-settings-changed', this._onDisplaySettingsChanged);
    this._onDisplaySettingsChanged = null;
  }

  dispose() {
    this._stopDisplaySettingsListener();
    for (const mesh of this._parts) mesh.dispose(); // takes the silhouette children with it
    this._silhouettes.clear();
    this._silhouetteMat?.dispose();
    this._silhouetteMat = null;
    this._contactShadow?.dispose();
    this._contactShadowMat?.dispose();
    this._contactShadowTex?.dispose();
    this._visualRoot.dispose();
    this._bodyDynNode.dispose();
    this._wheelRoot.dispose();
    this._parts  = [];
    this._wheels = [];
  }
}
