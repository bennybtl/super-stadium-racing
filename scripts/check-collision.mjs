// Drive-box collision check: `npm run check:collision`
//
// Drives the REAL Truck.update() into real DriveBox decks and colliders — the
// deck heights answered by DriveSurfaceManager/TerrainQuery surface layers, the
// faces by StaticBodyCollisionManager — in the game's order (truck step, then
// collision), at SIM_DT. Each scenario asserts an outcome: the truck climbs,
// crests, gets blocked, and whether the collider had to push it at all.
//
// Covers the ramp cases that regressed while the truck's collision box learned
// to tilt with the chassis: a ramp running into a flat box (a false hit on the
// box face), and steep ramps (the collider fighting the lagging pitch until the
// truck stalled and slid back).
//
// Babylon runs on a NullEngine; PhysicsAggregate is stubbed (collision here is
// StaticBodyCollisionManager's own, not Havok's).

import * as esbuild from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

// ── Bundle ───────────────────────────────────────────────────────────────────
const cacheDir = join(root, 'node_modules', '.cache', 'check-collision');
mkdirSync(cacheDir, { recursive: true });
const src = (p) => JSON.stringify(join(root, 'src', p));
const shimPath = join(cacheDir, 'babylon-shim.mjs');
writeFileSync(shimPath, `export * from '@babylonjs/core/index.js';
export class PhysicsAggregate { constructor() {} dispose() {} }
`);
const entry = join(cacheDir, 'entry.mjs');
writeFileSync(entry, `
export { Truck } from ${src('truck/truck.js')};
export { TerrainPhysics } from ${src('truck/TerrainPhysics.js')};
export { DriftPhysics } from ${src('truck/DriftPhysics.js')};
export { Controls } from ${src('truck/Controls.js')};
export { Track } from ${src('world/track.js')};
export { SIM_DT } from ${src('modes/fixed-step.js')};
export { TRUCK_WIDTH, TRUCK_HEIGHT, TRUCK_DEPTH, TRUCK_COLLISION_STEP_LIFT } from ${src('constants.js')};
export { DriveSurfaceManager } from ${src('managers/DriveSurfaceManager.js')};
export { TerrainQuery } from ${src('managers/TerrainQuery.js')};
export { StaticBodyCollisionManager } from ${src('managers/StaticBodyCollisionManager.js')};
export { BridgeMeshManager } from ${src('managers/BridgeMeshManager.js')};
export { TunnelManager } from ${src('managers/TunnelManager.js')};
export { SteepSlopeColliderManager } from ${src('managers/SteepSlopeColliderManager.js')};
export { deriveTunnel } from ${src('world/tunnel-geometry.js')};
export { NullEngine, Scene, MeshBuilder, Vector3, Logger } from '@babylonjs/core';
`);
const bundlePath = join(cacheDir, 'bundle.mjs');
await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'node',
  loader: Object.fromEntries(
    ['.png', '.jpg', '.jpeg', '.obj', '.mtl', '.glb', '.mp3', '.wav', '.ogg', '.svg'].map((e) => [e, 'empty']),
  ),
  define: { 'import.meta.glob': '__viteGlobStub' },
  banner: { js: 'globalThis.__viteGlobStub = () => ({});' },
  plugins: [{
    name: 'stub-physics-aggregate',
    setup(build) {
      build.onResolve({ filter: /^@babylonjs\/core$/ }, (a) => (a.importer === shimPath ? undefined : { path: shimPath }));
    },
  }],
  outfile: bundlePath,
  logLevel: 'error',
});
const M = await import(pathToFileURL(bundlePath).href);
const { Truck, TerrainPhysics, DriftPhysics, Controls, Track, SIM_DT, Vector3 } = M;

// ── Determinism shims (as check-physics) ─────────────────────────────────────
let simTimeMs = 0;
Date.now = () => simTimeMs;
let rngState = 0;
Math.random = () => {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
M.Logger.LogLevels = M.Logger.WarningLogLevel | M.Logger.ErrorLogLevel; // no engine banner

// ── World ────────────────────────────────────────────────────────────────────
// A flat track with the features built the way SceneBuilder builds them: the
// ground registered as a lattice layer, decks/colliders via BridgeMeshManager.
function makeWorld(features) {
  const track = Track.fromJSON(JSON.stringify({
    name: 'collision-check', width: 120, depth: 120, defaultTerrainType: 'packed_dirt', features,
  }));
  const scene = new M.Scene(new M.NullEngine());
  const dsm = new M.DriveSurfaceManager(scene);
  scene.metadata = { driveSurfaceManager: dsm };
  const lattice = track.getGroundLattice();
  const ground = M.MeshBuilder.CreateGround('ground', {
    width: lattice.width, height: lattice.depth, subdivisions: lattice.subdivisions, updatable: true,
  }, scene);
  // Raised to the track's heights, as SceneBuilder does.
  const positions = ground.getVerticesData('position');
  for (let i = 0; i < positions.length; i += 3) positions[i + 1] = track.getHeightAt(positions[i], positions[i + 2]);
  ground.setVerticesData('position', positions);
  ground.createNormals(true);
  dsm.register(ground, { kind: 'ground', lattice });
  const bridges = new M.BridgeMeshManager(scene, track, null, dsm, null);
  for (const f of track.features) if (f.type === 'driveBox' || f.type === 'bridgeMesh') bridges.create(f);
  new M.TunnelManager(scene, track, dsm).rebuild();
  const steep = new M.SteepSlopeColliderManager(scene, track, { enabled: true, maxSlopeDeg: 60 });
  steep.rebuild();
  // A rendered frame would compute these; the collision broadphase reads the
  // colliders' world bounds.
  for (const mesh of scene.meshes) mesh.computeWorldMatrix(true);
  return { track, dsm, steep, terrainQuery: new M.TerrainQuery(scene), collision: new M.StaticBodyCollisionManager(scene) };
}

/**
 * A player Truck with only its simulation parts, as check-physics' makeTruck,
 * plus the chassis box the constructor sets up for static collision.
 */
function makeTruck(world, { x, z, heading }) {
  const { track, terrainQuery, dsm } = world;
  const t = Object.create(Truck.prototype);
  Object.assign(t, {
    scene: { metadata: {} }, driver: null, vehicleDef: null, vehicleName: 'Truck', upgrades: {},
    width: M.TRUCK_WIDTH, height: M.TRUCK_HEIGHT, depth: M.TRUCK_DEPTH,
  });
  t.halfHeight = t.height / 2;
  t.radius = Math.hypot(t.width / 2, t.depth / 2);
  t.chassisBox = {
    halfHeight: t.halfHeight - M.TRUCK_COLLISION_STEP_LIFT / 2,
    offsetY: M.TRUCK_COLLISION_STEP_LIFT / 2,
  };
  t.mesh = {
    // Placed as a respawn would be: on a tunnel floor inside one.
    position: new Vector3(x, terrainQuery.respawnHeightAt(x, z, track) + t.halfHeight, z),
    rotation: new Vector3(0, heading, 0),
    metadata: {},
    uniqueId: 1,
  };
  t.physics = null;
  t.state = t.createState();
  t.state.heading = heading;
  t.particles = { update() {} };
  t.audioController = null;
  t.terrainPhysics = new TerrainPhysics(t.state, t.halfHeight, terrainQuery, {
    normalSampleInterval: 0,
  });
  t._driveSurfaceManager = dsm;
  t._aiBridgeSticky = 0;
  t.driftPhysics = new DriftPhysics(t.state);
  t.controls = new Controls(t.state);
  t._forward = new Vector3();
  t._simFrame = {};
  t._surfaceSampleTrack = null;
  t._surfaceSampleFallback = 0;
  t._surfaceSampler = (sx, sz, fromY, fallback = t._surfaceSampleFallback) =>
    t.terrainPhysics.sampleSurfaceYFastAt(sx, sz, fromY, t._surfaceSampleTrack, fallback);
  for (const k of ['_particleUpdateInterval', '_particleUpdateAccumulator', '_bodyUpdateInterval',
    '_bodyUpdateIntervalMid', '_bodyUpdateIntervalFar', '_bodyUpdateAccumulator']) t[k] = 0;
  t.body = { update() {} };
  t.tireMarks = { update() {} };
  t.wakeRibbon = { update() {} };
  t.headlights = [];
  world.collision.notifyTeleport(t);
  return t;
}

/**
 * Full throttle for `seconds` from `start` (default: x = -20 heading +X);
 * `setup(truck, world)` can adjust the truck first. Returns what happened, plus the
 * truck's track of y against x (`path`) for the tunnel checks.
 */
function driveAt(features, seconds, { start = { x: -20, z: 0, heading: Math.PI / 2 }, setup = null, gas: throttle = true } = {}) {
  simTimeMs = 0;
  rngState = 12345;
  const world = makeWorld(features);
  const truck = makeTruck(world, start);
  setup?.(truck, world);
  const terrain = { getTerrainAt: (p) => world.track.getTerrainTypeAt(p.x, p.z) ?? world.track.defaultTerrainType };
  const gas = { forward: throttle, back: false, left: false, right: false };
  const out = { pushes: 0, maxPush: 0, maxY: -Infinity, minVx: Infinity /* never rolled back */, maxAbsZ: 0, maxLean: 0, path: [] };
  const afterSim = new Vector3();
  for (let i = 0; i < Math.round(seconds / SIM_DT); i++) {
    truck.update(gas, SIM_DT, terrain, world.track, false, null, null);
    afterSim.copyFrom(truck.mesh.position);
    world.collision.update([truck], SIM_DT);
    simTimeMs += SIM_DT * 1000;
    const push = Vector3.Distance(afterSim, truck.mesh.position);
    if (push > 1e-4) { out.pushes++; out.maxPush = Math.max(out.maxPush, push); }
    out.maxY = Math.max(out.maxY, truck.mesh.position.y);
    out.minVx = Math.min(out.minVx, truck.state.velocity.x);
    out.maxAbsZ = Math.max(out.maxAbsZ, Math.abs(truck.mesh.position.z));
    out.maxLean = Math.max(out.maxLean, Math.abs(truck.state.flightPitch), Math.abs(truck.state.terrainRoll));
    out.path.push({ x: truck.mesh.position.x, z: truck.mesh.position.z, y: truck.mesh.position.y, top: truck.mesh.position.y + truck.halfHeight, terrain: truck._simFrame.terrain?.name });
  }
  out.x = truck.mesh.position.x;
  out.z = truck.mesh.position.z;
  return out;
}

// ── Scenarios ────────────────────────────────────────────────────────────────
const wedge = (rise, extra = {}) => ({
  type: 'driveBox', centerX: 0, centerZ: 0, width: 8, depth: 6, rotation: 0, heightAtMin: 0, heightAtMax: rise, ...extra,
});
const box = (height, extra = {}) => ({
  type: 'driveBox', centerX: 0, centerZ: 0, width: 8, depth: 8, rotation: 0, height, ...extra,
});

const SCENARIOS = [
  {
    name: 'ramp into flat box: drives onto the box, no push',
    features: [wedge(2, { width: 10 }), box(2, { centerX: 8, width: 6, depth: 6 })],
    seconds: 4,
    expect: (r) => r.pushes === 0 && r.x > 20 && r.maxY > 2,
  },
  ...[3, 5, 7].map((rise) => ({
    name: `steep ramp ${Math.round(Math.atan(rise / 8) * 180 / Math.PI)}°: climbs and crests, no push`,
    features: [wedge(rise)],
    seconds: 4,
    expect: (r) => r.pushes === 0 && r.maxY > rise && r.x > 10 && r.minVx > -0.1,
  })),
  ...[2, 3, 4].flatMap((rise) => [true, false].map((solidBase) => ({
    name: `concave ${rise} m ${solidBase ? 'solid' : 'slab'} ramp: climbs and crests, no push`,
    features: [wedge(rise, { width: 10, curve: 1, solidBase })],
    seconds: 4,
    expect: (r) => r.pushes === 0 && r.maxY > rise && r.x > 10 && r.minVx > -0.1,
  }))),
  {
    name: 'concave ramp, high edge on -X, turned round: climbs, no push',
    features: [wedge(0, { width: 10, heightAtMin: 3, curve: 1, rotation: 180 })],
    seconds: 4,
    expect: (r) => r.pushes === 0 && r.maxY > 3 && r.x > 10,
  },
  {
    name: "3 m concave wedge's back face: blocked",
    features: [wedge(3, { width: 8, depth: 8, rotation: 180, curve: 1 })],
    seconds: 3.2,
    expect: (r) => r.pushes > 0 && r.x < -5,
  },
  {
    name: 'ramp taken diagonally: no push',
    features: [wedge(2, { width: 10, depth: 10, rotation: 35 })],
    seconds: 3.2,
    expect: (r) => r.pushes === 0 && r.x > 20,
  },
  {
    name: '3 m box side: blocked',
    features: [box(3)],
    seconds: 3.2,
    expect: (r) => r.pushes > 0 && r.x < -5,
  },
  {
    name: "3 m wedge's back face: blocked",
    features: [wedge(3, { width: 8, depth: 8, rotation: 180 })],
    seconds: 3.2,
    expect: (r) => r.pushes > 0 && r.x < -5,
  },
  {
    // Taller than the chassis box's lifted bottom, so its face catches the truck.
    name: '0.6 m box side: blocked',
    features: [box(0.6)],
    seconds: 3.2,
    expect: (r) => r.pushes > 0 && r.x < -5,
  },
];

// A 12 m square hill across x = 0 (40 m along the tunnel), and a tunnel
// through it along the x axis, drawn out to flat ground at both ends: floor
// at 0, crown at 6.
const hill = { type: 'squareHill', centerX: 0, centerZ: 0, width: 40, depth: 60, height: 12, angle: 0 };
const tunnel = { type: 'tunnel', points: [{ x: -52, z: 0 }, { x: 52, z: 0 }], width: 10, height: 6, cover: 2 };
const HALF_HEIGHT = M.TRUCK_HEIGHT / 2;
const inside = (p) => Math.abs(p.x) < 18; // well inside the hill (faces at |x| ≈ 18.9)

SCENARIOS.push(
  {
    name: 'tunnel: drives through on the floor, never onto the hill',
    features: [hill, tunnel],
    seconds: 6,
    start: { x: -48, z: 0, heading: Math.PI / 2 },
    expect: (r) => r.x > 30 && r.path.filter(inside).every((p) => p.y < HALF_HEIGHT + 0.6) && r.pushes === 0,
  },
  {
    name: 'tunnel: a wall stops a truck steering into it',
    features: [hill, tunnel],
    seconds: 3,
    start: { x: -12, z: 0, heading: Math.PI / 2 - 0.6 },
    expect: (r) => r.pushes > 0 && r.maxAbsZ < 5,
  },
  {
    name: 'tunnel: the roof stops a truck launched up inside',
    features: [hill, tunnel],
    seconds: 1.5,
    start: { x: 0, z: 0, heading: Math.PI / 2 },
    setup: (t) => { t.state.velocity.y = 20; },
    expect: (r) => r.path.every((p) => p.top <= 6 + 1e-6) && r.path.some((p) => p.top > 5.9),
  },
  {
    name: 'tunnel: the headwall beside the mouth blocks',
    features: [hill, tunnel],
    seconds: 3,
    start: { x: -36, z: -8.5, heading: Math.PI / 2 },
    expect: (r) => r.pushes > 0 && r.x < -20,
  },
);

// A steep square hill (10 m, drops to the ground within ~3 m) turned 45°, so
// its faces run diagonally across the grid the old blocker boxes sat on. The
// face toward −x+z... here: the face between (1, −25) and (23.5, −3) runs
// along x − z ≈ 26.5, outward normal (1, −1)/√2.
const diamond = { type: 'squareHill', centerX: 0, centerZ: 0, width: 30, depth: 30, height: 10, angle: 45 };
const offFace = (p) => (p.x - p.z - 26.5) / Math.SQRT2; // + outside the face

SCENARIOS.push(
  {
    name: 'steep hill: a truck driving at the face is stopped at its foot',
    features: [diamond],
    seconds: 3,
    start: { x: 22.9, z: -24.4, heading: -Math.PI / 4 },
    expect: (r) => r.pushes > 0 && r.maxY < 2,
  },
  {
    name: 'steep hill: driving alongside a diagonal face 0.5 m clear never catches',
    features: [diamond],
    seconds: 3,
    // Centre half a truck width + the wall + 0.5 m off the face line.
    start: { x: -2, z: -2 - (26.5 + (M.TRUCK_WIDTH / 2 + 0.15 + 0.5) * Math.SQRT2), heading: Math.PI / 4 },
    expect: (r) => r.pushes === 0 && r.x > 20,
  },
  {
    name: 'steep hill: a truck can drive off the top',
    features: [diamond],
    seconds: 3,
    start: { x: 0, z: 0, heading: (3 * Math.PI) / 4 },
    expect: (r) => r.pushes === 0 && offFace(r) > 2 && r.path[r.path.length - 1].y < 1.5,
  },
);

// Largest single-step drop along a path (m): falling at 20 m/s is 0.33.
const maxDrop = (r) => r.path.reduce((m, p, i) => (i ? Math.max(m, r.path[i - 1].y - p.y) : 0), 0);

SCENARIOS.push(
  ...[8, 16, 25].map((v) => ({
    name: `tunnel: off the hill over the mouth at ${v} m/s falls outside, not through the roof`,
    features: [hill, tunnel],
    seconds: 3,
    setup: (t) => { t.mesh.position.set(14, 12 + t.halfHeight, 0); t.state.velocity.x = v; },
    expect: (r) => maxDrop(r) < 0.5 && r.x > 24,
  })),
  ...[['packed_dirt', undefined], ['asphalt', 'asphalt']].map(([expected, floorTerrain]) => ({
    name: `tunnel: floor drives like ${floorTerrain ?? 'the ground at its start'}`,
    features: [hill, { ...tunnel, floorTerrain }],
    seconds: 3.5,
    start: { x: -40, z: 0, heading: Math.PI / 2 },
    expect: (r) => {
      const seen = r.path.filter(inside);
      return seen.length > 10 && seen.every((p) => p.terrain === expected);
    },
  })),
  ...[2, 5, 8].map((v) => ({
    name: `steep hill: coming off the top at an angle at ${v} m/s isn't thrown sideways`,
    features: [diamond],
    seconds: 3,
    start: { x: 11, z: -7, heading: (3 * Math.PI) / 4 + 1.2 },
    setup: (t) => { t.state.velocity.x = v * Math.sin(t.state.heading); t.state.velocity.z = v * Math.cos(t.state.heading); },
    expect: (r) => r.maxPush < 0.3 && offFace(r) > 2,
  })),
);

// A 2 m wall along the x axis with a PolyWall's collider, and a truck coming
// down on it: `z` off its middle, crossing it at `v`.
const WALL_TOP = 2;
const dropOnWall = ({ z, v = 0, heading = 0 }) => (truck, world) => {
  const mesh = M.MeshBuilder.CreateBox('wall', { width: 60, height: WALL_TOP + 2, depth: 0.5 }, world.collision.scene);
  mesh.position.y = (WALL_TOP - 2) / 2;
  mesh.computeWorldMatrix(true);
  mesh.metadata = { polylineCollider: {
    xs: [-30, 30], zs: [0, 0], topY: [WALL_TOP, WALL_TOP], botY: [-2, -2], halfThick: 0.25, closed: false,
  } };
  truck.mesh.position.set(0, WALL_TOP + 0.3 + truck.halfHeight, z);
  truck.state.heading = truck.mesh.rotation.y = heading;
  truck.state.velocity.set(0, -4, v);
  world.collision.notifyTeleport(truck);
};
const onGround = (r) => r.path[r.path.length - 1].y < HALF_HEIGHT + 0.2;

// A closed wall coming to a sharp point at the origin, and a truck driving past the
// point, `z` clear of it.
const drivePastTip = (z) => (truck, world) => {
  const mesh = M.MeshBuilder.CreateBox('wall', { width: 80, height: 4, depth: 80 }, world.collision.scene);
  mesh.computeWorldMatrix(true);
  mesh.metadata = { polylineCollider: {
    xs: [0, 4, -4], zs: [0, -30, -30], topY: [2, 2, 2], botY: [-2, -2, -2], halfThick: 0.25, closed: true,
  } };
  truck.mesh.position.set(-12, truck.halfHeight, z);
  truck.state.heading = truck.mesh.rotation.y = Math.PI / 2;
  truck.state.velocity.set(12, 0, 0);
  world.collision.notifyTeleport(truck);
};

SCENARIOS.push(...[4, 8].map((z) => ({
  name: `sharp wall tip: a truck passing ${z} m clear of it isn't pushed`,
  features: [],
  seconds: 2,
  setup: drivePastTip(z),
  expect: (r) => r.maxPush < 0.01 && r.x > 5,
})));

SCENARIOS.push(
  ...[['across', 0], ['along', Math.PI / 2]].flatMap(([way, heading]) => [0, 0.1, -0.6].map((z) => ({
    name: `wall top: a truck resting ${way} it, ${z} m off the middle, leans over and falls off`,
    features: [],
    seconds: 2,
    gas: false,
    setup: dropOnWall({ z, heading }),
    expect: (r) => onGround(r) && r.maxLean > 0.5 && r.maxPush < 0.4 && (z === 0 || Math.sign(r.z) === Math.sign(z)),
  }))),
  ...[6, 12, 20].map((v) => ({
    name: `wall top: a truck crossing at ${v} m/s carries on over`,
    features: [],
    seconds: 2,
    gas: false,
    setup: dropOnWall({ z: -1, v }),
    expect: (r) => onGround(r) && r.z > 5 && r.maxPush < 0.4,
  })),
);

let failures = 0;
for (const s of SCENARIOS) {
  const r = driveAt(s.features, s.seconds, { start: s.start, setup: s.setup, gas: s.gas });
  const detail = `end x=${r.x.toFixed(2)}, max y=${r.maxY.toFixed(2)}, pushes=${r.pushes}` +
    (r.pushes ? ` (max ${r.maxPush.toFixed(2)} m)` : '');
  if (s.expect(r)) {
    console.log(`ok    ${s.name}`);
  } else {
    failures++;
    console.log(`FAIL  ${s.name}\n        ${detail}`);
  }
}

// Respawn height (AI recovery): the tunnel floor inside a tunnel's footprint,
// the hill beside it, and the hilltop when not over the tunnel.
{
  const world = makeWorld([hill, tunnel]);
  const at = (x, z) => world.terrainQuery.respawnHeightAt(x, z, world.track);
  const checks = [
    ['respawn inside a tunnel lands on its floor', Math.abs(at(0, 0) - 0.1) < 0.05, at(0, 0)],
    ['respawn on the hill beside a tunnel stays on the hill', Math.abs(at(0, 20) - 12) < 0.05, at(0, 20)],
    ['respawn in a cutting lands on its floor', Math.abs(at(-30, 0)) < 0.15, at(-30, 0)],
  ];
  for (const [name, ok, y] of checks) {
    if (ok) console.log(`ok    ${name}`);
    else { failures++; console.log(`FAIL  ${name}\n        y=${y.toFixed(2)}`); }
  }
}

// A tight bend's wall boxes meet end to end on both sides, the longer outside
// one included.
{
  const points = [{ x: -52, z: 0 }, { x: 0, z: 0, radius: 10 }, { x: 0, z: 52 }];
  const { dsm } = makeWorld([{ ...hill, depth: 40 }, { ...tunnel, width: 13, points }]);
  const walls = dsm.scene.meshes.filter((m) => m.name.startsWith('tunnel_wall_collider_'));
  for (const side of ['1', '-1']) {
    const boxes = walls.filter((m) => m.name.endsWith(`_${side}`));
    const end = (m, s) => Vector3.TransformCoordinates(new Vector3(s * m.getBoundingInfo().boundingBox.extendSize.x, 0, 0), m.getWorldMatrix());
    let gap = -Infinity;
    for (let i = 1; i < boxes.length; i++) {
      const from = end(boxes[i - 1], 1);
      gap = Math.max(gap, Vector3.Dot(end(boxes[i], -1).subtract(from), from.subtract(end(boxes[i - 1], -1)).normalize()));
    }
    const name = `tunnel: no gaps in a bend's wall (side ${side})`;
    if (boxes.length > 10 && gap <= 0.01) console.log(`ok    ${name}`);
    else { failures++; console.log(`FAIL  ${name}\n        ${boxes.length} boxes, widest gap ${gap.toFixed(2)} m`); }
  }
}

if (failures) {
  console.log(`\n${failures} collision check(s) failed`);
  process.exit(1);
}
console.log('\nall collision checks pass');
