import { EngineAudio } from "./EngineAudio.js";

const ENGINE = "v8";              // one sound for every rival
const VOLUME = 0.35;              // beside the player's own engine at 1
const RANGE = 30;                 // metres at which a rival can no longer be heard
const PITCHES = [1, 0.94, 1.06];  // one voice each; sets how many rivals can be heard at once
const FADE_RATE = 8;              // per second
const SILENT = 0.002;
/** A rival already being heard counts as this much closer, so voices don't swap back and forth. */
const KEEP_BIAS = 0.8;

/**
 * Quiet engine sound for the rivals near the player. A few voices are shared
 * out to the closest trucks; the rest of the field costs nothing.
 */
export class RivalEngines {
  constructor(engines, trucks) {
    this._voices = engines.map((engine) => ({ engine, truck: null, level: 0 }));
    this._trucks = trucks;
  }

  static async create(audioManager, trucks) {
    const engines = [];
    for (const [i, pitch] of PITCHES.slice(0, trucks.length).entries()) {
      engines.push(await EngineAudio.create(audioManager, ENGINE, { key: `eng_rival${i}`, pitch, shareWith: engines[0] }));
    }
    return new RivalEngines(engines, trucks);
  }

  /** Call every frame, after the trucks have moved. */
  update(listener, dt) {
    const distanceTo = (truck) => Math.hypot(truck.mesh.position.x - listener.x, truck.mesh.position.z - listener.z);
    const heard = new Set(this._voices.map((v) => v.truck));
    const nearest = this._trucks
      .map((truck) => ({ truck, distance: distanceTo(truck) }))
      .filter(({ distance }) => distance < RANGE)
      .map((n) => ({ ...n, rank: n.distance * (heard.has(n.truck) ? KEEP_BIAS : 1) }))
      .sort((a, b) => a.rank - b.rank)
      .slice(0, this._voices.length);
    const waiting = nearest.filter((n) => !heard.has(n.truck));

    for (const voice of this._voices) {
      if (!voice.truck) {
        const next = waiting.shift();
        if (!next) continue;
        voice.truck = next.truck;
        const { input, hSpeed } = next.truck.simFrame;
        voice.engine.snapTo(hSpeed ?? 0, !!input?.forward, next.truck.state.maxSpeed);
      }

      const near = nearest.find((n) => n.truck === voice.truck);
      const target = near ? VOLUME * (1 - near.distance / RANGE) ** 2 : 0;
      voice.level += (target - voice.level) * (1 - Math.exp(-FADE_RATE * dt));
      if (!near && voice.level < SILENT) {
        voice.engine.pause();
        voice.truck = null;
        voice.level = 0;
        continue;
      }

      const { input, hSpeed, isGrounded } = voice.truck.simFrame;
      voice.engine.volume = voice.level;
      const { boostActive, speedBoostActive, maxSpeed } = voice.truck.state;
      const boosting = (boostActive || speedBoostActive) && !input?.back;
      voice.engine.update(hSpeed ?? 0, !!input?.forward, dt, maxSpeed, isGrounded === false, boosting);
    }
  }

  /** Silence every voice; the next update brings them back. */
  pause() {
    for (const { engine } of this._voices) engine.pause();
  }

  stop() {
    for (const { engine } of this._voices) engine.stop();
  }
}
