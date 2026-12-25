// `npm run check`: run every `check:*` script in package.json, even when an
// earlier one fails — a single stale golden shouldn't hide the rest. Prints each
// script's output as it finishes, then a summary; exits non-zero if any failed.
//
// Checks run side by side, one per CPU. The lobby checks run real races against
// the clock and both rebuild server/build/sim.mjs, so they go last, one at a time.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const names = Object.keys(scripts).filter((n) => n.startsWith('check:'));

const REAL_TIME = ['check:lobby', 'check:lobbies'];
const SLOWEST = ['check:terrain', 'check:determinism', 'check:prediction']; // started first
const parallel = [
  ...SLOWEST.filter((n) => names.includes(n)),
  ...names.filter((n) => !SLOWEST.includes(n) && !REAL_TIME.includes(n)),
];

const results = new Map();

const run = (name) => new Promise((resolve) => {
  const start = Date.now();
  const output = [];
  const child = spawn('npm', ['run', '-s', name], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => output.push(d));
  child.stderr.on('data', (d) => output.push(d));
  child.on('error', (err) => output.push(Buffer.from(`${err}\n`)));
  child.on('close', (status) => {
    console.log(`\n── ${name} ${'─'.repeat(Math.max(0, 60 - name.length))}`);
    process.stdout.write(Buffer.concat(output));
    results.set(name, { ok: status === 0, s: ((Date.now() - start) / 1000).toFixed(1) });
    resolve();
  });
});

/** Run `queue` in order, `workers` at a time. */
const runAll = (queue, workers) => Promise.all(Array.from({ length: workers }, async () => {
  while (queue.length) await run(queue.shift());
}));

const start = Date.now();
await runAll(parallel, availableParallelism());
await runAll(names.filter((n) => REAL_TIME.includes(n)), 1);

console.log('\n── summary ' + '─'.repeat(52));
for (const name of names) {
  const r = results.get(name);
  console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${name}  (${r.s}s)`);
}
const failed = names.filter((n) => !results.get(n).ok);
console.log(failed.length ? `\n${failed.length} of ${names.length} checks failed` : `\nall ${names.length} checks pass`);
console.log(`(${((Date.now() - start) / 1000).toFixed(0)}s in all)`);
process.exitCode = failed.length ? 1 : 0;
