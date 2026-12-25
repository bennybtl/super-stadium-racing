import { describe, it, expect } from "vitest";
import { Track } from "../src/world/track.js";

// The editor only redraws the ground inside getFeatureHeightBounds, so any bump
// outside it goes stale while a shape is being edited.
const shapes = {
  rect: { shape: "rect", centerX: 5, centerZ: -8, width: 30, depth: 12, rotation: 30 },
  circle: { shape: "circle", centerX: 5, centerZ: -8, width: 30, depth: 12, rotation: 30 },
  // No width or depth, like the ones saved by the editor.
  polygon: { shape: "polygon", centerX: 0, centerZ: 0, points: [{ x: -30, z: -10 }, { x: 25, z: -20 }, { x: 5, z: 30 }] },
};

const makeTrack = (shape, roughness) => {
  const track = new Track("rough", 160, 160);
  track.features = [{ type: "terrain", ...shape, roughness }];
  return track;
};

describe("terrain shape roughness", () => {
  it.each(Object.entries(shapes))("keeps every bump of a %s inside its bounds", (_name, shape) => {
    const track = makeTrack(shape, 1);
    const b = track.getFeatureHeightBounds(track.features[0]);
    let bumps = 0;
    let outside = 0;
    for (let x = -60; x <= 60; x++) {
      for (let z = -60; z <= 60; z++) {
        if (track.getHeightAt(x, z) === 0) continue;
        bumps++;
        if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) outside++;
      }
    }
    expect(bumps).toBeGreaterThan(100);
    expect(outside).toBe(0);
  });

  it("has nothing to redraw for a smooth polygon", () => {
    const track = makeTrack(shapes.polygon, 0);
    expect(track.getFeatureHeightBounds(track.features[0])).toEqual({ minX: 0, maxX: 0, minZ: 0, maxZ: 0 });
  });
});
