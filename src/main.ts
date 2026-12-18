/**
 * Process entry point. `serve` runs the API and the background worker; `migrate` applies the schema
 * and creates the bootstrap tenant; `probe` exits 0 when the local API is ready (for health checks).
 */
import { randomUUID } from "node:crypto";
import { serviceAccounts, staticDirectory } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./db/client.ts";
import { applyMigrations, schemaIsCurrent } from "./db/migrate.ts";
import { tenants } from "./db/schema.ts";
import type { StorefrontContext } from "./domain/context.ts";
import { createHandler } from "./http/server.ts";
import { stitchExpressClient } from "./provider/stitchExpress.ts";
import { runWorker } from "./worker.ts";

async function migrate(): Promise<void> {
  const url = process.env["DATABASE_URL"];
  if (url === undefined) throw new Error("DATABASE_URL is required");
  const { db, close } = openDatabase(url, 1);
  await applyMigrations(db);
  const tenant = process.env["STOREFRONT_BOOTSTRAP_TENANT"];
  if (tenant !== undefined && tenant !== "")
    await db.insert(tenants).values({ id: tenant }).onConflictDoNothing();
  await close();
}

async function probe(): Promise<void> {
  const port = process.env["PORT"] ?? "8080";
  const response = await fetch(`http://127.0.0.1:${port}/health/ready`, {
    signal: AbortSignal.timeout(2000),
  });
  process.exit(response.ok ? 0 : 1);
}

function serve(): void {
  const config = loadConfig(process.env);
  const { db } = openDatabase(config.databaseUrl);
  const stitch = stitchExpressClient(config.stitch);
  const context: StorefrontContext = {
    db,
    collections: stitch,
    refunds: stitch,
    now: () => new Date(),
    newId: randomUUID,
    timing: {
      leaseMs: config.worker.leaseMs,
      retryDelayMs: config.worker.retryDelayMs,
      maxAttempts: config.worker.maxAttempts,
      maxInboxAttempts: config.worker.maxInboxAttempts,
      batchSize: config.worker.batchSize,
    },
    refundUnknownPolicy: config.worker.refundUnknownPolicy,
    seededDefect: config.seededDefect,
  };
  const handler = createHandler({
    context,
    directory: staticDirectory(serviceAccounts(config.serviceTenant, config.tokens)),
    webhook: {
      secret: config.stitch.webhookSecret,
      toleranceSeconds: config.webhook.toleranceSeconds,
      maxBytes: config.webhook.maxBytes,
    },
    nowUnixSeconds: () => Math.floor(Date.now() / 1000),
    ready: () => schemaIsCurrent(db),
  });
  Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: 1_048_576,
    fetch: handler,
  });
  const stop = new AbortController();
  process.on("SIGTERM", () => {
    stop.abort();
  });
  void runWorker(context, config.worker, stop.signal);
  console.log(
    JSON.stringify({
      level: "info",
      message: "storefront listening",
      port: config.port,
      seededDefect: config.seededDefect,
      live: config.stitch.live,
    }),
  );
}

const command = process.argv[2] ?? "serve";
switch (command) {
  case "serve":
    serve();
    break;
  case "migrate":
    await migrate();
    break;
  case "probe":
    await probe();
    break;
  default:
    console.error(`unknown command ${command}; expected serve, migrate or probe`);
    process.exit(64);
}
