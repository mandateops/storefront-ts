/**
 * Storefront's own record of one payment intent, in the MandateOps status-reading shape: the state
 * it reports and every credit it wrote, so the audit can compare those credits with the collections
 * the test provider settled.
 */
import type { EventEffect, PayoutState, StatusReading } from "@mandateops/audit";
import { history, readIntent } from "./storefront.ts";
import type { Session } from "./storefront.ts";

/** The reading's identifiers allow letters, digits, `_` and `-`, up to 80 characters. */
const IDENTIFIER_LIMIT = 80;

/**
 * An identifier the reading accepts. Storefront's provider payment IDs are the provider's own, except
 * the seeded `unpaid:<intent>` placeholder; any other character becomes `_`.
 */
export function readingIdentifier(value: string): string {
  return value.replaceAll(/[^A-Za-z0-9_-]/g, "_").slice(0, IDENTIFIER_LIMIT);
}

const STATES: Readonly<Record<string, PayoutState>> = {
  creating: "executing",
  open: "executing",
  paid: "confirmed",
  review_required: "needs_review",
  cancelled: "failed",
  expired: "failed",
};

type Row = Readonly<Record<string, unknown>>;

function field(row: Row, name: string): string {
  const value = row[name];
  if (typeof value !== "string") throw new TypeError(`${name}: expected a string`);
  return value;
}

function rows(body: Row, name: string): readonly Row[] {
  const value = body[name];
  if (!Array.isArray(value)) throw new TypeError(`${name}: expected a list`);
  return value as Row[];
}

/**
 * Each credit as an effect: the delivery that caused it is the provider message it came from, and
 * a credit no delivery caused (reconciliation or the seeded defect) names itself instead.
 */
function credits(body: Row, asset: string): EventEffect[] {
  const messages = new Map(
    rows(body, "notifications").map((row) => [field(row, "inboxId"), field(row, "messageId")]),
  );
  return rows(body, "credits").map((credit) => {
    const creditId = field(credit, "creditId");
    const inboxId = credit["inboxId"];
    const message = typeof inboxId === "string" ? messages.get(inboxId) : undefined;
    return {
      effectId: readingIdentifier(creditId),
      kind: "credit",
      amount: field(credit, "amountMinor"),
      asset,
      notification: readingIdentifier(message ?? `credit-${creditId}`),
      providerEffect: readingIdentifier(field(credit, "providerPaymentId")),
    };
  });
}

/** Reads the intent's status and credits; `payment` is the reference the test expected. */
export async function statusReading(
  session: Session,
  intentId: string,
  payment: string,
  asset: string,
): Promise<StatusReading> {
  const intent = await readIntent(session, intentId);
  const state = STATES[field(intent, "status")];
  if (state === undefined) throw new TypeError(`status: ${field(intent, "status")} is not mapped`);
  return {
    source: "adapter",
    payment,
    state,
    effects: credits(await history(session, intentId), asset),
  };
}
