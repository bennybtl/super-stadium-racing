# Paint Brush Plan

A circular brush in the track editor: pick a type, pick a size, drag to paint, toggle
the eraser to remove. It paints terrain, water, roughness, area zones, plants and rocks.

Status: **phases 1 to 6 are built**, and phases 4 and 5 were then **partly undone** (Dec 27
2026). Ben wants terrain shapes and paths back, because a path is quick to lay down and
adjust as a track surface. See "Shapes, paths and paint" below for how it works now.

## Shapes, paths and paint

- Terrain shapes and terrain paths are features again, with their old editor tools.
  Their panels have a **Convert to Paint** button (`paintTerrainShapes`), one undo step.
- Converting changes nothing you can see. A shape is painted only where it shows, so
  ground hidden under a hill or another shape is not painted.
- Paint lies on top of shapes: painted terrain hides them, and painted roughness
  replaces their bumps.
- A shape of water is a puddle on whatever is below it, like painted water
  (`Track.hasPuddleAt`).
- The shipped tracks have their shapes and paths back, with later edits kept. Their
  out of bounds, slow and boost zones stay painted, and older tracks' zones still
  convert on load (`convertZonesToPaint`).
- A path's roughness only shapes the ground. Painted, trucks feel it too, as they do a
  shape's. On the shipped tracks that shows mostly on `onroad_7`.

The rest of this file is the plan as it was carried out.

## What changes

| Today | After |
|---|---|
| Terrain Shape (rect, ellipse, polygon) | painted |
| Terrain Path (line + width) | painted |
| Action zones: out of bounds, slow, speed boost | painted |
| Action zones: pickup spawn, fireworks | **stay placed objects** |
| Terrain type on hills | stays, shows wherever there is no paint |

Pickup and firework zones stay because each one is a thing, not an area: every
pickup zone rolls its own spawn, and a firework zone has two cans, a heading and
a cooldown. A painted blob has no identity to hang those on.

## Why a grid fits

The game already turns terrain features into a grid. `buildSimTerrain` samples
`track.getTerrainTypeAt` once per cell into `TerrainManager`, and both truck
physics and the ground shader read that. The shapes are only an authoring format,
so painting cells directly removes a step.

I tested this by baking all 24 shipped tracks to a 1 m grid and comparing the
terrain type of every runtime cell:

- 12 tracks are identical. Overall 0.4% of cells differ, 1.9% on the worst track
  (`cranville_rush`), 2.0% in reverse. The differences are along edges.
- The compressed terrain layer is 0.1 to 3.9 KB per track. The features it
  replaces are 1.1 to 10.8 KB on all but one track, where the two are about even.
- Baking takes 33 to 125 ms per track.

This covered terrain type only, not roughness or zones.

## Data model

`track.paint`, a new `src/world/paint-grid.js` with no Babylon dependency:

```js
paint: {
  terrain:     { palette: ['asphalt', 'mud'], cells: '<zlib + base64>' },
  water:       { palette: [true], cells: '...' },
  roughness:   { palette: [0.3, 0], cells: '...' },
  outOfBounds: { palette: [{}], cells: '...' },
  slowZone:    { palette: [{ slowStrength: 3 }], cells: '...' },
  speedBoost:  { palette: [{ boostStrength: 1.25, boostDuration: 1 }], cells: '...' },
}
```

- In memory each layer is a `Uint8Array`: 0 is unpainted, anything else is a
  palette index + 1. Empty layers are not saved.
- Zone types get separate layers so they can overlap each other and any terrain.
- The palette holds settings, so one track can have a mild and a harsh slow zone.
- Every grid is the same 360 x 360 cells of 1 m, centred on the origin. That covers
  the largest track (320 m) plus its border, so resizing a track never touches the
  paint. Unpainted cells compress to almost nothing.
- A layer's `toJSON()` returns the encoded form, cached until the layer changes.
  Track saves and undo snapshots both go through `JSON.stringify`, so both work.
- `fflate` is already a dependency and runs in the browser and on the server.

### Who wins where

Terrain paint is **on top of** hill terrain types, so you can paint across a hill.
Unpainted cells fall through to hills, then to the track default, as now.
The catch: giving a hill a terrain type does nothing where its ground is already
painted. The hill panels should say so.

**Water is its own layer**, not a terrain type to paint. It is a puddle lying on
whatever terrain is there, and `puddles.js` draws and drives it exactly like the ones
rain scatters. Rain adds more; in winter it freezes. Pools are separate: they come from
a hollow whose own type is water (`isWaterFeature`), so painting water in a hollow
gives a puddle, not a pool.

## Brush

- **Panel**: what to paint (terrain, roughness or a zone type), radius 1–20 m, eraser
  toggle, softness (terrain only), and the layer's own sliders.
- **Drag**: stamp a capsule between pointer samples, so fast drags leave no gaps.
- **Cursor**: a ring draped on the ground at the brush radius, red when erasing.
- **Eraser** removes only the selected type. Erasing mud leaves the asphalt beside
  it alone. For zones it removes that zone type at any strength.
- **Softness** is a share of the radius, thinning inward from the ring. It reuses `usePrimaryTerrainWithBlend`, today's Edge Blend dither. Its
  noise is fixed per metre, so going over the same spot does not build up.
- **Roughness** stays separate from type: a dirt patch can be bumpier than the
  rest. It gets no softness, since dithered bumps would be spikes.
- **Changing a zone's strength** affects new strokes only. Repaint to update an area.

### Input

Left-drag on empty ground currently pans, so while the paint panel is open:

| Input | Does |
|---|---|
| Left drag | paint or erase |
| Right drag | pan |
| Middle drag, wheel, WASD | orbit, zoom, move (unchanged) |
| `[` `]` | brush size |
| `X` | toggle eraser |
| `B` / `Esc` | open / close paint |

`handlePointerEvent` needs one early branch for this, ahead of gizmo selection.
The pick must accept only the ground mesh, or strokes land on gizmos and bridges.

## Live feedback

A full terrain grid sync costs up to 250 ms, too slow per pointer move.

- **During a stroke**: update only the touched `TerrainManager` cells and upload
  the id texture (about 130 KB at most sizes).
- **On release**: the existing debounced bake for steep-slope remaps, shoreline,
  normals and tire ruts. Steep grass or water may change type slightly here.
- **Roughness** also moves the ground. That is too slow per pointer
  move, so `rebuild.terrainRegion` runs on release.
- **Zones** are invisible in the game, so the editor draws a tinted overlay: a
  second mesh sharing the ground's geometry, with the layer as its texture.
  Shared geometry means it follows height edits with no extra work.

## Phases

Each phase ends with something to check in the editor.

### 1. Grid and terrain brush (built)

- `paint-grid.js`: layers, capsule stamp, encode/decode.
- `Track`: `paint` in `toJSON`/`fromJSON`; `_paintedTerrainTypeAt` checks it first.
- `EditorController`: `paint` in `_serializeSnapshot` and `_applySnapshot`. One
  stroke is one undo step.
- `PaintEditor.js`, `PaintPanel.vue`, an Add menu entry, live updates.
- `GrassBlades.trackHasGrass` scans features for grass, so it must check the
  palette too, or tracks with only painted grass lose their blades.

Old features still work beside the paint. **Check: does painting feel right?**
Everything after this depends on that.

### 2. Zones (built)

- `getActionZones(track, type)` puts the painted layer ahead of the placed zones, and
  `zoneAt(zones, x, z)` returns the settings of the first one covering a point. The
  callers (`RaceSimulation`, `Prediction`, `DriveMode`, `MenuMode`) didn't change.
- A palette entry has the same setting names as a zone feature, so
  `slowZoneSpeedLimit` and `Controls` needed no change either.
- `PaintOverlay.js`: the ground tint. Hidden with the gizmos, so it stays out of
  track screenshots.

### 3. Roughness (built)

- The roughness layer has its own entry in the brush's list. It sets the bumpiness of
  the terrain type there and, blended between cells, the bumps in `getHeightAt`.
- Painting 0 smooths. Hills keep their shape.
- `rebuild.terrainRegion(region)` moves the ground when the stroke ends.
- The ground tint shows it in blue, stronger where it is rougher, along with the zones.

### 4. Convert existing tracks (built, then undone for shapes and paths)

- `src/world/paint-migration.js`. `fromJSON` ran it on everything, which covers saved tracks and imported packs.
- A cell is painted only where a terrain shape or path *wins* today. Hills drawn
  over a path keep showing, so the look is preserved.
- All 40 files in `src/tracks` and `track-packs` were converted once with a script, since
  removed, so shipped tracks pay no load cost.
- Measured on all 40 tracks: at most 2.2% of cells change type and 2.5% of ground
  vertices move over 2 cm, by 2-12 cm on average (0.6 m at most), along the edges of
  rough shapes. Under 0.6% of zone points change. Pool levels don't move.
- `onroad_7`'s asphalt path has roughness 0.05, which only bumped the ground. As paint
  it also jostles trucks slightly.
- 44 square hills move in reverse. Paint does not, so the ground they uncover shows
  whatever was underneath. Reverse only got worse on two tracks: `cranville_rush`
  and `quarry_run`.
- Re-record goldens after reviewing the differences. Rebuild and deploy the server
  sim together with the client: both must read schema 4.

Commit this phase on its own. **It is the one-way step**: once a converted track is
saved, its shapes are gone.

### 5. Remove the old tools (built, then undone for shapes and paths)

- Delete `TerrainShapeEditor`, `TerrainPathEditor`, their panels, store entries,
  Add menu items and `featureEditors` rows.
- Cut the action zone panel to pickups and fireworks.
- Drop `terrain` and `terrainPath` from `track.js`, `featureOrderRows` and the
  `editor-features` test.
- The converter keeps the little shape maths it needs (`insideDistance`), and nothing else
  knows about the old shapes. It runs on every load, not only schema < 4, since the old
  tools could still add shapes to a converted track until now.
- Old shapes set to change in reverse, which the editor never offered, take their forward
  layout.

### 6. Plants and rocks (built)

Trees, bushes, cactus, rocks, mushrooms and grass, each on a layer of its own. The
eraser removes only the selected kind, at any settings.

**The painted area is saved, not each plant.** The palette entry holds the settings:

```js
tree: { palette: [{ preset: 'oak_medium', color: 'green', density: 0.4,
                    scale: [0.8, 1.3] }], cells: '...' }
```

**Placement** (`paint-plants.js`) is worked out when the scene is built:

- Each cell gets a fixed position, rotation, size and rank from a hash of its
  number and the kind, so nothing depends on stroke order.
- Density sets how many cells are tried. A plant is dropped if a better-ranked one is
  within the kind's spacing. Raising the density only adds plants, and painting in one
  place never moves plants beyond the spacing distance.
- Past the kind's limit (`PLANT_KINDS`) the worst-ranked go, which thins evenly.

**Drawing** (`PaintedPlants.js`):

- Trees, bushes, cactus and rocks go through `createDecoration`, with 4 seeds per
  species. Trees and bushes always use the low Tree Detail meshes (6,700 triangles for
  a medium oak, against 13,800).
- Mushrooms are instances of the three models, since the decoration clones them.
- Grass shares its tufts with `GrassBlades`. It takes its color from grass terrain and
  is grass green anywhere else. The automatic grass is unchanged.
- `refresh(kind)` compares with what is standing and only builds or removes the
  difference. It runs once per frame during a stroke, on release for grass, and after
  height edits and undo.

**Painted plants have no collision.** The headless race that runs online games
builds no decorations, so a solid painted tree would exist for the player and not
for the server. Hand-placed decorations stay, for one-off trees and solid ones. That
gap already applies to the 45 shipped trees and rocks with their collider on.

**Limits are a first guess**: 200 trees, 250 bushes, 300 cactus, 400 rocks, 400
mushrooms, 8000 tufts. Headless, a few milliseconds of CPU a frame with every kind at
its limit. The GPU cost, shadows above all, has not been measured. If it is too much,
small kinds should stop casting shadows first.

## Tests

- `test/paint-grid.test.js`: stamp and erase, no gaps on fast drags, encode round
  trip, repeated soft strokes change nothing.
- `test/paint-migration.test.js`: each old shape converts to the expected cells.
- `test/paint-plants.test.js`: same area gives the same plants, spacing
  holds, distant strokes move nothing, higher density only adds.
- Update `race-simulation` and `editor-features`, then run `npm run check`.

## Known limits

- **Half the tracks will paint in 2 m steps.** Tracks longer than 172 m use 2 m
  runtime cells, and that is 12 of 24. Paint is stored at 1 m, so nothing is lost,
  but edges look coarser. Moving the runtime grid to 1 m would fix it, at the cost
  of four times the cells to bake. Decide after phase 1.
- **No moving a painted area.** Shapes can be dragged; paint is erased and redone.
- **Straight edges and even-width roads are harder freehand.** If that bites, add
  shift-click to paint a straight line from the last point.
- **Roughness edges change slightly.** Bumps now fade over 1 m, where shapes with a
  wide Edge Blend faded over its full width.

## Decisions to confirm

1. **Convert and delete the old tools (phases 4–5), or keep both?** Plan: convert.
   Two ways to do the same job means every terrain change is made twice.
2. **Pickups and fireworks stay placed?** Plan: yes.
3. **Paint on top of hill terrain?** Plan: yes. Underneath, you could not paint a
   road over a typed hill.
4. **Painted plants are pass-through?** Plan: yes, with hand-placed ones for anything
   solid. Solid painted rocks would first need decorations in the server's race.
