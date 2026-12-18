/**
 * Builds a real Storefront (handler, domain, Postgres) against the Stitch Express stand-in, with
 * service accounts in two tenants. Each test starts from an empty database.
 */
import { randomUUID } from "node:crypto";
import { serviceAccounts, staticDirectory } from "../../src/auth.ts";
import type { RefundUnknownPolicy, SeededDefect } from "../../src/config.ts";
import { openDatabase } from "../../src/db/client.ts";
import type { Database } from "../../src/db/client.ts";
import { applyMigrations } from "../../src/db/migrate.ts";
import * as schema from "../../src/db/schema.ts";
import type { StorefrontContext } from "../../src/domain/context.ts";
import { createHandler } from "../../src/http/server.ts";
import type { Handler } from "../../src/http/server.ts";
import { stitchExpressClient } from "../../src/provider/stitchExpress.ts";
import { svixSignature } from "../../src/provider/svix.ts";
import { startStitchStandIn } from "./stitchStandIn.ts";
import type { StandIn } from "./stitchStandIn.ts";

export const WEBHOOK_SECRET = `whsec_${Buffer.from("storefront-test-webhook-key-0123").toString("base64")}`;

export const TENANT_A = "tenant-a";
export const TENANT_B = "tenant-b";

export type Role = "client" | "operator" | "viewer" | "otherClient" | "otherOperator";

const TOKENS: Readonly<Record<Role, string>> = {
  client: "token-a-client-0123456789abcdef",
  operator: "token-a-operator-0123456789abcd",
  viewer: "token-a-viewer-0123456789abcdef",
  otherClient: "token-b-client-0123456789abcdef",
  otherOperator: "token-b-operator-0123456789abcd",
};

export type HarnessOptions = Readonly<{
  seededDefect?: SeededDefect;
  refundUnknownPolicy?: RefundUnknownPolicy;
  timeoutMs?: number;
}>;

export type Reply = Readonly<{ status: number; body: Record<string, unknown> }>;

export type CallOptions = Readonly<{ body?: unknown; key?: string }>;

export type Harness = Readonly<{
  context: StorefrontContext;
  db: Database;
  stitch: StandIn;
  handler: Handler;
  call: (role: Role, method: string, path: string, options?: CallOptions) => Promise<Reply>;
  /** Delivers a signed `payment.paid` for the link, as Stitch Express would. */
  deliverPaid: (delivery: PaidDelivery) => Promise<number>;
  /** Moves the harness clock forward. */
  advance: (milliseconds: number) => void;
  close: () => Promise<void>;
}>;

export type PaidDelivery = Readonly<{
  linkId: string;
  paymentId: string;
  amount: number;
  messageId?: string;
  signedAt?: number;
  secret?: string;
  rawBody?: string;
}>;

const testDatabaseUrl = (): string => {
  const url = process.env["TEST_DATABASE_URL"];
  if (url === undefined) throw new Error("TEST_DATABASE_URL is required for integration tests");
  return url;
};

let migrated = false;

/** Deletes every row, children first, so each test starts empty. */
async function emptyDatabase(db: Database): Promise<void> {
  await db.delete(schema.ledgerEntries);
  await db.delete(schema.ledgerTransactions);
  await db.delete(schema.webhookDeliveries);
  await db.delete(schema.credits);
  await db.delete(schema.webhookInbox);
  await db.delete(schema.refundAttempts);
  await db.delete(schema.refunds);
  await db.delete(schema.commandRecords);
  await db.delete(schema.paymentIntents);
  await db.delete(schema.tenants);
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const { db, close } = openDatabase(testDatabaseUrl(), 20);
  if (!migrated) {
    await applyMigrations(db);
    migrated = true;
  }
  await emptyDatabase(db);
  await db.insert(schema.tenants).values([{ id: TENANT_A }, { id: TENANT_B }]);
  const stitch = startStitchStandIn();
  let offsetMs = 0;
  const now = () => new Date(Date.now() + offsetMs);
  const client = stitchExpressClient(
    {
      baseUrl: stitch.url,
      clientId: "test-storefront",
      clientSecret: stitch.secret,
      timeoutMs: options.timeoutMs ?? 2000,
    },
    () => now().getTime(),
  );
  const context: StorefrontContext = {
    db,
    collections: client,
    refunds: client,
    now,
    newId: randomUUID,
    timing: {
      leaseMs: 3000,
      retryDelayMs: 1000,
      maxAttempts: 3,
      maxInboxAttempts: 3,
      batchSize: 50,
    },
    refundUnknownPolicy: options.refundUnknownPolicy ?? "review",
    seededDefect: options.seededDefect ?? "none",
  };
  const directory = staticDirectory([
    ...serviceAccounts(TENANT_A, {
      client: TOKENS.client,
      operator: TOKENS.operator,
      viewer: TOKENS.viewer,
    }),
    ...serviceAccounts(TENANT_B, {
      client: TOKENS.otherClient,
      operator: TOKENS.otherOperator,
      viewer: "token-b-viewer-0123456789abcdef",
    }),
  ]);
  const handler = createHandler({
    context,
    directory,
    webhook: { secret: WEBHOOK_SECRET, toleranceSeconds: 300, maxBytes: 65_536 },
    nowUnixSeconds: () => Math.floor(now().getTime() / 1000),
    ready: async () => true,
  });

  const call: Harness["call"] = async (role, method, path, callOptions = {}) => {
    const headers: Record<string, string> = { authorization: `Bearer ${TOKENS[role]}` };
    if (callOptions.body !== undefined) headers["content-type"] = "application/json";
    if (callOptions.key !== undefined) headers["idempotency-key"] = callOptions.key;
    const response = await handler(
      new Request(`http://storefront${path}`, {
        method,
        headers,
        ...(callOptions.body === undefined ? {} : { body: JSON.stringify(callOptions.body) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  const deliverPaid: Harness["deliverPaid"] = async (delivery) => {
    const rawBody =
      delivery.rawBody ??
      JSON.stringify({
        id: delivery.paymentId,
        status: "PAID",
        amount: delivery.amount,
        type: "LINK",
        linkId: delivery.linkId,
        consentId: null,
        subscriptionId: null,
        terminalSessionId: null,
      });
    const messageId = delivery.messageId ?? `msg_${delivery.paymentId}`;
    const signedAt = String(delivery.signedAt ?? Math.floor(now().getTime() / 1000));
    const signature = svixSignature(
      delivery.secret ?? WEBHOOK_SECRET,
      messageId,
      signedAt,
      rawBody,
    );
    const response = await handler(
      new Request("http://storefront/v1/webhooks/stitch-express", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": messageId,
          "svix-timestamp": signedAt,
          "svix-signature": `v1,${signature}`,
        },
        body: rawBody,
      }),
    );
    return response.status;
  };

  return {
    context,
    db,
    stitch,
    handler,
    call,
    deliverPaid,
    advance: (milliseconds) => {
      offsetMs += milliseconds;
    },
    close: async () => {
      await stitch.stop();
      await close();
    },
  };
}

export const intentBody = (reference: string, amountMinor = "10000") => ({
  merchantReference: reference,
  payerName: "Thandi Payer",
  amountMinor,
  currency: "ZAR",
});

export const newKey = (): string => `key-${randomUUID()}`;
