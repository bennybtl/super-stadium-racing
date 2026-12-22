import { readdirSync, readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { Track } from "../src/world/track.js";
import { TERRAIN_TYPES } from "../src/world/terrain.js";
import { tunnelFloorTerrain } from "../src/objects/Tunnel.js";
import { deriveTunnel, tunnelBendRadii, TUNNEL_TIGHT_BEND_RADIUS } from "../src/world/tunnel-geometry.js";

const dir = new URL("../src/tracks/", import.meta.url);
const tunnels = readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((file) => {
  const json = readFileSync(new URL(file, dir), "utf8");
  if (!json.includes('"tunnel"')) return [];
  const track = Track.fromJSON(json);
  return track.features.filter((f) => f.type === "tunnel").map((feature, i) => [`${file} #${i}`, track, feature]);
});

describe("shipped tunnels", () => {
  it.each(tunnels)("%s has no bend too tight to drive", (_name, track, feature) => {
    const tunnel = deriveTunnel(feature, (x, z) => track.getHeightAt(x, z));
    expect(tunnel.portals).not.toBeNull();
    expect(Math.min(...tunnelBendRadii(tunnel))).toBeGreaterThanOrEqual(TUNNEL_TIGHT_BEND_RADIUS);
  });
});

describe("tunnelFloorTerrain", () => {
  const points = [{ x: 1, z: 2 }, { x: 30, z: 2 }];
  const on = (terrain) => ({ getTerrainTypeAt: (x) => (x === 1 ? terrain : TERRAIN_TYPES.GRASS) });

  it("follows the ground at the start unless one is chosen", () => {
    expect(tunnelFloorTerrain({ points }, on(TERRAIN_TYPES.ASPHALT))).toBe(TERRAIN_TYPES.ASPHALT);
    expect(tunnelFloorTerrain({ points, floorTerrain: "rocky" }, on(TERRAIN_TYPES.ASPHALT))).toBe(TERRAIN_TYPES.ROCKY);
  });

  it("is never water", () => {
    expect(tunnelFloorTerrain({ points }, on(TERRAIN_TYPES.WATER))).toBe(TERRAIN_TYPES.PACKED_DIRT);
  });

  it("survives saving and loading a track", () => {
    const track = Track.fromJSON(JSON.stringify({ name: "t", width: 120, depth: 120, features: [{ type: "tunnel", points, floorTerrain: "asphalt" }] }));
    const again = Track.fromJSON(typeof track.toJSON() === "string" ? track.toJSON() : JSON.stringify(track.toJSON()));
    expect(again.features.find((f) => f.type === "tunnel").floorTerrain).toBe("asphalt");
  });
});
