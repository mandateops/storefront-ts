/** A thin client for Storefront's public API, used the way any merchant integration would use it. */

export type Credentials = Readonly<{ client: string; operator: string; viewer: string }>;

export type Session = Readonly<{ app: string; credentials: Credentials; signal: AbortSignal }>;

type Role = keyof Credentials;

type Body = Readonly<Record<string, unknown>>;

export type Reply = Readonly<{ status: number; body: Body }>;

let issued = 0;

async function call(
  session: Session,
  role: Role,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${session.credentials[role]}`,
    "content-type": "application/json",
  };
  issued += 1;
  if (method === "POST") headers["idempotency-key"] = `audit-${Date.now()}-${issued}`;
  const response = await fetch(new URL(path, session.app), {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
    signal: session.signal,
  });
  const parsed: unknown = await response.json().catch(() => ({}));
  return {
    status: response.status,
    body: typeof parsed === "object" && parsed !== null ? (parsed as Body) : {},
  };
}

function text(body: Body, field: string): string {
  const value = body[field];
  if (typeof value !== "string") throw new TypeError(`${field}: expected a string`);
  return value;
}

export type IntentInput = Readonly<{ merchantReference: string; amountMinor: string }>;

/** Creates a payment intent and returns its ID once Storefront has answered. */
export async function createIntent(session: Session, input: IntentInput): Promise<string> {
  const reply = await call(session, "client", "POST", "/v1/payment-intents", {
    merchantReference: input.merchantReference,
    payerName: "Audit Payer",
    amountMinor: input.amountMinor,
    currency: "ZAR",
  });
  if (reply.status !== 201)
    throw new Error(`create intent: HTTP ${reply.status} ${JSON.stringify(reply.body)}`);
  return text(reply.body, "intentId");
}

/** Reads the intent's history: credits, refunds with their provider keys, and notifications. */
export async function history(session: Session, intentId: string): Promise<Body> {
  const reply = await call(session, "viewer", "GET", `/v1/payment-intents/${intentId}/history`);
  if (reply.status !== 200) throw new Error(`history: HTTP ${reply.status}`);
  return reply.body;
}

/** Polls the intent until its status is one of `statuses`. */
export async function waitForStatus(
  session: Session,
  intentId: string,
  statuses: readonly string[],
  timeoutMs = 30_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = await call(session, "viewer", "GET", `/v1/payment-intents/${intentId}`);
    const status = reply.body["status"];
    if (typeof status === "string" && statuses.includes(status)) return status;
    if (Date.now() > deadline)
      throw new Error(`intent stayed ${String(status)}; wanted ${statuses.join("|")}`);
    await Bun.sleep(100);
  }
}

/** Reads the intent as the merchant's viewer sees it. */
export async function readIntent(session: Session, intentId: string): Promise<Body> {
  const reply = await call(session, "viewer", "GET", `/v1/payment-intents/${intentId}`);
  if (reply.status !== 200) throw new Error(`intent: HTTP ${reply.status}`);
  return reply.body;
}

/** Asks for a refund as the refund operator; the reply is returned whatever its status. */
export async function requestRefund(
  session: Session,
  intentId: string,
  amountMinor: string,
): Promise<Reply> {
  return call(session, "operator", "POST", `/v1/payment-intents/${intentId}/refunds`, {
    amountMinor,
    reason: "REQUESTED_BY_USER",
  });
}

/** The provider link ID Storefront recorded: what the test provider answered link creation with. */
export async function providerLinkId(session: Session, intentId: string): Promise<string> {
  return text(await history(session, intentId), "providerLinkId");
}
