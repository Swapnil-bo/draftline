import { defineConfig } from "drizzle-kit";

// `pnpm db:generate` turns schema.ts into a SQL file under ./drizzle. It needs no database.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
