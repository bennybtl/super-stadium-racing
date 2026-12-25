// Regenerates src/assets/sounds/engines/ (needs git and clang++ or g++; not part of the build).
//
//   node scripts/generateEngineLoops.mjs [path to a firing-order checkout]
//
// Firing Order simulates an engine's gas flow and exhaust far too heavily to run
// beside the game, so it is run here at fixed revs, on and off the throttle, and
// EngineAudio.js blends between the recordings.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ffmpeg from "ffmpeg-static";

const REPO = "https://github.com/Meenic/firing-order";
const COMMIT = "a20d7eb944b2a4a8c9c8907ba3e3fb6cf9b37389";
const STEPS = 8;

// Voice name (a vehicle's "engineAudio") → number in `firing-order --list`.
const VOICES = {
  v8: 1,         // Muscle V8
  blown_v8: 2,   // Supercharged V8
  turbo_six: 8,  // Turbo Straight-six
  turbo_four: 22, // 2.0 TSI EA888
};

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, "../src/assets/sounds/engines");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "engine-loops-"));

let source = process.argv[2];
if (!source) {
  source = path.join(tmp, "firing-order");
  execFileSync("git", ["clone", "-q", REPO, source]);
  execFileSync("git", ["-C", source, "checkout", "-q", COMMIT]);
}

const bin = path.join(tmp, "render");
execFileSync(process.env.CXX ?? "c++", ["-O2", "-std=c++17", "-I", source, path.join(here, "engine-loops/render.cpp"), "-o", bin]);

fs.mkdirSync(outDir, { recursive: true });
const manifest = {};
await Promise.all(Object.entries(VOICES).map(async ([voice, number]) => {
  const { stdout } = await run(bin, [String(number), String(STEPS), path.join(tmp, voice)]);
  manifest[voice] = JSON.parse(stdout);
  for (let i = 0; i < STEPS; i++) for (const load of ["on", "off"]) {
    const name = `${voice}_${load}_${i}`;
    await run(ffmpeg, ["-y", "-i", path.join(tmp, `${name}.wav`), "-c:a", "libvorbis", "-q:a", "7", path.join(outDir, `${name}.ogg`)]);
  }
}));
const ordered = Object.fromEntries(Object.keys(VOICES).map((v) => [v, manifest[v]]));
fs.writeFileSync(path.join(outDir, "engine-loops.json"), JSON.stringify(ordered, null, 1) + "\n");
fs.rmSync(tmp, { recursive: true });
console.log(`Wrote ${Object.keys(VOICES).length} engines to ${path.relative(process.cwd(), outDir)}`);
