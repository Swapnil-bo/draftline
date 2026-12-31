import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (name: string) =>
  fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    // Test against package sources, so a stale dist/ can never hide or invent a failure.
    alias: { "@draftline/crdt": source("crdt"), "@draftline/shared": source("shared") },
  },
  test: {
    // Integration tests share one test database, so test files run one after another.
    fileParallelism: false,
  },
});
