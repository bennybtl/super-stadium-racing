import { MaterialPluginBase } from "@babylonjs/core";

/**
 * The sky dome's look (objects/Sky.js): a gradient with soft clouds, two ridges of
 * distant hills on the horizon, and below it the far land, fading out over the same
 * distances as the scene's fog so the plain runs into it without a line.
 *
 * A StandardMaterial plugin rather than a material of its own so that night's
 * ambient occlusion pass, which needs every material to fill its buffers, works.
 */

const COLORS = ["skyZenith", "skyHaze", "skyFar", "skyCloud", "skyLand", "skyVoid"];

const _SKY_DEFS = /* glsl */ `
  float _skyHash(vec3 p) {
    p = fract(p * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.x + p.y) * p.z);
  }
  float _skyNoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = p - i;
    f = f * f * (3.0 - 2.0 * f);
    vec2 o = vec2(0.0, 1.0);
    return mix(
      mix(mix(_skyHash(i), _skyHash(i + o.yxx), f.x), mix(_skyHash(i + o.xyx), _skyHash(i + o.yyx), f.x), f.y),
      mix(mix(_skyHash(i + o.xxy), _skyHash(i + o.yxy), f.x), mix(_skyHash(i + o.xyy), _skyHash(i + o.yyy), f.x), f.y),
      f.z);
  }
  // How high the hills stand toward a compass direction, 0 to 1.
  float _skyRidge(vec2 toward, float scale, float seed) {
    return _skyNoise(vec3(toward * scale, seed)) * 0.65
         + _skyNoise(vec3(toward * scale * 3.1, seed + 9.0)) * 0.25
         + _skyNoise(vec3(toward * scale * 9.0, seed + 17.0)) * 0.1;
  }
`;

const _SKY_BEFORE_FRAGCOLOR = /* glsl */ `
  {
    vec3 dir = normalize(vPositionW - vEyePosition.xyz);
    float flatLen = max(length(dir.xz), 0.0001);
    float rise = dir.y / flatLen; // slope above the horizon
    float soft = max(fwidth(rise), 0.0002);
    vec3 sky;
    if (rise >= 0.0) {
      sky = mix(skyHaze.rgb, skyZenith.rgb, 1.0 - exp(-dir.y * 4.5));
      // Clouds lie flatter toward the horizon.
      vec3 p = vec3(dir.x * 5.0, dir.y * 22.0, dir.z * 5.0);
      float cloud = _skyNoise(p) * 0.55 + _skyNoise(p * 2.3 + 7.0) * 0.3 + _skyNoise(p * 5.1 + 3.0) * 0.15;
      sky = mix(sky, skyCloud.rgb, smoothstep(0.42, 0.75, cloud) * skyCloud.a * smoothstep(0.0, 0.05, rise));
      vec2 toward = dir.xz / flatLen;
      float foot = smoothstep(0.0, 0.008, rise); // hazy at their feet
      vec3 hill = mix(skyFar.rgb, skyLand.rgb * vec3(0.55, 0.62, 0.75), 0.4 * foot);
      float farTop = 0.006 + 0.03 * _skyRidge(toward, 3.0, 2.0);
      float nearTop = 0.001 + 0.02 * _skyRidge(toward, 5.0, 40.0);
      sky = mix(sky, mix(skyHaze.rgb, hill, 0.5), 1.0 - smoothstep(farTop - soft, farTop + soft, rise));
      sky = mix(sky, hill, 1.0 - smoothstep(nearTop - soft, nearTop + soft, rise));
    } else {
      // Looking steeply down past the edge of a walled track, as the overhead
      // cameras do, there is only the void. Toward the horizon there is land.
      sky = mix(skyLand.rgb, skyVoid.rgb, smoothstep(0.34, 0.42, -dir.y));
      float dist = max(vEyePosition.y, 1.0) / max(-dir.y, 0.00001);
      sky = mix(sky, skyFar.rgb, clamp((dist - skyFog.x) / (skyFog.y - skyFog.x), 0.0, 1.0));
    }
    // A touch of grain, or the slow gradients show bands.
    color = vec4(sky + (_skyHash(vec3(gl_FragCoord.xy, 1.0)) - 0.5) / 255.0, 1.0);
  }
`;

export class SkyPlugin extends MaterialPluginBase {
  /** `look()` returns the colours to draw with: { zenith, haze, far, cloud, land, void, fog }. */
  constructor(material, look) {
    super(material, "Sky", 200, {});
    this._look = look;
    this._enable(true);
  }

  getUniforms() {
    const names = [...COLORS, "skyFog"];
    return {
      ubo: names.map((name) => ({ name, size: 4, type: "vec4" })),
      fragment: names.map((name) => `uniform vec4 ${name};`).join("\n"),
    };
  }

  bindForSubMesh(uniformBuffer) {
    const look = this._look();
    for (const name of COLORS) {
      const [r, g, b, a = 1] = look[name.slice(3).toLowerCase()];
      uniformBuffer.updateFloat4(name, r, g, b, a);
    }
    uniformBuffer.updateFloat4("skyFog", look.fog[0], look.fog[1], 0, 0);
  }

  getCustomCode(shaderType) {
    if (shaderType !== "fragment") return null;
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: _SKY_DEFS,
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: _SKY_BEFORE_FRAGCOLOR,
    };
  }
}
