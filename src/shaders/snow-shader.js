import { MaterialPluginBase } from "@babylonjs/core";
import { SNOW_MAX_DEPTH } from "../world/snow.js";
import { SNOW_SPARKLE_GLSL } from "./snow-sparkle.js";
import { SNOW_PRESSED_AT } from "../managers/TireMarkField.js";

/**
 * The snow's raised surface (SnowSurface.js). The mesh is a flat grid that
 * follows the camera. The vertex shader drapes it over the ground at the depth of
 * the snow lying there, less whatever tires have pressed out of it, and the
 * fragment shader shades it from the same heights and cuts it away where nothing
 * is left, showing the ground shader's packed snow underneath.
 *
 * Textures, all addressed by world XZ over the ground mesh:
 *   snowDepthSampler   r = undisturbed depth, 1 = SNOW_MAX_DEPTH
 *   snowGroundSampler  the ground lattice: r = height, gb = slope along X and Z
 *   snowMarksSampler   TireMarkField: r = share pressed flat, g = raised lip
 * Track sizes are uniforms, not baked in: the effect cache can't see baked values.
 */

// Lip pushed up beside a track, as a share of the snow's depth.
const LIP = 0.22;
// Snow thinner than this is not drawn, metres. Also keeps it clear of the ground
// mesh in the depth buffer.
const MIN_THICKNESS = 0.012;

const SHARED_GLSL = `
  uniform highp sampler2D snowDepthSampler;
  uniform highp sampler2D snowMarksSampler;
  varying vec2 vSnowSlope; // of the undisturbed depth
  // Share of the depth left standing after the tires, lip included.
  float _snowLeft(vec4 mark) {
    return (1.0 - min(1.0, mark.r * ${(1 / SNOW_PRESSED_AT).toFixed(3)})) * (1.0 + mark.g * ${LIP.toFixed(2)});
  }
`;

const VERTEX_DEFS = `
  ${SHARED_GLSL}
  uniform highp sampler2D snowGroundSampler;
  // Height and slope on the drawn ground triangle: CreateGround splits each cell
  // along the (i, j+1) to (i+1, j) diagonal, as createGroundLayer has it.
  vec3 _snowGround(vec2 uv) {
    vec2 at = uv * snowField.z;
    vec2 cell = min(floor(at), vec2(snowField.z - 1.0));
    vec2 t = at - cell;
    ivec2 c = ivec2(cell);
    vec3 a = texelFetch(snowGroundSampler, c + ivec2(1, 0), 0).rgb;
    vec3 b = texelFetch(snowGroundSampler, c + ivec2(0, 1), 0).rgb;
    if (t.x + t.y <= 1.0) {
      vec3 o = texelFetch(snowGroundSampler, c, 0).rgb;
      return o * (1.0 - t.x - t.y) + a * t.x + b * t.y;
    }
    vec3 o = texelFetch(snowGroundSampler, c + ivec2(1, 1), 0).rgb;
    return o * (t.x + t.y - 1.0) + b * (1.0 - t.x) + a * (1.0 - t.y);
  }
`;

// position.y is 1 on the rings fine enough to hold a tire track, 0 beyond.
const VERTEX_WORLDPOS = `
  {
    worldPos.xz = clamp(worldPos.xz, -snowField.xy, snowField.xy);
    vec2 _snUv = worldPos.xz / (2.0 * snowField.xy) + 0.5;
    vec3 _snGround = _snowGround(_snUv);
    vec4 _snMark = position.y > 0.5 ? textureLod(snowMarksSampler, _snUv, 0.0) : vec4(0.0);
    float _snDepth = textureLod(snowDepthSampler, _snUv, 0.0).r * ${SNOW_MAX_DEPTH.toFixed(3)};
    worldPos.y = _snGround.x + _snDepth * _snowLeft(_snMark);
    vec2 _snStep = 0.5 / (2.0 * snowField.xy);
    vSnowSlope = (vec2(
      textureLod(snowDepthSampler, _snUv + vec2(_snStep.x, 0.0), 0.0).r - textureLod(snowDepthSampler, _snUv - vec2(_snStep.x, 0.0), 0.0).r,
      textureLod(snowDepthSampler, _snUv + vec2(0.0, _snStep.y), 0.0).r - textureLod(snowDepthSampler, _snUv - vec2(0.0, _snStep.y), 0.0).r))
      * ${SNOW_MAX_DEPTH.toFixed(3)};
    vNormalW = normalize(vec3(-_snGround.y, 1.0, -_snGround.z));
  }
`;

const FRAGMENT_DEFS = `
  ${SHARED_GLSL}
  ${SNOW_SPARKLE_GLSL}
  // Matches terrainSnowColor in ground-shader.js, which is the snow past the
  // edge of this mesh and in the bottom of the tracks.
  const vec3 snowColor = vec3(0.50, 0.53, 0.57);
  float _snowHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float _snowValue(vec2 p) {
    vec2 i = floor(p);
    vec2 f = p - i;
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(_snowHash(i), _snowHash(i + vec2(1.0, 0.0)), f.x),
      mix(_snowHash(i + vec2(0.0, 1.0)), _snowHash(i + vec2(1.0, 1.0)), f.x), f.y);
  }
`;

const FRAGMENT_DIFFUSE = `
  {
    vec2 _snWorld = 2.0 * snowField.xy;
    vec2 _snUv = vPositionW.xz / _snWorld + 0.5;
    float _snPixel = max(length(dFdx(vPositionW.xz)), length(dFdy(vPositionW.xz)));
    float _snFull = texture2D(snowDepthSampler, _snUv).r * ${SNOW_MAX_DEPTH.toFixed(3)};
    float _snLeft = _snowLeft(texture2D(snowMarksSampler, _snUv));
    float _snHere = _snFull * _snLeft;
    // Noise frays the edge where the snow runs out.
    if (_snHere < ${(MIN_THICKNESS + 0.022).toFixed(3)} && _snHere < ${MIN_THICKNESS.toFixed(3)} + 0.022 * _snowValue(vPositionW.xz * 5.0)) discard;

    // Slope of the snow on top of the ground's, over at least a pixel so distant
    // tracks don't shimmer.
    float _snStep = max(0.07, _snPixel * 0.75);
    vec2 _snDu = vec2(_snStep / _snWorld.x, 0.0);
    vec2 _snDv = vec2(0.0, _snStep / _snWorld.y);
    vec2 _snSlope = vec2(
      _snowLeft(texture2D(snowMarksSampler, _snUv + _snDu)) - _snowLeft(texture2D(snowMarksSampler, _snUv - _snDu)),
      _snowLeft(texture2D(snowMarksSampler, _snUv + _snDv)) - _snowLeft(texture2D(snowMarksSampler, _snUv - _snDv)));
    _snSlope = _snSlope * _snFull / (2.0 * _snStep) + vSnowSlope * _snLeft;
    // Fine grain, gone by the time it is too small to see.
    float _snGrain = 1.0 - smoothstep(0.05, 0.2, _snPixel);
    if (_snGrain > 0.0) _snSlope += 0.12 * _snGrain * (vec2(_snowValue(vPositionW.xz * 7.0), _snowValue(vPositionW.zx * 7.0 + 31.0)) - 0.5);
    normalW = normalize(normalW / max(normalW.y, 0.2) - vec3(_snSlope.x, 0.0, _snSlope.y));

    // Down the side of a track less of the sky is in view.
    float _snSunk = clamp((_snFull - _snHere) / 0.35, 0.0, 1.0);
    vec3 _snShade = mix(vec3(1.0), vec3(0.70, 0.77, 0.86), _snSunk);
    baseColor = vec4(snowColor * mix(0.94, 1.05, _snowValue(vPositionW.xz * 0.5)) * _snShade, 1.0);
    baseColor.rgb += _snowSparkle(vPositionW.xz, viewDirectionW, _snPixel) * (1.0 - 0.6 * _snSunk);
  }
`;

export class SnowSurfacePlugin extends MaterialPluginBase {
  /** @param field { depth, ground, halfWidth, halfDepth, subdivisions, marks: () => texture } */
  constructor(material, field) {
    super(material, "SnowSurface", 200);
    this._field = field;
    this._enable(true);
  }

  getSamplers(samplers) {
    samplers.push("snowDepthSampler", "snowGroundSampler", "snowMarksSampler");
  }

  getUniforms() {
    const declaration = "uniform vec4 snowField;";
    return {
      ubo: [{ name: "snowField", size: 4, type: "vec4" }], // half width, half depth, lattice cells
      vertex: declaration,
      fragment: declaration,
    };
  }

  bindForSubMesh(uniformBuffer) {
    const { depth, ground, halfWidth, halfDepth, subdivisions, marks } = this._field;
    uniformBuffer.updateFloat4("snowField", halfWidth, halfDepth, subdivisions, 0);
    uniformBuffer.setTexture("snowDepthSampler", depth);
    uniformBuffer.setTexture("snowGroundSampler", ground);
    uniformBuffer.setTexture("snowMarksSampler", marks());
  }

  getCustomCode(shaderType) {
    if (shaderType === "vertex") {
      return {
        CUSTOM_VERTEX_DEFINITIONS: VERTEX_DEFS,
        CUSTOM_VERTEX_UPDATE_WORLDPOS: VERTEX_WORLDPOS,
      };
    }
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: FRAGMENT_DEFS,
      CUSTOM_FRAGMENT_UPDATE_DIFFUSE: FRAGMENT_DIFFUSE,
    };
  }
}
