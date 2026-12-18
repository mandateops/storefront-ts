/** Refunds: bound to the paid payment, never above what was paid, one provider key per refund. */
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { refundAttempts, refunds } from "../../src/db/schema.ts";
import { runOnce } from "../../src/worker.ts";
import { intentBody, newKey, startHarness } from "../support/harness.ts";
import type { Harness, HarnessOptions } from "../support/harness.ts";

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

type Paid = Readonly<{ harness: Harness; intentId: string; paymentId: string }>;

async function paidIntent(options: HarnessOptions = {}, amountMinor = "10000"): Promise<Paid> {
  const started = await startHarness(options);
  harness = started;
  const created = await started.call("client", "POST", "/v1/payment-intents", {
    body: intentBody("ORDER-R", amountMinor),
    key: newKey(),
  });
  const link = started.stitch.links()[0];
  if (link === undefined) throw new Error("no link");
  const paymentId = started.stitch.pay(link.id);
  await started.deliverPaid({ linkId: link.id, paymentId, amount: link.amount });
  return { harness: started, intentId: String(created.body["intentId"]), paymentId };
}

const refund = (paid: Paid, amountMinor: string, key = newKey()) =>
  paid.harness.call("operator", "POST", `/v1/payment-intents/${paid.intentId}/refunds`, {
    body: { amountMinor, reason: "REQUESTED_BY_USER" },
    key,
  });

describe("a refund", () => {
  test("is processed against the original payment and posted to the ledger", async () => {
    const paid = await paidIntent();
    const reply = await refund(paid, "4000");
    expect(reply.status).toBe(201);
    expect(reply.body["status"]).toBe("processed");
    expect(paid.harness.stitch.refunds()).toEqual([
      expect.objectContaining({ paymentId: paid.paymentId, amount: 4000 }),
    ]);
    const read = await paid.harness.call("viewer", "GET", `/v1/payment-intents/${paid.intentId}`);
    expect(read.body["refundableMinor"]).toBe("6000");
  });

  test("replayed under its key is the same refund, sent once", async () => {
    const paid = await paidIntent();
    const key = newKey();
    const first = await refund(paid, "4000", key);
    const replay = await refund(paid, "4000", key);
    expect(replay.status).toBe(200);
    expect(replay.body["refundId"]).toBe(first.body["refundId"]);
    expect(paid.harness.stitch.refunds()).toHaveLength(1);
  });

  test("beyond what is left is refused before the provider", async () => {
    const paid = await paidIntent();
    await refund(paid, "7000");
    const excess = await refund(paid, "3001");
    expect(excess.status).toBe(409);
    expect(excess.body["error"]).toBe("exceeds_refundable_amount");
    expect(paid.harness.stitch.refunds()).toHaveLength(1);
  });

  test("concurrent refunds never exceed what was paid", async () => {
    const paid = await paidIntent();
    const replies = await Promise.all(Array.from({ length: 10 }, () => refund(paid, "3000")));
    expect(replies.filter((reply) => reply.status === 201)).toHaveLength(3);
    const total = paid.harness.stitch.refunds().reduce((sum, made) => sum + made.amount, 0);
    expect(total).toBe(9000);
  });

  test("of an unpaid intent is refused", async () => {
    const started = await startHarness();
    harness = started;
    const created = await started.call("client", "POST", "/v1/payment-intents", {
      body: intentBody("ORDER-U"),
      key: newKey(),
    });
    const reply = await started.call(
      "operator",
      "POST",
      `/v1/payment-intents/${String(created.body["intentId"])}/refunds`,
      {
        body: { amountMinor: "100", reason: "REQUESTED_BY_USER" },
        key: newKey(),
      },
    );
    expect(reply.status).toBe(409);
    expect(reply.body["error"]).toBe("not_paid");
    expect(started.stitch.refunds()).toHaveLength(0);
  });

  test("refused by the provider releases its reservation", async () => {
    const paid = await paidIntent();
    const reply = await refund(paid, "50");
    expect(reply.body["status"]).toBe("failed");
    const read = await paid.harness.call("viewer", "GET", `/v1/payment-intents/${paid.intentId}`);
    expect(read.body["refundableMinor"]).toBe("10000");
  });
});

describe("a refund whose reply is lost", () => {
  test("keeps its amount reserved and goes to review under the default policy", async () => {
    const paid = await paidIntent();
    paid.harness.stitch.failNext("refund", "lose_reply_after_commit");
    const reply = await refund(paid, "10000");
    expect(reply.body["status"]).toBe("review_required");
    const read = await paid.harness.call("viewer", "GET", `/v1/payment-intents/${paid.intentId}`);
    expect(read.body["refundableMinor"]).toBe("0");
    expect((await refund(paid, "1")).status).toBe(409);
  });

  test("is resent under the same key when retries are enabled, and refunded once", async () => {
    const paid = await paidIntent({ refundUnknownPolicy: "retry_same_key" });
    paid.harness.stitch.failNext("refund", "lose_reply_after_commit");
    const reply = await refund(paid, "6000");
    expect(reply.body["status"]).toBe("outcome_unknown");
    paid.harness.advance(1500);
    await runOnce(paid.harness.context, false);
    const history = await paid.harness.call(
      "viewer",
      "GET",
      `/v1/payment-intents/${paid.intentId}/history`,
    );
    const [made] = history.body["refunds"] as readonly Record<string, unknown>[];
    expect(made?.["status"]).toBe("processed");
    expect(new Set(made?.["attemptKeys"] as readonly string[]).size).toBe(1);
    expect(paid.harness.stitch.refunds()).toHaveLength(1);
  });

  test("an attempt left submitting past its lease is recovered as unknown, never released", async () => {
    const paid = await paidIntent();
    const created = await refund(paid, "2000");
    const refundId = String(created.body["refundId"]);
    await paid.harness.db
      .update(refundAttempts)
      .set({ outcome: null })
      .where(eq(refundAttempts.refundId, refundId));
    await paid.harness.db
      .update(refunds)
      .set({ status: "submitting", leaseUntil: new Date(Date.now() - 1000) })
      .where(eq(refunds.id, refundId));
    await runOnce(paid.harness.context, false);
    const history = await paid.harness.call(
      "viewer",
      "GET",
      `/v1/payment-intents/${paid.intentId}/history`,
    );
    const [made] = history.body["refunds"] as readonly Record<string, unknown>[];
    expect(made?.["status"]).toBe("review_required");
    const read = await paid.harness.call("viewer", "GET", `/v1/payment-intents/${paid.intentId}`);
    expect(read.body["refundableMinor"]).toBe("8000");
  });
});
