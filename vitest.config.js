import { defineConfig } from "vitest/config";

// Unit tests mostly cover pure-logic modules: grid math, polyline math,
// championship scoring, upgrade economy, colour coercion. A few run Babylon on
// its NullEngine with stubbed browser globals (editor-features.test.js).
// Rendering and physics are exercised by the app itself and the
// scripts/check-*.mjs suite.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.js"],
  },
});
