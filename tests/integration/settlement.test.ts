/** Crediting money in: exactly once per paid intent, never for an unpaid one. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { credits, ledgerEntries, webhookInbox } from "../../src/db/schema.ts";
import { intentBody, newKey, startHarness } from "../support/harness.ts";
import type { Harness } from "../support/harness.ts";

let harness: Harness;

beforeEach(async () => {
  harness = await startHarness();
});

afterEach(async () => {
  await harness.close();
});

type Opened = Readonly<{ intentId: string; linkId: string; amount: number }>;

async function openIntent(reference: string, amountMinor = "10000"): Promise<Opened> {
  const created = await harness.call("client", "POST", "/v1/payment-intents", {
    body: intentBody(reference, amountMinor),
    key: newKey(),
  });
  const link = harness.stitch
    .links()
    .find((candidate) => candidate.merchantReference === reference);
  if (link === undefined) throw new Error("no link");
  return { intentId: String(created.body["intentId"]), linkId: link.id, amount: link.amount };
}

const creditCount = async (intentId: string): Promise<number> =>
  (await harness.db.select().from(credits).where(eq(credits.intentId, intentId))).length;

async function ledgerBalanced(): Promise<boolean> {
  const entries = await harness.db.select().from(ledgerEntries);
  const sum = (side: string) =>
    entries
      .filter((entry) => entry.side === side)
      .reduce((total, entry) => total + entry.amountMinor, 0n);
  return sum("debit") === sum("credit");
}

describe("a paid notification", () => {
  test("credits the intent once and posts a balanced ledger entry", async () => {
    const opened = await openIntent("ORDER-1");
    const paymentId = harness.stitch.pay(opened.linkId);
    expect(
      await harness.deliverPaid({ linkId: opened.linkId, paymentId, amount: opened.amount }),
    ).toBe(200);
    const read = await harness.call("viewer", "GET", `/v1/payment-intents/${opened.intentId}`);
    expect(read.body["status"]).toBe("paid");
    expect(read.body["paidMinor"]).toBe("10000");
    expect(await creditCount(opened.intentId)).toBe(1);
    expect(await ledgerBalanced()).toBe(true);
  });

  test("redelivered many times, each signed afresh, is credited once", async () => {
    const opened = await openIntent("ORDER-2");
    const paymentId = harness.stitch.pay(opened.linkId);
    for (let delivery = 0; delivery < 6; delivery += 1) {
      harness.advance(1000);
      expect(
        await harness.deliverPaid({ linkId: opened.linkId, paymentId, amount: opened.amount }),
      ).toBe(200);
    }
    expect(await creditCount(opened.intentId)).toBe(1);
    const inbox = await harness.db.select().from(webhookInbox);
    expect(inbox).toHaveLength(1);
  });

  test("delivered concurrently, or under different message IDs, is credited once", async () => {
    const opened = await openIntent("ORDER-3");
    const paymentId = harness.stitch.pay(opened.linkId);
    const statuses = await Promise.all(
      Array.from({ length: 12 }, (slot, index) =>
        harness.deliverPaid({
          linkId: opened.linkId,
          paymentId,
          amount: opened.amount,
          messageId: `msg-${index % 3}`,
        }),
      ),
    );
    expect(statuses.every((status) => status === 200)).toBe(true);
    expect(await creditCount(opened.intentId)).toBe(1);
    expect(await ledgerBalanced()).toBe(true);
  });

  test("is refused unsigned, tampered, stale or under another secret, and nothing is stored", async () => {
    const opened = await openIntent("ORDER-4");
    const paymentId = harness.stitch.pay(opened.linkId);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const base = { linkId: opened.linkId, paymentId, amount: opened.amount };
    expect(await harness.deliverPaid({ ...base, signedAt: nowSeconds - 301 })).toBe(401);
    expect(await harness.deliverPaid({ ...base, signedAt: nowSeconds + 301 })).toBe(401);
    expect(
      await harness.deliverPaid({
        ...base,
        secret: `whsec_${Buffer.from("another-key").toString("base64")}`,
      }),
    ).toBe(401);
    const unsigned = await harness.handler(
      new Request("http://storefront/v1/webhooks/stitch-express", { method: "POST", body: "{}" }),
    );
    expect(unsigned.status).toBe(401);
    expect(await harness.db.select().from(webhookInbox)).toHaveLength(0);
    expect(await creditCount(opened.intentId)).toBe(0);
  });

  test("for another amount is held for review and not credited", async () => {
    const opened = await openIntent("ORDER-5");
    const paymentId = harness.stitch.pay(opened.linkId);
    await harness.deliverPaid({ linkId: opened.linkId, paymentId, amount: opened.amount - 1 });
    const read = await harness.call("viewer", "GET", `/v1/payment-intents/${opened.intentId}`);
    expect(read.body["status"]).toBe("review_required");
    expect(await creditCount(opened.intentId)).toBe(0);
  });

  test("for an unknown link is parked, crediting nothing", async () => {
    await openIntent("ORDER-6");
    expect(
      await harness.deliverPaid({ linkId: "link_unknown", paymentId: "pay_x", amount: 10000 }),
    ).toBe(200);
    const [row] = await harness.db.select().from(webhookInbox);
    expect(row?.status).toBe("parked");
    expect(await harness.db.select().from(credits)).toHaveLength(0);
  });

  test("after a cancel is still credited, as the provider's PAID is authoritative", async () => {
    const opened = await openIntent("ORDER-7");
    await harness.call("client", "POST", `/v1/payment-intents/${opened.intentId}/cancel`);
    await harness.deliverPaid({
      linkId: opened.linkId,
      paymentId: "pay_late",
      amount: opened.amount,
    });
    const read = await harness.call("viewer", "GET", `/v1/payment-intents/${opened.intentId}`);
    expect(read.body["status"]).toBe("paid");
    expect(await creditCount(opened.intentId)).toBe(1);
  });
});

describe("an unpaid intent", () => {
  test("is never credited, and reconciliation leaves it open", async () => {
    const opened = await openIntent("ORDER-8");
    const reconcile = await harness.call(
      "operator",
      "POST",
      `/v1/payment-intents/${opened.intentId}/reconcile`,
    );
    expect(reconcile.body["outcome"]).toBe("still_open");
    expect(await creditCount(opened.intentId)).toBe(0);
  });
});

describe("reconciliation by status read", () => {
  test("credits a payment whose notification never arrived, and a late notification adds nothing", async () => {
    const opened = await openIntent("ORDER-9");
    const paymentId = harness.stitch.pay(opened.linkId);
    const reconcile = await harness.call(
      "operator",
      "POST",
      `/v1/payment-intents/${opened.intentId}/reconcile`,
    );
    expect(reconcile.body["outcome"]).toBe("credited");
    await harness.deliverPaid({ linkId: opened.linkId, paymentId, amount: opened.amount });
    expect(await creditCount(opened.intentId)).toBe(1);
  });
});
