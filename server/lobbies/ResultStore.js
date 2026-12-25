import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * The only place race outcomes are persisted — race processes never write
 * storage themselves, so a killed race can't half-commit a result
 * (docs/MULTIPLAYER.md, Phase 4).
 *
 * One JSON file per race: `{ raceId, finishedAt, trackKey, laps, seed, reason,
 * rows, inputLog }`. The seed + input log is enough to re-simulate the race
 * (Phase 7). Writes go to a temp file then rename, so a crash mid-write never
 * leaves a truncated record. Only the newest `keep` races stay on disk.
 */
const RACE_ID_RE = /^[A-Z0-9]+-[a-z0-9]+$/;
const RECENT = 20;
const KEEP = 1000; // ~16 KB each

/** When a race started: the base-36 milliseconds its id ends in. */
const startedAt = (raceId) => parseInt(raceId.slice(raceId.indexOf("-") + 1), 36);
const latestStart = (a, b) => startedAt(b) - startedAt(a);

const summarize = ({ inputLog, ...summary }) => ({ ...summary, inputEntries: inputLog?.length ?? 0 });
const newestFirst = (a, b) => b.finishedAt.localeCompare(a.finishedAt);

export class ResultStore {
  constructor(dir, { keep = KEEP } = {}) {
    this.dir = dir;
    this.keep = keep;
    mkdirSync(dir, { recursive: true });
    this._ids = this._raceIds();
    this._prune();
    // Newest summaries, kept in memory so listing them never touches the disk.
    this._recent = this._ids.slice(0, RECENT).map((id) => this._tryGet(id)).filter(Boolean).sort(newestFirst);
  }

  /** Stored race ids, latest start first — from the file names alone. */
  _raceIds() {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json") && RACE_ID_RE.test(f.slice(0, -5)))
      .map((f) => f.slice(0, -5))
      .sort(latestStart);
  }

  /** Delete the oldest races beyond `keep`. */
  _prune() {
    for (const raceId of this._ids.splice(this.keep)) {
      try {
        rmSync(join(this.dir, `${raceId}.json`), { force: true });
      } catch (err) {
        console.error(`[race-lobbies] could not delete old race ${raceId}:`, err.message);
      }
    }
  }

  /** One unreadable file mustn't stop the server from starting. */
  _tryGet(raceId) {
    try {
      return this.get(raceId);
    } catch (err) {
      console.error(`[race-lobbies] unreadable race ${raceId}:`, err.message);
      return null;
    }
  }

  save(raceId, result) {
    if (!RACE_ID_RE.test(raceId)) throw new Error(`bad raceId ${raceId}`);
    const record = {
      raceId,
      finishedAt: new Date().toISOString(),
      trackKey: result.trackKey,
      laps: result.laps,
      seed: result.seed,
      reason: result.reason,
      rows: result.rows,
      inputLog: result.inputLog,
    };
    const file = join(this.dir, `${raceId}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(record));
    renameSync(`${file}.tmp`, file);
    this._recent = [summarize(record), ...this._recent].sort(newestFirst).slice(0, RECENT);
    this._ids = [raceId, ...this._ids.filter((id) => id !== raceId)].sort(latestStart);
    this._prune();
    return record;
  }

  /** A stored race without its input log, or null. */
  get(raceId) {
    if (!RACE_ID_RE.test(raceId)) return null;
    const file = join(this.dir, `${raceId}.json`);
    if (!existsSync(file)) return null;
    return summarize(JSON.parse(readFileSync(file, "utf8")));
  }

  /** The most recent race summaries, newest first. */
  recent() {
    return this._recent;
  }
}
