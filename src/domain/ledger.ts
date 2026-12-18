/**
 * The only writer of ledger tables. Each posting is one balanced transaction with a unique post key,
 * so a repeated posting of the same movement writes nothing.
 */
import { addMinor } from "../money.ts";
import type { MinorUnits } from "../money.ts";
import type { Transaction } from "../db/client.ts";
import { ledgerEntries, ledgerTransactions } from "../db/schema.ts";

export type LedgerLeg = Readonly<{
  account: string;
  side: "debit" | "credit";
  amountMinor: MinorUnits;
}>;

export type Posting = Readonly<{
  id: string;
  tenantId: string;
  postKey: string;
  kind: string;
  currency: string;
  legs: readonly LedgerLeg[];
}>;

export class UnbalancedPosting extends Error {
  override readonly name = "UnbalancedPosting";
}

const total = (legs: readonly LedgerLeg[], side: LedgerLeg["side"]): bigint =>
  legs
    .filter((leg) => leg.side === side)
    .reduce<bigint>((sum, leg) => addMinor(sum, leg.amountMinor), 0n);

/** Merchant-side accounts; the provider balance is per provider. */
export const accounts = Object.freeze({
  providerBalance: (provider: string) => `provider_balance:${provider}`,
  customerReceipts: "customer_receipts",
});

/** Writes the posting once. Returns false when its post key was already used. */
export async function post(
  tx: Transaction,
  posting: Posting,
  newId: () => string,
): Promise<boolean> {
  if (posting.legs.length < 2 || posting.legs.some((leg) => leg.amountMinor <= 0n)) {
    throw new UnbalancedPosting("a posting needs at least two positive legs");
  }
  if (total(posting.legs, "debit") !== total(posting.legs, "credit")) {
    throw new UnbalancedPosting("debits and credits differ");
  }
  const inserted = await tx
    .insert(ledgerTransactions)
    .values({
      id: posting.id,
      tenantId: posting.tenantId,
      postKey: posting.postKey,
      kind: posting.kind,
      currency: posting.currency,
    })
    .onConflictDoNothing()
    .returning({ id: ledgerTransactions.id });
  if (inserted.length === 0) return false;
  await tx.insert(ledgerEntries).values(
    posting.legs.map((leg) => ({
      id: newId(),
      transactionId: posting.id,
      tenantId: posting.tenantId,
      account: leg.account,
      side: leg.side,
      amountMinor: leg.amountMinor,
    })),
  );
  return true;
}
