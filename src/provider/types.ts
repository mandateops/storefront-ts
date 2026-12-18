/**
 * What Storefront needs from a collections provider, independent of any one provider's wire format.
 * Each outcome separates "definitely nothing happened" from "it may have happened": only the first
 * may release money or retry under new terms.
 */
import type { MinorUnits } from "../money.ts";

export type CreateLinkRequest = Readonly<{
  /** Stable across every attempt for one intent; the provider deduplicates on it. */
  idempotencyKey: string;
  merchantReference: string;
  payerName: string;
  amountMinor: MinorUnits;
}>;

export type CreateLinkOutcome =
  | Readonly<{ kind: "created"; linkId: string; url: string }>
  | Readonly<{ kind: "refused"; reason: string }>
  | Readonly<{ kind: "retryable"; reason: string }>
  | Readonly<{ kind: "unknown"; reason: string }>;

export type CancelLinkOutcome =
  | Readonly<{ kind: "cancelled" }>
  | Readonly<{ kind: "already_paid" }>
  | Readonly<{ kind: "not_found" }>
  | Readonly<{ kind: "unknown"; reason: string }>;

export type LinkStatus = "PENDING" | "PAID" | "CANCELLED" | "EXPIRED";

export type ReadLinkOutcome =
  | Readonly<{
      kind: "found";
      status: LinkStatus;
      paymentId: string | null;
      amountMinor: MinorUnits;
    }>
  | Readonly<{ kind: "not_found" }>
  | Readonly<{ kind: "unknown"; reason: string }>;

export type RefundRequest = Readonly<{
  idempotencyKey: string;
  providerPaymentId: string;
  amountMinor: MinorUnits;
  reason: string;
}>;

export type RefundOutcome =
  | Readonly<{ kind: "processed"; providerRefundId: string }>
  | Readonly<{ kind: "refused"; reason: string }>
  | Readonly<{ kind: "retryable"; reason: string }>
  | Readonly<{ kind: "unknown"; reason: string }>;

export type CollectionProvider = Readonly<{
  /** The provider's name in ledger accounts and inbox rows. */
  name: string;
  createLink: (request: CreateLinkRequest, signal: AbortSignal) => Promise<CreateLinkOutcome>;
  cancelLink: (linkId: string, signal: AbortSignal) => Promise<CancelLinkOutcome>;
  readLink: (linkId: string, signal: AbortSignal) => Promise<ReadLinkOutcome>;
}>;

export type RefundProvider = Readonly<{
  refund: (request: RefundRequest, signal: AbortSignal) => Promise<RefundOutcome>;
}>;

/** A paid notification after signature checks and parsing, in provider-neutral terms. */
export type PaidNotification = Readonly<{
  providerPaymentId: string;
  linkId: string;
  amountMinor: MinorUnits;
}>;
