import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useRaceStore } from "../src/vue/stores/race.js";
import { isJokerIntroHidden } from "../src/settingsStorage.js";

describe("joker explainer", () => {
  let saved;
  beforeEach(() => {
    saved = globalThis.localStorage;
    const data = new Map();
    globalThis.localStorage = { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)) };
    setActivePinia(createPinia());
  });
  afterEach(() => { globalThis.localStorage = saved; });

  it("starts the race once closed, and keeps showing unless told not to", () => {
    const race = useRaceStore();
    const start = vi.fn();
    race.showJokerIntro(start);
    expect(race.jokerIntroVisible).toBe(true);
    expect(start).not.toHaveBeenCalled();
    race.closeJokerIntro(false);
    race.closeJokerIntro(false); // a double click starts it only once
    expect(start).toHaveBeenCalledTimes(1);
    expect(race.jokerIntroVisible).toBe(false);
    expect(isJokerIntroHidden()).toBe(false);
  });

  it("remembers don't show again", () => {
    const race = useRaceStore();
    race.showJokerIntro(() => {});
    race.closeJokerIntro(true);
    expect(isJokerIntroHidden()).toBe(true);
  });

  it("starts the race even when the preference can't be saved", () => {
    globalThis.localStorage.setItem = () => { throw new Error("blocked"); };
    const race = useRaceStore();
    const start = vi.fn();
    race.showJokerIntro(start);
    race.closeJokerIntro(true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("doesn't start a race the player has left", () => {
    const race = useRaceStore();
    const start = vi.fn();
    race.showJokerIntro(start);
    race.cancelJokerIntro();
    race.closeJokerIntro(false);
    expect(start).not.toHaveBeenCalled();
  });
});
