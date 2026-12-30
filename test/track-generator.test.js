import { describe, it, expect } from "vitest";
import { generateTrack } from "../src/generator/index.js";
import { THEMES } from "../src/generator/themes.js";
import { Track } from "../src/world/track.js";
import { distToPolyline, expandPolyline } from "../src/utils/polyline-utils.js";

const only = ({ features }, type) => features.filter((f) => f.type === type);

describe("generateTrack", () => {
  it("gives the same track for the same seed and options", () => {
    expect(JSON.stringify(generateTrack(7))).toBe(JSON.stringify(generateTrack(7)));
    expect(JSON.stringify(generateTrack(7))).not.toBe(JSON.stringify(generateTrack(8)));
  });

  it("keeps the layout when height, jumps or scenery are left out", () => {
    const full = generateTrack(7).track;
    const bare = generateTrack(7, { verticality: 0, jumps: false, scenery: false }).track;
    expect(only(bare, "polyWall")).toEqual(only(full, "polyWall"));
    expect(only(bare, "aiPath")).toEqual(only(full, "aiPath"));
    expect(bare.features.length).toBeLessThan(full.features.length);
  });

  it.each(Object.keys(THEMES))("makes a raceable %s track", (theme) => {
    for (const [seed, width, depth] of [[1, 160, 160], [2, 200, 160], [3, 120, 120]]) {
      const { track } = generateTrack(seed, { width, depth, theme });
      expect(Track.fromJSON(JSON.stringify(track)).features.length).toBe(track.features.length);

      const gates = only(track, "checkpoint").map((gate) => gate.checkpointNumber);
      expect(gates.length).toBeGreaterThanOrEqual(4);
      expect(gates).toEqual(gates.map((_, i) => i + 1));

      // The racing line stays clear of every wall.
      const walls = only(track, "polyWall").map((wall) => expandPolyline(wall.points, true));
      const { points } = only(track, "aiPath")[0];
      points.forEach((a, i) => {
        const b = points[(i + 1) % points.length];
        for (const t of [0, 0.25, 0.5, 0.75]) {
          const x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
          for (const wall of walls) expect(distToPolyline(x, z, wall, true)).toBeGreaterThan(4);
        }
      });
    }
  });

  it("gets taller with verticality, and level at none", () => {
    const climb = (verticality) => {
      const track = Track.fromJSON(JSON.stringify(generateTrack(4, { verticality, jumps: false }).track));
      const heights = only(track, "aiPath")[0].points.map(({ x, z }) => track.getHeightAt(x, z));
      return Math.max(...heights) - Math.min(...heights);
    };
    expect(climb(0)).toBeLessThan(0.5);
    expect(climb(0.5)).toBeGreaterThan(9);
    expect(climb(1)).toBeGreaterThan(climb(0.5) + 6);
  });

  it("crosses over when asked to", () => {
    const { info } = generateTrack(5, { crossover: true });
    expect(info.crossover).toBe(true);
    expect(generateTrack(5, { crossover: false }).info.crossover).toBe(false);
  });
});
