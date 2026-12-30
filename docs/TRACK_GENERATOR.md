# Track generator

Menu: Track Editor → Generate Track. Code: `src/generator/`. A seed and options always give the
same track, as ordinary saved-track JSON that opens in the editor like any new track.

| File | Stage |
| --- | --- |
| `layout.js` | centre line, widths, walls, racing line |
| `relief.js` | height along the lap, infield hills and ponds |
| `set-pieces.js` | jumps, whoops, pits, berms, crossings |
| `dressing.js` | signs, start grid, tires, lights, plants |
| `themes.js` | ground, colors, names and how much of each |
| `preview.js` | the picture in the menu |

Each stage has its own random stream, so changing the height, or turning jumps or scenery off, leaves the layout alone.

## How a layout is made

The lap is the outline of a random blob of cells on an uneven lattice, so neighbouring legs are one
lane apart. Where the blob pinches to a point, the lap crosses itself. The walls are the outline of
whatever the lane doesn't cover, which is what makes shared islands and peninsulas instead of a
pair of walls per leg. The racing line is the centre line pulled tight between those walls.

## Height

Height is planned along the lap: 4–6 shelves joined by short ramps, up to a summit and back down,
level around the start. A mesh is then fitted to the lanes, so the change in height between two
neighbouring legs falls on the divider. Verticality runs from flat (0) to the tallest hand-made
tracks (1): 28 m from bottom to top, with ramps up to about 40%.

## Measured from the hand-made tracks

| | Value |
| --- | --- |
| Lane width | 27 m median, 18–51 |
| Lap in a 160 × 160 arena | 550–880 m, about 25 m per 1000 m² |
| Turns | 8–13 |
| Terrain features on the line | 2–3 per 100 m |
| Lowest to highest point of the lap | 0–28 m, spread evenly |
| Checkpoints | 4–8 |
| Laps that cross themselves | about 30% |

## Tuning

- What goes on straights, and how often: `MENUS` and `PIECES` in `set-pieces.js`.
- How full the arena is: `lengthPerArea` in `index.js`. Lane widths: `HALF_WIDTH` in `layout.js`.
- Height: `TALLEST`, and `planHeights` in `relief.js`.
- A new theme: one entry in `themes.js`.
