import { expandPolyline, isPointInPolygon, distToPolyline, polylineEndTaper } from "../utils/polyline-utils.js";
import {
  getHillEllipseParams,
  hillRadiusScale,
  toSquareHillLocal,
  getPolyHillWarp,
  warpPolyHillPoint,
  getSquareHillParams,
  getPolyHillHalfWidth,
  toFeatureLocal as getHillLocalCoords,
  rotateToLocal,
  edgeFalloff,
  getEdgeShape,
} from "./feature-geometry.js";
import { usePrimaryTerrainWithBlend } from "./terrain-blend-utils.js";
import { tunnelPath, tunnelCutReach } from "./tunnel-geometry.js";

// Max vertical breakup a fully-rough (roughness = 1) area adds to the ground
// mesh, in metres. Shared by the outside-border breakup and terrain-region
// roughness (see roughnessNoise below) so both read as the same kind of
// "rough ground" at the same knob value.
export const ROUGHNESS_JITTER_AMPLITUDE = 1.0;

// Deterministic pseudo-noise in [-1, 1], world-space so it holds still under
// re-bakes. Two offset sine lattices avoid the axis-aligned banding a single
// one shows.
export function roughnessNoise(x, z) {
  const n1 = Math.sin((x + 31.7) * 0.37 + (z - 17.3) * 0.53) * 43758.5453;
  const n2 = Math.sin((x - 11.1) * 0.91 - (z + 23.9) * 0.41) * 24634.6345;
  return ((n1 - Math.floor(n1)) * 2 - 1) * 0.65 + ((n2 - Math.floor(n2)) * 2 - 1) * 0.35;
}

// Per-feature cache of expanded (rounded-corner) polylines + their bounding box.
// Track.getHeightAt/getTerrainTypeAt run this thousands of times per editor drag;
// the WeakMap key is the feature object, so entries are dropped automatically when
// a track is discarded and nothing leaks into toJSON (unlike a property on the
// feature). See polylineOutline.
const _polylineExpansionCache = new WeakMap();
// Same, for a tunnel's centreline path (tunnelPath) and its bounding box.
const _tunnelPathCache = new WeakMap();

// Cheap fingerprint of a control-point list. Changes whenever any coordinate,
// per-point radius, uniform radius, point count, or closed-ness changes, so the
// cached expansion self-invalidates the moment an editor drags a point.
function _polylineFingerprint(points, closed, extra = 0) {
  let h = points.length * 131.071 + (closed ? 0.5 : 0) + (extra ?? 0) * 7.31;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    h += (p.x ?? 0) * (12.9898 + i * 0.017)
       + (p.z ?? 0) * (78.233 + i * 0.029)
       + (p.radius ?? 0) * 3.71;
  }
  return h;
}

function boundsOf(points) {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  return { minX, maxX, minZ, maxZ };
}

const circleBounds = ({ centerX, centerZ }, r) => ({
  minX: centerX - r, maxX: centerX + r,
  minZ: centerZ - r, maxZ: centerZ + r,
});

// For a feature that never moves the ground: a point, so nothing is rebuilt.
const noBounds = () => ({ minX: 0, maxX: 0, minZ: 0, maxZ: 0 });

// Cached polyline expansion + bounding box, keyed on the feature. Returns
// { points, minX, maxX, minZ, maxZ }. `uniformRadius` (terrainPath) applies a
// single corner radius to every point; pass null when points already carry
// their own `radius` (polyHill). On a cache hit nothing is expanded or
// allocated — only the O(n) fingerprint runs.
function polylineOutline(feature, uniformRadius = null) {
  const { points, closed = false } = feature;
  const key = _polylineFingerprint(points, closed, uniformRadius ?? 0);
  const cached = _polylineExpansionCache.get(feature);
  if (cached && cached.key === key) return cached;

  const input = uniformRadius == null
    ? points
    : points.map(p => ({ ...p, radius: uniformRadius }));
  const expanded = expandPolyline(input, closed);
  const entry = { key, points: expanded, ...boundsOf(expanded) };
  _polylineExpansionCache.set(feature, entry);
  return entry;
}

function terrainPathOutline(feature) {
  const cornerRadius = feature.cornerRadius ?? 0;
  return polylineOutline(feature, cornerRadius > 0.1 ? cornerRadius : null);
}

// Cached tunnelPath + its bounding box, keyed on the feature and invalidated
// by a fingerprint of its points (including their pinned floor heights).
export function getTunnelPath(feature) {
  const points = feature.points ?? [];
  let pinned = 0;
  for (let i = 0; i < points.length; i++) {
    if (Number.isFinite(points[i].floorY)) pinned += (points[i].floorY + 1000) * (1.37 + i * 0.011);
  }
  const key = _polylineFingerprint(points, false, pinned);
  const cached = _tunnelPathCache.get(feature);
  if (cached && cached.key === key) return cached.tp;
  const tp = tunnelPath(feature);
  if (tp) {
    tp.minX = Math.min(...tp.path.map((p) => p.x)); tp.maxX = Math.max(...tp.path.map((p) => p.x));
    tp.minZ = Math.min(...tp.path.map((p) => p.z)); tp.maxZ = Math.max(...tp.path.map((p) => p.z));
  }
  _tunnelPathCache.set(feature, { key, tp });
  return tp;
}

// Terrain-region features (`type: "terrain"`) may carry a `roughness`
// override independent of their terrainType's baked-in value, so the same
// visual terrain (say, packed dirt) can be made rougher or smoother in a
// specific area. Returns the feature's terrainType as-is when no override
// is set, or a shallow clone with `roughness` replaced when one is.
function withRoughness(feature) {
  const terrainType = feature.terrainType;
  if (typeof feature.roughness !== 'number' || !terrainType) return terrainType;
  return { ...terrainType, roughness: feature.roughness };
}

// Inverse of a bilinear map: given a point (px,pz) and the four corners of a
// (possibly non-rectangular) quad in order a=(u0,v0), b=(u1,v0), c=(u1,v1),
// d=(u0,v1), return the {u,v} in [0,1]² that the bilinear patch maps to the
// point, or null if the quad is degenerate. Used to sample warped mesh-grid
// quads once control points carry per-point x/z offsets — the regular
// divide-to-invert shortcut only works on an axis-aligned lattice.
// Ref: Inigo Quilez, "inverse bilinear interpolation".
function invBilinear(px, pz, ax, az, bx, bz, cx, cz, dx, dz) {
  const ex = bx - ax, ez = bz - az;   // edge a→b  (u direction at v=0)
  const fx = dx - ax, fz = dz - az;   // edge a→d  (v direction at u=0)
  const gx = ax - bx + cx - dx, gz = az - bz + cz - dz; // bilinear twist
  const hx = px - ax, hz = pz - az;
  const cross = (ux, uz, vx, vz) => ux * vz - uz * vx;
  const k2 = cross(gx, gz, fx, fz);
  const k1 = cross(ex, ez, fx, fz) + cross(hx, hz, gx, gz);
  const k0 = cross(hx, hz, ex, ez);

  // Given v, recover u from h = u(e + v·g) + v·f, using whichever component has
  // the larger denominator for numerical stability.
  const solveU = (vv) => {
    const denX = ex + gx * vv, denZ = ez + gz * vv;
    if (Math.abs(denX) >= Math.abs(denZ)) {
      return Math.abs(denX) < 1e-12 ? null : (hx - fx * vv) / denX;
    }
    return Math.abs(denZ) < 1e-12 ? null : (hz - fz * vv) / denZ;
  };

  let u, v;
  if (Math.abs(k2) < 1e-9) {
    // Parallel edges → the twist term vanishes, leaving a linear equation.
    if (Math.abs(k1) < 1e-12) return null;
    v = -k0 / k1;
    u = solveU(v);
    if (u === null) return null;
  } else {
    let disc = k1 * k1 - 4 * k0 * k2;
    if (disc < 0) return null;
    disc = Math.sqrt(disc);
    const ik2 = 0.5 / k2;
    v = (-k1 - disc) * ik2;
    u = solveU(v);
    if (u === null || u < -1e-4 || u > 1 + 1e-4 || v < -1e-4 || v > 1 + 1e-4) {
      v = (-k1 + disc) * ik2;
      u = solveU(v);
      if (u === null) return null;
    }
  }
  return { u, v };
}

/**
 * The meshGrid cell (c0,r0) containing a local point and the fractional position
 * (tc,tr) within it. Heights live on a topological (r,c) grid, so they blend the
 * same way however the cell is found — only this world→cell inversion differs
 * between regular and warped lattices.
 */
function locateMeshCell(feature, sampleLx, sampleLz) {
  const { width, depth, cols, rows, offsetsX: offX, offsetsZ: offZ } = feature;
  const halfW = width / 2;
  const halfD = depth / 2;
  if (!offX || !offZ) {
    // Regular lattice: invert by division (fast path, exact, unchanged).
    const fc = (sampleLx + halfW) * (cols - 1) / Math.max(width, 1e-6);
    const fr = (sampleLz + halfD) * (rows - 1) / Math.max(depth, 1e-6);
    const c0 = Math.max(0, Math.min(Math.floor(fc), cols - 2));
    const r0 = Math.max(0, Math.min(Math.floor(fr), rows - 2));
    return { c0, r0, tc: fc - c0, tr: fr - r0 };
  }

  // Warped lattice: control points carry per-point x/z offsets, so the
  // grid is irregular. Find the (warped) quad containing the sample and
  // solve inverse-bilinear for (u,v). Offsets are clamped under half a
  // cell, so the containing quad is within ±1 of the regular guess.
  const stepX = width / (cols - 1);
  const stepZ = depth / (rows - 1);
  const gc = Math.max(0, Math.min(Math.floor((sampleLx + halfW) / stepX), cols - 2));
  const gr = Math.max(0, Math.min(Math.floor((sampleLz + halfD) / stepZ), rows - 2));
  const cornerLx = (rr, cc) => -halfW + cc * stepX + (offX[rr * cols + cc] ?? 0);
  const cornerLz = (rr, cc) => -halfD + rr * stepZ + (offZ[rr * cols + cc] ?? 0);
  const quadUV = (rr, cc) => invBilinear(
    sampleLx, sampleLz,
    cornerLx(rr,     cc),     cornerLz(rr,     cc),      // a (u0,v0)
    cornerLx(rr,     cc + 1), cornerLz(rr,     cc + 1),  // b (u1,v0)
    cornerLx(rr + 1, cc + 1), cornerLz(rr + 1, cc + 1),  // c (u1,v1)
    cornerLx(rr + 1, cc),     cornerLz(rr + 1, cc),      // d (u0,v1)
  );

  const clamp01 = (t) => Math.max(0, Math.min(1, t));

  for (let rr = Math.max(0, gr - 1); rr <= Math.min(rows - 2, gr + 1); rr++) {
    for (let cc = Math.max(0, gc - 1); cc <= Math.min(cols - 2, gc + 1); cc++) {
      const uv = quadUV(rr, cc);
      if (uv && uv.u >= -1e-4 && uv.u <= 1 + 1e-4 &&
                uv.v >= -1e-4 && uv.v <= 1 + 1e-4) {
        return { c0: cc, r0: rr, tc: clamp01(uv.u), tr: clamp01(uv.v) };
      }
    }
  }
  // Heavily warped edge: fall back to the regular guess, clamped.
  const uv = quadUV(gr, gc);
  return { c0: gc, r0: gr, tc: uv ? clamp01(uv.u) : 0.5, tr: uv ? clamp01(uv.v) : 0.5 };
}

/**
 * What each feature type does to the ground, by `feature.type`: Track's
 * height, terrain type and rebuild bounds all come from here. Each part is
 * optional, and types that leave the ground alone have no entry.
 *
 *   heightAt(feature, x, z)   metres it adds at a point; 0 outside its reach
 *   terrainAt(feature, x, z)  terrain type it paints there, or null. Only asked
 *                             of features that have a `terrainType`
 *   heightBounds(feature)     world box { minX, maxX, minZ, maxZ } that heightAt
 *                             can be non-zero in, or null for everywhere. An
 *                             entry with heightAt must have this
 *
 * Tunnels cap the summed height rather than add to it, so they have no heightAt:
 * see Track.getBedHeightAt.
 *
 * These run for every ground vertex and terrain cell, so reject far-off points
 * before doing anything costly.
 */
export const TERRAIN_FEATURES = {
  hill: {
    heightAt(feature, x, z) {
      const { radiusX, radiusZ, flatTop, jitter } = getHillEllipseParams(feature);
      // AABB early-out: the (jittered) ellipse fits inside a circle of
      // radius max(rX,rZ)·(1+jitter).
      const dhx = x - feature.centerX;
      const dhz = z - feature.centerZ;
      const rMax = Math.max(radiusX, radiusZ) * (1 + jitter);
      if (dhx * dhx + dhz * dhz > rMax * rMax) return 0;
      const { lx, lz } = getHillLocalCoords(feature, x, z);
      const nx = lx / radiusX;
      const nz = lz / radiusZ;
      const t = Math.sqrt(nx * nx + nz * nz)
        / hillRadiusScale(jitter, feature.jitterSeed ?? 0, nx, nz);
      if (!(t < 1)) return 0;
      // Falloff spans the radius outside the flat top; flatTop = 0 (the
      // default) makes that the whole radius, i.e. a plain dome.
      const u = Math.max(0, (t - flatTop) / (1 - flatTop));
      return feature.height * edgeFalloff(u, getEdgeShape(feature));
    },

    terrainAt(feature, x, z) {
      const { radiusX, radiusZ, jitter } = getHillEllipseParams(feature);
      const blendWidth = Math.max(0, feature.blendWidth ?? 0);
      // AABB early-out: the dithered band reaches ellipse-scale
      // (1 + jitter + blendWidth/minR); bound its circumscribed circle.
      const dhx = x - feature.centerX;
      const dhz = z - feature.centerZ;
      const rBound = Math.max(radiusX, radiusZ)
        * (1 + jitter + blendWidth / Math.max(1e-6, Math.min(radiusX, radiusZ)));
      if (dhx * dhx + dhz * dhz > rBound * rBound) return null;
      const { lx, lz } = getHillLocalCoords(feature, x, z);
      const nx = lx / radiusX;
      const nz = lz / radiusZ;
      const t = Math.sqrt(nx * nx + nz * nz)
        / hillRadiusScale(jitter, feature.jitterSeed ?? 0, nx, nz);
      if (blendWidth <= 0) {
        return t < 1 ? feature.terrainType : null;
      }
      // Dither the terrain boundary across the blend band straddling the
      // ellipse edge. signedDistToEdge > 0 inside, < 0 outside.
      const signedDistToEdge = (1 - t) * Math.min(radiusX, radiusZ);
      return usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth) ? feature.terrainType : null;
    },

    heightBounds(feature) {
      const { radiusX, radiusZ, jitter } = getHillEllipseParams(feature);
      const r = Math.max(radiusX, radiusZ) * (1 + jitter);
      return circleBounds(feature, r);
    },
  },

  squareHill: {
    heightAt(feature, x, z) {
      const { halfWidth: hw, halfDepth: hd, band, innerHalfWidth, innerHalfDepth, jitter } =
        getSquareHillParams(feature);
      const wx = x - feature.centerX;
      const wz = z - feature.centerZ;
      // AABB early-out: the feature stops at the rect (the band is inset), so
      // the rotation-invariant circumscribed circle, grown by jitter, bounds it.
      const jr = (1 + jitter) ** 2;
      if (wx * wx + wz * wz > (hw * hw + hd * hd) * jr) return 0;
      const { lx, lz } = toSquareHillLocal(feature, x, z);
      // Distance out from the flat top; the band runs from there to the rect
      // edge, so a point past the rect is already beyond the band.
      const edgeDx = Math.max(0, Math.abs(lx) - innerHalfWidth);
      const edgeDz = Math.max(0, Math.abs(lz) - innerHalfDepth);
      const dist = Math.sqrt(edgeDx * edgeDx + edgeDz * edgeDz);
      let falloff;
      if (band <= 0) {
        // No band to fall off across — a bare slab that ends at its edge.
        if (Math.abs(lx) > hw || Math.abs(lz) > hd) return 0;
        falloff = 1;
      } else {
        if (dist >= band) return 0;
        falloff = edgeFalloff(dist / band, getEdgeShape(feature));
      }
      if (feature.heightAtMin !== undefined) {
        // Slope runs along local X (the rotated width axis)
        const t = (Math.max(-hw, Math.min(hw, lx)) + hw) / feature.width;
        const innerHeight = feature.heightAtMin + (feature.heightAtMax - feature.heightAtMin) * t;
        return innerHeight * falloff;
      }
      return feature.height * falloff;
    },

    terrainAt(feature, x, z) {
      const { halfWidth: hw, halfDepth: hd, jitter } = getSquareHillParams(feature);
      const blendWidth = Math.max(0, feature.blendWidth ?? 0);
      const wx = x - feature.centerX;
      const wz = z - feature.centerZ;
      // AABB early-out: the dithered band reaches blendWidth past the
      // (jittered) rect (the height falloff is inset and adds nothing);
      // bound its rotation-invariant circumscribed circle.
      const shBoundX = hw * (1 + jitter) + blendWidth;
      const shBoundZ = hd * (1 + jitter) + blendWidth;
      if (wx * wx + wz * wz > shBoundX * shBoundX + shBoundZ * shBoundZ) return null;
      const { lx, lz } = toSquareHillLocal(feature, x, z);
      const outDx = Math.max(0, Math.abs(lx) - hw);
      const outDz = Math.max(0, Math.abs(lz) - hd);
      const outside = Math.sqrt(outDx * outDx + outDz * outDz);
      if (blendWidth <= 0) {
        return outside === 0 ? feature.terrainType : null;
      }
      // The terrain region fills the footprint, so the dither straddles the
      // rect edge: positive inside, negative out.
      const signedDistToEdge = outside > 0
        ? -outside
        : Math.min(hw - Math.abs(lx), hd - Math.abs(lz));
      return usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth) ? feature.terrainType : null;
    },

    heightBounds(feature) {
      const { halfWidth: hw, halfDepth: hd, jitter } = getSquareHillParams(feature);
      // Rotation-invariant circumscribed circle of the (jittered) rect. The
      // falloff band is inset, so the rect is the whole reach; blendWidth only
      // tints terrain type and never moves height.
      const r = Math.sqrt(hw ** 2 + hd ** 2) * (1 + jitter);
      return circleBounds(feature, r);
    },
  },

  meshGrid: {
    heightAt(feature, x, z) {
      const { centerX: cx, centerZ: cz, width, depth, cols, rows, heights } = feature;
      if (!heights || cols < 2 || rows < 2) return 0;
      const halfW = width / 2;
      const halfD = depth / 2;

      // Rotate the world point into the mesh's local (axis-aligned) frame so
      // the grid can carry an arbitrary `angle` (degrees), like squareHill.
      const dwx = x - cx;
      const dwz = z - cz;
      // AABB early-out for regional meshes only (legacy full-track meshes
      // clamp-to-edge and spread everywhere, so they cannot be skipped).
      if (feature.regional) {
        const falloff = feature.falloff ?? 0;
        let mgBoundX = halfW + falloff;
        let mgBoundZ = halfD + falloff;
        // Warped meshes can push edge points up to ~half a cell past the rect.
        if (feature.offsetsX) {
          mgBoundX += halfW / Math.max(1, cols - 1);
          mgBoundZ += halfD / Math.max(1, rows - 1);
        }
        if (dwx * dwx + dwz * dwz > mgBoundX * mgBoundX + mgBoundZ * mgBoundZ) return 0;
      }
      const { lx, lz } = getHillLocalCoords(feature, x, z);

      // Regional meshes (falloff band defined) contribute only inside their
      // bounds and ease to zero across the falloff band, so several small
      // meshes can stack without bleeding edge heights across the whole map.
      // Legacy full-track meshes (regional !== true) keep the original
      // clamp-to-edge spread so existing tracks render unchanged.
      let weight = 1;
      if (feature.regional) {
        const edgeDx = Math.max(0, Math.abs(lx) - halfW);
        const edgeDz = Math.max(0, Math.abs(lz) - halfD);
        const dist = Math.sqrt(edgeDx * edgeDx + edgeDz * edgeDz);
        const falloff = feature.falloff ?? 0;
        if (falloff <= 0) {
          if (dist > 0) return 0;            // hard bounds — nothing outside
        } else {
          if (dist >= falloff) return 0;     // beyond the blend band
          weight = edgeFalloff(dist / falloff, getEdgeShape(feature));
        }
      }

      // Clamp the sample to mesh bounds (local space) so border heights hold
      // out to the edge before the falloff weight blends them away.
      const sampleLx = Math.max(-halfW, Math.min(halfW, lx));
      const sampleLz = Math.max(-halfD, Math.min(halfD, lz));

      const { c0, r0, tc, tr } = locateMeshCell(feature, sampleLx, sampleLz);
      const c1 = c0 + 1, r1 = r0 + 1;

      // Clamped grid sample helper
      const H = (r, c) => heights[
        Math.max(0, Math.min(rows - 1, r)) * cols +
        Math.max(0, Math.min(cols - 1, c))
      ] ?? 0;

      const bilinear =
        H(r0, c0) * (1 - tc) * (1 - tr) +
        H(r0, c1) *      tc  * (1 - tr) +
        H(r1, c0) * (1 - tc) *      tr  +
        H(r1, c1) *      tc  *      tr;

      const s = feature.smoothing ?? 0;
      if (s <= 0) {
        return bilinear * weight;
      }

      // Catmull-Rom 1D: interpolates p1→p2 with tangents derived from neighbours.
      // Unlike smoothstep, tangents match the actual grid slope so there are no
      // artificial flat spots or S-curve artifacts on steep sections.
      const cr = (p0, p1, p2, p3, t) => {
        const t2 = t * t, t3 = t2 * t;
        return 0.5 * (
          2 * p1 +
          (-p0 + p2) * t +
          (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
          (-p0 + 3 * p1 - 3 * p2 + p3) * t3
        );
      };

      // Bicubic: interpolate 4 rows along columns, then interpolate the results.
      const row0 = cr(H(r0-1,c0-1), H(r0-1,c0), H(r0-1,c1), H(r0-1,c1+1), tc);
      const row1 = cr(H(r0,  c0-1), H(r0,  c0), H(r0,  c1), H(r0,  c1+1), tc);
      const row2 = cr(H(r1,  c0-1), H(r1,  c0), H(r1,  c1), H(r1,  c1+1), tc);
      const row3 = cr(H(r1+1,c0-1), H(r1+1,c0), H(r1+1,c1), H(r1+1,c1+1), tc);
      const bicubic = cr(row0, row1, row2, row3, tr);

      return (bilinear + (bicubic - bilinear) * s) * weight;
    },

    heightBounds(feature) {
      if (!feature.regional) return null; // legacy meshes spread everywhere
      const halfW = feature.width / 2;
      const halfD = feature.depth / 2;
      const falloff = feature.falloff ?? 0;
      // Warped meshes can push edge points up to ~half a cell past the rect.
      const extraX = feature.offsetsX ? halfW / Math.max(1, feature.cols - 1) : 0;
      const extraZ = feature.offsetsZ ? halfD / Math.max(1, feature.rows - 1) : 0;
      const r = Math.sqrt((halfW + falloff + extraX) ** 2 + (halfD + falloff + extraZ) ** 2);
      return circleBounds(feature, r);
    },
  },

  polyHill: {
    heightAt(feature, x, z) {
      const { points, height = 3, closed = false, filled = false } = feature;
      if (!points || points.length < 2) return 0;

      const halfWidth = getPolyHillHalfWidth(feature);
      const exp = polylineOutline(feature);
      const expandedPoints = exp.points;
      const warp = getPolyHillWarp(feature, exp.minX, exp.maxX, exp.minZ, exp.maxZ);
      // AABB early-out: contribution stays within halfWidth (+ the jitter
      // warp's reach) of the polyline; filled interiors sit inside the box.
      const reach = halfWidth + (warp ? warp.amp : 0);
      if (x < exp.minX - reach || x > exp.maxX + reach ||
          z < exp.minZ - reach || z > exp.maxZ + reach) return 0;
      // Shape tests use the warped point.
      const wp = warpPolyHillPoint(warp, x, z);
      const px = wp.x, pz = wp.z;

      // Filled mode: uniform height inside polygon, falloff at edges
      if (filled && closed) {
        if (isPointInPolygon(px, pz, expandedPoints)) return height;
        // Falloff zone outside polygon boundary
        const minDist = distToPolyline(px, pz, expandedPoints, true);
        return minDist < halfWidth
          ? height * edgeFalloff(minDist / halfWidth, getEdgeShape(feature))
          : 0;
      }
      // Otherwise: distance-based falloff from the centreline.
      const minDist = distToPolyline(px, pz, expandedPoints, closed);
      if (!(minDist < halfWidth)) return 0;
      let contribution = edgeFalloff(minDist / halfWidth, getEdgeShape(feature));
      // Open + endTaper: fade to the ground toward each end node, with the ramp
      // starting at the midpoint of the end segments — so a two-node poly hill
      // reads as a mound, not a flat-topped ridge.
      if (feature.endTaper && !closed) {
        contribution *= edgeFalloff(polylineEndTaper(px, pz, points), getEdgeShape(feature));
      }
      return height * contribution;
    },

    terrainAt(feature, x, z) {
      const points = feature.points;
      if (!points || points.length < 2) return null;
      const closed = feature.closed ?? false;
      const filled = feature.filled ?? false;
      const halfWidth = getPolyHillHalfWidth(feature);
      const blendWidth = Math.max(0, feature.blendWidth ?? 0);
      const exp = polylineOutline(feature);
      const expandedPoints = exp.points;
      const warp = getPolyHillWarp(feature, exp.minX, exp.maxX, exp.minZ, exp.maxZ);
      // AABB early-out: contribution/dither reaches halfWidth + blendWidth
      // (+ the jitter warp's reach) of the polyline.
      const reach = halfWidth + blendWidth + (warp ? warp.amp : 0);
      if (x < exp.minX - reach || x > exp.maxX + reach ||
          z < exp.minZ - reach || z > exp.maxZ + reach) return null;
      // Dither noise keeps the real point; only the shape tests are warped.
      const wp = warpPolyHillPoint(warp, x, z);
      const px = wp.x, pz = wp.z;

      // Distance to the polyline boundary.
      const minDist = distToPolyline(px, pz, expandedPoints, closed);
      if (!Number.isFinite(minDist)) return null;

      // Signed distance to the terrain edge (>0 inside the terrain region).
      //   Filled + closed: solid interior, extending halfWidth past the
      //     boundary; the dithered edge sits at that outer rim.
      //   Otherwise: a centreline strip of total width `width`.
      let signedDistToEdge;
      if (filled && closed) {
        const inside = isPointInPolygon(px, pz, expandedPoints);
        signedDistToEdge = (inside ? minDist : -minDist) + halfWidth;
      } else {
        signedDistToEdge = halfWidth - minDist;
      }

      return usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth) ? feature.terrainType : null;
    },

    heightBounds(feature) {
      const { points } = feature;
      if (!points || points.length < 2) return noBounds(); // contributes nothing
      const exp = polylineOutline(feature);
      const warp = getPolyHillWarp(feature, exp.minX, exp.maxX, exp.minZ, exp.maxZ);
      const reach = getPolyHillHalfWidth(feature) + (warp ? warp.amp : 0);
      return {
        minX: exp.minX - reach, maxX: exp.maxX + reach,
        minZ: exp.minZ - reach, maxZ: exp.maxZ + reach,
      };
    },
  },

  terrainPath: {
    heightAt(feature, x, z) {
      // Roughness breaks up the painted corridor the same way a `terrain`
      // region does: procedural jitter that fades in from the
      // strip edge over `blendWidth` so it never creases against the
      // surrounding ground. Flat paint (no roughness) adds no height.
      const roughness = feature.roughness;
      if (!roughness) return 0;
      const pts = feature.points;
      if (!pts || pts.length < 2) return 0;
      const halfWidth = (feature.width ?? 8) / 2;
      const margin = Math.max(1, feature.blendWidth ?? 0);
      const closed = feature.closed ?? false;
      const exp = terrainPathOutline(feature);
      if (x < exp.minX - halfWidth || x > exp.maxX + halfWidth ||
          z < exp.minZ - halfWidth || z > exp.maxZ + halfWidth) return 0;
      const minDist = distToPolyline(x, z, exp.points, closed);
      if (!Number.isFinite(minDist) || minDist >= halfWidth) return 0;
      const mask = Math.max(0, Math.min(1, (halfWidth - minDist) / margin));
      return roughnessNoise(x, z) * ROUGHNESS_JITTER_AMPLITUDE * roughness * mask;
    },

    terrainAt(feature, x, z) {
      const pts = feature.points;
      if (!pts || pts.length < 2) return null;
      const halfWidth = (feature.width ?? 8) / 2;
      const blendWidth = Math.max(0, feature.blendWidth ?? 0);
      const closed = feature.closed ?? false;
      const exp = terrainPathOutline(feature);
      const expanded = exp.points;
      // AABB early-out: dithered band reaches halfWidth + blendWidth from the path.
      const reach = halfWidth + blendWidth;
      if (x < exp.minX - reach || x > exp.maxX + reach ||
          z < exp.minZ - reach || z > exp.maxZ + reach) return null;
      const minDist = distToPolyline(x, z, expanded, closed);
      if (!Number.isFinite(minDist)) return null;
      const signedDistToEdge = halfWidth - minDist;
      return usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth) ? feature.terrainType : null;
    },

    heightBounds(feature) {
      if (!feature.roughness) return noBounds(); // flat paint — no height
      const { points } = feature;
      if (!points || points.length < 2) return noBounds();
      const halfWidth = (feature.width ?? 8) / 2;
      const exp = terrainPathOutline(feature);
      return {
        minX: exp.minX - halfWidth, maxX: exp.maxX + halfWidth,
        minZ: exp.minZ - halfWidth, maxZ: exp.maxZ + halfWidth,
      };
    },
  },

  terrain: {
    heightAt(feature, x, z) {
      // Roughness adds the same procedural breakup as the outside border
      // (see roughnessNoise), fading in from the shape's edge so it
      // never creases against neighbouring terrain. blendWidth doubles as
      // that fade-in margin; unset/zero roughness costs nothing.
      const roughness = feature.roughness;
      if (!roughness) return 0;
      const margin = Math.max(1, feature.blendWidth ?? 0);
      let insideDist;
      if (feature.shape === 'rect') {
        const halfWidth = feature.width / 2;
        const halfDepth = feature.depth / 2;
        const wx = x - feature.centerX;
        const wz = z - feature.centerZ;
        const rBound = Math.sqrt(halfWidth * halfWidth + halfDepth * halfDepth);
        if (wx * wx + wz * wz > rBound * rBound) return 0;
        const { lx, lz } = rotateToLocal(wx, wz, (feature.rotation ?? 0) * Math.PI / 180);
        if (Math.abs(lx) > halfWidth || Math.abs(lz) > halfDepth) return 0;
        insideDist = Math.min(halfWidth - Math.abs(lx), halfDepth - Math.abs(lz));
      } else if (feature.shape === 'circle') {
        const dx = x - feature.centerX;
        const dz = z - feature.centerZ;
        const hw = (feature.width ?? 10) / 2;
        const hd = (feature.depth ?? 10) / 2;
        const rBound = Math.max(hw, hd);
        if (dx * dx + dz * dz > rBound * rBound) return 0;
        const { lx: localX, lz: localZ } = rotateToLocal(dx, dz, (feature.rotation ?? 0) * Math.PI / 180);
        const ellipseDist = Math.sqrt((localX * localX) / (hw * hw) + (localZ * localZ) / (hd * hd));
        if (ellipseDist >= 1) return 0;
        insideDist = (1 - ellipseDist) * Math.min(hw, hd);
      } else if (feature.shape === 'polygon') {
        const points = feature.points;
        if (!points || points.length < 3) return 0;
        const { minX, maxX, minZ, maxZ } = boundsOf(points);
        if (x < minX || x > maxX || z < minZ || z > maxZ) return 0;
        if (!isPointInPolygon(x, z, points)) return 0;
        insideDist = distToPolyline(x, z, points, true);
      } else {
        return 0;
      }
      const mask = Math.max(0, Math.min(1, insideDist / margin));
      return roughnessNoise(x, z) * ROUGHNESS_JITTER_AMPLITUDE * roughness * mask;
    },

    terrainAt(feature, x, z) {
      const blendWidth = Math.max(0, feature.blendWidth ?? 0);
      if (feature.shape === 'rect') {
        const halfWidth = feature.width / 2;
        const halfDepth = feature.depth / 2;
        const wx = x - feature.centerX;
        const wz = z - feature.centerZ;
        // AABB early-out: dithered band reaches blendWidth past the rect.
        const tBoundX = halfWidth + blendWidth;
        const tBoundZ = halfDepth + blendWidth;
        if (wx * wx + wz * wz > tBoundX * tBoundX + tBoundZ * tBoundZ) return null;
        const { lx, lz } = rotateToLocal(wx, wz, (feature.rotation ?? 0) * Math.PI / 180);
        const edgeDx = Math.max(0, Math.abs(lx) - halfWidth);
        const edgeDz = Math.max(0, Math.abs(lz) - halfDepth);
        const insideDist = Math.min(halfWidth - Math.abs(lx), halfDepth - Math.abs(lz));
        const signedDistToEdge = insideDist >= 0
          ? insideDist
          : -Math.sqrt(edgeDx * edgeDx + edgeDz * edgeDz);
        return usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth) ? withRoughness(feature) : null;
      } else if (feature.shape === 'circle') {
        const dx = x - feature.centerX;
        const dz = z - feature.centerZ;
        const { lx: localX, lz: localZ } =
          rotateToLocal(dx, dz, (feature.rotation ?? 0) * Math.PI / 180);

        const hw = (feature.width ?? 10) / 2;
        const hd = (feature.depth ?? 10) / 2;

        // AABB early-out: dithered band reaches ellipse-scale
        // (1 + blendWidth/min(hw,hd)); bound its circumscribed circle.
        const rBound = Math.max(hw, hd)
          * (1 + blendWidth / Math.max(1e-6, Math.min(hw, hd)));
        if (dx * dx + dz * dz > rBound * rBound) return null;

        // Standard ellipse formula inside bounds check
        const ellipseDist = Math.sqrt((localX * localX) / (hw * hw) + (localZ * localZ) / (hd * hd));
        const signedDistToEdge = (1 - ellipseDist) * Math.min(hw, hd);
        return usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth) ? withRoughness(feature) : null;
      } else if (feature.shape === 'polygon') {
        const points = feature.points;
        if (!points || points.length < 3) return null;
        const { minX, maxX, minZ, maxZ } = boundsOf(points);
        // AABB early-out: dithered band reaches blendWidth past the polygon.
        if (x < minX - blendWidth || x > maxX + blendWidth ||
            z < minZ - blendWidth || z > maxZ + blendWidth) return null;
        const minDist = distToPolyline(x, z, points, true);
        const inside = isPointInPolygon(x, z, points);
        const signedDistToEdge = inside ? minDist : -minDist;
        return usePrimaryTerrainWithBlend(x, z, signedDistToEdge, blendWidth, blendWidth) ? withRoughness(feature) : null;
      }
      return null;
    },

    heightBounds(feature) {
      if (!feature.roughness) return noBounds(); // flat — no height contribution
      if (feature.shape === 'polygon') return feature.points?.length >= 3 ? boundsOf(feature.points) : noBounds();
      const hw = (feature.width ?? 10) / 2;
      const hd = (feature.depth ?? 10) / 2;
      const r = Math.sqrt(hw * hw + hd * hd); // rotation-invariant circumscribed circle
      return circleBounds(feature, r);
    },
  },

  tunnel: {
    heightBounds(feature) {
      const tp = getTunnelPath(feature);
      if (!tp) return null;
      const r = tunnelCutReach(feature);
      return { minX: tp.minX - r, maxX: tp.maxX + r, minZ: tp.minZ - r, maxZ: tp.maxZ + r };
    },
  },
};
