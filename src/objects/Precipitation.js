import { Color4, ParticleSystem, RawTexture, Texture, Vector3 } from "@babylonjs/core";

/**
 * Falling snow or rain: one particle system whose emitter box rides along in
 * front of the camera. Particles are born throughout the box, not just at its
 * top, and fade in and out, so the air is evenly filled however fast the camera
 * moves.
 */

const AHEAD = 24;               // box centre, metres in front of the camera
const FORWARD = new Vector3(0, 0, 1);
const HALF_SIZE = [38, 16, 38]; // box half-extents, metres

const KINDS = {
  // Slow and drifting.
  winter: {
    count: 1400,
    life: [3.5, 6],                                // seconds
    velocity: [[-0.2, -1.6, -0.6], [1.2, -2.8, 0.6]], // metres per second
    size: [0.08, 0.22],
    color: [1, 1, 1, 0.9],
    nightColor: [0.5, 0.5, 0.5, 0.9],
  },
  // Fast thin streaks, slightly slanted.
  rain: {
    count: 2400,
    life: [0.45, 0.8],
    velocity: [[2.5, -26, 0.5], [3.5, -32, 1.5]],
    size: [1, 1],
    streak: { width: [0.025, 0.045], length: [0.9, 1.6] },
    color: [0.78, 0.84, 0.92, 0.4],
    nightColor: [0.9, 0.95, 1, 0.75], // thin streaks are lost in the dark otherwise
  },
};

/** A soft round dot, so no image asset is needed. */
function createDotTexture(scene) {
  const size = 32;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) / (size / 2);
      const a = Math.max(0, 1 - r);
      data.set([255, 255, 255, Math.round(255 * a * a * (3 - 2 * a))], (y * size + x) * 4);
    }
  }
  return RawTexture.CreateRGBATexture(data, size, size, scene, true, false, Texture.TRILINEAR_SAMPLINGMODE);
}

/** Start the precipitation for `weather`; null when it has none. */
export function createPrecipitation(scene, camera, weather, { night = false } = {}) {
  const kind = KINDS[weather];
  if (!kind) return null;

  const ps = new ParticleSystem("precipitation", kind.count, scene);
  ps.particleTexture = createDotTexture(scene);
  ps.blendMode = ParticleSystem.BLENDMODE_STANDARD;
  ps.renderingGroupId = 1; // over ice and water, still hidden behind solid geometry

  const emitter = new Vector3();
  const follow = () => {
    camera.getDirectionToRef(FORWARD, emitter);
    emitter.scaleInPlace(AHEAD);
    emitter.addInPlace(camera.globalPosition);
  };
  follow();
  ps.emitter = emitter;
  const [hx, hy, hz] = HALF_SIZE;
  ps.minEmitBox = new Vector3(-hx, -hy, -hz);
  ps.maxEmitBox = new Vector3(hx, hy, hz);

  // Particles are unlit, so night has its own colour.
  const [r, g, b, a] = night ? kind.nightColor : kind.color;
  for (const [t, alpha] of [[0, 0], [0.2, a], [0.8, a], [1, 0]]) {
    ps.addColorGradient(t, new Color4(r, g, b, alpha));
  }

  [ps.minSize, ps.maxSize] = kind.size;
  if (kind.streak) {
    ps.billboardMode = ParticleSystem.BILLBOARDMODE_STRETCHED; // Y runs along the fall
    [ps.minScaleX, ps.maxScaleX] = kind.streak.width;
    [ps.minScaleY, ps.maxScaleY] = kind.streak.length;
  }
  [ps.minLifeTime, ps.maxLifeTime] = kind.life;
  ps.emitRate = kind.count / ((kind.life[0] + kind.life[1]) / 2);
  ps.minEmitPower = 1;
  ps.maxEmitPower = 1;
  ps.direction1 = Vector3.FromArray(kind.velocity[0]);
  ps.direction2 = Vector3.FromArray(kind.velocity[1]);
  ps.gravity = Vector3.Zero();
  ps.updateSpeed = 1 / 60;

  const observer = scene.onBeforeRenderObservable.add(follow);
  scene.onDisposeObservable.addOnce(() => scene.onBeforeRenderObservable.remove(observer));
  ps.start();
  return ps;
}
