import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { AiPathEditor } from "../src/editor/AiPathEditor.js";

describe("AI path branches", () => {
  it("rejoin the main line at the point they end on, on every shipped track", () => {
    const dir = new URL("../src/tracks/", import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const path = JSON.parse(readFileSync(new URL(file, dir), "utf8")).features?.find((f) => f.type === "aiPath");
      const nearest = (p) => {
        const d = path.points.map((q) => Math.hypot(q.x - p.x, q.z - p.z));
        return d.indexOf(Math.min(...d));
      };
      for (const b of path?.branches ?? []) {
        expect([file, b.id, b.fromMainIndex, b.toMainIndex])
          .toEqual([file, b.id, nearest(b.points[0]), nearest(b.points.at(-1))]);
      }
    }
  });

  it("stay on the same main points when others are added or deleted in the editor", () => {
    const joins = (index, by, count = 10) => {
      const b = { fromMainIndex: 3, toMainIndex: 6 };
      AiPathEditor.prototype._shiftBranchJoins({ points: Array(count + by).fill({}), branches: [b] }, index, by);
      return [b.fromMainIndex, b.toMainIndex];
    };
    expect(joins(2, 1)).toEqual([4, 7]);
    expect(joins(5, 1)).toEqual([3, 7]);
    expect(joins(8, 1)).toEqual([3, 6]);
    expect(joins(1, -1)).toEqual([2, 5]);
    expect(joins(5, -1)).toEqual([3, 5]);
    expect(joins(8, -1)).toEqual([3, 6]);
    // One of its own joins deleted: out to the next point along.
    expect(joins(3, -1)).toEqual([2, 5]);
    expect(joins(6, -1)).toEqual([3, 6]);
    expect(joins(6, -1, 7)).toEqual([3, 5]);
  });
});
