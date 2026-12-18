/**
 * The durable webhook inbox. A verified delivery is stored before it is acknowledged; applying it is
 * a separate step that can repeat safely, because crediting is idempotent. Deliveries of one
 * provider message share one inbox row, and every delivery is still recorded.
 */
import { and, asc, eq } from "drizzle-orm";
import { webhookDeliveries, webhookInbox } from "../db/schema.ts";
import { parsePaidNotification } from "../provider/stitchExpress.ts";
import type { StorefrontContext } from "./context.ts";
import { applyPaid } from "./settlement.ts";

export type Delivery = Readonly<{
  provider: string;
  messageId: string;
  signedAtUnixSeconds: number;
  rawBody: string;
}>;

/** Stores one verified delivery and returns its inbox row. */
export async function storeDelivery(
  context: StorefrontContext,
  delivery: Delivery,
): Promise<string> {
  const dedupeKey =
    context.seededDefect === "credit_every_delivery"
      ? `${delivery.messageId}:${context.newId()}`
      : delivery.messageId;
  return context.db.transaction(async (tx) => {
    await tx
      .insert(webhookInbox)
      .values({
        id: context.newId(),
        provider: delivery.provider,
        dedupeKey,
        messageId: delivery.messageId,
        body: delivery.rawBody,
        status: "pending",
      })
      .onConflictDoNothing();
    const [row] = await tx
      .select({ id: webhookInbox.id })
      .from(webhookInbox)
      .where(
        and(eq(webhookInbox.provider, delivery.provider), eq(webhookInbox.dedupeKey, dedupeKey)),
      );
    if (row === undefined) throw new Error("inbox row missing after insert");
    await tx.insert(webhookDeliveries).values({
      id: context.newId(),
      inboxId: row.id,
      signedAtUnixSeconds: delivery.signedAtUnixSeconds,
    });
    return row.id;
  });
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

/**
 * Applies one pending inbox row under its row lock (skipping rows another worker holds). A body
 * that is not a link payment is ignored; an unknown link is parked for a person; a failure is
 * retried and parked after the configured number of attempts.
 */
export async function applyInboxRow(context: StorefrontContext, inboxId: string): Promise<void> {
  try {
    await context.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(webhookInbox)
        .where(and(eq(webhookInbox.id, inboxId), eq(webhookInbox.status, "pending")))
        .for("update", { skipLocked: true });
      if (row === undefined) return;
      const notification = parsePaidNotification(parseJson(row.body));
      const outcome =
        notification === null
          ? "not_a_link_payment"
          : await applyPaid(context, tx, { notification, source: "webhook", inboxId: row.id });
      const status =
        outcome === "not_a_link_payment"
          ? "ignored"
          : outcome === "unknown_link"
            ? "parked"
            : "applied";
      await tx
        .update(webhookInbox)
        .set({ status, outcome, attempts: row.attempts + 1, appliedAt: context.now() })
        .where(eq(webhookInbox.id, row.id));
    });
  } catch (error: unknown) {
    await context.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(webhookInbox)
        .where(eq(webhookInbox.id, inboxId))
        .for("update");
      if (row?.status !== "pending") return;
      const attempts = row.attempts + 1;
      await tx
        .update(webhookInbox)
        .set({
          attempts,
          outcome: error instanceof Error ? error.name : "error",
          status: attempts >= context.timing.maxInboxAttempts ? "parked" : "pending",
        })
        .where(eq(webhookInbox.id, inboxId));
    });
  }
}

export async function pendingInboxRows(context: StorefrontContext): Promise<readonly string[]> {
  const rows = await context.db
    .select({ id: webhookInbox.id })
    .from(webhookInbox)
    .where(eq(webhookInbox.status, "pending"))
    .orderBy(asc(webhookInbox.receivedAt))
    .limit(context.timing.batchSize);
  return rows.map((row) => row.id);
}
