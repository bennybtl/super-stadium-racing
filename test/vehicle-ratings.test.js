import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { vehicleRatings } from "../src/truck/vehicle-ratings.js";

const load = (n) => JSON.parse(readFileSync(new URL(`../src/vehicles/${n}.json`, import.meta.url), "utf8"));
const names = ["baja", "coati", "gila", "solano", "rodeo"];

describe("vehicleRatings", () => {
  it.each(names)("%s has a description, a mass and bars that don't hit the ends", (n) => {
    const def = load(n);
    expect(def.description).toBeTruthy();
    expect(def.mass).toBeGreaterThan(0);
    for (const { value } of vehicleRatings(def)) {
      expect(value).toBeGreaterThan(0.05);
      expect(value).toBeLessThan(1);
    }
  });
});
