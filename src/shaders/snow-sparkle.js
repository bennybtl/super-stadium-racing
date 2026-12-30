/**
 * Glints on lying snow, for the raised snow (snow-shader.js) and the packed snow
 * under it (ground-shader.js). A few specks per patch each catch the light over a
 * narrow range of view angles, so they twinkle as the camera moves and hold still
 * when it does. Added to the albedo, so shade and night dim them.
 */
const BRIGHTNESS = 1.3;
const SHARE = 0.12;       // of cells that hold a speck
const MIN_CELL = 0.06;    // metres, close up

export const SNOW_SPARKLE_GLSL = `
  vec3 _sparkleHash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    q += dot(q, q.yxz + 33.33);
    return fract((q.xxy + q.yzz) * q.zyx);
  }
  float _sparkleLayer(vec2 worldXZ, vec3 viewDir, float size) {
    vec2 p = worldXZ / size;
    vec2 cell = floor(p);
    vec3 h = _sparkleHash(cell + 500.0);
    if (h.x > ${SHARE.toFixed(3)}) return 0.0;
    vec3 facet = _sparkleHash(cell + 1700.0) - 0.5;
    float glint = smoothstep(0.93, 1.0, sin(h.y * 6.2832 + dot(viewDir, facet) * 90.0));
    float speck = 1.0 - smoothstep(0.15, 0.4, length(p - cell - 0.4 - 0.2 * h.yz));
    return glint * speck;
  }
  // Specks are at least a few pixels wide at any distance, so they never shimmer.
  float _snowSparkle(vec2 worldXZ, vec3 viewDir, float pixel) {
    float level = log2(max(pixel * 2.5 / ${MIN_CELL.toFixed(3)}, 1.0));
    float size = ${MIN_CELL.toFixed(3)} * exp2(floor(level));
    return ${BRIGHTNESS.toFixed(2)} * mix(
      _sparkleLayer(worldXZ, viewDir, size),
      _sparkleLayer(worldXZ, viewDir, size * 2.0), fract(level));
  }
`;
