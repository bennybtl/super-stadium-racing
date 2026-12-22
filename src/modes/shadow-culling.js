import { Frustum, Plane } from "@babylonjs/core";

/**
 * Babylon draws every registered caster into every shadow map. These pick, each
 * time a map refreshes, only the casters that can change what's on screen.
 */

// Slack on the camera test (metres). Maps refresh every other frame in a race,
// so the list has to hold while the camera moves on for one more.
const CAMERA_MARGIN = 6;
// Slack on a spot's own cone: wind sway and waving flags leave their bounds.
const LIGHT_MARGIN = 1;

const _lightPlanes = Array.from({ length: 6 }, () => new Plane(0, 0, 0, 0));

/**
 * Sphere at (x,y,z), swept along (dx,dy,dz) while growing to `endR`, fully
 * outside one of the planes?
 */
function outside(planes, x, y, z, r, dx = 0, dy = 0, dz = 0, endR = r) {
  for (const { normal: n, d } of planes) {
    const start = n.x * x + n.y * y + n.z * z + d;
    const end = start + n.x * dx + n.y * dy + n.z * dz;
    if (start < -r && end < -endR) return true;
  }
  return false;
}

/** Casters whose own bounds don't cover what they draw are never culled. */
const hasLooseBounds = (mesh) => mesh.alwaysSelectAsActiveMesh || mesh.hasThinInstances;

/**
 * Sun / moon: keep a caster if it, or the shadow it throws down to `floorY`,
 * can be in view. An off-screen tree with a visible shadow stays in.
 */
export function cullForDirectional(light, casters, count, cameraPlanes, floorY, out) {
  out.length = 0;
  const dir = light.direction;
  for (let i = 0; i < count; i++) {
    const mesh = casters[i];
    if (!hasLooseBounds(mesh)) {
      const { centerWorld: c, radiusWorld: r } = mesh.getBoundingInfo().boundingSphere;
      const reach = Math.max(0, c.y + r - floorY) / Math.max(0.05, -dir.y);
      if (outside(cameraPlanes, c.x, c.y, c.z, r + CAMERA_MARGIN, dir.x * reach, dir.y * reach, dir.z * reach)) continue;
    }
    out.push(mesh);
  }
  return out;
}

/**
 * Track-light spot: nothing if its pool is out of view, else the casters inside
 * its shadow cone (the GPU would clip the rest anyway) whose shadow, spreading
 * away from the lamp to the ground or the end of the beam, can be in view.
 */
export function cullForSpot(light, transform, casters, count, cameraPlanes, floorY, out) {
  out.length = 0;
  const pos = light.transformedPosition ?? light.position;
  const dir = light.getShadowDirection();
  const half = light.range / 2;
  // Sphere around the lit cone: centred halfway down the beam, out to its rim.
  const rim = light.range * Math.sin(Math.min(Math.PI / 2, light.angle / 2));
  const r = Math.hypot(half, rim) + CAMERA_MARGIN;
  if (outside(cameraPlanes, pos.x + dir.x * half, pos.y + dir.y * half, pos.z + dir.z * half, r)) return out;

  Frustum.GetPlanesToRef(transform, _lightPlanes);
  for (let i = 0; i < count; i++) {
    const mesh = casters[i];
    if (!hasLooseBounds(mesh)) {
      const { centerWorld: c, radiusWorld } = mesh.getBoundingInfo().boundingSphere;
      if (outside(_lightPlanes, c.x, c.y, c.z, radiusWorld + LIGHT_MARGIN)) continue;

      const dx = c.x - pos.x, dy = c.y - pos.y, dz = c.z - pos.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist > radiusWorld) {
        // How many times further from the lamp than the caster its shadow ends.
        // The caster's top edge throws the furthest, so aim over that.
        const drop = pos.y - (c.y + radiusWorld);
        const toFloor = drop > 0 ? (pos.y - floorY) / drop : Infinity;
        const k = Math.max(1, Math.min(light.range / (dist - radiusWorld), toFloor));
        if (outside(cameraPlanes, c.x, c.y, c.z, radiusWorld + CAMERA_MARGIN,
          dx * (k - 1), dy * (k - 1), dz * (k - 1), radiusWorld * k + CAMERA_MARGIN)) continue;
      }
    }
    out.push(mesh);
  }
  return out;
}
