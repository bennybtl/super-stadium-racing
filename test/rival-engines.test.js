import { describe, it, expect } from "vitest";
import { RivalEngines } from "../src/managers/RivalEngines.js";

const DT = 1 / 60;
const PLAYER = { x: 0, z: 0 };

const truckAt = (x) => ({
  mesh: { position: { x, z: 0 } },
  state: { maxSpeed: 30 },
  simFrame: { input: { forward: true }, hSpeed: 15, isGrounded: true },
});

/** Stands in for AudioManager: which loops are playing, and how loud. */
function fakeAudio() {
  const playing = new Set(), volumes = new Map();
  return {
    playing, volumes,
    getSound: () => null,
    loadSound: async () => {},
    playLoop: (key) => playing.add(key),
    stopLoop: (key) => playing.delete(key),
    setSoundVolume: (key, v) => volumes.set(key, v),
    setSoundPlaybackRate: (key, r) => expect(Number.isFinite(r)).toBe(true),
    voices: () => new Set([...playing].map((k) => k.split("_")[1])).size,
    loudness: () => [...playing].reduce((sum, k) => sum + (volumes.get(k) ?? 0), 0),
  };
}

async function setup(...xs) {
  const audio = fakeAudio();
  const trucks = xs.map(truckAt);
  const rivals = await RivalEngines.create(audio, trucks);
  const run = (seconds) => { for (let t = 0; t < seconds; t += DT) rivals.update(PLAYER, DT); };
  return { audio, trucks, rivals, run };
}

describe("rival engines", () => {
  it("plays only rivals within earshot, louder when closer", async () => {
    const { audio, trucks, run } = await setup(20, 200);
    run(2);
    expect(audio.voices()).toBe(1);
    const far = audio.loudness();
    trucks[0].mesh.position.x = 4;
    run(2);
    expect(audio.loudness()).toBeGreaterThan(far * 2);
    trucks[0].mesh.position.x = 200;
    run(2);
    expect(audio.voices()).toBe(0);
  });

  it("gives its three voices to the closest rivals", async () => {
    const { rivals, trucks, run } = await setup(5, 10, 15, 20, 25);
    const heard = () => trucks.filter((t) => rivals._voices.some((v) => v.truck === t));
    run(1);
    expect(heard()).toEqual(trucks.slice(0, 3));
    trucks[4].mesh.position.x = 2;
    run(2);
    expect(heard()).toEqual([trucks[0], trucks[1], trucks[4]]);
  });

  it("stays quiet once stopped", async () => {
    const { audio, rivals, run } = await setup(5);
    run(1);
    rivals.stop();
    run(1);
    expect(audio.voices()).toBe(0);
  });

  it("goes silent on pause and comes back", async () => {
    const { audio, rivals, run } = await setup(5);
    run(1);
    const before = audio.loudness();
    rivals.pause();
    expect(audio.voices()).toBe(0);
    run(DT);
    expect(audio.voices()).toBe(1);
    expect(audio.loudness()).toBeCloseTo(before, 1);
  });

  it("copes with a race without rivals", async () => {
    const { audio, run } = await setup();
    run(0.1);
    expect(audio.voices()).toBe(0);
  });
});
