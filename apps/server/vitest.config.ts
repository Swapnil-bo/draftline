import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Integration tests share one test database, so test files run one after another.
    fileParallelism: false,
  },
});
