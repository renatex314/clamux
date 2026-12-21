import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    core: "src/testing.ts", pipeline: "src/pipeline/testing.ts" },
  outDir: "dist-test",
  format: ["esm"],
  target: "node20",
  splitting: true,
  clean: true,
});
