import { defineConfig } from "tsup";

// Test build (`npm run build:test` -> dist-test/, gitignored and outside `files`): the Noise module plus its
// test-only entry with fixed ephemeral keys, sharing one copy of the classes. Never part of the published package.
export default defineConfig({
  entry: { noise: "src/remote/noise/index.ts", "noise-testing": "src/remote/noise/testing.ts", remote: "src/remote/testing.ts", core: "src/testing.ts" },
  outDir: "dist-test",
  format: ["esm"],
  target: "node20",
  splitting: true,
  clean: true,
});
