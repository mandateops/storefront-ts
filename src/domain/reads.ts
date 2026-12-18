/**
 * Read models. Every read is filtered by the caller's tenant and returns amounts as decimal strings
 * of minor units. A history is complete only when no list in it was cut at its bound.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Principal } from "../auth.ts";
import {
  credits,
  ledgerEntries,
  ledgerTransactions,
  paymentIntents,
  refundAttempts,
  refunds,
  webhookDeliveries,
  webhookInbox,
} from "../db/schema.ts";
import { formatMinor } from "../money.ts";
import type { StorefrontContext } from "./context.ts";
import type { IntentRow } from "./intents.ts";
import type { RefundRow } from "./refunds.ts";
import { failed, succeeded } from "./results.ts";
import type { Result } from "./results.ts";

/** Most rows of each kind one history returns; beyond it the history says it is incomplete. */
const HISTORY_LIMIT = 200;

export type IntentView = Readonly<{
  intentId: string;
  merchantReference: string;
  currency: string;
  amountMinor: string;
  status: string;
  paymentLinkUrl: string | null;
  paidMinor: string;
  reservedForRefundsMinor: string;
  refundableMinor: string;
  reviewReason: string | null;
}>;

export type RefundView = Readonly<{
  refundId: string;
  intentId: string;
  amountMinor: string;
  currency: string;
  reason: string;
  status: string;
  attempts: number;
  providerRefundId: string | null;
}>;

export function intentView(row: IntentRow): IntentView {
  return {
    intentId: row.id,
    merchantReference: row.merchantReference,
    currency: row.currency,
    amountMinor: formatMinor(row.amountMinor),
    status: row.status,
    paymentLinkUrl: row.providerLinkUrl,
    paidMinor: formatMinor(row.paidMinor),
    reservedForRefundsMinor: formatMinor(row.refundedMinor),
    refundableMinor: formatMinor(
      row.paidMinor > row.refundedMinor ? row.paidMinor - row.refundedMinor : 0n,
    ),
    reviewReason: row.reviewReason,
  };
}

export function refundView(row: RefundRow): RefundView {
  return {
    refundId: row.id,
    intentId: row.intentId,
    amountMinor: formatMinor(row.amountMinor),
    currency: row.currency,
    reason: row.reason,
    status: row.status,
    attempts: row.attempts,
    providerRefundId: row.providerRefundId,
  };
}

export type IntentHistory = Readonly<{
  complete: boolean;
  intent: IntentView;
  providerLinkId: string | null;
  providerPaymentId: string | null;
  credits: readonly Readonly<{
    creditId: string;
    amountMinor: string;
    source: string;
    providerPaymentId: string | null;
    inboxId: string | null;
  }>[];
  refunds: readonly Readonly<RefundView & { attemptKeys: readonly string[] }>[];
  notifications: readonly Readonly<{
    inboxId: string;
    messageId: string;
    status: string;
    outcome: string | null;
    deliveries: number;
  }>[];
  ledger: readonly Readonly<{
    postKey: string;
    kind: string;
    account: string;
    side: string;
    amountMinor: string;
  }>[];
}>;

export async function intentHistory(
  context: StorefrontContext,
  principal: Principal,
  intentId: string,
): Promise<Result<IntentHistory>> {
  const { db } = context;
  const [intent] = await db
    .select()
    .from(paymentIntents)
    .where(and(eq(paymentIntents.tenantId, principal.tenantId), eq(paymentIntents.id, intentId)));
  if (intent === undefined) return failed({ kind: "not_found" });
  const bound = HISTORY_LIMIT + 1;
  const creditRows = await db
    .select()
    .from(credits)
    .where(eq(credits.intentId, intent.id))
    .orderBy(asc(credits.createdAt))
    .limit(bound);
  const refundRows = await db
    .select()
    .from(refunds)
    .where(eq(refunds.intentId, intent.id))
    .orderBy(asc(refunds.createdAt))
    .limit(bound);
  const attemptRows =
    refundRows.length === 0
      ? []
      : await db
          .select()
          .from(refundAttempts)
          .where(
            inArray(
              refundAttempts.refundId,
              refundRows.map((row) => row.id),
            ),
          )
          .orderBy(asc(refundAttempts.attempt));
  const inboxIds = creditRows.flatMap((row) => (row.inboxId === null ? [] : [row.inboxId]));
  const inboxRows =
    inboxIds.length === 0
      ? []
      : await db.select().from(webhookInbox).where(inArray(webhookInbox.id, inboxIds)).limit(bound);
  const deliveryRows =
    inboxRows.length === 0
      ? []
      : await db
          .select({ inboxId: webhookDeliveries.inboxId })
          .from(webhookDeliveries)
          .where(
            inArray(
              webhookDeliveries.inboxId,
              inboxRows.map((row) => row.id),
            ),
          );
  const postKeys = [
    ...creditRows.map((row) => `credit:${row.creditKey}`),
    ...refundRows.map((row) => `refund:${row.id}`),
  ];
  const ledgerRows =
    postKeys.length === 0
      ? []
      : await db
          .select({
            postKey: ledgerTransactions.postKey,
            kind: ledgerTransactions.kind,
            account: ledgerEntries.account,
            side: ledgerEntries.side,
            amountMinor: ledgerEntries.amountMinor,
          })
          .from(ledgerEntries)
          .innerJoin(ledgerTransactions, eq(ledgerEntries.transactionId, ledgerTransactions.id))
          .where(
            and(
              eq(ledgerTransactions.tenantId, principal.tenantId),
              inArray(ledgerTransactions.postKey, postKeys),
            ),
          )
          .orderBy(asc(ledgerTransactions.createdAt))
          .limit(bound * 2);
  const complete = creditRows.length <= HISTORY_LIMIT && refundRows.length <= HISTORY_LIMIT;
  return succeeded({
    complete,
    intent: intentView(intent),
    providerLinkId: intent.providerLinkId,
    providerPaymentId: intent.providerPaymentId,
    credits: creditRows.slice(0, HISTORY_LIMIT).map((row) => ({
      creditId: row.id,
      amountMinor: formatMinor(row.amountMinor),
      source: row.source,
      providerPaymentId: row.providerPaymentId,
      inboxId: row.inboxId,
    })),
    refunds: refundRows.slice(0, HISTORY_LIMIT).map((row) => ({
      ...refundView(row),
      attemptKeys: attemptRows
        .filter((attempt) => attempt.refundId === row.id)
        .map((attempt) => attempt.providerKey),
    })),
    notifications: inboxRows.map((row) => ({
      inboxId: row.id,
      messageId: row.messageId,
      status: row.status,
      outcome: row.outcome,
      deliveries: deliveryRows.filter((delivery) => delivery.inboxId === row.id).length,
    })),
    ledger: ledgerRows.map((row) => ({ ...row, amountMinor: formatMinor(row.amountMinor) })),
  });
}
