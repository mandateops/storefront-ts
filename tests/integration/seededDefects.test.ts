/**
 * Negative controls: each seeded defect, switched on through configuration, produces the money
 * error the correct build prevents. If one of these stops failing in the expected way, the switch
 * no longer exercises what the audit and the tests above claim to catch.
 */
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { credits } from "../../src/db/schema.ts";
import { runOnce } from "../../src/worker.ts";
import { intentBody, newKey, startHarness } from "../support/harness.ts";
import type { Harness } from "../support/harness.ts";

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

type Opened = Readonly<{ intentId: string; linkId: string; amount: number }>;

async function open(started: Harness): Promise<Opened> {
  const created = await started.call("client", "POST", "/v1/payment-intents", {
    body: intentBody("ORDER-D"),
    key: newKey(),
  });
  const link = started.stitch.links()[0];
  if (link === undefined) throw new Error("no link");
  return { intentId: String(created.body["intentId"]), linkId: link.id, amount: link.amount };
}

test("credit_every_delivery credits a redelivered payment more than once", async () => {
  harness = await startHarness({ seededDefect: "credit_every_delivery" });
  const opened = await open(harness);
  const paymentId = harness.stitch.pay(opened.linkId);
  await harness.deliverPaid({ linkId: opened.linkId, paymentId, amount: opened.amount });
  await harness.deliverPaid({ linkId: opened.linkId, paymentId, amount: opened.amount });
  expect(
    await harness.db.select().from(credits).where(eq(credits.intentId, opened.intentId)),
  ).toHaveLength(2);
});

test("credit_before_settlement credits an intent nobody paid", async () => {
  harness = await startHarness({ seededDefect: "credit_before_settlement" });
  const opened = await open(harness);
  expect(harness.stitch.links()[0]?.status).toBe("PENDING");
  expect(
    await harness.db.select().from(credits).where(eq(credits.intentId, opened.intentId)),
  ).toHaveLength(1);
});

test("refund_without_balance_check sends a refund past what was paid to the provider", async () => {
  harness = await startHarness({ seededDefect: "refund_without_balance_check" });
  const opened = await open(harness);
  const paymentId = harness.stitch.pay(opened.linkId);
  await harness.deliverPaid({ linkId: opened.linkId, paymentId, amount: opened.amount });
  const path = `/v1/payment-intents/${opened.intentId}/refunds`;
  const body = { amountMinor: "10000", reason: "REQUESTED_BY_USER" };
  expect((await harness.call("operator", "POST", path, { body, key: newKey() })).status).toBe(201);
  const excess = await harness.call("operator", "POST", path, { body, key: newKey() });
  expect(excess.status).toBe(201);
  // Only the stand-in's own live-mode check stopped the second refund.
  expect(excess.body["status"]).toBe("failed");
  expect(harness.stitch.refunds()).toHaveLength(1);
});

test("refund_retry_fresh_key resends a refund under a new provider key", async () => {
  harness = await startHarness({ seededDefect: "refund_retry_fresh_key" });
  const opened = await open(harness);
  const paymentId = harness.stitch.pay(opened.linkId);
  await harness.deliverPaid({ linkId: opened.linkId, paymentId, amount: opened.amount });
  harness.stitch.failNext("refund", "lose_reply_after_commit");
  await harness.call("operator", "POST", `/v1/payment-intents/${opened.intentId}/refunds`, {
    body: { amountMinor: "4000", reason: "REQUESTED_BY_USER" },
    key: newKey(),
  });
  harness.advance(1500);
  await runOnce(harness.context, false);
  expect(harness.stitch.refunds()).toHaveLength(2);
});
