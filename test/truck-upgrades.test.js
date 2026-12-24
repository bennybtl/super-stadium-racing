import { describe, it, expect } from "vitest";
import { Truck } from "../src/truck/truck.js";

const stateWith = (upgrades) =>
  Object.assign(Object.create(Truck.prototype), { driver: null, vehicleDef: null, upgrades }).createState();

describe("tire upgrades", () => {
  it("add grip without making the truck break loose sooner", () => {
    const stock = stateWith({});
    const maxed = stateWith({ tires: 6 });
    expect(maxed.grip).toBeGreaterThan(stock.grip);
    expect(maxed.driftThreshold).toBeGreaterThanOrEqual(stock.driftThreshold);
  });
});
