import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Test against the CRDT's source, so a stale dist/ can never hide or invent a failure.
    alias: { "@draftline/crdt": fileURLToPath(new URL("../crdt/src/index.ts", import.meta.url)) },
  },
});
