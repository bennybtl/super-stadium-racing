const JUMP = {
  minGap: 0.6,     // m off the ground that count as in the air
  minAir: 0.3,     // s in the air that count as a jump
  crashSpeed: 5,   // speed change in one step that counts as a crash (m/s)
  touchdown: 0.05, // s after landing in which the landing itself changes the speed
  blame: 1,        // s after landing in which a crash is the jump's fault
  easeOff: 0.75,   // takeoff speed next time, as a share of this time's
  giveUp: 0.55,    // share of the first takeoff speed below which speed isn't the problem
  radius: 8,       // m between takeoffs of the same jump
};

/**
 * AIJumpMemory
 *
 * A rival takes every jump flat out until it crashes or respawns just after one,
 * then takes that jump slower for the rest of the race. If slowing down doesn't
 * cure it, the line is at fault rather than the speed, and it goes flat out again.
 */
export class AIJumpMemory {
  constructor(driver) {
    this.driver = driver;
    this.reset();
  }

  reset() {
    this.jumps = []; // { x, z, heading, firstSpeed, limit }
    this._last = null; // position and velocity one step ago
    this._takeoff = null; // of the jump in progress or just landed
    this._airTime = 0;
    this._sinceLanding = Infinity;
  }

  /** Highest speed for a waypoint: Infinity unless a jump that went wrong takes off there. */
  limitAt({ x, z, heading }) {
    return this._find(x, z, heading)?.limit ?? Infinity;
  }

  /** Watch the truck, once per sim step. */
  update(position, dt) {
    const truck = this.driver.truck;
    const penetration = truck?.simFrame?.penetration;
    if (!Number.isFinite(penetration)) return;

    const now = { x: position.x, z: position.z, vx: truck.state.velocity.x, vz: truck.state.velocity.z };
    const last = this._last ?? now;
    this._last = now;

    const respawned = Math.hypot(now.x - last.x, now.z - last.z) > 3;
    this._sinceLanding += dt;
    if (this._sinceLanding <= JUMP.blame) {
      const crashed = this._sinceLanding > JUMP.touchdown
        && Math.hypot(now.vx - last.vx, now.vz - last.vz) > JUMP.crashSpeed;
      if (crashed || respawned) {
        this._sinceLanding = Infinity;
        this._wentWrong(this._takeoff);
      }
    }

    if (respawned) {
      this._airTime = 0;
    } else if (-penetration > JUMP.minGap) {
      if (!this._airTime) this._takeoff = last;
      this._airTime += dt;
      this._sinceLanding = Infinity;
    } else if (this._airTime) {
      if (this._airTime >= JUMP.minAir) this._sinceLanding = 0;
      this._airTime = 0;
    }
  }

  _wentWrong({ x, z, vx, vz }) {
    const heading = Math.atan2(vx, vz);
    const speed = Math.hypot(vx, vz);
    let jump = this._find(x, z, heading);
    if (!jump) {
      jump = { x, z, heading, firstSpeed: speed, limit: speed };
      this.jumps.push(jump);
    }
    // Infinity (given up) stays Infinity.
    if (jump.limit !== Infinity) jump.limit = Math.min(jump.limit, speed) * JUMP.easeOff;
    if (jump.limit < jump.firstSpeed * JUMP.giveUp) jump.limit = Infinity;
    this.driver.planSpeeds();
  }

  /** The remembered jump taking off here, in this direction (a bridge may cross above). */
  _find(x, z, heading) {
    return this.jumps.find((j) => Math.hypot(j.x - x, j.z - z) < JUMP.radius && Math.cos(j.heading - heading) > 0.5);
  }
}
