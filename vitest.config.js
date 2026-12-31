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
    // CI runners are 4-5x slower than a dev machine; the default 5 s is too tight
    // for the tests that generate or build whole tracks.
    testTimeout: 20_000,
  },
});
