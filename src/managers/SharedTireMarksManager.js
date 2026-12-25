import { MARK_WIDTH, MAX_ALPHA, TireMarks } from "../truck/TireMarks.js";
import { TerrainQuery } from "./TerrainQuery.js";
import { TireMarkField, markResponseForTerrain } from "./TireMarkField.js";
import { loadTireMarkStreaks, saveTireMarkStreaks, TIRE_MARKS_MAX_STREAKS } from "./TireMarksStorage.js";

const SAVE_INTERVAL_MS = 15000;

/**
 * Owns the scene's tire marks plus their persistence.
 *
 * A mark on open ground is pressed into the ground's own texture (TireMarkField),
 * which is addressed by world XZ and so can only describe one layer. Marks on
 * any other surface — bridge decks, tunnel floors, the outskirts — go to a
 * ribbon mesh instead (`ring`, see TireMarks). Each point is resolved to one or
 * the other by the surface found just below the truck.
 *
 * At construction, streaks saved last session are loaded (async, from
 * IndexedDB) and replayed; `ready` resolves once that's done. During play
 * TireMarkWriter draws live through layPoint, and reports a streak once it's
 * *finished* (recordCompletedStreak), purely to keep an in-memory FIFO (capped
 * at TIRE_MARKS_MAX_STREAKS) and periodically save it.
 *
 * Attach one instance to track._sharedTireMarks (see SceneBuilder.js) so
 * truck.js can reach it through the `track` reference it already receives
 * every frame.
 */
export class SharedTireMarksManager {
  constructor(scene, track, terrainManager, { worldWidth, worldDepth }) {
    this._trackKey = track.id;
    this._track = track;
    this._terrainManager = terrainManager;
    this._terrainQuery = new TerrainQuery(scene);
    this.ring = new TireMarks(scene);

    // Published for the ground material, which looks it up on every bind.
    scene.metadata ??= {};
    scene.metadata.tireMarkField?.dispose();
    this.field = scene.metadata.tireMarkField = new TireMarkField(scene, worldWidth, worldDepth);

    this._streaks = [];
    this._unsaved = false;
    this._lastSaveAt = performance.now();

    // Winter starts every race on fresh snow, and its tracks are not saved: they
    // would come back as skid marks in clear weather.
    this._persist = !track.isWinter;
    this.ready = !this._persist ? Promise.resolve() : loadTireMarkStreaks(this._trackKey).then((saved) => {
      for (const streak of saved) this._replay(streak.points);
      if (saved.length > 0) this.field.uploadAll();
      // Anything completed while loading is newer than the save.
      this._streaks = [...saved, ...this._streaks].slice(-TIRE_MARKS_MAX_STREAKS);
    });
  }

  /**
   * Draw one point of a live streak. `slot` is the writer's ribbon slot; `prev`
   * is what this returned for the streak's previous point, null at its start.
   */
  layPoint(slot, point, prev) {
    const node = this._resolve(point);
    if (prev && (node.onGround || prev.onGround)) {
      this.field.stampSegment(prev, node, MARK_WIDTH / 2);
    }
    if (!node.onGround) {
      // Coming off the ground: start the ribbon where the groove ended.
      if (prev?.onGround) this.ring.writeLiveNode(slot, prev, 0);
      this.ring.writeLiveNode(slot, node, point.alpha);
    } else if (prev && !prev.onGround) {
      this.ring.writeLiveNode(slot, node, 0);
    }
    return node;
  }

  _replay(points) {
    let prev = null;
    let ribbon = [];
    const flushRibbon = () => {
      this.ring.appendHistory(ribbon);
      ribbon = [];
    };
    for (const point of points) {
      const node = this._resolve(point);
      if (prev && (node.onGround || prev.onGround)) {
        this.field.stampSegment(prev, node, MARK_WIDTH / 2, { upload: false });
      }
      if (!node.onGround) {
        if (prev?.onGround) ribbon.push({ node: prev, alpha: 0 });
        ribbon.push({ node, alpha: point.alpha });
      } else if (prev && !prev.onGround) {
        ribbon.push({ node, alpha: 0 });
        flushRibbon();
      }
      prev = node;
    }
    flushRibbon();
  }

  /** Which surface a point lies on, its height there, and how it takes a mark. */
  _resolve({ x, z, y: truckY, offsetX, offsetZ, alpha }) {
    // Look down from the truck height the point was laid at, so it lands on the
    // surface the truck was on: a tunnel floor, not the hill above; the ground
    // under a bridge, not the deck.
    const y = this._terrainQuery.surfaceHeightAt(x, z, this._track, { fromY: (truckY ?? 499) + 1, fast: true });
    const kind = this._terrainQuery.getLastResolvedSurface()?.kind ?? "ground";
    return {
      x, y, z, offsetX, offsetZ,
      onGround: kind === "ground" && this.field.contains(x, z),
      strength: Math.min(1, alpha / MAX_ALPHA),
      response: markResponseForTerrain(this._terrainManager?.getTerrainAt?.({ x, z })),
    };
  }

  /** Called by TireMarkWriter once a truck's streak ends — persistence bookkeeping only, already drawn live. */
  recordCompletedStreak(points) {
    if (!this._persist) return;
    this._streaks.push({ points });
    if (this._streaks.length > TIRE_MARKS_MAX_STREAKS) this._streaks.shift();
    this._unsaved = true;

    const now = performance.now();
    if (this._unsaved && now - this._lastSaveAt >= SAVE_INTERVAL_MS) {
      this._lastSaveAt = now;
      this._unsaved = false;
      saveTireMarkStreaks(this._trackKey, this._streaks);
    }
  }
}
