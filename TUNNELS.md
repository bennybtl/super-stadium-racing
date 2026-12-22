# Terrain Tunnel Plan

Add a `tunnel` track feature: a drivable passage that goes *through* terrain
(a hill, a mesa), with portals at each end, and the hill above it staying
drivable and decorated as normal.

Status: **Phase 4 done** (Sept 26 2026): tunnels render, are editable, have
open mouths, are drivable, darken inside, and trucks show through the hill.
Phase 5 (game systems audit) is next.

## Why this is a new concept

Everything drivable today is at or above the heightfield: the ground is
`track.getHeightAt`, and bridges and drive boxes stack on top of it. A tunnel
is the first surface that sits *under* the ground, which breaks a few
assumptions:

- **"Ground height at (x, z)" stops being one number.** About 57 callers use
  `getHeightAt` and would get the hilltop instead of the tunnel floor. The ones
  that matter are respawn, checkpoint gates, AI path heights and wear baking.
- **The heightfield can't have a hole.** A portal is a vertical opening in a
  slope, but the ground is a single-valued mesh. The triangles running from the
  approach floor up the hill face would sit across the tunnel mouth.
- **The isometric camera can't see inside.** The hill hides the truck the
  moment it enters.
- **Lighting doesn't know about it.** The terrain doesn't cast shadows (see
  SceneBuilder: the ground receives but never casts) and the hemispheric
  ambient light is never blocked, so without extra work the inside of a tunnel
  is lit like open ground.
- **Terrain side systems.** `SteepSlopeColliderManager` would put blockers on
  the portal face, and the AI blocked grid is 2D only.

## Prerequisite: layered surface sampling (done)

Landed as the surface-layer refactor (plan A, Sept 2026): `TerrainQuery`
answers from `DriveSurfaceManager.layers` (`world/surface-layers.js`), with no
raycasts. `SurfaceLayers.sample(x, z, fromY)` takes the surface at or below
`fromY` (allowing a small penetration), with a limited upward fallback (at most
1 m) for a truck that has sunk into a slope.

A tunnel floor is then just another layer. Inside the tunnel the truck's
`fromY` is far below the hilltop, so the ground is out of reach and the floor
wins, with no special casing. On the hill above, the ground wins. This is the
same rule that already puts a truck on or under a bridge deck.

## Data model

```js
{
  type: 'tunnel',
  points: [{ x, z, radius?, floorY? }, ...], // open centreline; floorY pins the floor there
  width: 10,                  // inner width (m)
  height: 6,                  // clearance, floor to crown (m)
  cover: 2,                   // terrain wanted above the lining (editor warning)
  liningColor: '#6b6660',     // walls + arch + headwalls (no panel control yet)
  floorTerrain: 'asphalt',    // what the floor looks and drives like; absent = the ground at the start
  floorColor: '#7a6548',      // flat colour instead of the terrain's look (no panel control)
}
```

**The author shapes the hill; the tunnel cuts the approaches.** The author
builds the hill with the existing terrain tools and draws the centreline
through it; the stretch drawn outside the hill at each end becomes a cutting.
(The original plan left the cuttings to the author too, but the terrain is a
sum of additive features, which can't carve a level floor into a slope — see
Cuttings below.)

**Auto floor:** the floor ramps linearly between the terrain heights at the
two ends of the centreline (the uncut terrain, where each cutting meets it). A control
point's `floorY` pins the floor there, for dips and climbs inside the tunnel.
(Per point rather than a parallel array, so inserting and deleting points in
the editor can't misalign them.) The
**portals** are the stations where the terrain above the centreline first
rises above the crown (`floor + height`). Where the hill, having risen to
`cover` above the lining, dips below that again, the editor shows a warning
(not a fix); the ramps up from the portals don't count.

**Bends:** new points ask for the widest corner their neighbours leave room for
(`TUNNEL_CORNER_RADIUS`, clamped by `expandPolyline`). The editor flags bends
under `TUNNEL_TIGHT_BEND_RADIUS` (13 m along the centreline): in headless drives
trucks came to near-stops against the walls of 10–12 m bends, but not of 13 m
ones. `test/tunnel-tracks.test.js` holds the shipped tracks to it.

**Floor surface:** the floor registers with a `terrain`, which sets grip, drag,
bumps and dust (`truck.js`), and gets that terrain's texture. By default it's the
ground at the centreline's start, so grip doesn't change at the mouth.

**Cuttings.** `Track.getHeightAt` is the additive features' sum
(`_uncutHeightAt`), then each tunnel's cut (`cutTunnelHeight`), which caps it
instead of adding to it: along the drawn centreline, ground lower than the
headwall top (crown + `TUNNEL_CUT_CLEARANCE`) is capped to a trench, level at
the floor across the bore, sides rising at `TUNNEL_CUT_SIDE_SLOPE`. Ground
already above the headwall top is left alone, which keeps the hill over the
tunnel and leaves a vertical portal face where the hill rises past it; the
headwall is sized to cover exactly that face. Capping never raises ground, and
at the drawn ends the floor meets the terrain, so each cutting blends out.
Being in `getHeightAt`, the mesh, physics, wear and the steep-slope blockers all
see it. The portals the geometry finds (on the cut terrain) land where the cut
makes the face, with no feedback loop: the floor comes from the uncut terrain.
**Portal setback.** That face is a vertical step in the height field, but the
ground mesh has a vertex only every metre or so, which smears it into a steep
ramp up to a cell diagonal wide; left in front of the headwall it covered the
bottom of the mouth, and the steep-slope blockers walled it off. So the faces
are found exactly (bisection between stations), and the lining and headwall
start `TUNNEL_PORTAL_SETBACK` (2 m) out in front of each face; the headwall is
a block reaching back into the hill past the face, and the cut carries on
under it to the face, so the smear sits inside the bore (hidden, discarded,
no blockers). The slab top is lifted 10 cm over the floor and the shader
discards ground more than 5 cm above it, overlapping so no band of ground is
neither covered nor discarded (the mesh rises a little off the floor near the
walls, and the bore texture's floor steps by slope × half a texel); ground
exactly at the floor, the cutting in front of the headwall, is kept. Phase 3's
floor layer should sit at the slab top, a 10 cm lip at the lining's start.

Known gap: the editor's dirty-region terrain rebuild won't redo a whole cutting
when another feature moves the terrain under a tunnel's *end* (the floor
changes); a full rebuild or a tunnel edit fixes it.

**Derived once per build** in `world/tunnel-geometry.js` (`deriveTunnel`),
shared by the mesh, the editor and later physics and the shader:

- stations every ~1 m along the rounded centreline, each with floor Y, ground
  Y and a left normal (done),
- the portal stations and the low-cover flags (done),
- the bore profile, `archContour` (done),
- a `heightAt(x, z)` for the floor layer, null outside the footprint (Phase 3),
- the bore raster, `rasterizeBores` / `sampleBore` (Phase 2, done): floor Y,
  roof Y and an inside flag on a 4-per-metre grid over the tunnels' box.

Rendering, physics and the shader all read this one derivation, so they can't
drift apart. This avoids repeating the three-copies problem the deck height
code has today.

## Phases

### Phase 1: geometry and editor (visual only) — done

Built as `objects/Tunnel.js` (lining, floor slab and headwalls, all closed
outward-wound solids from one `sweepSection` helper), `TunnelManager`,
`TunnelEditor` + `TunnelPanel` (on `PolyPointEditor`), with unit tests in
`test/tunnel-geometry.test.js`. Differences from the plan below: nothing casts
shadows yet (the lining is buried in the hill, and the terrain doesn't occlude,
so it would shadow the far hillside; Phase 4 has to solve that for interior
darkness). The
editor rebuilds tunnels on every terrain rebuild, since the portals follow the
terrain.

- `Tunnel.js`: the lining is a swept profile along the centreline (flat floor,
  vertical walls, arched roof), built as a **closed, single-sided solid** so it
  casts shadows correctly (see the bridge double-shadow note: casters must stay
  closed and not dip below grade outside the hill).
- Portal headwalls: a flat facade at each portal, from the arch up to the
  terrain surface, covering the jagged edge where the terrain is cut. Keep the
  geometry simple for now, like the TrackLight poles; a nicer model can come
  later.
- `TunnelEditor.js`: based on `PolyPointEditor` / `TerrainPathEditor`, with
  width/height/cover controls and per-point floor handles. Draw portals and the
  floor ramp as a gizmo so a bad placement ("this hill is too low for a
  tunnel") is visible straight away.
- `TunnelManager`, built from `SceneBuilder` like `BridgeMeshManager`, with
  per-feature rebuild in the editor.

Done when: tunnels render and are editable, but the terrain still covers the
mouth.

### Phase 2: open the terrain — done

`TunnelManager` rasterizes the bores (between the portals, plus the headwall
depth) and publishes them as `scene.metadata.tunnelBore`, a float texture with
world bounds, the same pattern as the wake field. The ground shader does one
lookup per fragment and discards ground between the floor and the roof; bridge
decks, which share the plugin, don't. `SteepSlopeColliderManager` skips cells
whose blocker would dip below a tunnel roof (tunnels are now built before it).
Plus the cuttings (above): the tunnel caps the terrain along its drawn
approaches, and the editor rebuilds the ground on tunnel edits.

- **Bore discard in the ground shader.** Pass the tunnel segments to the ground
  shader (as a uniform array with a small cap, or a baked texture if tracks
  need many) and `discard` ground fragments inside the bore volume: distance to
  the centreline under half the width, and height between floor and crown.
  Inside the hill the terrain is above the crown, so this only ever removes the
  triangles across each mouth. Portal headwalls hide the uneven edge.
- `SteepSlopeColliderManager`: skip cells inside the tunnel footprint near the
  portals.
- Ground Havok MESH (obstacles only): the portal-face triangles still block
  dynamic obstacles. Ignore this for v1 unless obstacles in tunnels become a
  thing.

Done when: you can fly the free camera through an open tunnel.

### Phase 3: driving — done

- The floor's top (slab top, 10 cm over the floor line) is an invisible mesh
  registered as `kind: 'tunnel'`, level −1.
- **Ground void:** `SurfaceLayers.groundVoidAt` drops ground hits inside a
  bore (the same band the shader discards, read from `scene.metadata.tunnelBore`
  by DriveSurfaceManager), so the mesh's smear of a portal face isn't a ramp
  inside the mouth. Other surfaces are unaffected.
- Walls: a box per ~2 m each side; plus the headwall faces beside each mouth.
- Roof: `TerrainPhysics.clampToTunnelRoof`, called after the position
  integrates, against the bore's roof above the truck's centre
  (`TerrainQuery.tunnelCeilingAt`).
- `check:collision` scenarios: straight through (floor contact, never on the
  hill, no wall contact), steering into a wall, launched into the roof, and the
  headwall beside a mouth. The harness now computes world matrices after
  building, as a rendered frame would, which the broadphase needs.

The plan as written:

- Register the floor as a surface layer (`kind: 'tunnel'`, level −1).
- **Walls:** oriented box colliders along each side, spanning floor to crown,
  tagged `truckCollider` for `StaticBodyCollisionManager`. Because they're
  boxes with real height, a truck on the hill above passes over them.
- **Roof:** clamp the truck's Y to `crown − halfHeight` in `TerrainPhysics`
  while on a tunnel layer, and kill upward velocity. It's cheaper and more
  predictable than roof colliders, and jumping into the roof should feel like
  a thud.
- Headless check: add a `check:collision` scenario (it already builds real
  surface layers and colliders) that drives straight through a tunnel under a
  hill, asserting the floor contact, no snap to the hilltop at
  the portals, and no wall clipping.

Done when: the player can drive through.

### Phase 4: visibility and lighting — done

- **Depth into the tunnel** is stored in the bore raster (channel B = 1 +
  distance to the nearer end of the lining), so any system can ask how deep a
  point is; `tunnelShadeAt(depth)` ramps brightness from 1 at the lining's end
  to `TUNNEL_DARK_FLOOR` (0.25) over `TUNNEL_DARK_RAMP` (6 m).
- **Lining and floor** darken by vertex colour along that ramp (sweepSection's
  `shaded` option); the headwalls have their own, unshaded material. The
  lining still casts no shadows (buried caster → phantom shadow on the far
  hillside), which is why the darkness is painted rather than shadowed.
- **Trucks:** `TerrainPhysics.tunnelDepth` (inside the footprint and under
  the roof, so the hill above doesn't count) feeds `TruckBody.setTunnelDepth`
  every frame, which scales each part material's diffuse/specular by the
  shade.
- **Silhouette:** each truck part gets a child clone sharing its geometry, with
  a flat translucent material drawn with depth test GREATER and no depth
  write, enabled only while the truck is in a tunnel. It shows the truck
  wherever the hill or lining is in front of it; parts hidden behind the
  truck's own body also show through while it's inside (acceptable, as the
  truck is itself hidden then). Ghost trucks are skipped.
- **Wall hint:** each tunnel has a line along the foot of each wall, drawn
  through the hill (depth GREATER, transparent pass via vertex alpha). The
  player's truck passes its bore sample to `tunnelBore.setFocus` each frame
  (the raster records which tunnel owns each texel); that tunnel's hint fades
  in with `tunnelDarkness(depth)`. Edges only; arch ribs every few metres were
  the considered extra.
- Not done: light strips, audio reverb.

The plan as written:

- **Seeing the truck: silhouette.** Draw trucks a second time with an
  inverted depth test (depth-func GREATER) as a flat outline colour, so they
  show through the hill. Cheap, easy to read, standard in isometric games. (A
  cutaway, a dithered screen-space hole in the hill around the truck, was the
  alternative; it can come later if the silhouette isn't enough.)
- **Interior darkness.** The lining roof casts onto the floor under the sun
  shadow. Ambient still leaks, so add a per-truck `tunnelDarkness` (0 at a
  portal, rising to 1 a few metres in) that tints the truck materials, plus a
  darker lining material. Tunnels at night get the player headlight for free.
- Optional: tunnel light strips (emissive lining detail), audio reverb and
  engine echo while inside.

### Phase 5: game systems audit

Go through `getHeightAt` callers and pick layer-aware sampling where it matters:

| System | v1 decision |
|---|---|
| Respawn / AI recovery | **Done:** `TerrainQuery.respawnHeightAt` — the tunnel floor inside a tunnel's footprint (looks down from under the roof), else `surfaceHeightAt` from above; AI stuck-recovery uses it. Waypoints have no Y, so a route crossing *over* a tunnel would respawn inside it at the crossing. Player R-reset goes to checkpoints, which can't be in tunnels |
| Checkpoints | **Not allowed inside a tunnel.** `CheckpointEditor` refuses to place or move a gate inside a tunnel footprint |
| AI path | Waypoints inside a footprint take the floor Y; the 2D blocked grid gets the tunnel walls. Known limit: hill cells directly above the walls count as blocked too |
| Wear / tire ruts bake | Mask the tunnel footprint out of the ground wear bake (like the deck wear split in terrain-utils), or wear prints on the hilltop |
| Tire marks | **Done:** saved points carry the truck's height when laid (storage schema 3, one more varint per point), and replay samples down from it, so marks land on the layer they were made on — also fixes marks under a bridge replaying onto its deck |
| Decals | Resolve the target by layer; ground decals don't project into tunnels in v1 |
| Grass / dirt scatter, decorations | Leave them on the hilltop (correct). The cuttings are ordinary author-shaped terrain |
| Minimap | Draw the tunnel as a dashed corridor |
| Water | Not supported inside tunnels in v1 |

## Decisions (Ben, Sept 26 2026)

1. **Visibility:** silhouette first.
2. **Prerequisite:** the full surface-layer refactor (done).
3. **Approach cuttings:** first "the author shapes the terrain", revised the
   same day once it was clear the additive terrain can't carve a level floor:
   the tunnel cuts its approaches along the stretch the author draws outside
   the hill.
4. **Checkpoints:** none inside tunnels.

## Risks

- Portal transitions are the most fragile part: the cutting, the bore
  discard, the headwall and the layer switch all meet there. Build the Phase 3
  headless scenario early and keep it in CI.
- The bore discard costs a per-fragment test on the whole ground. Early-out on
  a bounding box, and cap the segment count.
- Curved tunnels need a proper swept frame (no twist) for the lining and
  headwalls. Keep v1 to gentle curves.
- Hill edits in the editor change the portal stations. Recompute the derived
  tunnel geometry on terrain rebuild, not only on tunnel edits (see the
  editor-rebuild localStorage gotcha: refresh in place).
