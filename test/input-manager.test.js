import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InputManager } from "../src/managers/InputManager.js";

let now;
let stored;
let input;

const press = (code) => input.handleKeyDown({ code });
const release = (code) => input.handleKeyUp({ code });
const read = () => ({ ...input.getMovementInput() });

beforeEach(() => {
  now = 1000;
  stored = {};
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("localStorage", { getItem: (key) => stored[key] ?? null });
  input = new InputManager(null, null);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("brake keys", () => {
  it("both brake and slide the truck by default", () => {
    for (const code of ["KeyS", "Space"]) {
      press(code);
      expect(read()).toMatchObject({ back: true, handbrake: true });
      release(code);
      expect(read()).toMatchObject({ back: false, handbrake: false });
    }
  });

  it("split into brake and handbrake when set up separately", () => {
    stored["settings.controls"] = JSON.stringify({ drivingOptions: { separateHandbrake: true } });
    input = new InputManager(null, null);
    press("KeyS");
    expect(read()).toMatchObject({ back: true, handbrake: false });
    release("KeyS");
    press("Space");
    expect(read()).toMatchObject({ back: false, handbrake: true });
  });
});

describe("gas kick", () => {
  const coastThenGas = (coastMs) => { press("KeyD"); now += coastMs; press("KeyW"); };

  it("loosens the rear briefly when the gas comes back mid-turn", () => {
    coastThenGas(400);
    expect(read()).toMatchObject({ forward: true, back: false, handbrake: true });
    now += 350;
    expect(read().handbrake).toBe(false);
  });

  it("ends early when the player straightens up", () => {
    coastThenGas(400);
    release("KeyD");
    expect(read().handbrake).toBe(false);
  });

  it("needs a real coast: not a quick lift, not turning on the gas, not braking", () => {
    coastThenGas(100);
    expect(read().handbrake).toBe(false);

    release("KeyW"); release("KeyD");
    press("KeyW"); press("KeyD"); now += 400;
    press("KeyW"); // key repeat while held
    expect(read().handbrake).toBe(false);

    release("KeyW"); press("KeyS"); now += 400; release("KeyS"); press("KeyW");
    expect(read().handbrake).toBe(false);
  });
});
