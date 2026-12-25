import { readFileSync } from "node:fs";
import { describe, it, expect, afterEach } from "vitest";
import { Track } from "../src/world/track.js";
import { bakeAiPathWear, buildBridgeDeckWearOverlayPixelData, releaseWearBake } from "../src/world/terrain-utils.js";

const SIZE = 512;
const load = (key) => {
  const track = Track.fromJSON(readFileSync(new URL(`../src/tracks/${key}.json`, import.meta.url), "utf8"));
  const { width, depth } = track.getGroundLattice();
  return [track, SIZE, width, depth];
};
const same = (a, b) => Buffer.compare(Buffer.from(a.buffer), Buffer.from(b.buffer)) === 0;

// Compared as booleans: a matcher given these arrays spends seconds formatting them.
describe("AI path wear bake", () => {
  afterEach(releaseWearBake);

  it("reuses its result until released, then bakes the same pixels again", () => {
    const args = load("mesa_madness");
    const first = bakeAiPathWear(...args);
    expect(bakeAiPathWear(...args) === first).toBe(true);
    releaseWearBake();
    const again = bakeAiPathWear(...args);
    expect(again === first).toBe(false);
    for (const layer of ["overlay", "deckOverlay", "rut"]) {
      expect(again[layer] === first[layer]).toBe(false);
      expect(again[layer].some((v) => v > 0)).toBe(true);
      expect(same(again[layer], first[layer])).toBe(true);
    }
  });

  it("gives the deck overlay one blank pixel when the line crosses no deck", () => {
    const args = load("green_horn");
    expect(bakeAiPathWear(...args).deckOverlay).toBeNull();
    expect(buildBridgeDeckWearOverlayPixelData(...args)).toEqual({ width: 1, height: 1, data: new Uint8ClampedArray(4) });
  });

  it("keeps the deck overlay full size, and clears old wear, for the editor", () => {
    const worn = buildBridgeDeckWearOverlayPixelData(...load("mesa_madness"), { fixedSize: true });
    expect(worn.data.some((v) => v > 0)).toBe(true);
    const blank = buildBridgeDeckWearOverlayPixelData(...load("green_horn"), { fixedSize: true });
    expect([blank.width, blank.height, blank.data.length]).toEqual([SIZE, SIZE, SIZE * SIZE * 4]);
    expect(blank.data.every((v) => v === 0)).toBe(true);
  });
});
