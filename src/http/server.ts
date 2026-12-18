/**
 * HTTP transport: authentication, authorisation, request validation and the mapping of domain
 * results to status codes. It holds no business rule of its own.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { bearerFrom, hasAnyRole } from "../auth.ts";
import type { Principal, PrincipalDirectory, Role } from "../auth.ts";
import { isIdempotencyKey } from "../domain/commands.ts";
import type { StorefrontContext } from "../domain/context.ts";
import { applyInboxRow, storeDelivery } from "../domain/inbox.ts";
import { cancelIntent, createIntent, findIntent, reconcileOne } from "../domain/intents.ts";
import { intentHistory, intentView, refundView } from "../domain/reads.ts";
import { REFUND_REASONS, requestRefund } from "../domain/refunds.ts";
import type { Failure, Result } from "../domain/results.ts";
import { parseMinor } from "../money.ts";
import { STITCH_EXPRESS } from "../provider/stitchExpress.ts";
import { verifySvix } from "../provider/svix.ts";

const MAX_COMMAND_BYTES = 16_384;

export type WebhookSettings = Readonly<{
  secret: string;
  toleranceSeconds: number;
  maxBytes: number;
}>;

export type ServerDependencies = Readonly<{
  context: StorefrontContext;
  directory: PrincipalDirectory;
  webhook: WebhookSettings;
  nowUnixSeconds: () => number;
  ready: () => Promise<boolean>;
}>;

export type Handler = (request: Request) => Promise<Response>;

const amount = z.string().regex(/^[1-9][0-9]{0,18}$/, "a positive decimal string of minor units");

const createIntentBody = z.strictObject({
  merchantReference: z.string().regex(/^[A-Za-z0-9 -]{1,50}$/),
  payerName: z.string().min(3).max(40),
  amountMinor: amount,
  currency: z.literal("ZAR"),
});

const refundBody = z.strictObject({ amountMinor: amount, reason: z.enum(REFUND_REASONS) });

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const INTENT_PATH = new RegExp(
  `^/v1/payment-intents/(${UUID})(/cancel|/refunds|/reconcile|/history)?$`,
);

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const problem = (status: number, code: string): Response => json(status, { error: code });

function failureResponse(failure: Failure): Response {
  switch (failure.kind) {
    case "not_found":
      return problem(404, "not_found");
    case "conflict":
      return problem(409, failure.reason);
    case "unavailable":
      return problem(502, failure.reason);
  }
}

function respond<T>(result: Result<T>, render: (value: T) => unknown): Response {
  if (!result.ok) return failureResponse(result.failure);
  return json(result.created ? 201 : 200, render(result.value));
}

async function readBody(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return null;
  const text = await request.text();
  return Buffer.byteLength(text, "utf8") > maxBytes ? null : text;
}

async function parseCommand<Schema extends z.ZodType>(
  request: Request,
  schema: Schema,
): Promise<z.infer<Schema> | null> {
  const text = await readBody(request, MAX_COMMAND_BYTES);
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function createHandler(deps: ServerDependencies): Handler {
  const { context } = deps;

  const authorise = (request: Request, roles: readonly Role[]): Principal | Response => {
    const bearer = bearerFrom(request.headers.get("authorization"));
    const principal = bearer === null ? null : deps.directory.resolve(bearer);
    if (principal === null) return problem(401, "unauthenticated");
    return hasAnyRole(principal, roles) ? principal : problem(403, "forbidden");
  };

  const idempotencyKey = (request: Request): string | null => {
    const key = request.headers.get("idempotency-key");
    return key !== null && isIdempotencyKey(key) ? key : null;
  };

  async function webhook(request: Request): Promise<Response> {
    const rawBody = await readBody(request, deps.webhook.maxBytes);
    if (rawBody === null) return problem(413, "too_large");
    const verified = verifySvix({
      secret: deps.webhook.secret,
      headers: {
        messageId: request.headers.get("svix-id"),
        timestamp: request.headers.get("svix-timestamp"),
        signature: request.headers.get("svix-signature"),
      },
      rawBody,
      nowUnixSeconds: deps.nowUnixSeconds(),
      toleranceSeconds: deps.webhook.toleranceSeconds,
    });
    if (!verified.ok) return problem(401, verified.reason);
    const inboxId = await storeDelivery(context, {
      provider: STITCH_EXPRESS,
      messageId: verified.messageId,
      signedAtUnixSeconds: verified.signedAtUnixSeconds,
      rawBody,
    });
    await applyInboxRow(context, inboxId);
    return json(200, { received: true });
  }

  async function intents(request: Request, path: string): Promise<Response> {
    if (path === "/v1/payment-intents") {
      if (request.method !== "POST") return problem(405, "method_not_allowed");
      const principal = authorise(request, ["merchant"]);
      if (principal instanceof Response) return principal;
      const key = idempotencyKey(request);
      if (key === null) return problem(400, "idempotency_key_required");
      const body = await parseCommand(request, createIntentBody);
      if (body === null) return problem(400, "invalid_request");
      const result = await createIntent(context, {
        principal,
        idempotencyKey: key,
        input: { ...body, amountMinor: parseMinor(body.amountMinor) },
      });
      return respond(result, intentView);
    }
    const match = INTENT_PATH.exec(path);
    const intentId = match?.[1];
    if (intentId === undefined) return problem(404, "not_found");
    const action = match?.[2];
    switch (action) {
      case undefined: {
        if (request.method !== "GET") return problem(405, "method_not_allowed");
        const principal = authorise(request, ["merchant", "refunder", "viewer"]);
        if (principal instanceof Response) return principal;
        return respond(await findIntent(context, principal, intentId), intentView);
      }
      case "/history": {
        if (request.method !== "GET") return problem(405, "method_not_allowed");
        const principal = authorise(request, ["viewer", "refunder"]);
        if (principal instanceof Response) return principal;
        return respond(await intentHistory(context, principal, intentId), (history) => history);
      }
      case "/cancel": {
        if (request.method !== "POST") return problem(405, "method_not_allowed");
        const principal = authorise(request, ["merchant"]);
        if (principal instanceof Response) return principal;
        return respond(await cancelIntent(context, principal, intentId), intentView);
      }
      case "/reconcile": {
        if (request.method !== "POST") return problem(405, "method_not_allowed");
        const principal = authorise(request, ["refunder"]);
        if (principal instanceof Response) return principal;
        return respond(await reconcileOne(context, principal, intentId), (outcome) => ({
          outcome,
        }));
      }
      case "/refunds": {
        if (request.method !== "POST") return problem(405, "method_not_allowed");
        const principal = authorise(request, ["refunder"]);
        if (principal instanceof Response) return principal;
        const key = idempotencyKey(request);
        if (key === null) return problem(400, "idempotency_key_required");
        const body = await parseCommand(request, refundBody);
        if (body === null) return problem(400, "invalid_request");
        const result = await requestRefund(context, {
          principal,
          idempotencyKey: key,
          input: { intentId, amountMinor: parseMinor(body.amountMinor), reason: body.reason },
        });
        return respond(result, refundView);
      }
      default:
        return problem(404, "not_found");
    }
  }

  async function route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/health/live") return json(200, { live: true });
    if (path === "/health/ready")
      return (await deps.ready()) ? json(200, { ready: true }) : problem(503, "not_ready");
    if (path === "/v1/webhooks/stitch-express") {
      return request.method === "POST" ? webhook(request) : problem(405, "method_not_allowed");
    }
    if (path.startsWith("/v1/payment-intents")) return intents(request, path);
    return problem(404, "not_found");
  }

  return async (request) => {
    try {
      return await route(request);
    } catch (error: unknown) {
      const requestId = randomUUID();
      console.error(
        JSON.stringify({
          level: "error",
          requestId,
          path: new URL(request.url).pathname,
          error: error instanceof Error ? error.name : "unknown",
          message: error instanceof Error ? error.message : "",
        }),
      );
      return json(500, { error: "internal", requestId });
    }
  };
}
