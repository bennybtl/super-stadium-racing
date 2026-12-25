import { describe, it, expect, vi } from "vitest";
import { TruckAudioController } from "../src/managers/TruckAudioController.js";

const DT = 1 / 60;

/** A truck sliding hard; `step(tiresDown)` runs one audio update. */
function startSlide() {
  const audio = new TruckAudioController(null, null);
  audio._startDriftAudio = vi.fn();
  audio._stopDriftAudio = vi.fn();
  audio._setVolume = vi.fn();
  const state = { slipAngle: 0.8, driftThreshold: 0.3 };
  const step = (tiresDown) => {
    audio._startDriftAudio.mockClear();
    audio.update({ state, speed: 15, groundedness: 0.39, tiresDown, deltaTime: DT });
    return audio._startDriftAudio.mock.calls.length > 0;
  };
  return { step };
}

describe("skid sound", () => {
  it("stops in the air and returns on landing", () => {
    const { step } = startSlide();
    expect(step(true)).toBe(true);
    for (let i = 0; i < 10; i++) step(false);
    expect(step(false)).toBe(false);
    expect(step(true)).toBe(true);
  });

  it("carries on over a small bump", () => {
    const { step } = startSlide();
    step(true);
    for (let i = 0; i < 3; i++) expect(step(false)).toBe(true);
  });
});
