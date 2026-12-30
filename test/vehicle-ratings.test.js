import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { vehicleRatings } from "../src/truck/vehicle-ratings.js";

const load = (n) => JSON.parse(readFileSync(new URL(`../src/vehicles/${n}.json`, import.meta.url), "utf8"));
const names = ["baja", "coati", "gila", "solano", "rodeo", "trophy"];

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

  it.each(names)("%s's upgrades each move a bar, and still fit fully upgraded", (n) => {
    const def = load(n);
    const stock = vehicleRatings(def);
    for (const [id, label] of [['topSpeed', 'Speed'], ['acceleration', 'Acceleration'], ['tires', 'Stability'], ['suspension', 'Agility']]) {
      const i = stock.findIndex((s) => s.label === label);
      expect(vehicleRatings(def, { [id]: 1 })[i].value).toBeGreaterThan(stock[i].value);
    }
    for (const { value } of vehicleRatings(def, { topSpeed: 6, acceleration: 6, tires: 6, suspension: 6 })) {
      expect(value).toBeLessThan(1);
    }
  });
});
