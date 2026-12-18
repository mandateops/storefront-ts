/**
 * Svix webhook signature verification, as Stitch Express signs `payment.paid`.
 *
 * The signed content is `${svix-id}.${svix-timestamp}.${raw body}`, signed with HMAC-SHA256 under the
 * base64 key after `whsec_`. `svix-signature` holds one or more space-separated `v1,<base64>`
 * signatures. Written over node:crypto rather than the `svix` package because that package fixes its
 * timestamp tolerance at five minutes and Storefront makes it configuration.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type SvixHeaders = Readonly<{
  messageId: string | null;
  timestamp: string | null;
  signature: string | null;
}>;

export type SvixVerification = Readonly<{
  secret: string;
  headers: SvixHeaders;
  rawBody: string;
  nowUnixSeconds: number;
  toleranceSeconds: number;
}>;

export type SvixRejection = "missing_headers" | "bad_timestamp" | "stale" | "bad_signature";

export type SvixResult =
  | Readonly<{ ok: true; messageId: string; signedAtUnixSeconds: number }>
  | Readonly<{ ok: false; reason: SvixRejection }>;

const PREFIX = "whsec_";

function secretKey(secret: string): Buffer {
  if (!secret.startsWith(PREFIX)) throw new TypeError("webhook secret must start with whsec_");
  return Buffer.from(secret.slice(PREFIX.length), "base64");
}

/** Computes the `v1` signature for a message; exported for test stand-ins that sign deliveries. */
export function svixSignature(
  secret: string,
  messageId: string,
  timestamp: string,
  rawBody: string,
): string {
  return createHmac("sha256", secretKey(secret))
    .update(`${messageId}.${timestamp}.${rawBody}`, "utf8")
    .digest("base64");
}

export function verifySvix(input: SvixVerification): SvixResult {
  const { messageId, timestamp, signature } = input.headers;
  if (messageId === null || timestamp === null || signature === null) {
    return { ok: false, reason: "missing_headers" };
  }
  if (!/^[0-9]{1,12}$/.test(timestamp)) return { ok: false, reason: "bad_timestamp" };
  const signedAt = Number(timestamp);
  if (Math.abs(input.nowUnixSeconds - signedAt) > input.toleranceSeconds) {
    return { ok: false, reason: "stale" };
  }
  const expected = Buffer.from(
    svixSignature(input.secret, messageId, timestamp, input.rawBody),
    "base64",
  );
  let matched = false;
  for (const candidate of signature.split(" ")) {
    const [version, encoded] = candidate.split(",", 2);
    if (version !== "v1" || encoded === undefined) continue;
    const presented = Buffer.from(encoded, "base64");
    if (presented.length === expected.length && timingSafeEqual(presented, expected))
      matched = true;
  }
  return matched
    ? { ok: true, messageId, signedAtUnixSeconds: signedAt }
    : { ok: false, reason: "bad_signature" };
}
