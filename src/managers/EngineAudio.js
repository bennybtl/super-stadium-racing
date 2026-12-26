import ENGINES from "../assets/sounds/engines/engine-loops.json";

// Seamless loops of a simulated engine held at fixed revs, on and off the
// throttle. Regenerate or add engines with scripts/generateEngineLoops.mjs.
const LOOP_URLS = import.meta.glob("../assets/sounds/engines/*.ogg", { query: "?url", import: "default", eager: true });
const DEFAULT_ENGINE = "v8";
const LOADS = ["on", "off"];

// Virtual gearbox: the truck has no engine physics, so revs come from speed.
const GEAR_TOPS = [0.38, 0.65, 1];   // fraction of maxSpeed at which each gear hits SHIFT_UP
const SHIFT_UP = 0.93;               // fraction of redline
const SHIFT_DOWN = 0.72;             // drop a gear once the lower one would rev below this
const SHIFT_CUT = 0.09;              // seconds off the gas during an upshift
const LAUNCH_REVS = 0.38;            // clutch slip: full gas never pulls below this
const BOOST_REVS = 1.15;             // fraction of redline that nitro screams up to
const DEFAULT_MAX_SPEED = 25;        // m/s fallback if not provided

// How fast revs and load follow their targets, per second.
const RPM_RATE = 12;
const RPM_RATE_AIR = 5;              // nothing but the flywheel to hold it back
const RPM_RATE_BOOST = 6;            // slow enough to hear the revs climb
const LOAD_RATE = 16;

const STOP_FADE = 0.03;              // seconds

const approach = (from, to, rate, dt) => from + (to - from) * (1 - Math.exp(-rate * dt));

export class EngineAudio {
  /**
   * @param {object} [options]
   * @param {string} [options.key]   - sound key prefix, unique per engine playing; "eng" puts it on the engine volume slider
   * @param {number} [options.pitch] - playback pitch, to tell apart trucks sharing an engine
   */
  constructor(audioManager, engine = DEFAULT_ENGINE, { key = "eng", pitch = 1 } = {}) {
    this._am = audioManager;
    this._name = ENGINES[engine] ? engine : DEFAULT_ENGINE;
    this._engine = ENGINES[this._name];
    this._loops = LOADS.flatMap((load) => this._engine.loops.map((loop, i) => ({ key: `${key}_${load}_${i}`, load, i, loop })));
    this._pitch = pitch;
    this.volume = 1;
    this._rpm = this._engine.idle;
    this._load = 0;
    this._gear = 0;
    this._shiftCut = 0;
    this._started = false;
    this._stopped = false;
    this._volumes = new Map();
  }

  /** @param {EngineAudio} [options.shareWith] - loaded engine of the same kind whose decoded audio to reuse */
  static async create(audioManager, engine, { shareWith = null, ...options } = {}) {
    const ea = new EngineAudio(audioManager, engine, options);
    // Silent until the first update, as every loop starts at once.
    await Promise.all(ea._loops.map(({ key, load, i }, n) => {
      const shared = shareWith && audioManager.getSound(shareWith._loops[n].key)?.buffer;
      const url = LOOP_URLS[`../assets/sounds/engines/${ea._name}_${load}_${i}.ogg`];
      return audioManager.loadSound(key, shared || url, { loop: true, volume: 0 });
    }));
    return ea;
  }

  /**
   * Every loop begins at the same point in the engine's cycle and always plays at rpm / its own
   * rpm, so all of them stay in step and neighbours blend without beating. That
   * only holds if they start together: no awaiting in between.
   */
  _start() {
    this._started = true;
    this._volumes.clear();
    for (const { key, loop } of this._loops) {
      this._am.setSoundPlaybackRate(key, (this._rpm * this._pitch) / loop.rpm);
      this._am.playLoop(key, { volume: 1, loopStart: loop.start, loopEnd: loop.end, startOffset: loop.start });
    }
  }

  /**
   * Call every frame.
   * @param {number} speed      - horizontal speed in m/s
   * @param {boolean} throttle  - true when the player is pressing forward/throttle
   * @param {number} dt         - delta time in seconds
   * @param {number} [maxSpeed] - vehicle's current maxSpeed (e.g. from truck.state.maxSpeed)
   * @param {boolean} [airborne] - wheels off the ground, so the engine spins free
   * @param {boolean} [boosting] - nitro or a speed pad is pushing the truck
   */
  update(speed, throttle, dt, maxSpeed = DEFAULT_MAX_SPEED, airborne = false, boosting = false) {
    if (this._stopped) return;
    if (!this._started) this._start();
    this._updateRevs(Math.abs(speed) / maxSpeed, throttle, dt, airborne, boosting);
    this._mix();
  }

  _updateRevs(speedRatio, throttle, dt, airborne, boosting = false) {
    const { idle, redline } = this._engine;
    const revsIn = (gear) => (speedRatio / GEAR_TOPS[gear]) * SHIFT_UP * redline;

    let target;
    if (airborne) {
      target = throttle ? redline : this._rpm * 0.9;
    } else {
      if (this._gear < GEAR_TOPS.length - 1 && revsIn(this._gear) > SHIFT_UP * redline) {
        this._gear++;
        this._shiftCut = SHIFT_CUT;
      } else if (this._gear > 0 && revsIn(this._gear - 1) < SHIFT_DOWN * redline) {
        this._gear--;
      }
      target = Math.max(revsIn(this._gear), throttle ? LAUNCH_REVS * redline : idle);
    }
    target = boosting ? BOOST_REVS * redline : Math.min(redline, Math.max(idle, target));

    this._shiftCut = Math.max(0, this._shiftCut - dt);
    const rate = boosting ? RPM_RATE_BOOST : airborne ? RPM_RATE_AIR : RPM_RATE;
    this._rpm = approach(this._rpm, target, rate, dt);
    this._load = approach(this._load, boosting || (throttle && !this._shiftCut) ? 1 : 0, LOAD_RATE, dt);
  }

  _mix() {
    const { loops } = this._engine;
    // Position on the ladder of loops, whose revs are evenly spaced in pitch.
    const last = loops.length - 1;
    const span = Math.log(loops[last].rpm / loops[0].rpm);
    const pos = Math.max(0, Math.min(last, (Math.log(this._rpm / loops[0].rpm) / span) * last));

    for (const { key, load, i, loop } of this._loops) {
      const near = Math.max(0, 1 - Math.abs(pos - i));
      const share = load === "on" ? this._load : 1 - this._load;
      // Neighbours are mostly in step, so they need a blend between linear and equal-power.
      const volume = near ** 0.75 * Math.sqrt(share) * this.volume;
      this._am.setSoundPlaybackRate(key, (this._rpm * this._pitch) / loop.rpm);
      if (volume !== this._volumes.get(key)) {
        this._volumes.set(key, volume);
        this._am.setSoundVolume(key, volume);
      }
    }
  }

  /** Jump straight to the revs for this speed instead of climbing from the last ones. */
  snapTo(speed, throttle, maxSpeed = DEFAULT_MAX_SPEED) {
    this._gear = 0;
    // One gear per call, then settle.
    for (let i = 0; i <= GEAR_TOPS.length; i++) this._updateRevs(Math.abs(speed) / maxSpeed, throttle, 1, false);
  }

  /** Stop the loops; the next update starts them again. */
  pause() {
    if (!this._started) return;
    this._started = false;
    for (const { key } of this._loops) this._am.stopLoop(key, STOP_FADE);
  }

  /** Stop for good. */
  stop() {
    this.pause();
    this._stopped = true;
  }
}
