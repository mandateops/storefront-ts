/** Payment intents, links, cancellation and command idempotency against real Postgres. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runOnce } from "../../src/worker.ts";
import { intentBody, newKey, startHarness } from "../support/harness.ts";
import type { Harness } from "../support/harness.ts";

let harness: Harness;

beforeEach(async () => {
  harness = await startHarness();
});

afterEach(async () => {
  await harness.close();
});

const create = (reference: string, key = newKey(), amountMinor = "10000") =>
  harness.call("client", "POST", "/v1/payment-intents", {
    body: intentBody(reference, amountMinor),
    key,
  });

describe("creating an intent", () => {
  test("opens one payment link and answers a replay with the same intent", async () => {
    const key = newKey();
    const first = await create("ORDER-1", key);
    expect(first.status).toBe(201);
    expect(first.body["status"]).toBe("open");
    expect(first.body["paymentLinkUrl"]).toBeString();
    const replay = await create("ORDER-1", key);
    expect(replay.status).toBe(200);
    expect(replay.body["intentId"]).toBe(first.body["intentId"]);
    expect(harness.stitch.links()).toHaveLength(1);
  });

  test("refuses the same key with a different body", async () => {
    const key = newKey();
    await create("ORDER-1", key);
    const changed = await create("ORDER-1", key, "20000");
    expect(changed.status).toBe(409);
    expect(changed.body["error"]).toBe("idempotency_key_reused");
  });

  test("refuses a merchant reference already used under another key", async () => {
    await create("ORDER-1");
    const second = await create("ORDER-1");
    expect(second.status).toBe(409);
    expect(second.body["error"]).toBe("merchant_reference_in_use");
    expect(harness.stitch.links()).toHaveLength(1);
  });

  test("concurrent duplicates of one command make one intent", async () => {
    const key = newKey();
    const replies = await Promise.all(Array.from({ length: 20 }, () => create("ORDER-RACE", key)));
    const ids = new Set(replies.map((reply) => reply.body["intentId"]));
    expect(ids.size).toBe(1);
    expect(replies.filter((reply) => reply.status === 201)).toHaveLength(1);
    expect(harness.stitch.links()).toHaveLength(1);
  });

  test("a lost provider reply is retried with the same key and opens one link", async () => {
    harness.stitch.failNext("create", "lose_reply_after_commit");
    const first = await create("ORDER-LOST");
    expect(first.body["status"]).toBe("creating");
    harness.advance(4000);
    await runOnce(harness.context, false);
    const read = await harness.call(
      "viewer",
      "GET",
      `/v1/payment-intents/${String(first.body["intentId"])}`,
    );
    expect(read.body["status"]).toBe("open");
    expect(harness.stitch.links()).toHaveLength(1);
  });

  test("validates the body at the boundary", async () => {
    const cases: readonly unknown[] = [
      { ...intentBody("ORDER-1"), amountMinor: "0" },
      { ...intentBody("ORDER-1"), amountMinor: "10.5" },
      { ...intentBody("ORDER-1"), amountMinor: 100 },
      { ...intentBody("ORDER-1"), currency: "USD" },
      { ...intentBody("ORDER-1"), merchantReference: "bad/ref" },
      { ...intentBody("ORDER-1"), extra: true },
    ];
    for (const body of cases) {
      const reply = await harness.call("client", "POST", "/v1/payment-intents", {
        body,
        key: newKey(),
      });
      expect(reply.status).toBe(400);
    }
    const noKey = await harness.call("client", "POST", "/v1/payment-intents", {
      body: intentBody("ORDER-1"),
    });
    expect(noKey.status).toBe(400);
  });
});

describe("cancelling", () => {
  test("cancels an open intent, and a second cancel answers the same", async () => {
    const created = await create("ORDER-C");
    const path = `/v1/payment-intents/${String(created.body["intentId"])}/cancel`;
    const first = await harness.call("client", "POST", path);
    expect(first.status).toBe(200);
    expect(first.body["status"]).toBe("cancelled");
    const second = await harness.call("client", "POST", path);
    expect(second.status).toBe(200);
    expect(harness.stitch.links()[0]?.status).toBe("CANCELLED");
  });

  test("refuses to cancel a paid intent", async () => {
    const created = await create("ORDER-P");
    const link = harness.stitch.links()[0];
    if (link === undefined) throw new Error("no link");
    const paymentId = harness.stitch.pay(link.id);
    await harness.deliverPaid({ linkId: link.id, paymentId, amount: link.amount });
    const reply = await harness.call(
      "client",
      "POST",
      `/v1/payment-intents/${String(created.body["intentId"])}/cancel`,
    );
    expect(reply.status).toBe(409);
    expect(reply.body["error"]).toBe("already_paid");
  });
});

describe("authorisation and tenancy", () => {
  test("another tenant cannot read, cancel or refund an intent", async () => {
    const created = await create("ORDER-T");
    const path = `/v1/payment-intents/${String(created.body["intentId"])}`;
    expect((await harness.call("otherClient", "GET", path)).status).toBe(404);
    expect((await harness.call("otherClient", "POST", `${path}/cancel`)).status).toBe(404);
    const refund = await harness.call("otherOperator", "POST", `${path}/refunds`, {
      body: { amountMinor: "100", reason: "REQUESTED_BY_USER" },
      key: newKey(),
    });
    expect(refund.status).toBe(404);
  });

  test("roles limit each command", async () => {
    const created = await create("ORDER-R");
    const path = `/v1/payment-intents/${String(created.body["intentId"])}`;
    const viewerCreate = await harness.call("viewer", "POST", "/v1/payment-intents", {
      body: intentBody("X-1"),
      key: newKey(),
    });
    expect(viewerCreate.status).toBe(403);
    const clientRefund = await harness.call("client", "POST", `${path}/refunds`, {
      body: { amountMinor: "100", reason: "REQUESTED_BY_USER" },
      key: newKey(),
    });
    expect(clientRefund.status).toBe(403);
    expect((await harness.call("client", "GET", `${path}/history`)).status).toBe(403);
    const anonymous = await harness.handler(new Request(`http://storefront${path}`));
    expect(anonymous.status).toBe(401);
  });
});
