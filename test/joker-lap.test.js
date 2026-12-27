import { describe, it, expect } from "vitest";
import { CheckpointManager } from "../src/managers/CheckpointManager.js";
import { AIPathPlanner } from "../src/ai/controllers/AIPathPlanner.js";

const FORWARD = { x: 0, z: 5 };

/** Step 1 has a normal gate at x=0 and a joker at x=50; step 2 is the finish. */
function makeManager(features = [
  { centerX: 0, centerZ: 0 },
  { centerX: 50, centerZ: 0, jokerLap: true },
  { centerX: 0, centerZ: 100 },
]) {
  const cps = features.map(f => ({ type: "checkpoint", heading: 0, width: 10, ...f }));
  const cm = new CheckpointManager(null, { features: cps }, null);
  cm.createSingleCheckpoint = (feature) => {
    const gate = {
      feature, active: false, setActive(on) { this.active = on; },
      container: { position: { x: feature.centerX, z: feature.centerZ } },
    };
    cm.checkpointMeshes.push(gate);
    return gate;
  };
  cm.createCheckpoints();
  cm.playerId = "p";
  return cm;
}
const drive = (cm, x, last = 0, id = "p") => cm.update({ x, z: 0 }, FORWARD, last, id);

describe("joker gates", () => {
  it("counts once per race, then only the normal gate does", () => {
    const cm = makeManager();
    expect(cm.isJokerDone("p")).toBe(false);
    expect(drive(cm, 50)).toEqual({ passed: true, index: 1, jokerGate: 1 });
    expect(cm.isJokerDone("p")).toBe(true);
    expect(cm.isJokerDone("other")).toBe(false);

    cm.resetForTruck("p"); // next lap
    expect(drive(cm, 50)).toBeNull();
    expect(drive(cm, 0)).toEqual({ passed: true, index: 1 });

    cm.resetJokersForTruck("p"); // new race
    expect(cm.isJokerDone("p")).toBe(false);
  });

  it("doesn't score the normal gate for a joker route passing just outside its posts", () => {
    const cm = makeManager();
    expect(drive(cm, 6)).toBeNull(); // posts at ±5
    expect(drive(cm, 50)).toEqual({ passed: true, index: 1, jokerGate: 1 });
  });

  it("keeps the forgiving margin on steps without a joker", () => {
    const cm = makeManager();
    expect(cm.update({ x: 6, z: 100 }, FORWARD, 1, "p")).toEqual({ passed: true, index: 2 });
  });

  it("stops highlighting and pointing at a joker the player has used", () => {
    const cm = makeManager();
    const near = { x: 45, z: 0 };
    cm.updatePlayerCheckpointHighlight(0);
    expect(cm.checkpointMeshes.map(g => g.active)).toEqual([true, true, false]);
    expect(cm.getActiveCheckpointPosition(near).x).toBe(50);

    cm.markJokerUsed(1, "rival");
    cm.updatePlayerCheckpointHighlight(0);
    expect(cm.checkpointMeshes[1].active).toBe(true);

    cm.markJokerUsed(1, "p");
    cm.updatePlayerCheckpointHighlight(0);
    expect(cm.checkpointMeshes.map(g => g.active)).toEqual([true, false, false]);
    expect(cm.getActiveCheckpointPosition(near).x).toBe(0);
  });

  it("treats a joker-flagged first gate as normal, so laps can't lock up", () => {
    const cm = makeManager([{ centerX: 0, centerZ: 0, jokerLap: true }, { centerX: 0, centerZ: 100 }]);
    expect(cm.isJokerDone("p")).toBeNull();
    drive(cm, 0);
    cm.resetForTruck("p");
    expect(drive(cm, 0)?.passed).toBe(true);
  });
});

describe("AI joker branch", () => {
  const roll = (driver, weight = 1) => new AIPathPlanner({
    random: () => 0, // always rolls "stay on the main line"
    checkpointManager: {},
    track: { features: [{
      type: "aiPath",
      points: [{ x: 0, z: 0 }, { x: 0, z: 50 }, { x: 50, z: 50 }, { x: 50, z: 0 }],
      branches: [{ fromMainIndex: 0, toMainIndex: 2, weight, joker: true, points: [{ x: 10, z: 10 }, { x: 40, z: 40 }] }],
    }] },
    ...driver,
  })._rollAuthoredRoute().tookJoker;

  it("is certain on the last lap, a roll before that", () => {
    expect(roll({ jokerAllowed: true, jokerForced: false })).toBe(false);
    expect(roll({ jokerAllowed: true, jokerForced: true })).toBe(true);
  });

  it("waits for the last lap at weight 0, and is never taken once used", () => {
    expect(roll({ jokerAllowed: false, jokerForced: false })).toBe(false);
    expect(roll({ jokerAllowed: true, jokerForced: true }, 0)).toBe(true);
  });
});
