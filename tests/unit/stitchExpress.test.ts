/** Reply classification of the Stitch Express client against canned replies on a local socket. */
import { afterAll, describe, expect, test } from "bun:test";
import { parseMinor } from "../../src/money.ts";
import { parsePaidNotification, stitchExpressClient } from "../../src/provider/stitchExpress.ts";

type Canned = Readonly<{ status: number; body: unknown }>;

let next: Canned = { status: 200, body: {} };
let lastKey: string | null = null;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (new URL(request.url).pathname === "/api/v1/token") {
      return Response.json({ success: true, data: { accessToken: "token" } });
    }
    lastKey = request.headers.get("idempotency-key");
    await request.text();
    return Response.json(next.body, { status: next.status });
  },
});

afterAll(async () => {
  await server.stop(true);
});

const client = stitchExpressClient({
  baseUrl: `http://127.0.0.1:${server.port}`,
  clientId: "test-client",
  clientSecret: "secret",
  timeoutMs: 1000,
});

const signal = new AbortController().signal;
const linkRequest = {
  idempotencyKey: "intent-1",
  merchantReference: "ORDER-1",
  payerName: "Payer",
  amountMinor: parseMinor("5000"),
};
const refundRequest = {
  idempotencyKey: "refund-1",
  providerPaymentId: "pay_1",
  amountMinor: parseMinor("5000"),
  reason: "REQUESTED_BY_USER",
};

const link = (overrides: Record<string, unknown> = {}) => ({
  success: true,
  data: {
    payment: {
      id: "link_1",
      link: "https://pay/1",
      status: "PENDING",
      amount: 5000,
      merchantReference: "ORDER-1",
      ...overrides,
    },
  },
});

describe("payment link creation", () => {
  test("sends the intent's key and reads a matching reply as created", async () => {
    next = { status: 200, body: link() };
    expect(await client.createLink(linkRequest, signal)).toEqual({
      kind: "created",
      linkId: "link_1",
      url: "https://pay/1",
    });
    expect(lastKey).toBe("intent-1");
  });

  test("treats a reply that does not echo the amount or reference as unknown", async () => {
    next = { status: 200, body: link({ amount: 5001 }) };
    expect((await client.createLink(linkRequest, signal)).kind).toBe("unknown");
    next = { status: 200, body: link({ merchantReference: "ORDER-2" }) };
    expect((await client.createLink(linkRequest, signal)).kind).toBe("unknown");
  });

  test("separates refusals, retryable refusals and unknown outcomes", async () => {
    next = {
      status: 400,
      body: { success: false, generalErrors: [], fieldErrors: { amount: ["min"] } },
    };
    expect((await client.createLink(linkRequest, signal)).kind).toBe("refused");
    next = { status: 429, body: {} };
    expect((await client.createLink(linkRequest, signal)).kind).toBe("retryable");
    next = { status: 502, body: null };
    expect((await client.createLink(linkRequest, signal)).kind).toBe("unknown");
    next = { status: 200, body: { success: true } };
    expect((await client.createLink(linkRequest, signal)).kind).toBe("unknown");
  });
});

describe("refunds", () => {
  test("reads PROCESSED with the asked amount as processed, FAILED as refused", async () => {
    next = {
      status: 200,
      body: { success: true, data: { refund: { id: "r1", amount: "5000", status: "PROCESSED" } } },
    };
    expect(await client.refund(refundRequest, signal)).toEqual({
      kind: "processed",
      providerRefundId: "r1",
    });
    expect(lastKey).toBe("refund-1");
    next = {
      status: 200,
      body: { success: true, data: { refund: { id: "r1", amount: "5000", status: "FAILED" } } },
    };
    expect((await client.refund(refundRequest, signal)).kind).toBe("refused");
  });

  test("never reads a mismatched amount, a key conflict or a server error as refused", async () => {
    next = {
      status: 200,
      body: { success: true, data: { refund: { id: "r1", amount: "4999", status: "PROCESSED" } } },
    };
    expect((await client.refund(refundRequest, signal)).kind).toBe("unknown");
    next = { status: 409, body: { success: false, code: "idempotency_key_conflict" } };
    expect((await client.refund(refundRequest, signal)).kind).toBe("unknown");
    next = { status: 500, body: {} };
    expect((await client.refund(refundRequest, signal)).kind).toBe("unknown");
    next = { status: 400, body: { success: false, code: "refund_amount_exceeds_payment" } };
    expect(await client.refund(refundRequest, signal)).toEqual({
      kind: "refused",
      reason: "refund_amount_exceeds_payment",
    });
  });
});

describe("the payment.paid body", () => {
  test("parses a link payment and ignores other payment types", () => {
    const body = {
      id: "pay_1",
      status: "PAID",
      amount: 5000,
      type: "LINK",
      linkId: "link_1",
      consentId: null,
    };
    expect(parsePaidNotification(body)).toEqual({
      providerPaymentId: "pay_1",
      linkId: "link_1",
      amountMinor: parseMinor("5000"),
    });
    expect(parsePaidNotification({ ...body, type: "SUBSCRIPTION", linkId: null })).toBeNull();
    expect(parsePaidNotification({ ...body, amount: 50.5 })).toBeNull();
    expect(parsePaidNotification({ ...body, status: "PENDING" })).toBeNull();
  });
});
