import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": import.meta.dirname },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Integration suites share one Postgres database, so files must not run concurrently.
    fileParallelism: false,
    testTimeout: 30_000,
    // Every integration file's beforeAll drops the schema and re-applies every migration, so the
    // cost of a full run grows with the number of migrations times the number of files. At 22
    // migrations and 48 files the slowest reset began exceeding 120s late in a run while passing
    // in 28s on its own. Raised rather than worked around; if it is hit again the reset itself
    // needs rethinking (a template database would make it constant), not another increment.
    hookTimeout: 240_000,
  },
});
