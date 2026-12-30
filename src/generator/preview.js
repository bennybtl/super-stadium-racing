import { Track } from "../world/track.js";
import { expandPolyline } from "../utils/polyline-utils.js";

const SIZE = 380; // px along the longer side
const COLORS = {
  asphalt: [70, 72, 78], packed_dirt: [150, 100, 62], loamy_dirt: [95, 62, 40], loose_dirt: [185, 130, 82],
  mud: [70, 48, 30], water: [50, 90, 190], rocky: [140, 135, 130], grass: [60, 120, 45], weedy_grass: [95, 125, 60],
};

/** Draws a track from above, +Z up: its ground, lit from the top left, with the walls and start line. */
export function drawTrackPreview(canvas, trackJson) {
  canvas.width = canvas.height = SIZE;
  if (!trackJson) return;
  const ctx = canvas.getContext("2d");
  const track = Track.fromJSON(JSON.stringify(trackJson));
  const { width, depth } = track;
  const scale = SIZE / Math.max(width, depth);
  const left = (SIZE - width * scale) / 2, top = (SIZE - depth * scale) / 2;
  const toCanvas = ({ x, z }) => [left + (x + width / 2) * scale, top + (depth / 2 - z) * scale];

  const heights = Array.from({ length: depth + 1 }, (_, row) =>
    Array.from({ length: width + 1 }, (_, col) => track.getHeightAt(col - width / 2, depth / 2 - row)));
  const image = ctx.createImageData(width, depth);
  for (let row = 0; row < depth; row++) {
    for (let col = 0; col < width; col++) {
      const x = col + 0.5 - width / 2, z = depth / 2 - row - 0.5;
      const [r, g, b] = COLORS[track.getTerrainTypeAt(x, z)?.name ?? trackJson.defaultTerrainType] ?? COLORS.packed_dirt;
      const slope = heights[row][col + 1] + heights[row + 1][col] - 2 * heights[row][col];
      const light = Math.max(0.35, Math.min(1.6, 1 + slope * 0.7));
      image.data.set([r * light, g * light, b * light, 255], (row * width + col) * 4);
    }
  }
  const ground = document.createElement("canvas");
  ground.width = width;
  ground.height = depth;
  ground.getContext("2d").putImageData(image, 0, 0);
  ctx.drawImage(ground, left, top, width * scale, depth * scale);

  const stroke = (points, color, lineWidth, closed = false) => {
    ctx.beginPath();
    for (const p of points) ctx.lineTo(...toCanvas(p));
    if (closed) ctx.closePath();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  };
  for (const wall of trackJson.features.filter(({ type }) => type === "polyWall")) {
    stroke(expandPolyline(wall.points, wall.closed), "#fff", 2, wall.closed);
  }
  const start = trackJson.features.filter(({ type }) => type === "checkpoint")
    .reduce((a, b) => (b.checkpointNumber > a.checkpointNumber ? b : a));
  const dx = Math.cos(start.heading) * start.width / 2, dz = -Math.sin(start.heading) * start.width / 2;
  const { centerX, centerZ } = start;
  stroke([{ x: centerX - dx, z: centerZ - dz }, { x: centerX + dx, z: centerZ + dz }], "#e02020", 3);
}
