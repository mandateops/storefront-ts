/**
 * Stitch Express wire format for payment links, refunds and the `payment.paid` webhook, from the
 * published OpenAPI document and sandbox recordings. Every reply enters as `unknown` and is parsed
 * before it can change state; a reply that does not echo what was asked is treated as unknown.
 */
import { z } from "zod";
import { parseMinor, toMinor } from "../money.ts";
import type {
  CancelLinkOutcome,
  CollectionProvider,
  CreateLinkOutcome,
  CreateLinkRequest,
  PaidNotification,
  ReadLinkOutcome,
  RefundOutcome,
  RefundProvider,
  RefundRequest,
} from "./types.ts";

export const STITCH_EXPRESS = "stitch_express";

/** Tokens live 15 minutes; refresh a minute early so a token never expires mid-request. */
const TOKEN_LIFETIME_MS = 14 * 60 * 1000;
const MAX_REPLY_BYTES = 1_048_576;

export type StitchExpressSettings = Readonly<{
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  timeoutMs: number;
}>;

export type Clock = () => number;

type Reply = Readonly<{ status: number; body: unknown }>;

type Transport = (path: string, init: RequestInit, signal: AbortSignal) => Promise<Reply | null>;

const amountNumber = z.union([z.number().int().nonnegative(), z.string().regex(/^[0-9]+$/)]);

const linkSchema = z.object({
  id: z.string().min(1),
  link: z.string().optional(),
  status: z.enum(["PENDING", "PAID", "CANCELLED", "EXPIRED"]),
  amount: amountNumber,
  merchantReference: z.string().optional(),
  paymentId: z.string().nullable().optional(),
});

const linkReply = z.object({ success: z.literal(true), data: z.object({ payment: linkSchema }) });

const refundReply = z.object({
  success: z.literal(true),
  data: z.object({
    refund: z.object({
      id: z.string().min(1),
      amount: amountNumber,
      status: z.enum(["PROCESSED", "FAILED"]),
    }),
  }),
});

const errorReply = z.object({ success: z.literal(false), code: z.string().optional() });

const tokenReply = z.object({
  success: z.literal(true),
  data: z.object({ accessToken: z.string().min(1) }),
});

/** The documented `PaymentPaidWebhookPayload`; only `type: LINK` concerns payment links. */
const paidWebhook = z.object({
  id: z.string().min(1).max(128),
  status: z.literal("PAID"),
  amount: z.number().int().positive(),
  type: z.string(),
  linkId: z.string().min(1).max(128).nullable(),
});

const errorCode = (body: unknown): string | null => {
  const parsed = errorReply.safeParse(body);
  return parsed.success ? (parsed.data.code ?? null) : null;
};

const sameAmount = (replied: number | string, asked: bigint): boolean => BigInt(replied) === asked;

/** Parses a verified `payment.paid` body; null for any other payment type or a malformed body. */
export function parsePaidNotification(body: unknown): PaidNotification | null {
  const parsed = paidWebhook.safeParse(body);
  if (!parsed.success || parsed.data.type !== "LINK" || parsed.data.linkId === null) return null;
  return {
    providerPaymentId: parsed.data.id,
    linkId: parsed.data.linkId,
    amountMinor: toMinor(BigInt(parsed.data.amount)),
  };
}

function httpTransport(settings: StitchExpressSettings): Transport {
  return async (path, init, signal) => {
    const timeout = AbortSignal.timeout(settings.timeoutMs);
    try {
      const response = await fetch(new URL(path, settings.baseUrl), {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([signal, timeout]),
      });
      const text = await response.text();
      if (text.length > MAX_REPLY_BYTES) return { status: response.status, body: null };
      let body: unknown = null;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
      return { status: response.status, body };
    } catch {
      return null;
    }
  };
}

export type StitchExpressClient = CollectionProvider & RefundProvider;

export function stitchExpressClient(
  settings: StitchExpressSettings,
  clock: Clock = Date.now,
): StitchExpressClient {
  const transport = httpTransport(settings);
  let cached: Readonly<{ token: string; expiresAtMs: number }> | null = null;

  async function accessToken(signal: AbortSignal): Promise<string | null> {
    if (cached !== null && cached.expiresAtMs > clock()) return cached.token;
    const reply = await transport(
      "/api/v1/token",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientId: settings.clientId,
          clientSecret: settings.clientSecret,
          scope: "client_paymentrequest",
        }),
      },
      signal,
    );
    const parsed = tokenReply.safeParse(reply?.body);
    if (reply?.status !== 200 || !parsed.success) return null;
    cached = { token: parsed.data.data.accessToken, expiresAtMs: clock() + TOKEN_LIFETIME_MS };
    return cached.token;
  }

  /** Sends one authorised request; null when no token could be had, so nothing was sent. */
  async function authorised(
    path: string,
    init: Readonly<{ method: string; body?: unknown; idempotencyKey?: string }>,
    signal: AbortSignal,
  ): Promise<Reply | null | "no_token"> {
    const token = await accessToken(signal);
    if (token === null) return "no_token";
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (init.idempotencyKey !== undefined) headers["idempotency-key"] = init.idempotencyKey;
    const reply = await transport(
      path,
      {
        method: init.method,
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      signal,
    );
    if (reply?.status === 401) cached = null;
    return reply;
  }

  const definiteNoEffect = (status: number): boolean =>
    status === 401 || status === 403 || status === 429;

  return {
    name: STITCH_EXPRESS,

    async createLink(request: CreateLinkRequest, signal): Promise<CreateLinkOutcome> {
      const reply = await authorised(
        "/api/v1/payment-links",
        {
          method: "POST",
          idempotencyKey: request.idempotencyKey,
          body: {
            amount: Number(request.amountMinor),
            payerName: request.payerName,
            merchantReference: request.merchantReference,
          },
        },
        signal,
      );
      if (reply === "no_token") return { kind: "retryable", reason: "token_refused" };
      if (reply === null) return { kind: "unknown", reason: "no_reply" };
      if (reply.status === 200) {
        const parsed = linkReply.safeParse(reply.body);
        if (!parsed.success) return { kind: "unknown", reason: "malformed_reply" };
        const link = parsed.data.data.payment;
        if (
          !sameAmount(link.amount, request.amountMinor) ||
          link.merchantReference !== request.merchantReference
        ) {
          return { kind: "unknown", reason: "reply_mismatch" };
        }
        return { kind: "created", linkId: link.id, url: link.link ?? "" };
      }
      if (definiteNoEffect(reply.status))
        return { kind: "retryable", reason: `http_${reply.status}` };
      if (reply.status >= 400 && reply.status < 500) {
        return { kind: "refused", reason: errorCode(reply.body) ?? `http_${reply.status}` };
      }
      return { kind: "unknown", reason: `http_${reply.status}` };
    },

    async cancelLink(linkId, signal): Promise<CancelLinkOutcome> {
      const reply = await authorised(
        `/api/v1/payment-links/${encodeURIComponent(linkId)}/cancel`,
        { method: "POST", body: {} },
        signal,
      );
      if (reply === "no_token") return { kind: "unknown", reason: "token_refused" };
      if (reply === null) return { kind: "unknown", reason: "no_reply" };
      if (reply.status === 200) {
        const parsed = linkReply.safeParse(reply.body);
        if (!parsed.success) return { kind: "unknown", reason: "malformed_reply" };
        const status = parsed.data.data.payment.status;
        if (status === "PAID") return { kind: "already_paid" };
        return status === "PENDING"
          ? { kind: "unknown", reason: "still_pending" }
          : { kind: "cancelled" };
      }
      if (reply.status === 404) return { kind: "not_found" };
      const code = errorCode(reply.body);
      if (code === "payment_link_already_paid" || code === "payment_link_not_cancellable") {
        return { kind: "already_paid" };
      }
      return { kind: "unknown", reason: code ?? `http_${reply.status}` };
    },

    async readLink(linkId, signal): Promise<ReadLinkOutcome> {
      const reply = await authorised(
        `/api/v1/payment-links/${encodeURIComponent(linkId)}`,
        { method: "GET" },
        signal,
      );
      if (reply === "no_token") return { kind: "unknown", reason: "token_refused" };
      if (reply === null) return { kind: "unknown", reason: "no_reply" };
      if (reply.status === 404) return { kind: "not_found" };
      const parsed = linkReply.safeParse(reply.body);
      if (reply.status !== 200 || !parsed.success)
        return { kind: "unknown", reason: `http_${reply.status}` };
      const link = parsed.data.data.payment;
      return {
        kind: "found",
        status: link.status,
        paymentId: link.paymentId ?? null,
        amountMinor: parseMinor(String(link.amount)),
      };
    },

    async refund(request: RefundRequest, signal): Promise<RefundOutcome> {
      const reply = await authorised(
        `/api/v1/payment/${encodeURIComponent(request.providerPaymentId)}/refund`,
        {
          method: "POST",
          idempotencyKey: request.idempotencyKey,
          body: { amount: Number(request.amountMinor), reason: request.reason },
        },
        signal,
      );
      if (reply === "no_token") return { kind: "retryable", reason: "token_refused" };
      if (reply === null) return { kind: "unknown", reason: "no_reply" };
      if (reply.status === 200) {
        const parsed = refundReply.safeParse(reply.body);
        if (!parsed.success) return { kind: "unknown", reason: "malformed_reply" };
        const refund = parsed.data.data.refund;
        if (!sameAmount(refund.amount, request.amountMinor))
          return { kind: "unknown", reason: "reply_mismatch" };
        return refund.status === "PROCESSED"
          ? { kind: "processed", providerRefundId: refund.id }
          : { kind: "refused", reason: "refund_failed" };
      }
      if (definiteNoEffect(reply.status))
        return { kind: "retryable", reason: `http_${reply.status}` };
      if (reply.status === 409)
        return { kind: "unknown", reason: errorCode(reply.body) ?? "http_409" };
      if (reply.status >= 400 && reply.status < 500) {
        return { kind: "refused", reason: errorCode(reply.body) ?? `http_${reply.status}` };
      }
      return { kind: "unknown", reason: `http_${reply.status}` };
    },
  };
}
