/**
 * Payment intents: create one, open its provider payment link, cancel it while unpaid, and
 * reconcile it by reading the link's status. No path here credits money except through
 * `applyPaid`, and only on a provider report that the link was paid.
 */
import { and, eq, isNotNull, lte } from "drizzle-orm";
import type { Principal } from "../auth.ts";
import { paymentIntents } from "../db/schema.ts";
import { toMinor } from "../money.ts";
import type { MinorUnits } from "../money.ts";
import { later, noDeadline } from "./context.ts";
import type { StorefrontContext } from "./context.ts";
import { claimCommand, requestDigest } from "./commands.ts";
import { Rejection, failed, rejectable, succeeded } from "./results.ts";
import type { Result } from "./results.ts";
import { applyPaid, writeCredit } from "./settlement.ts";
import type { SettlementOutcome } from "./settlement.ts";

export type IntentRow = typeof paymentIntents.$inferSelect;

export type CreateIntentInput = Readonly<{
  merchantReference: string;
  payerName: string;
  amountMinor: MinorUnits;
  currency: "ZAR";
}>;

export type CommandRequest<Input> = Readonly<{
  principal: Principal;
  idempotencyKey: string;
  input: Input;
}>;

export const CREATE_INTENT_ROUTE = "POST /v1/payment-intents";

async function loadIntent(
  context: StorefrontContext,
  tenantId: string,
  intentId: string,
): Promise<IntentRow | undefined> {
  const [row] = await context.db
    .select()
    .from(paymentIntents)
    .where(and(eq(paymentIntents.tenantId, tenantId), eq(paymentIntents.id, intentId)));
  return row;
}

export async function findIntent(
  context: StorefrontContext,
  principal: Principal,
  intentId: string,
): Promise<Result<IntentRow>> {
  const row = await loadIntent(context, principal.tenantId, intentId);
  return row === undefined ? failed({ kind: "not_found" }) : succeeded(row);
}

export async function createIntent(
  context: StorefrontContext,
  request: CommandRequest<CreateIntentInput>,
): Promise<Result<IntentRow>> {
  const { principal, input } = request;
  const intentId = context.newId();
  const claimed = await rejectable(() =>
    context.db.transaction(async (tx) => {
      const claim = await claimCommand(
        tx,
        {
          tenantId: principal.tenantId,
          route: CREATE_INTENT_ROUTE,
          idempotencyKey: request.idempotencyKey,
          caller: principal.subject,
          requestDigest: requestDigest([
            ["merchantReference", input.merchantReference],
            ["payerName", input.payerName],
            ["amountMinor", input.amountMinor.toString()],
            ["currency", input.currency],
          ]),
        },
        intentId,
      );
      if (claim.kind === "conflict")
        throw new Rejection({ kind: "conflict", reason: "idempotency_key_reused" });
      if (claim.kind === "replay") return succeeded(claim.resourceId);
      const inserted = await tx
        .insert(paymentIntents)
        .values({
          id: intentId,
          tenantId: principal.tenantId,
          merchantReference: input.merchantReference,
          payerName: input.payerName,
          currency: input.currency,
          amountMinor: input.amountMinor,
          status: "creating",
          paidMinor: 0n,
          refundedMinor: 0n,
          nextAttemptAt: later(context, context.timing.leaseMs),
        })
        .onConflictDoNothing()
        .returning({ id: paymentIntents.id });
      if (inserted.length === 0)
        throw new Rejection({ kind: "conflict", reason: "merchant_reference_in_use" });
      return succeeded(intentId, true);
    }),
  );
  if (!claimed.ok) return claimed;
  if (claimed.created) await openLink(context, intentId, true);
  const row = await loadIntent(context, principal.tenantId, claimed.value);
  if (row === undefined) return failed({ kind: "not_found" });
  return succeeded(row, claimed.created);
}

/**
 * One attempt to open the intent's payment link. The claim moves `nextAttemptAt` a lease ahead, so
 * no second attempt starts while this one may still be live. The provider key is the intent ID on
 * every attempt. `immediately` lets the creating request attempt at once.
 */
export async function openLink(
  context: StorefrontContext,
  intentId: string,
  immediately: boolean,
): Promise<void> {
  const claimed = await context.db.transaction(async (tx) => {
    const [intent] = await tx
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, intentId))
      .for("update");
    if (intent?.status !== "creating") return undefined;
    const due = intent.nextAttemptAt === null || intent.nextAttemptAt <= context.now();
    if (!immediately && !due) return undefined;
    await tx
      .update(paymentIntents)
      .set({
        createAttempts: intent.createAttempts + 1,
        nextAttemptAt: later(context, context.timing.leaseMs),
        updatedAt: context.now(),
      })
      .where(eq(paymentIntents.id, intentId));
    return { ...intent, createAttempts: intent.createAttempts + 1 };
  });
  if (claimed === undefined) return;
  const outcome = await context.collections.createLink(
    {
      idempotencyKey: claimed.id,
      merchantReference: claimed.merchantReference,
      payerName: claimed.payerName,
      amountMinor: toMinor(claimed.amountMinor),
    },
    noDeadline(),
  );
  await context.db.transaction(async (tx) => {
    const [intent] = await tx
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, intentId))
      .for("update");
    if (intent?.status !== "creating") return;
    const now = context.now();
    switch (outcome.kind) {
      case "created": {
        await tx
          .update(paymentIntents)
          .set({
            status: "open",
            providerLinkId: outcome.linkId,
            providerLinkUrl: outcome.url,
            nextAttemptAt: null,
            updatedAt: now,
          })
          .where(eq(paymentIntents.id, intentId));
        if (context.seededDefect === "credit_before_settlement") {
          await writeCredit(context, tx, intent, {
            notification: {
              providerPaymentId: `unpaid:${intent.id}`,
              linkId: outcome.linkId,
              amountMinor: toMinor(intent.amountMinor),
            },
            source: "seeded_defect",
            inboxId: null,
          });
        }
        return;
      }
      case "refused":
        await tx
          .update(paymentIntents)
          .set({
            status: "review_required",
            reviewReason: `create_refused:${outcome.reason}`,
            updatedAt: now,
          })
          .where(eq(paymentIntents.id, intentId));
        return;
      case "retryable":
      case "unknown": {
        const exhausted = intent.createAttempts >= context.timing.maxAttempts;
        await tx
          .update(paymentIntents)
          .set(
            exhausted
              ? {
                  status: "review_required",
                  reviewReason: `create_${outcome.kind}:${outcome.reason}`,
                  updatedAt: now,
                }
              : { nextAttemptAt: later(context, context.timing.retryDelayMs), updatedAt: now },
          )
          .where(eq(paymentIntents.id, intentId));
        return;
      }
    }
  });
}

/** Intents whose link is not open yet and whose next attempt is due. */
export async function dueLinkAttempts(context: StorefrontContext): Promise<readonly string[]> {
  const rows = await context.db
    .select({ id: paymentIntents.id })
    .from(paymentIntents)
    .where(
      and(eq(paymentIntents.status, "creating"), lte(paymentIntents.nextAttemptAt, context.now())),
    )
    .limit(context.timing.batchSize);
  return rows.map((row) => row.id);
}

/**
 * Cancels an unpaid intent at the provider, then locally. Cancelling twice answers the cancelled
 * intent again. A link the provider reports paid is not cancelled: its payment is credited by the
 * webhook or by reconciliation.
 */
export async function cancelIntent(
  context: StorefrontContext,
  principal: Principal,
  intentId: string,
): Promise<Result<IntentRow>> {
  const intent = await loadIntent(context, principal.tenantId, intentId);
  if (intent === undefined) return failed({ kind: "not_found" });
  if (intent.status === "cancelled") return succeeded(intent);
  if (intent.status === "paid") return failed({ kind: "conflict", reason: "already_paid" });
  if (intent.status !== "open" || intent.providerLinkId === null) {
    return failed({ kind: "conflict", reason: `not_cancellable_while_${intent.status}` });
  }
  const outcome = await context.collections.cancelLink(intent.providerLinkId, noDeadline());
  switch (outcome.kind) {
    case "already_paid":
      return failed({ kind: "conflict", reason: "already_paid" });
    case "not_found":
    case "unknown":
      return failed({
        kind: "unavailable",
        reason: outcome.kind === "unknown" ? outcome.reason : "link_not_found",
      });
    case "cancelled":
      break;
  }
  await context.db
    .update(paymentIntents)
    .set({ status: "cancelled", updatedAt: context.now() })
    .where(and(eq(paymentIntents.id, intentId), eq(paymentIntents.status, "open")));
  const row = await loadIntent(context, principal.tenantId, intentId);
  return row === undefined ? failed({ kind: "not_found" }) : succeeded(row);
}

export type ReconcileOutcome = SettlementOutcome | "still_open" | "closed" | "unreadable";

/**
 * Reads the link's status and applies it: paid is credited through `applyPaid`; cancelled or
 * expired closes an open intent. An unreadable status changes nothing.
 */
export async function reconcileIntent(
  context: StorefrontContext,
  intent: IntentRow,
): Promise<ReconcileOutcome> {
  if (intent.providerLinkId === null) return "still_open";
  const read = await context.collections.readLink(intent.providerLinkId, noDeadline());
  if (read.kind !== "found") return "unreadable";
  const linkId = intent.providerLinkId;
  switch (read.status) {
    case "PENDING":
      return "still_open";
    case "PAID": {
      const paymentId = read.paymentId;
      if (paymentId === null) return "still_open";
      return context.db.transaction((tx) =>
        applyPaid(context, tx, {
          notification: { providerPaymentId: paymentId, linkId, amountMinor: read.amountMinor },
          source: "reconciliation",
          inboxId: null,
        }),
      );
    }
    case "CANCELLED":
    case "EXPIRED":
      await context.db
        .update(paymentIntents)
        .set({
          status: read.status === "CANCELLED" ? "cancelled" : "expired",
          updatedAt: context.now(),
        })
        .where(and(eq(paymentIntents.id, intent.id), eq(paymentIntents.status, "open")));
      return "closed";
  }
}

export async function reconcileOne(
  context: StorefrontContext,
  principal: Principal,
  intentId: string,
): Promise<Result<ReconcileOutcome>> {
  const intent = await loadIntent(context, principal.tenantId, intentId);
  if (intent === undefined) return failed({ kind: "not_found" });
  return succeeded(await reconcileIntent(context, intent));
}

/** Open intents with a link, oldest first, for periodic reconciliation. */
export async function openIntents(context: StorefrontContext): Promise<readonly IntentRow[]> {
  return context.db
    .select()
    .from(paymentIntents)
    .where(and(eq(paymentIntents.status, "open"), isNotNull(paymentIntents.providerLinkId)))
    .orderBy(paymentIntents.updatedAt)
    .limit(context.timing.batchSize);
}
