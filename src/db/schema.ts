/**
 * Every table Storefront owns. Amounts are integer minor units held as `bigint` and read as BigInt.
 * Each uniqueness rule that keeps money correct is a database constraint, not only a code path.
 */
import {
  bigint,
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const minor = (name: string) => bigint(name, { mode: "bigint" });
const instant = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const tenants = pgTable("tenants", {
  id: text("id").primaryKey(),
  createdAt: instant("created_at").notNull().defaultNow(),
});

/** One row per accepted state-changing command: replays answer from the resource it names. */
export const commandRecords = pgTable(
  "command_records",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    route: text("route").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    caller: text("caller").notNull(),
    requestDigest: text("request_digest").notNull(),
    resourceId: uuid("resource_id").notNull(),
    createdAt: instant("created_at").notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.route, table.idempotencyKey] })],
);

export const intentStatus = pgEnum("intent_status", [
  "creating",
  "open",
  "paid",
  "cancelled",
  "expired",
  "review_required",
]);

/**
 * A request to be paid. `refundedMinor` counts every refund not definitely refused, so a refund in
 * flight or of unknown outcome keeps its share of the payment reserved.
 */
export const paymentIntents = pgTable(
  "payment_intents",
  {
    id: uuid("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    merchantReference: text("merchant_reference").notNull(),
    payerName: text("payer_name").notNull(),
    currency: text("currency").notNull(),
    amountMinor: minor("amount_minor").notNull(),
    status: intentStatus("status").notNull(),
    providerLinkId: text("provider_link_id"),
    providerLinkUrl: text("provider_link_url"),
    providerPaymentId: text("provider_payment_id"),
    paidMinor: minor("paid_minor").notNull(),
    refundedMinor: minor("refunded_minor").notNull(),
    createAttempts: integer("create_attempts").notNull().default(0),
    nextAttemptAt: instant("next_attempt_at"),
    reviewReason: text("review_reason"),
    createdAt: instant("created_at").notNull().defaultNow(),
    updatedAt: instant("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("payment_intents_tenant_reference").on(table.tenantId, table.merchantReference),
    uniqueIndex("payment_intents_link").on(table.providerLinkId),
    uniqueIndex("payment_intents_payment").on(table.providerPaymentId),
    index("payment_intents_due").on(table.status, table.nextAttemptAt),
  ],
);

export const creditSource = pgEnum("credit_source", ["webhook", "reconciliation", "seeded_defect"]);

/**
 * The merchant's record that a customer paid. `creditKey` is the intent's ID, so a second credit of
 * one intent violates the unique index whatever path tries it.
 */
export const credits = pgTable(
  "credits",
  {
    id: uuid("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    intentId: uuid("intent_id")
      .notNull()
      .references(() => paymentIntents.id),
    creditKey: text("credit_key").notNull(),
    providerPaymentId: text("provider_payment_id"),
    amountMinor: minor("amount_minor").notNull(),
    currency: text("currency").notNull(),
    source: creditSource("source").notNull(),
    inboxId: uuid("inbox_id"),
    createdAt: instant("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("credits_key").on(table.creditKey),
    index("credits_intent").on(table.intentId),
  ],
);

export const refundStatus = pgEnum("refund_status", [
  "pending",
  "submitting",
  "processed",
  "failed",
  "outcome_unknown",
  "review_required",
]);

/** One refund of one paid intent. `providerKey` is fixed at creation and reused on every attempt. */
export const refunds = pgTable(
  "refunds",
  {
    id: uuid("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    intentId: uuid("intent_id")
      .notNull()
      .references(() => paymentIntents.id),
    amountMinor: minor("amount_minor").notNull(),
    currency: text("currency").notNull(),
    reason: text("reason").notNull(),
    status: refundStatus("status").notNull(),
    providerKey: text("provider_key").notNull(),
    providerRefundId: text("provider_refund_id"),
    attempts: integer("attempts").notNull().default(0),
    everUnknown: boolean("ever_unknown").notNull().default(false),
    leaseUntil: instant("lease_until"),
    nextAttemptAt: instant("next_attempt_at"),
    reviewReason: text("review_reason"),
    createdAt: instant("created_at").notNull().defaultNow(),
    updatedAt: instant("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("refunds_provider_refund").on(table.providerRefundId),
    index("refunds_intent").on(table.intentId),
    index("refunds_due").on(table.status, table.nextAttemptAt),
  ],
);

/** Every provider key a refund was sent under, so a changed key is visible in its history. */
export const refundAttempts = pgTable(
  "refund_attempts",
  {
    refundId: uuid("refund_id")
      .notNull()
      .references(() => refunds.id),
    attempt: integer("attempt").notNull(),
    providerKey: text("provider_key").notNull(),
    outcome: text("outcome"),
    startedAt: instant("started_at").notNull().defaultNow(),
    endedAt: instant("ended_at"),
  },
  (table) => [primaryKey({ columns: [table.refundId, table.attempt] })],
);

export const inboxStatus = pgEnum("inbox_status", ["pending", "applied", "ignored", "parked"]);

/**
 * Verified provider notifications, stored before they are acknowledged. `dedupeKey` is the
 * provider's message identifier, which stays the same across redeliveries.
 */
export const webhookInbox = pgTable(
  "webhook_inbox",
  {
    id: uuid("id").primaryKey(),
    provider: text("provider").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    messageId: text("message_id").notNull(),
    body: text("body").notNull(),
    status: inboxStatus("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    outcome: text("outcome"),
    receivedAt: instant("received_at").notNull().defaultNow(),
    appliedAt: instant("applied_at"),
  },
  (table) => [
    uniqueIndex("webhook_inbox_dedupe").on(table.provider, table.dedupeKey),
    index("webhook_inbox_pending").on(table.status, table.receivedAt),
  ],
);

/** Every delivery received, including duplicates the inbox absorbed. */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey(),
    inboxId: uuid("inbox_id")
      .notNull()
      .references(() => webhookInbox.id),
    signedAtUnixSeconds: bigint("signed_at", { mode: "number" }).notNull(),
    receivedAt: instant("received_at").notNull().defaultNow(),
  },
  (table) => [index("webhook_deliveries_inbox").on(table.inboxId)],
);

export const ledgerSide = pgEnum("ledger_side", ["debit", "credit"]);

export const ledgerTransactions = pgTable(
  "ledger_transactions",
  {
    id: uuid("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    postKey: text("post_key").notNull(),
    kind: text("kind").notNull(),
    currency: text("currency").notNull(),
    createdAt: instant("created_at").notNull().defaultNow(),
  },
  (table) => [uniqueIndex("ledger_transactions_post_key").on(table.tenantId, table.postKey)],
);

export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: uuid("id").primaryKey(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => ledgerTransactions.id),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    account: text("account").notNull(),
    side: ledgerSide("side").notNull(),
    amountMinor: minor("amount_minor").notNull(),
  },
  (table) => [
    index("ledger_entries_transaction").on(table.transactionId),
    index("ledger_entries_account").on(table.tenantId, table.account),
  ],
);
