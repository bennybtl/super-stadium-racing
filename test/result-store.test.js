import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ResultStore } from "../server/lobbies/ResultStore.js";

const START = Date.UTC(2026, 0, 1);
const id = (n) => `AAAA${n % 10}-${(START + n * 60_000).toString(36)}`;
const result = { trackKey: "green_horn", laps: 3, seed: 1, reason: "finished", rows: [], inputLog: [[0, 0, 1], [5, 0, 0]] };

describe("ResultStore", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "races-"));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  const save = (store, n) => {
    vi.setSystemTime(START + n * 60_000 + 30_000);
    store.save(id(n), result);
  };
  const ids = (store) => store.recent().map((r) => r.raceId);
  const files = () => readdirSync(dir).sort();

  it("lists the newest 20 races without their input logs, also after a restart", () => {
    const store = new ResultStore(dir);
    for (let n = 0; n < 25; n++) save(store, n);
    const newest = Array.from({ length: 20 }, (_, i) => id(24 - i));
    expect(ids(store)).toEqual(newest);
    expect(ids(new ResultStore(dir))).toEqual(newest);
    expect(store.recent()[0]).toMatchObject({ trackKey: "green_horn", inputEntries: 2 });
    expect(store.recent()[0]).not.toHaveProperty("inputLog");
  });

  it("lists from memory, not from the files", () => {
    const store = new ResultStore(dir);
    save(store, 1);
    rmSync(join(dir, `${id(1)}.json`));
    expect(ids(store)).toEqual([id(1)]);
  });

  it("deletes the oldest races beyond the limit as new ones are saved", () => {
    const store = new ResultStore(dir, { keep: 3 });
    for (let n = 0; n < 5; n++) save(store, n);
    expect(files()).toEqual([2, 3, 4].map((n) => `${id(n)}.json`).sort());
    expect(store.get(id(0))).toBeNull();
    expect(store.get(id(4)).raceId).toBe(id(4));
  });

  it("deletes the backlog on startup, and only race files", () => {
    const before = new ResultStore(dir);
    for (let n = 0; n < 5; n++) save(before, n);
    writeFileSync(join(dir, "notes.json"), "{}");
    const store = new ResultStore(dir, { keep: 2 });
    expect(files()).toEqual([`${id(3)}.json`, `${id(4)}.json`, "notes.json"].sort());
    expect(ids(store)).toEqual([id(4), id(3)]);
  });

  it("starts despite a damaged race file", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    save(new ResultStore(dir), 1);
    writeFileSync(join(dir, `${id(2)}.json`), "{ broken");
    expect(ids(new ResultStore(dir))).toEqual([id(1)]);
  });
});
