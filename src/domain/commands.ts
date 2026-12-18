/**
 * Idempotent commands. A command claims its (tenant, route, key) in the same transaction as its
 * effects. A concurrent duplicate waits on the claim's row lock and then replays, so one key never
 * produces two resources, and a key reused by another caller or with another body is refused.
 */
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Transaction } from "../db/client.ts";
import { commandRecords } from "../db/schema.ts";

export type CommandIdentity = Readonly<{
  tenantId: string;
  route: string;
  idempotencyKey: string;
  caller: string;
  requestDigest: string;
}>;

export type Claim =
  | Readonly<{ kind: "new" }>
  | Readonly<{ kind: "replay"; resourceId: string }>
  | Readonly<{ kind: "conflict" }>;

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{8,128}$/;

export const isIdempotencyKey = (value: string): boolean => IDEMPOTENCY_KEY.test(value);

/** SHA-256 over the canonical request: the parsed body with its keys in a fixed order. */
export function requestDigest(parts: readonly (readonly [string, string])[]): string {
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex");
}

export async function claimCommand(
  tx: Transaction,
  identity: CommandIdentity,
  resourceId: string,
): Promise<Claim> {
  const inserted = await tx
    .insert(commandRecords)
    .values({ ...identity, resourceId })
    .onConflictDoNothing()
    .returning({ resourceId: commandRecords.resourceId });
  if (inserted.length > 0) return { kind: "new" };
  const [prior] = await tx
    .select()
    .from(commandRecords)
    .where(
      and(
        eq(commandRecords.tenantId, identity.tenantId),
        eq(commandRecords.route, identity.route),
        eq(commandRecords.idempotencyKey, identity.idempotencyKey),
      ),
    );
  if (prior === undefined) throw new Error("command record vanished after a conflicting insert");
  return prior.caller === identity.caller && prior.requestDigest === identity.requestDigest
    ? { kind: "replay", resourceId: prior.resourceId }
    : { kind: "conflict" };
}
