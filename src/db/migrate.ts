/** Applies the generated migrations in `drizzle/` and reports whether the schema is current. */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { count } from "drizzle-orm";
import { pgSchema, serial, text } from "drizzle-orm/pg-core";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { z } from "zod";
import type { Database } from "./client.ts";

const MIGRATIONS_FOLDER = resolve(import.meta.dir, "../../drizzle");

/** Drizzle's own bookkeeping table, read to compare the applied count with the bundled one. */
const applied = pgSchema("drizzle").table("__drizzle_migrations", {
  id: serial("id").primaryKey(),
  hash: text("hash").notNull(),
});

const journalSchema = z.object({ entries: z.array(z.object({ tag: z.string() })) });

export async function applyMigrations(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}

async function bundledMigrationCount(): Promise<number> {
  const text = await readFile(resolve(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf8");
  return journalSchema.parse(JSON.parse(text)).entries.length;
}

/** True when the database holds exactly the migrations this build was made with. */
export async function schemaIsCurrent(db: Database): Promise<boolean> {
  try {
    const [row] = await db.select({ total: count() }).from(applied);
    return row?.total === (await bundledMigrationCount());
  } catch {
    return false;
  }
}
