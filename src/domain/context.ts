/** What every domain operation depends on, passed explicitly so tests can substitute each part. */
import type { RefundUnknownPolicy, SeededDefect } from "../config.ts";
import type { Database } from "../db/client.ts";
import type { CollectionProvider, RefundProvider } from "../provider/types.ts";

export type Timing = Readonly<{
  leaseMs: number;
  retryDelayMs: number;
  maxAttempts: number;
  maxInboxAttempts: number;
  batchSize: number;
}>;

export type StorefrontContext = Readonly<{
  db: Database;
  collections: CollectionProvider;
  refunds: RefundProvider;
  now: () => Date;
  newId: () => string;
  timing: Timing;
  refundUnknownPolicy: RefundUnknownPolicy;
  seededDefect: SeededDefect;
}>;

/** A request-scoped cancellation signal for provider calls. */
export const noDeadline = (): AbortSignal => new AbortController().signal;

export const later = (context: StorefrontContext, delayMs: number): Date =>
  new Date(context.now().getTime() + delayMs);
