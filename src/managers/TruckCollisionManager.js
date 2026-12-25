import { TRUCK_DEPTH, TRUCK_HALF_HEIGHT, TRUCK_RADIUS, TRUCK_WIDTH } from "../constants.js";
import { orientedSupport } from "../truck/collision-math.js";

const RESTITUTION = 0.35; // 0 = perfectly inelastic, 1 = perfectly elastic
const FRICTION = 0.075;    // fraction of tangential speed bled off on impact
// Small extra horizontal range so a dead-on touch registers as contact
// without needing to interpenetrate first.
const HORIZONTAL_SKIN = 0.05;

// Small extra vertical range so trucks resting flush on top of one another
// still read as "touching" rather than needing to interpenetrate first.
const VERTICAL_SKIN = 0.03;
// Caps how fast the vertical support spring can push a stacked truck out per
// frame — mirrors TerrainPhysics's SPRING.maxImpulsePerFrame so landing on a
// truck feels like landing on ground, not a rigid clank.
const MAX_VERTICAL_SPRING_IMPULSE = 3.5;

/**
 * Truck A's share (0..1) of a contact's velocity change and push-apart; B takes
 * the rest. The heavier truck moves less; equal masses split it evenly.
 */
function shareOfA(tA, tB) {
  const mA = tA.mass ?? 1;
  const mB = tB.mass ?? 1;
  return mB / (mA + mB);
}

/**
 * TruckCollisionManager
 *
 * Handles truck-to-truck collision detection and response using the same
 * two-phase pattern as WallManager:
 *
 *   preUpdate(trucks, dt)  – call BEFORE updateTruck() to cancel velocity
 *                            components that would drive trucks into each other.
 *   update(trucks, dt)     – call AFTER updateTruck() to push overlapping
 *                            trucks apart and apply an impulse.
 *
 * Contact is resolved as a minimum-translation-vector pick between two
 * overlap tests — horizontal (each truck's oriented box extent, projected
 * onto the direction between the two centres) and vertical (the two
 * half-heights) — rather than horizontal-only. Without this, a truck landing
 * squarely on top of another has near-zero horizontal separation, which used
 * to read as a near-total horizontal overlap and shove it violently
 * sideways. Picking whichever axis has the smaller overlap means a stacked
 * truck resolves upward instead.
 *
 * The horizontal extent is a per-truck oriented support distance (heading +
 * half-width/half-depth), not the box's circumradius — using the circumradius
 * as a flat circle made two trucks "touch" up to ~2.7m apart while driving
 * side by side (see the identical fix's writeup in
 * StaticBodyCollisionManager's truck-vs-wall inflation).
 */
export class TruckCollisionManager {
  /**
   * Pre-frame velocity cancel: for every truck pair on a horizontal collision
   * course this frame, zero the component of each truck's velocity directed
   * toward the other. This prevents grip/drift physics from re-injecting
   * into-other-truck motion during updateTruck(). Vertical contact is left
   * to update()/the support spring — gravity already drives that approach.
   */
  preUpdate(trucks, dt) {
    for (let i = 0; i < trucks.length; i++) {
      for (let j = i + 1; j < trucks.length; j++) {
        const tA = trucks[i].truck;
        const tB = trucks[j].truck;
        if (!tA?.mesh || !tB?.mesh) continue;

        const posA = tA.mesh.position;
        const posB = tB.mesh.position;
        const overlap = this._overlap(tA, tB, posA, posB);
        if (!overlap || overlap.axis !== "xz") continue;

        const velA = tA.state.velocity;
        const velB = tB.state.velocity;
        const { nx, nz } = overlap;

        // Predicted positions
        const nextAx = posA.x + velA.x * dt;
        const nextAz = posA.z + velA.z * dt;
        const nextBx = posB.x + velB.x * dt;
        const nextBz = posB.z + velB.z * dt;
        const ndx = nextAx - nextBx;
        const ndz = nextAz - nextBz;
        const dx = posA.x - posB.x;
        const dz = posA.z - posB.z;
        const distSq = dx * dx + dz * dz;
        const nextDistSq = ndx * ndx + ndz * ndz;

        // Only intervene if they're getting closer
        if (nextDistSq >= distSq) continue;

        // Relative velocity along normal (positive = separating)
        const relVelN = (velA.x - velB.x) * nx + (velA.z - velB.z) * nz;
        if (relVelN >= 0) continue; // already separating

        // Cancel the approaching component, split by mass
        const a = shareOfA(tA, tB);
        const b = 1 - a;
        velA.x -= nx * relVelN * a;
        velA.z -= nz * relVelN * a;
        velB.x += nx * relVelN * b;
        velB.z += nz * relVelN * b;
      }
    }
  }

  /**
   * Post-frame collision resolve: push overlapping trucks apart and apply
   * an impulse so they bounce off each other realistically.
   */
  update(trucks, dt) {
    for (let i = 0; i < trucks.length; i++) {
      for (let j = i + 1; j < trucks.length; j++) {
        const tA = trucks[i].truck;
        const tB = trucks[j].truck;
        if (!tA?.mesh || !tB?.mesh) continue;

        this._resolve(tA, tB, dt);
      }
    }
  }

  /**
   * Overlap test + minimum-translation-vector axis pick for a truck pair.
   * Returns null when not overlapping in 3D, otherwise one of:
   *   { axis: "xz", overlapXZ, nx, nz }
   *   { axis: "y",  overlapY, dy }
   */
  _overlap(tA, tB, posA, posB) {
    const dx = posA.x - posB.x;
    const dz = posA.z - posB.z;
    const distXZ = Math.sqrt(dx * dx + dz * dz);
    const dist = distXZ || 0.001;
    const dirX = dx / dist;
    const dirZ = dz / dist;

    const collisionDist =
      orientedSupport(tA.state.heading, tA.width ?? TRUCK_WIDTH, tA.depth ?? TRUCK_DEPTH, dirX, dirZ) +
      orientedSupport(tB.state.heading, tB.width ?? TRUCK_WIDTH, tB.depth ?? TRUCK_DEPTH, dirX, dirZ) +
      HORIZONTAL_SKIN;
    const overlapXZ = collisionDist - distXZ;
    if (overlapXZ <= 0) return null;

    const halfA = tA.halfHeight ?? TRUCK_HALF_HEIGHT;
    const halfB = tB.halfHeight ?? TRUCK_HALF_HEIGHT;
    const vertRange = halfA + halfB + VERTICAL_SKIN;
    const dy = posA.y - posB.y;
    const overlapY = vertRange - Math.abs(dy);
    if (overlapY <= 0) return null;

    // Compare penetration as a FRACTION of each axis's own range, not raw
    // depth. The vertical range tops out at truck height (~0.8m) while the
    // horizontal range runs up to ~3.3m — comparing raw depth meant a hard,
    // sustained ram (easily >0.8m of horizontal overlap within a couple
    // frames) got misread as a vertical/stacking contact once it out-grew
    // the much smaller vertical ceiling, even with dy≈0 (same ground level).
    // That handed the contact to the vertical spring, which only damps
    // vertical velocity — nothing stopped the horizontal momentum, so the
    // truck drove straight through.
    const xzFraction = overlapXZ / collisionDist;
    const yFraction = overlapY / vertRange;

    if (yFraction < xzFraction) {
      return { axis: "y", overlapY, dy };
    }

    return { axis: "xz", overlapXZ, nx: dirX, nz: dirZ };
  }

  _resolve(tA, tB, dt) {
    const posA = tA.mesh.position;
    const posB = tB.mesh.position;
    const overlap = this._overlap(tA, tB, posA, posB);
    if (!overlap) return;

    if (overlap.axis === "y") {
      this._resolveVertical(tA, tB, overlap, dt);
    } else {
      this._resolveHorizontal(tA, tB, posA, posB, overlap);
    }
  }

  _resolveHorizontal(tA, tB, posA, posB, overlap) {
    const { overlapXZ, nx, nz } = overlap;

    const a = shareOfA(tA, tB);
    const b = 1 - a;

    // ── Position correction: push the trucks apart, the lighter one further ──
    posA.x += nx * overlapXZ * a;
    posA.z += nz * overlapXZ * a;
    posB.x -= nx * overlapXZ * b;
    posB.z -= nz * overlapXZ * b;

    // ── Impulse ───────────────────────────────────────────────────────────
    const velA = tA.state.velocity;
    const velB = tB.state.velocity;

    const relVelN = (velA.x - velB.x) * nx + (velA.z - velB.z) * nz;
    if (relVelN >= 0) return; // already separating after position fix
    const { x: ax, z: az } = velA, { x: bx, z: bz } = velB;

    // Impulse with restitution, split by mass
    const impulse = -(1 + RESTITUTION) * relVelN;
    velA.x += nx * impulse * a;
    velA.z += nz * impulse * a;
    velB.x -= nx * impulse * b;
    velB.z -= nz * impulse * b;

    // Bleed off a fraction of tangential speed (simulates friction at contact)
    const tx = -nz, tz = nx; // tangent perpendicular to normal
    const relVelT = (velA.x - velB.x) * tx + (velA.z - velB.z) * tz;
    // (×2 keeps FRICTION's meaning: an even split bleeds FRICTION from each.)
    const bleed = 2 * FRICTION * relVelT;
    velA.x -= tx * bleed * a;
    velA.z -= tz * bleed * a;
    velB.x += tx * bleed * b;
    velB.z += tz * bleed * b;

    tA.terrainPhysics?.knock(velA.x - ax, velA.z - az);
    tB.terrainPhysics?.knock(velB.x - bx, velB.z - bz);
  }

  /**
   * Vertical support: treat the bottom truck's roof as a spring contact for
   * the top truck, using the top truck's own suspension tuning
   * (springStrength/damping) — same shape as TerrainPhysics's ground spring,
   * so resting on another truck settles instead of snapping or bouncing.
   * Deliberately doesn't touch the bottom truck's position — it's likely
   * grounded on the real terrain, and nudging it here would just fight its
   * own terrain spring next frame.
   */
  _resolveVertical(tA, tB, overlap, dt) {
    const top = overlap.dy > 0 ? tA : tB;
    const bottom = overlap.dy > 0 ? tB : tA;

    // Contact normal tilts away from straight-up as the top truck sits
    // off-centre on the roof below, so it slides off an edge landing instead
    // of bouncing in place on a perfectly vertical spring. Modelled as the
    // gradient of an ellipsoid capping the bottom truck: TRUCK_RADIUS for the
    // roof's horizontal extent, the combined half-heights for the vertical
    // extent. Dead-centre landings still push straight up.
    const dx = top.mesh.position.x - bottom.mesh.position.x;
    const dz = top.mesh.position.z - bottom.mesh.position.z;
    const dy = top.mesh.position.y - bottom.mesh.position.y; // > 0 by construction
    const rv = (top.halfHeight ?? TRUCK_HALF_HEIGHT) + (bottom.halfHeight ?? TRUCK_HALF_HEIGHT);

    let nx = dx / (TRUCK_RADIUS * TRUCK_RADIUS);
    let ny = dy / (rv * rv);
    let nz = dz / (TRUCK_RADIUS * TRUCK_RADIUS);
    const nLen = Math.hypot(nx, ny, nz) || 1;
    nx /= nLen; ny /= nLen; nz /= nLen;

    const springForce = overlap.overlapY * top.state.springStrength;
    const springImpulse = Math.min(springForce * dt, MAX_VERTICAL_SPRING_IMPULSE);
    top.state.velocity.x += nx * springImpulse;
    top.state.velocity.y += ny * springImpulse;
    top.state.velocity.z += nz * springImpulse;

    const relVelN =
      (top.state.velocity.x - bottom.state.velocity.x) * nx +
      (top.state.velocity.y - bottom.state.velocity.y) * ny +
      (top.state.velocity.z - bottom.state.velocity.z) * nz;
    if (relVelN < 0) {
      const damp = -relVelN * top.state.damping * dt;
      top.state.velocity.x += nx * damp;
      top.state.velocity.y += ny * damp;
      top.state.velocity.z += nz * damp;
    }
  }
}
