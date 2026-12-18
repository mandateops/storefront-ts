import { defineConfig } from "drizzle-kit";

/** Migration generation only: `bun run db:generate` writes SQL from `src/db/schema.ts`. */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
