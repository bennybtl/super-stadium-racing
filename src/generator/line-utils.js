/**
 * Closed lines sampled at even spacing: `points` is [{x, z}], and an index that runs
 * off either end wraps round. Shared by the track generator's stages.
 */

export const wrap = (i, n) => ((i % n) + n) % n;
export const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
export const distance = (a, b) => Math.hypot(b.x - a.x, b.z - a.z);
/** An angle brought into -π..π. */
export const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/** A closed line re-sampled to points roughly `step` metres apart. */
export function resample(points, step) {
  const n = points.length;
  const lengths = points.map((p, i) => distance(p, points[(i + 1) % n]));
  const total = lengths.reduce((a, b) => a + b, 0);
  const count = Math.max(8, Math.round(total / step));
  const out = [];
  let seg = 0, before = 0;
  for (let k = 0; k < count; k++) {
    const s = (k * total) / count;
    while (seg < n - 1 && before + lengths[seg] < s) before += lengths[seg++];
    out.push(lerp(points[seg], points[(seg + 1) % n], lengths[seg] ? (s - before) / lengths[seg] : 0));
  }
  return out;
}

/** Closed list of numbers, blurred with a Gaussian `sigma` samples wide. */
export function blur(values, sigma) {
  const n = values.length;
  const reach = Math.ceil(sigma * 2.5);
  const weights = [];
  for (let k = -reach; k <= reach; k++) weights.push(Math.exp(-(k * k) / (2 * sigma * sigma)));
  const sum = weights.reduce((a, b) => a + b, 0);
  return values.map((_, i) => weights.reduce((acc, w, k) => acc + w * values[wrap(i + k - reach, n)], 0) / sum);
}

export function smoothLine(points, sigma) {
  const xs = blur(points.map((p) => p.x), sigma);
  const zs = blur(points.map((p) => p.z), sigma);
  return xs.map((x, i) => ({ x, z: zs[i] }));
}

/** Direction of travel at every sample, as a heading (0 = +Z, like truck headings). */
export function headings(points, reach = 2) {
  const n = points.length;
  return points.map((_, i) => {
    const a = points[wrap(i - reach, n)], b = points[wrap(i + reach, n)];
    return Math.atan2(b.x - a.x, b.z - a.z);
  });
}

/** Signed turn per metre at every sample: positive turns right. */
export function curvatures(points, heading, step, reach = 4) {
  const n = points.length;
  return points.map((_, i) =>
    wrapAngle(heading[wrap(i + reach, n)] - heading[wrap(i - reach, n)]) / (2 * reach * step));
}

/** Douglas–Peucker on a closed line, split at its two farthest-apart samples. */
export function simplifyClosed(points, tolerance, simplify) {
  let far = 0, best = -1;
  points.forEach((p, i) => {
    const d = distance(points[0], p);
    if (d > best) { best = d; far = i; }
  });
  const one = simplify(points.slice(0, far + 1), tolerance);
  const two = simplify([...points.slice(far), points[0]], tolerance);
  return [...one.slice(0, -1), ...two.slice(0, -1)];
}
