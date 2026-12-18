/**
 * Crediting a paid intent. Every path that learns of a payment (webhook, reconciliation read) comes
 * here, and the credit, the intent change and the ledger posting happen in one transaction under the
 * intent's row lock. The credit's unique key is the intent ID, so however many times a payment is
 * reported it is credited once.
 */
import { eq } from "drizzle-orm";
import type { Transaction } from "../db/client.ts";
import { credits, paymentIntents } from "../db/schema.ts";
import type { PaidNotification } from "../provider/types.ts";
import type { StorefrontContext } from "./context.ts";
import { accounts, post } from "./ledger.ts";

export type CreditSource = "webhook" | "reconciliation" | "seeded_defect";

export type SettlementOutcome =
  | "credited"
  | "duplicate"
  | "unknown_link"
  | "amount_mismatch"
  | "contradiction"
  | "held_for_review";

export type PaidReport = Readonly<{
  notification: PaidNotification;
  source: CreditSource;
  inboxId: string | null;
}>;

type IntentRow = typeof paymentIntents.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Finds and locks the intent a provider link names. The link ID is what the provider returned at
 * creation; a link ID equal to the intent's own ID (the idempotency key Storefront sent) is also
 * accepted, because the MandateOps test provider echoes the key there. Attribution never comes
 * from tenant data in the payload.
 */
async function lockIntentForLink(tx: Transaction, linkId: string): Promise<IntentRow | undefined> {
  const [byLink] = await tx
    .select()
    .from(paymentIntents)
    .where(eq(paymentIntents.providerLinkId, linkId))
    .for("update");
  if (byLink !== undefined || !UUID.test(linkId)) return byLink;
  const [byKey] = await tx
    .select()
    .from(paymentIntents)
    .where(eq(paymentIntents.id, linkId))
    .for("update");
  return byKey;
}

async function markReview(
  tx: Transaction,
  intent: IntentRow,
  reason: string,
  now: Date,
): Promise<void> {
  await tx
    .update(paymentIntents)
    .set({ status: "review_required", reviewReason: reason, updatedAt: now })
    .where(eq(paymentIntents.id, intent.id));
}

/** Writes one credit and its posting; false when the credit key was already used. */
export async function writeCredit(
  context: StorefrontContext,
  tx: Transaction,
  intent: IntentRow,
  report: PaidReport,
): Promise<boolean> {
  const repeatable = context.seededDefect === "credit_every_delivery";
  const creditKey = repeatable ? `${intent.id}:${report.inboxId ?? context.newId()}` : intent.id;
  const creditId = context.newId();
  const inserted = await tx
    .insert(credits)
    .values({
      id: creditId,
      tenantId: intent.tenantId,
      intentId: intent.id,
      creditKey,
      providerPaymentId: report.notification.providerPaymentId,
      amountMinor: report.notification.amountMinor,
      currency: intent.currency,
      source: report.source,
      inboxId: report.inboxId,
    })
    .onConflictDoNothing()
    .returning({ id: credits.id });
  if (inserted.length === 0) return false;
  await post(
    tx,
    {
      id: context.newId(),
      tenantId: intent.tenantId,
      postKey: `credit:${creditKey}`,
      kind: "credit",
      currency: intent.currency,
      legs: [
        {
          account: accounts.providerBalance(context.collections.name),
          side: "debit",
          amountMinor: report.notification.amountMinor,
        },
        {
          account: accounts.customerReceipts,
          side: "credit",
          amountMinor: report.notification.amountMinor,
        },
      ],
    },
    context.newId,
  );
  await tx
    .update(paymentIntents)
    .set({
      status: "paid",
      paidMinor: report.notification.amountMinor,
      providerPaymentId: report.notification.providerPaymentId,
      updatedAt: context.now(),
    })
    .where(eq(paymentIntents.id, intent.id));
  return true;
}

export async function applyPaid(
  context: StorefrontContext,
  tx: Transaction,
  report: PaidReport,
): Promise<SettlementOutcome> {
  const intent = await lockIntentForLink(tx, report.notification.linkId);
  if (intent === undefined) return "unknown_link";
  const { providerPaymentId, amountMinor } = report.notification;
  if (intent.providerPaymentId !== null && intent.providerPaymentId !== providerPaymentId) {
    await markReview(tx, intent, "second_payment_for_link", context.now());
    return "contradiction";
  }
  if (amountMinor !== intent.amountMinor) {
    await markReview(tx, intent, "paid_amount_differs", context.now());
    return "amount_mismatch";
  }
  if (intent.status === "review_required") return "held_for_review";
  if (intent.status === "paid" && context.seededDefect !== "credit_every_delivery")
    return "duplicate";
  return (await writeCredit(context, tx, intent, report)) ? "credited" : "duplicate";
}
