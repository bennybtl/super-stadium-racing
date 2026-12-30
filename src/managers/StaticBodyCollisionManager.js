import { Matrix, Vector3 } from "@babylonjs/core";
import { TRUCK_DEPTH, TRUCK_HALF_HEIGHT, TRUCK_RADIUS, TRUCK_WIDTH } from "../constants.js";

const SKIN = 0.03;
const DEFAULT_FRICTION = 0.92;
const FRICTION_REF_FPS = 60; // friction metadata is authored as a per-60fps-frame retain factor
const BOUNCE_COEFFICIENT = 1.5; // > 1.0 creates bounce on perpendicular collisions
// Slowest into-the-surface speed (m/s) that bounces and locks the controls;
// below it, nudging or resting against a wall just stops the truck.
const BOUNCE_MIN_SPEED = 3;
const BOUNCE_ANGLE_THRESHOLD = Math.cos(40 * Math.PI / 180); // travelling within 40° of straight in
// Only a truck whose side faces the wall can tip over: one with its nose (or
// tail) within 55° of straight in never does, and the push grows from
// there to full when it hits flat on its side.
const TIP_SIDE_ON = Math.sin(55 * Math.PI / 180);

/**
 * A truck that comes down on a wall top tips off over the nearer edge, turning
 * and sliding as it goes, rather than balancing there.
 */
const TIP = {
  accel:    7,    // how fast it starts to lean over the edge (rad/s²)
  maxRate:  1.5,  // fastest it leans (rad/s)
  maxLean:  0.9,  // lean past which the wall adds no more (rad, ~52°)
  inward:   0.5,  // crossing toward the middle faster than this, it doesn't tip yet (m/s)
};

/**
 * StaticBodyCollisionManager
 *
 * Generic truck-vs-static-body resolver for kinematic truck motion.
 * Any mesh can opt-in by setting:
 *   mesh.metadata.truckCollider = true
 * Optional per-mesh tuning:
 *   mesh.metadata.truckColliderFriction = 0..1
 */
export class StaticBodyCollisionManager {
  constructor(scene) {
    this.scene = scene;
    this._prevPositions = new Map();
    this._invWorld = new Matrix();
    this._colliders = [];
    // Per-frame scratch — see the methods that fill them.
    this._closestHit = { cx: 0, cz: 0, i: 0, j: 0, t: 0, distSq: 0 };
    this._frame = { frictionApplied: false };
    this._normal = new Vector3();
    this._proxyCur = new Vector3();
    this._proxyPrev = new Vector3();
    this._proxyOffset = new Vector3();
    this._colliderCenter = new Vector3();
    this._truckRot = new Matrix();
    this._axes = { right: new Vector3(), up: new Vector3(), fwd: new Vector3() };
  }

  dispose() {
    this._colliders = [];
  }

  reset() {
    this._prevPositions.clear();
  }

  /**
   * Drop the cached collider list so it is re-scanned on the next update.
   * Must be called whenever the wall/obstacle colliders are rebuilt (e.g. a
   * race reset): the cache otherwise keeps disposed collider meshes, whose
   * stale bounds produce phantom penetrations that pin trucks in place.
   */
  invalidateColliderCache() {
    this._colliders = [];
  }

  /**
   * Call immediately after teleporting a truck so the swept-AABB broadphase
   * doesn't treat the teleport as a wall-crossing trajectory.
   */
  notifyTeleport(truck) {
    if (truck?.mesh) {
      this._rememberPosition(truck.mesh.uniqueId, truck.mesh.position)
        .copyFrom(truck.mesh.position);
    }
  }

  _getColliders() {
    if (this._colliders.length === 0) {
      this._colliders = this.scene.meshes.filter(mesh =>
        (mesh?.metadata?.truckCollider === true ||
          mesh?.metadata?.polylineCollider != null) &&
        !mesh.isDisposed() &&
        mesh.isEnabled()
      );
    }
    return this._colliders;
  }

  update(trucks, dt = 1 / FRICTION_REF_FPS) {
    const colliders = this._getColliders();

    if (colliders.length === 0) {
      this._cachePrevPositions(trucks);
      return;
    }

    for (const truckData of trucks) {
      const truck = truckData.truck ?? truckData;
      if (!truck?.mesh || !truck?.state) continue;

      const id = truck.mesh.uniqueId;
      const prevPos = this._rememberPosition(id, truck.mesh.position);
      const radius = truck.radius ?? TRUCK_RADIUS;
      const halfHeight = truck.halfHeight ?? TRUCK_HALF_HEIGHT;
      // Overlapping colliders (adjacent wall segments) must not each scrub speed.
      const frame = this._frame;
      frame.frictionApplied = false;

      for (const collider of colliders) {
        // Broad-phase only: swept AABB against collider world bounds.
        // This is conservative and much cheaper than repeated mesh intersections.
        const intersectsSweep = this._sweptAabbBroadphase(prevPos, truck.mesh.position, radius, halfHeight, collider);
        if (collider.metadata?.truckColliderDebug) {
          console.debug(
            `[StaticBodyCollisionManager] collider check`,
            collider.name,
            { intersectsSweep, truckPos: truck.mesh.position.asArray?.() ?? truck.mesh.position, colliderMin: collider.getBoundingInfo().boundingBox.minimumWorld.asArray?.(), colliderMax: collider.getBoundingInfo().boundingBox.maximumWorld.asArray?.() }
          );
        }
        if (!intersectsSweep) continue;
        if (collider.metadata?.polylineCollider) {
          this._resolveTruckVsPolyline(truck, prevPos, collider, dt, frame);
        } else {
          this._resolveTruckVsMesh(truck, prevPos, collider, dt, frame);
        }
      }

      // prevPos IS the stored vector; overwrite it in place for next frame.
      prevPos.copyFrom(truck.mesh.position);
    }
  }

  /**
   * The stored previous-frame position for this truck, allocated once and then
   * reused. On the first sighting it starts at the current position, so a truck
   * never reads as having travelled on its first frame.
   */
  _rememberPosition(id, currentPos) {
    let stored = this._prevPositions.get(id);
    if (!stored) {
      stored = currentPos.clone();
      this._prevPositions.set(id, stored);
    }
    return stored;
  }

  _cachePrevPositions(trucks) {
    for (const truckData of trucks) {
      const truck = truckData.truck ?? truckData;
      if (!truck?.mesh) continue;
      this._rememberPosition(truck.mesh.uniqueId, truck.mesh.position)
        .copyFrom(truck.mesh.position);
    }
  }

  _sweptAabbBroadphase(prevPos, curPos, radius, halfHeight, collider) {
    const minX = Math.min(prevPos.x, curPos.x) - radius;
    const minY = Math.min(prevPos.y, curPos.y) - halfHeight;
    const minZ = Math.min(prevPos.z, curPos.z) - radius;
    const maxX = Math.max(prevPos.x, curPos.x) + radius;
    const maxY = Math.max(prevPos.y, curPos.y) + halfHeight;
    const maxZ = Math.max(prevPos.z, curPos.z) + radius;

    const bb = collider.getBoundingInfo().boundingBox;
    const cMin = bb.minimumWorld;
    const cMax = bb.maximumWorld;

    return !(
      maxX < cMin.x || minX > cMax.x ||
      maxY < cMin.y || minY > cMax.y ||
      maxZ < cMin.z || minZ > cMax.z
    );
  }

  _resolveTruckVsMesh(truck, prevPos, mesh, dt, frame) {
    const world = mesh.computeWorldMatrix(true);
    world.invertToRef(this._invWorld);

    // Resolve against the collision proxy, not the pose: its bottom is lifted
    // TRUCK_COLLISION_STEP_LIFT off the ride datum (box top unchanged), so a
    // truck rides up a low lip/seam instead of the flat bottom catching it.
    // The proxy is oriented like the chassis — heading plus the slope pitch and
    // roll DriftPhysics.updateRoll puts on the mesh — so on a ramp it lies along
    // the surface instead of a level box poking its nose/tail into it; the lift
    // runs along the chassis up axis for the same reason.
    const axes = this._truckAxes(truck);
    const lift = truck.chassisBox?.offsetY ?? 0;
    const offset = this._proxyOffset.copyFrom(axes.up).scaleInPlace(lift);
    const offsetY = offset.y;
    const halfHeight = truck.chassisBox?.halfHeight ?? truck.halfHeight ?? TRUCK_HALF_HEIGHT;
    this._proxyCur.copyFrom(truck.mesh.position).addInPlace(offset);
    this._proxyPrev.copyFrom(prevPos).addInPlace(offset);

    const curLocal = Vector3.TransformCoordinates(this._proxyCur, this._invWorld);
    const prevLocal = Vector3.TransformCoordinates(this._proxyPrev, this._invWorld);

    const bb = mesh.getBoundingInfo().boundingBox;
    const min = bb.minimum;
    const max = bb.maximum;

    // Inflate the collider by the truck's oriented half-extents projected onto
    // each collider axis (Minkowski sum), not by its circumradius. Using the
    // circumradius made a 1.5×3.0 truck collide as a 3.35×3.35 square, so
    // driving parallel to a wall "hit" it while still ~0.9 units clear.
    const { eX, eY, eZ, sx, sy, sz } = this._truckExtentsInColliderSpace(truck, axes, world, halfHeight);

    const minX = min.x - eX / sx;
    const maxX = max.x + eX / sx;
    const minY = min.y - eY / sy;
    const maxY = max.y + eY / sy;
    const minZ = min.z - eZ / sz;
    const maxZ = max.z + eZ / sz;

    // Wall segments are long, thin boxes (length ≫ thickness) that overlap along
    // their length. When the truck slides alongside one, the cheapest penetration
    // exit is often along the LENGTH axis at a seam/end — which ejects the truck
    // down the wall and produces a normal pointing along its travel, faking a
    // "head-on" hit and triggering the bounce/steer-lock. For such elongated
    // colliders we treat the long horizontal axis as a glancing artifact: never
    // resolve or bounce along it, so the truck pops out the face and keeps sliding.
    const halfExtX = (maxX - minX) / 2;
    const halfExtZ = (maxZ - minZ) / 2;
    const longHorizAxis = halfExtX >= halfExtZ ? "x" : "z";
    const isElongated =
      Math.max(halfExtX, halfExtZ) >= 2 * Math.max(1e-6, Math.min(halfExtX, halfExtZ));

    const inBox =
      curLocal.x >= minX && curLocal.x <= maxX &&
      curLocal.y >= minY && curLocal.y <= maxY &&
      curLocal.z >= minZ && curLocal.z <= maxZ;

    // The test above only separates along the collider's own axes, so a truck
    // tilted relative to the collider counts as its whole bounding box there —
    // on a ramp running into a flat box, the low rear corner and the front end
    // together "overlap" the box's face before the nose reaches it. Finish the
    // box-vs-box test with the truck's axes. Only for a current overlap: a
    // sweep that passed clean through a thin wall must still resolve.
    if (inBox && this._separatedOnTruckAxes(truck, axes, halfHeight, mesh, world)) return;

    let axis = null;
    let sign = 1;

    // Prefer swept time-of-impact whenever possible so we keep the entry side
    // (critical for thin colliders: entering from below should not pop out top).
    const swept = this._sweptHitAABB(prevLocal, curLocal, minX, maxX, minY, maxY, minZ, maxZ);

    if (swept) {
      axis = swept.axis;
      sign = swept.sign;

      const dx = curLocal.x - prevLocal.x;
      const dy = curLocal.y - prevLocal.y;
      const dz = curLocal.z - prevLocal.z;
      curLocal.x = prevLocal.x + dx * swept.t;
      curLocal.y = prevLocal.y + dy * swept.t;
      curLocal.z = prevLocal.z + dz * swept.t;

      if (axis === "x") curLocal.x = sign < 0 ? minX - SKIN : maxX + SKIN;
      if (axis === "y") curLocal.y = sign < 0 ? minY - SKIN : maxY + SKIN;
      if (axis === "z") curLocal.z = sign < 0 ? minZ - SKIN : maxZ + SKIN;
    } else if (inBox) {
      const penToMinX = curLocal.x - minX;
      const penToMaxX = maxX - curLocal.x;
      const penToMinY = curLocal.y - minY;
      const penToMaxY = maxY - curLocal.y;
      const penToMinZ = curLocal.z - minZ;
      const penToMaxZ = maxZ - curLocal.z;

      let candidates = [
        { axis: "x", side: "min", pen: penToMinX },
        { axis: "x", side: "max", pen: penToMaxX },
        { axis: "y", side: "min", pen: penToMinY },
        { axis: "y", side: "max", pen: penToMaxY },
        { axis: "z", side: "min", pen: penToMinZ },
        { axis: "z", side: "max", pen: penToMaxZ },
      ];

      // Don't eject along a wall's length — resolve out the face (or top) instead.
      if (isElongated) candidates = candidates.filter(c => c.axis !== longHorizAxis);

      candidates.sort((a, b) => a.pen - b.pen);
      axis = candidates[0].axis;
      sign = candidates[0].side === "min" ? -1 : 1;

      if (axis === "x") curLocal.x = sign < 0 ? minX - SKIN : maxX + SKIN;
      if (axis === "y") curLocal.y = sign < 0 ? minY - SKIN : maxY + SKIN;
      if (axis === "z") curLocal.z = sign < 0 ? minZ - SKIN : maxZ + SKIN;
    } else {
      return;
    }

    // A collider whose top is a drive surface (DriveBox) never pushes a truck
    // out through that top: supporting a truck there is TerrainPhysics' job, as
    // on any terrain slope. Pushing too — while the truck's smoothed pitch lags
    // a steep ramp, or as it crests the end — bled off climbing speed and
    // popped it into the air.
    if (axis === "y" && sign > 0 && mesh.metadata?.truckColliderTopIsSurface) return;

    // Still in proxy space (pose + offsetY) — un-shifted at the writeback below.
    const newWorld = Vector3.TransformCoordinates(curLocal, world);

    // Ceiling guard: if underside resolution would push the truck below the
    // currently resolved floor, keep it on the floor and block forward advance.
    // This prevents "bridge pushes truck into hill" tunneling on uphill approaches.
    if (axis === "y" && sign < 0) {
      const floorY = truck.terrainPhysics?.lastFloorY;
      if (Number.isFinite(floorY)) {
        // proxy-space floor = ride datum + the same offsetY the proxy carries.
        const rideAnchor = truck.halfHeight ?? TRUCK_HALF_HEIGHT;
        const minCenterY = floorY + rideAnchor + offsetY + SKIN;
        if (newWorld.y < minCenterY) {
          newWorld.x = prevPos.x;
          newWorld.z = prevPos.z;
          newWorld.y = minCenterY;

          truck.state.velocity.x *= 0.2;
          truck.state.velocity.z *= 0.2;
          if (truck.state.velocity.y > 0) truck.state.velocity.y = 0;
        }
      }
    }

    newWorld.subtractInPlace(offset);
    truck.mesh.position.copyFrom(newWorld);

    if (mesh.metadata?.truckColliderDebug) {
      console.debug(`[StaticBodyCollisionManager] resolved collision`, mesh.name, {
        axis,
        sign,
        newWorld: newWorld.asArray?.() ?? newWorld,
        prevPos: prevPos.asArray?.() ?? prevPos,
        curPos: truck.mesh.position.asArray?.() ?? truck.mesh.position,
      });
    }

    const localNormal =
      axis === "x" ? new Vector3(sign, 0, 0) :
      axis === "y" ? new Vector3(0, sign, 0) :
      new Vector3(0, 0, sign);

    const worldNormal = Vector3.TransformNormal(localNormal, world).normalize();

    // A hit resolved along an elongated collider's long horizontal axis is a
    // seam/end artifact of sliding past a wall, not a real face impact — never
    // bounce off it, no matter how aligned the velocity looks.
    const glancingLengthHit = isElongated && axis === longHorizAxis;
    const applyFriction = mesh.metadata?.truckColliderApplyFriction !== false;
    this._applyContactResponse(truck, worldNormal, dt, frame, {
      allowBounce: !glancingLengthHit,
      retain: applyFriction
        ? (mesh.metadata?.truckColliderFriction ?? DEFAULT_FRICTION)
        : null,
    });
  }

  /**
   * Shared velocity response for a resolved contact: cancels the into-surface
   * component, bounces + locks controls on head-on hits, and scrubs the
   * along-surface component by `retain` (per-60fps-frame factor; null = none).
   */
  _applyContactResponse(truck, worldNormal, dt, frame, { allowBounce, retain }) {
    const vel = truck.state.velocity;
    const velDot = vel.x * worldNormal.x + vel.y * worldNormal.y + vel.z * worldNormal.z;
    if (velDot >= 0) return;

    // Check if collision is head-on (travelling nearly straight in)
    const velMagnitude = Math.sqrt(vel.x * vel.x + vel.y * vel.y + vel.z * vel.z);
    const isHeadOn = allowBounce && -velDot >= BOUNCE_MIN_SPEED && Math.abs(velDot) / velMagnitude >= BOUNCE_ANGLE_THRESHOLD;

    // Apply bounce coefficient only on head-on collisions, otherwise use 1.0 (no bounce)
    const bounceCoeff = isHeadOn ? BOUNCE_COEFFICIENT : 1.0;
    vel.x -= worldNormal.x * velDot * bounceCoeff;
    vel.y -= worldNormal.y * velDot * bounceCoeff;
    vel.z -= worldNormal.z * velDot * bounceCoeff;

    // If head-on, suppress forward drive force AND steering for 500ms so neither
    // overrides the bounce — the truck rebounds straight back along the normal.
    if (isHeadOn && truck.state) {
      // Countdown seconds; Controls skips drive + steering while they run
      // (Truck.updateSim counts them down in sim time).
      truck.state.noDriveTimer = 0.5;
      truck.state.noSteerTimer = 0.5;
    }

    // Slammed sideways into a wall (not landing on something) can tip the truck.
    // Counted by how side-on it hit, so driving in nose first just bounces.
    // Only the speed the wall stopped counts, not the rebound it adds.
    if (Math.abs(worldNormal.y) < 0.2) {
      const { heading } = truck.state;
      const sideOn = Math.abs(worldNormal.x * Math.cos(heading) - worldNormal.z * Math.sin(heading));
      const push = Math.max(0, (sideOn - TIP_SIDE_ON) / (1 - TIP_SIDE_ON));
      truck.terrainPhysics?.knock(-worldNormal.x * velDot * push, -worldNormal.z * velDot * push);
    }

    if (retain != null && !frame.frictionApplied && Math.abs(worldNormal.y) < 0.2) {
      // Scrub only the along-wall component — the into-wall component was just
      // resolved above, and scaling the whole vector killed forward speed while
      // merely grazing. Exponent makes the decay frame-rate independent.
      const scale = Math.pow(retain, Math.max(0, dt) * FRICTION_REF_FPS);
      const vn = vel.x * worldNormal.x + vel.y * worldNormal.y + vel.z * worldNormal.z;
      vel.x = worldNormal.x * vn + (vel.x - worldNormal.x * vn) * scale;
      vel.y = worldNormal.y * vn + (vel.y - worldNormal.y * vn) * scale;
      vel.z = worldNormal.z * vn + (vel.z - worldNormal.z * vn) * scale;
      frame.frictionApplied = true;
    }
  }

  /**
   * Analytic truck-vs-polyline-wall resolver (poly walls). The wall is treated
   * as its true shape — a thick centerline ribbon — instead of a chain of box
   * segments, so there are no internal seam/end faces to ghost-hit while
   * driving alongside it. The contact normal is always the real face normal
   * (perpendicular to the centerline), continuous along curves; open ends
   * resolve radially from the endpoint (rounded cap).
   *
   * Collider data (mesh.metadata.polylineCollider) comes from the same
   * resampled centerline as the visible ribbon:
   *   { xs, zs, topY, botY, halfThick, closed, retain }
   */
  _resolveTruckVsPolyline(truck, prevPos, mesh, dt, frame) {
    const c = mesh.metadata.polylineCollider;
    const xs = c.xs, zs = c.zs;
    const n = xs.length;
    if (n < 2) return;

    const pos = truck.mesh.position;
    const halfHeight = truck.halfHeight ?? TRUCK_HALF_HEIGHT;

    const hit = this._closestOnPolyline(xs, zs, c.closed, pos.x, pos.z);
    if (!hit) return;
    const { cx, cz, i, j, t } = hit;

    // Vertical gate: interpolated wall extents at the closest point.
    const top = c.topY[i] + (c.topY[j] - c.topY[i]) * t;
    const bot = c.botY[i] + (c.botY[j] - c.botY[i]) * t;
    if (pos.y - halfHeight >= top || pos.y + halfHeight <= bot) return;

    // Outward direction from centerline to truck; if the truck center sits
    // exactly on the centerline, fall back to the segment's left normal.
    let dx = pos.x - cx, dz = pos.z - cz;
    const d = Math.hypot(dx, dz);
    const segLen = Math.hypot(xs[j] - xs[i], zs[j] - zs[i]) || 1;
    const lnx = -(zs[j] - zs[i]) / segLen; // segment left normal
    const lnz = (xs[j] - xs[i]) / segLen;
    if (d < 1e-6) {
      dx = lnx;
      dz = lnz;
    } else {
      dx /= d;
      dz /= d;
    }

    // Tunneling guard: did the truck cross to the other side since last frame?
    // Only meaningful when the closest point is interior to the polyline — at a
    // clamped open end the "side" is measured against the last segment's
    // extended line, and legitimately driving around the tip flips it.
    const atOpenEnd =
      !c.closed && ((i === 0 && t <= 0) || (j === n - 1 && t >= 1));
    const prevSide = Math.sign((prevPos.x - cx) * lnx + (prevPos.z - cz) * lnz);
    const curSide = Math.sign(dx * lnx + dz * lnz);
    // Rounding a sharp corner flips the side too, at any distance, so a truck further
    // from the wall than it moved since last frame can't have come through it.
    const moved = Math.hypot(pos.x - prevPos.x, pos.z - prevPos.z);
    const crossed =
      !atOpenEnd && prevSide !== 0 && curSide !== 0 && prevSide !== curSide && d <= moved;
    // One-way walls (`blockFrom`: +1 blocks trucks on the segments' left, −1
    // on their right) let a truck coming from the other side pass.
    if (c.blockFrom && (crossed ? prevSide : curSide) !== c.blockFrom) return;
    if (crossed) {
      // Resolve back to the side the truck came from.
      dx = lnx * prevSide;
      dz = lnz * prevSide;
    }

    let reach = c.halfThick + this._truckSupportXZ(truck, dx, dz);
    // A truck let through a one-way wall from behind (off a cliff top) comes out
    // overlapping it. Only stop it going back in: pushing it clear would throw it
    // up to its own half-length sideways in one step.
    if (c.blockFrom) {
      reach = Math.min(reach, Math.max(0, (prevPos.x - cx) * dx + (prevPos.z - cz) * dz));
    }
    const penLateral = crossed ? reach + d : reach - d;
    if (penLateral <= 0) return;

    // Landing on top beats lateral ejection when it's the smaller correction
    // (preserves driving onto/along a wall top, as the old box chain allowed),
    // or when the truck was above the wall as it crossed over.
    // Short, narrow colliders opt out (`landOnTop: false`): a fast truck can
    // sink deeper than their height in one step and would pop up onto them.
    if (c.landOnTop !== false && (!crossed || prevPos.y - halfHeight >= top - 0.1)) {
      if (crossed) { dx = -dx; dz = -dz; } // back to the side it's on now
      // Off the ground, the truck pivots on the wall's edge: leaning out by
      // `lean`, it sits lower the further its centre is past the edge.
      const tipping = truck.state.airTime > 0;
      const lean = tipping ? this._leanToward(truck, dx, dz) : 0;
      const past = Math.max(0, d - c.halfThick);
      const restY = top + halfHeight / Math.cos(lean) - past * Math.tan(lean);
      if (pos.y >= restY) return;
      if (crossed || restY - pos.y < penLateral) {
        pos.y = restY + SKIN;
        const out = Math.sin(lean);
        this._applyContactResponse(truck, this._normal.set(dx * out, Math.cos(lean), dz * out), dt, frame, {
          allowBounce: true,
          retain: null,
        });
        if (tipping) this._tipOff(truck, dx, dz, lean, dt);
        return;
      }
    }

    pos.x = cx + dx * (reach + SKIN);
    pos.z = cz + dz * (reach + SKIN);
    // Real lateral contact (not just driving up onto the wall's top) — let the
    // wall know, so it can build up live scuff wear where trucks actually hit.
    c.onContact?.(i, j, t, curSide || 1, penLateral);
    this._applyContactResponse(truck, this._normal.set(dx, 0, dz), dt, frame, {
      allowBounce: true,
      // null: no along-wall scrub at all.
      retain: c.retain === undefined ? DEFAULT_FRICTION : c.retain,
    });
  }

  /** How far the truck leans toward the horizontal unit direction (dx, dz), 0 to TIP.maxLean. */
  _leanToward({ state }, dx, dz) {
    const sin = Math.sin(state.heading), cos = Math.cos(state.heading);
    // Positive pitch lifts the nose, positive roll the right side.
    const lean = -(state.flightPitch * (dx * sin + dz * cos) + state.terrainRoll * (dx * cos - dz * sin));
    return Math.max(0, Math.min(TIP.maxLean, lean));
  }

  /** Lean a truck resting on a wall top over toward (dx, dz); TerrainPhysics turns it at these rates. */
  _tipOff({ state }, dx, dz, lean, dt) {
    if (lean >= TIP.maxLean || state.velocity.x * dx + state.velocity.z * dz < -TIP.inward) return;
    const sin = Math.sin(state.heading), cos = Math.cos(state.heading);
    const alongNose = dx * sin + dz * cos, alongRight = dx * cos - dz * sin;
    const rate = -(state.pitchRate * alongNose + state.rollRate * alongRight);
    const add = Math.min(TIP.accel * dt, TIP.maxRate - rate);
    if (add <= 0) return;
    state.pitchRate -= add * alongNose;
    state.rollRate -= add * alongRight;
  }

  /**
   * Closest point on a (possibly closed) XZ polyline to (px, pz). Runs for every
   * truck every frame, so the winner is tracked in scalars and written into a
   * reusable result object — callers must consume it before the next call.
   */
  _closestOnPolyline(xs, zs, closed, px, pz) {
    const n = xs.length;
    const segCount = closed ? n : n - 1;
    let bestDistSq = Infinity;
    let bestI = -1, bestT = 0, bestCx = 0, bestCz = 0;
    for (let i = 0; i < segCount; i++) {
      const j = (i + 1) % n;
      const abx = xs[j] - xs[i];
      const abz = zs[j] - zs[i];
      const lenSq = abx * abx + abz * abz;
      let t = lenSq > 1e-12 ? ((px - xs[i]) * abx + (pz - zs[i]) * abz) / lenSq : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const cx = xs[i] + abx * t;
      const cz = zs[i] + abz * t;
      const ddx = px - cx, ddz = pz - cz;
      const dSq = ddx * ddx + ddz * ddz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestI = i; bestT = t; bestCx = cx; bestCz = cz;
      }
    }
    if (bestI < 0) return null;

    const out = this._closestHit;
    out.cx = bestCx;
    out.cz = bestCz;
    out.i = bestI;
    out.j = (bestI + 1) % n;
    out.t = bestT;
    out.distSq = bestDistSq;
    return out;
  }

  /** Truck OBB half-extent projected onto a horizontal unit direction. */
  _truckSupportXZ(truck, nx, nz) {
    const halfDepth = (truck.depth ?? TRUCK_DEPTH) / 2;
    const halfWidth = (truck.width ?? TRUCK_WIDTH) / 2;
    const h = truck.state.heading;
    const fwdX = Math.sin(h), fwdZ = Math.cos(h);
    const rightX = Math.cos(h), rightZ = -Math.sin(h);
    return (
      halfDepth * Math.abs(fwdX * nx + fwdZ * nz) +
      halfWidth * Math.abs(rightX * nx + rightZ * nz)
    );
  }

  /**
   * Support function for the truck's oriented box against the collider's local
   * axes: how far the truck reaches along each of the collider's X/Y/Z axes.
   * Also returns each axis' world scale, taken from the world matrix so parented
   * colliders are handled as well as `mesh.scaling` ones.
   */
  _truckExtentsInColliderSpace(truck, axes, world, halfHeight) {
    const halfDepth = (truck.depth ?? TRUCK_DEPTH) / 2;   // along truck forward
    const halfWidth = (truck.width ?? TRUCK_WIDTH) / 2;   // along truck right
    const { right, up, fwd } = axes;

    const m = world.m;
    const out = {};
    const keys = ["X", "Y", "Z"];
    for (let i = 0; i < 3; i++) {
      const ax = m[i * 4], ay = m[i * 4 + 1], az = m[i * 4 + 2];
      const scale = Math.max(1e-6, Math.hypot(ax, ay, az));
      const nx = ax / scale, ny = ay / scale, nz = az / scale;
      out["e" + keys[i]] =
        halfDepth * Math.abs(fwd.x * nx + fwd.y * ny + fwd.z * nz) +
        halfWidth * Math.abs(right.x * nx + right.y * ny + right.z * nz) +
        halfHeight * Math.abs(up.x * nx + up.y * ny + up.z * nz);
      out["s" + keys[i].toLowerCase()] = scale;
    }
    return out;
  }

  /**
   * True when one of the truck proxy's own axes separates it from the collider
   * box (the proxy centre is this._proxyCur).
   */
  _separatedOnTruckAxes(truck, axes, halfHeight, mesh, world) {
    const bb = mesh.getBoundingInfo().boundingBox;
    const m = world.m;
    // Collider axes scaled to half extents, and its centre, in world space.
    const hx = (bb.maximum.x - bb.minimum.x) / 2;
    const hy = (bb.maximum.y - bb.minimum.y) / 2;
    const hz = (bb.maximum.z - bb.minimum.z) / 2;
    const c = Vector3.TransformCoordinatesToRef(bb.center, world, this._colliderCenter);
    const dx = c.x - this._proxyCur.x, dy = c.y - this._proxyCur.y, dz = c.z - this._proxyCur.z;
    const reach = [
      [axes.right, (truck.width ?? TRUCK_WIDTH) / 2],
      [axes.up, halfHeight],
      [axes.fwd, (truck.depth ?? TRUCK_DEPTH) / 2],
    ];
    for (const [u, truckHalf] of reach) {
      const colliderHalf =
        hx * Math.abs(u.x * m[0] + u.y * m[1] + u.z * m[2]) +
        hy * Math.abs(u.x * m[4] + u.y * m[5] + u.z * m[6]) +
        hz * Math.abs(u.x * m[8] + u.y * m[9] + u.z * m[10]);
      if (Math.abs(dx * u.x + dy * u.y + dz * u.z) > truckHalf + colliderHalf) return true;
    }
    return false;
  }

  /**
   * The chassis' world axes: heading (rotation.y) plus the slope pitch/roll
   * DriftPhysics.updateRoll writes to rotation.x/z. A flipping or tipping truck counts as
   * upright: its box turning over would dig into the deck it's rolling on.
   * Shared scratch, valid until the next call.
   */
  _truckAxes(truck) {
    const r = truck.mesh.rotation;
    const m = Matrix.RotationYawPitchRollToRef(r.y, r.x, truck.state?.flipping || truck.state?.tipping ? 0 : r.z, this._truckRot).m;
    const { right, up, fwd } = this._axes;
    right.set(m[0], m[1], m[2]);
    up.set(m[4], m[5], m[6]);
    fwd.set(m[8], m[9], m[10]);
    return this._axes;
  }

  _sweptHitAABB(prev, cur, minX, maxX, minY, maxY, minZ, maxZ) {
    const d = {
      x: cur.x - prev.x,
      y: cur.y - prev.y,
      z: cur.z - prev.z,
    };

    let tEnter = 0;
    let tExit = 1;
    let hitAxis = null;
    let hitSign = 1;

    const axes = [
      ["x", minX, maxX],
      ["y", minY, maxY],
      ["z", minZ, maxZ],
    ];

    for (const [axis, min, max] of axes) {
      const p = prev[axis];
      const v = d[axis];

      if (Math.abs(v) < 1e-6) {
        if (p < min || p > max) return null;
        continue;
      }

      const t1 = (min - p) / v;
      const t2 = (max - p) / v;
      const enter = Math.min(t1, t2);
      const exit = Math.max(t1, t2);

      if (enter > tEnter) {
        tEnter = enter;
        hitAxis = axis;
        hitSign = t1 > t2 ? 1 : -1;
      }

      tExit = Math.min(tExit, exit);
      if (tEnter > tExit) return null;
    }

    if (tEnter < 0 || tEnter > 1 || !hitAxis) return null;
    return { t: tEnter, axis: hitAxis, sign: hitSign };
  }
}
