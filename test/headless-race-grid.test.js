import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, it, expect, vi, beforeAll } from "vitest";
import { NullEngine, Scene } from "@babylonjs/core";
import { createRace } from "../src/sim/headless-race.js";
import { startGridSlot } from "../src/utils/start-grid.js";
import { ObstacleLoader } from "../src/managers/ObstacleLoader.js";
import { setObstacleLoader } from "../src/objects/Obstacle.js";
import { Track } from "../src/world/track.js";
import { installHeadlessEnv } from "../server/lobby/headless-env.js";

const havokDir = dirname(createRequire(import.meta.url).resolve("@babylonjs/havok"));
const wasmBinary = readFileSync(join(havokDir, "../esm/HavokPhysics.wasm"));

// Where the lobby server puts trucks for an online race.
async function grid(trackKey, { reverse = false } = {}) {
  const track = Track.fromJSON(readFileSync(new URL(`../src/tracks/${trackKey}.json`, import.meta.url), "utf8"));
  track.setReverse(reverse);
  const { sim, trucks, world } = await createRace({
    scene: new Scene(new NullEngine()),
    track,
    players: ["a", "b", "c", "d"].map((id) => ({ id })),
    laps: 1,
    seed: 1,
    havokOptions: { wasmBinary },
  });
  const slots = trucks.map(({ truck }) => ({ x: truck.mesh.position.x, z: truck.mesh.position.z, heading: truck.state.heading }));
  return { track, slots, sim, gates: world.checkpointManager.checkpointMeshes.map((c) => c.feature) };
}

// Each case builds a whole race scene, which is slow on a busy machine.
describe("online starting grid", { timeout: 30_000 }, () => {
  beforeAll(async () => {
    installHeadlessEnv();
    for (const method of ["debug", "log", "warn"]) vi.spyOn(console, method).mockImplementation(() => {});
    const obstacles = new ObstacleLoader();
    await obstacles.loadAllObstacles();
    for (const def of obstacles.obstacles.values()) def.modelUrl = null; // physics only, as on the server
    setObstacleLoader(obstacles);
  });

  it.each(["the_road", "chihuahua_flats"])("uses the start marker on %s", async (key) => {
    const { track, slots } = await grid(key);
    const marker = track.features.find((f) => f.type === "startPosition");
    slots.forEach((slot, i) => {
      const want = startGridSlot(marker, i);
      expect(slot.x).toBeCloseTo(want.x);
      expect(slot.z).toBeCloseTo(want.z);
      expect(slot.heading).toBeCloseTo(want.heading);
    });
  });

  it("lines up behind the reversed gate in a reversed race", async () => {
    const forward = await grid("the_road");
    const { slots, gates, sim } = await grid("the_road", { reverse: true });
    const finish = gates.find((g) => g.checkpointNumber === sim.maxCheckpointNumber);
    const source = forward.gates.find((g) => g.checkpointNumber === sim.maxCheckpointNumber);
    expect(finish.heading).toBeCloseTo(source.heading + Math.PI);
    for (const slot of slots) {
      expect(slot.heading).toBeCloseTo(finish.heading);
      const ahead = (finish.centerX - slot.x) * Math.sin(slot.heading) + (finish.centerZ - slot.z) * Math.cos(slot.heading);
      expect(ahead).toBeGreaterThan(0); // the line is in front of the truck
    }
    // Gate 1 is the one a forward race passes last before the line.
    const first = gates.find((g) => g.checkpointNumber === 1);
    const last = forward.gates.find((g) => g.checkpointNumber === forward.sim.maxCheckpointNumber - 1);
    expect([first.centerX, first.centerZ]).toEqual([last.centerX, last.centerZ]);
  });
});
