import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    cli: "src/cli.ts",
    index: "src/index.ts",
    // Loaded only by `clamux remote ...` (dynamic import); a separate entry so tests can import it from dist/.
    // The test-only module (fixed ephemerals) is never built here: see tsup.test.config.ts.
    "remote/noise": "src/remote/noise/index.ts",
    // Usage metrics internals, for the tests (the CLI loads them lazily).
    usage: "src/usage/index.ts",
    // The pipeline tab's text view (wrap and sideways scroll), for the tests.
    "pipeline-text": "src/pipeline/textview.ts",
    // What the pipeline tab shows of a task (table columns, progress, stages), for the tests.
    "pipeline-view": "src/pipeline/view.ts",
    // The markdown renderer of the agents' texts, for the tests.
    "pipeline-markdown": "src/pipeline/markdown.ts",
  },
  format: ["esm"],
  target: "node20",
  splitting: true, // keeps the TUI (react/ink) in a lazily-imported chunk so `clamux hook` starts fast
  clean: true,
  banner: { js: "#!/usr/bin/env node" },
});
