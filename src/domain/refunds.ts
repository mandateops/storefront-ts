/**
 * Refunds of a paid intent. A refund is admitted under the intent's row lock, which serialises it
 * against every other refund of that payment: the amount reserved by refunds not definitely refused
 * never exceeds what was paid. The provider key is fixed when the refund is admitted and reused on
 * every attempt, and an attempt whose outcome is unknown keeps its amount reserved.
 */
import { and, eq, inArray, lte } from "drizzle-orm";
import type { Principal } from "../auth.ts";
import type { Transaction } from "../db/client.ts";
import { paymentIntents, refundAttempts, refunds } from "../db/schema.ts";
import { addMinor, subtractMinor, toMinor } from "../money.ts";
import type { MinorUnits } from "../money.ts";
import type { RefundOutcome } from "../provider/types.ts";
import { later, noDeadline } from "./context.ts";
import type { StorefrontContext } from "./context.ts";
import { claimCommand, requestDigest } from "./commands.ts";
import type { CommandRequest } from "./intents.ts";
import { accounts, post } from "./ledger.ts";
import { Rejection, failed, rejectable, succeeded } from "./results.ts";
import type { Result } from "./results.ts";

export const REFUND_REASONS = ["DUPLICATE", "FRAUDULENT", "REQUESTED_BY_USER"] as const;

export type RefundReason = (typeof REFUND_REASONS)[number];

export type RefundInput = Readonly<{
  intentId: string;
  amountMinor: MinorUnits;
  reason: RefundReason;
}>;

export type RefundRow = typeof refunds.$inferSelect;

export const REFUND_ROUTE = "POST /v1/payment-intents/{id}/refunds";

export async function requestRefund(
  context: StorefrontContext,
  request: CommandRequest<RefundInput>,
): Promise<Result<RefundRow>> {
  const { principal, input } = request;
  const refundId = context.newId();
  const admitted = await rejectable(() =>
    context.db.transaction(async (tx) => {
      const claim = await claimCommand(
        tx,
        {
          tenantId: principal.tenantId,
          route: REFUND_ROUTE,
          idempotencyKey: request.idempotencyKey,
          caller: principal.subject,
          requestDigest: requestDigest([
            ["intentId", input.intentId],
            ["amountMinor", input.amountMinor.toString()],
            ["reason", input.reason],
          ]),
        },
        refundId,
      );
      if (claim.kind === "conflict")
        throw new Rejection({ kind: "conflict", reason: "idempotency_key_reused" });
      if (claim.kind === "replay") return succeeded(claim.resourceId);
      const [intent] = await tx
        .select()
        .from(paymentIntents)
        .where(
          and(
            eq(paymentIntents.tenantId, principal.tenantId),
            eq(paymentIntents.id, input.intentId),
          ),
        )
        .for("update");
      if (intent === undefined) throw new Rejection({ kind: "not_found" });
      if (intent.status !== "paid" || intent.providerPaymentId === null) {
        throw new Rejection({ kind: "conflict", reason: "not_paid" });
      }
      const reserved = addMinor(intent.refundedMinor, input.amountMinor);
      if (reserved > intent.paidMinor && context.seededDefect !== "refund_without_balance_check") {
        throw new Rejection({ kind: "conflict", reason: "exceeds_refundable_amount" });
      }
      await tx
        .update(paymentIntents)
        .set({ refundedMinor: reserved, updatedAt: context.now() })
        .where(eq(paymentIntents.id, intent.id));
      await tx.insert(refunds).values({
        id: refundId,
        tenantId: principal.tenantId,
        intentId: intent.id,
        amountMinor: input.amountMinor,
        currency: intent.currency,
        reason: input.reason,
        status: "pending",
        providerKey: refundId,
        nextAttemptAt: later(context, context.timing.leaseMs),
      });
      return succeeded(refundId, true);
    }),
  );
  if (!admitted.ok) return admitted;
  if (admitted.created) await dispatchRefund(context, refundId, true);
  const row = await loadRefund(context, principal, admitted.value);
  return row === undefined ? failed({ kind: "not_found" }) : succeeded(row, admitted.created);
}

async function loadRefund(
  context: StorefrontContext,
  principal: Principal,
  refundId: string,
): Promise<RefundRow | undefined> {
  const [row] = await context.db
    .select()
    .from(refunds)
    .where(and(eq(refunds.tenantId, principal.tenantId), eq(refunds.id, refundId)));
  return row;
}

/** Whether an attempt of unknown outcome is sent again; the seeded defect always resends. */
const retriesUnknown = (context: StorefrontContext): boolean =>
  context.refundUnknownPolicy === "retry_same_key" ||
  context.seededDefect === "refund_retry_fresh_key";

type ClaimedAttempt = Readonly<{
  refund: RefundRow;
  attempt: number;
  providerKey: string;
  providerPaymentId: string;
}>;

/** Claims a refund for one attempt under a lease; undefined when it is not due or not sendable. */
async function claimAttempt(
  context: StorefrontContext,
  refundId: string,
  immediately: boolean,
): Promise<ClaimedAttempt | undefined> {
  return context.db.transaction(async (tx) => {
    const [refund] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for("update");
    if (refund === undefined) return undefined;
    const sendable =
      refund.status === "pending" ||
      (refund.status === "outcome_unknown" && retriesUnknown(context));
    const due = refund.nextAttemptAt === null || refund.nextAttemptAt <= context.now();
    if (!sendable || (!immediately && !due)) return undefined;
    const [intent] = await tx
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, refund.intentId));
    if (intent?.providerPaymentId == null) return undefined;
    const attempt = refund.attempts + 1;
    const providerKey =
      context.seededDefect === "refund_retry_fresh_key" ? context.newId() : refund.providerKey;
    await tx
      .update(refunds)
      .set({
        status: "submitting",
        attempts: attempt,
        providerKey,
        leaseUntil: later(context, context.timing.leaseMs),
        updatedAt: context.now(),
      })
      .where(eq(refunds.id, refundId));
    await tx.insert(refundAttempts).values({ refundId, attempt, providerKey });
    return { refund, attempt, providerKey, providerPaymentId: intent.providerPaymentId };
  });
}

async function release(
  context: StorefrontContext,
  tx: Transaction,
  refund: RefundRow,
): Promise<void> {
  const [intent] = await tx
    .select()
    .from(paymentIntents)
    .where(eq(paymentIntents.id, refund.intentId))
    .for("update");
  if (intent === undefined) return;
  await tx
    .update(paymentIntents)
    .set({
      refundedMinor: subtractMinor(intent.refundedMinor, refund.amountMinor),
      updatedAt: context.now(),
    })
    .where(eq(paymentIntents.id, intent.id));
}

async function settleAttempt(
  context: StorefrontContext,
  claimed: ClaimedAttempt,
  outcome: RefundOutcome,
): Promise<void> {
  await context.db.transaction(async (tx) => {
    await tx
      .update(refundAttempts)
      .set({ outcome: outcome.kind, endedAt: context.now() })
      .where(
        and(
          eq(refundAttempts.refundId, claimed.refund.id),
          eq(refundAttempts.attempt, claimed.attempt),
        ),
      );
    const [refund] = await tx
      .select()
      .from(refunds)
      .where(eq(refunds.id, claimed.refund.id))
      .for("update");
    if (refund === undefined) return;
    const current = refund.status === "submitting" && refund.attempts === claimed.attempt;
    const now = context.now();
    const update = (values: Partial<typeof refunds.$inferInsert>) =>
      tx
        .update(refunds)
        .set({ ...values, leaseUntil: null, updatedAt: now })
        .where(eq(refunds.id, refund.id));
    if (outcome.kind === "processed") {
      await update({ status: "processed", providerRefundId: outcome.providerRefundId });
      await post(
        tx,
        {
          id: context.newId(),
          tenantId: refund.tenantId,
          postKey: `refund:${refund.id}`,
          kind: "refund",
          currency: refund.currency,
          legs: [
            {
              account: accounts.customerReceipts,
              side: "debit",
              amountMinor: toMinor(refund.amountMinor),
            },
            {
              account: accounts.providerBalance(context.collections.name),
              side: "credit",
              amountMinor: toMinor(refund.amountMinor),
            },
          ],
        },
        context.newId,
      );
      return;
    }
    if (!current) return;
    const exhausted = refund.attempts >= context.timing.maxAttempts;
    switch (outcome.kind) {
      case "refused":
        if (refund.everUnknown) {
          await update({
            status: "review_required",
            reviewReason: `refused_after_unknown:${outcome.reason}`,
          });
        } else {
          await update({ status: "failed", reviewReason: outcome.reason });
          await release(context, tx, refund);
        }
        return;
      case "retryable":
        await update(
          exhausted
            ? { status: "review_required", reviewReason: `attempts_exhausted:${outcome.reason}` }
            : {
                status: refund.everUnknown ? "outcome_unknown" : "pending",
                nextAttemptAt: later(context, context.timing.retryDelayMs),
              },
        );
        return;
      case "unknown": {
        await update(
          retriesUnknown(context) && !exhausted
            ? {
                status: "outcome_unknown",
                everUnknown: true,
                nextAttemptAt: later(context, context.timing.retryDelayMs),
              }
            : {
                status: "review_required",
                everUnknown: true,
                reviewReason: `outcome_unknown:${outcome.reason}`,
              },
        );
        return;
      }
    }
  });
}

/** Sends one attempt of a refund if it is due, and records what the provider answered. */
export async function dispatchRefund(
  context: StorefrontContext,
  refundId: string,
  immediately: boolean,
): Promise<void> {
  const claimed = await claimAttempt(context, refundId, immediately);
  if (claimed === undefined) return;
  const outcome = await context.refunds.refund(
    {
      idempotencyKey: claimed.providerKey,
      providerPaymentId: claimed.providerPaymentId,
      amountMinor: toMinor(claimed.refund.amountMinor),
      reason: claimed.refund.reason,
    },
    noDeadline(),
  );
  await settleAttempt(context, claimed, outcome);
}

/** Refunds whose next attempt is due. */
export async function dueRefunds(context: StorefrontContext): Promise<readonly string[]> {
  const rows = await context.db
    .select({ id: refunds.id })
    .from(refunds)
    .where(
      and(
        inArray(refunds.status, ["pending", "outcome_unknown"]),
        lte(refunds.nextAttemptAt, context.now()),
      ),
    )
    .limit(context.timing.batchSize);
  return rows.map((row) => row.id);
}

/**
 * Attempts still `submitting` after their lease are treated as crashed: their outcome is unknown,
 * the amount stays reserved, and the refund is retried or held for review as the policy says.
 */
export async function recoverExpiredAttempts(context: StorefrontContext): Promise<number> {
  const now = context.now();
  const recovered = await context.db
    .update(refunds)
    .set(
      retriesUnknown(context)
        ? {
            status: "outcome_unknown",
            everUnknown: true,
            leaseUntil: null,
            nextAttemptAt: now,
            updatedAt: now,
          }
        : {
            status: "review_required",
            everUnknown: true,
            leaseUntil: null,
            reviewReason: "attempt_recovered",
            updatedAt: now,
          },
    )
    .where(and(eq(refunds.status, "submitting"), lte(refunds.leaseUntil, now)))
    .returning({ id: refunds.id });
  return recovered.length;
}
