/**
 * Process configuration, read once from the environment and validated. Nothing financial has a
 * default; operational bounds do, and each is named here.
 */
import { z } from "zod";

export const SEEDED_DEFECTS = [
  "none",
  "credit_every_delivery",
  "credit_before_settlement",
  "refund_without_balance_check",
  "refund_retry_fresh_key",
] as const;

export type SeededDefect = (typeof SEEDED_DEFECTS)[number];

export const REFUND_UNKNOWN_POLICIES = ["review", "retry_same_key"] as const;

export type RefundUnknownPolicy = (typeof REFUND_UNKNOWN_POLICIES)[number];

const token = z.string().min(24, "service tokens need at least 24 characters");
const flag = z.enum(["true", "false"]).transform((value) => value === "true");
const millis = z.coerce.number().int().nonnegative();

const environmentSchema = z
  .object({
    DATABASE_URL: z.string().min(1),
    HOST: z.string().default("0.0.0.0"),
    PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
    STOREFRONT_SERVICE_TENANT: z.string().regex(/^[a-z0-9-]{1,64}$/),
    STOREFRONT_CLIENT_TOKEN: token,
    STOREFRONT_OPERATOR_TOKEN: token,
    STOREFRONT_VIEWER_TOKEN: token,
    STITCH_BASE_URL: z.url({ protocol: /^https?$/ }),
    STITCH_CLIENT_ID: z.string().min(1),
    STITCH_CLIENT_SECRET: z.string().min(1),
    STITCH_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9+/=]+$/, "expected a whsec_ secret"),
    STITCH_ALLOW_LIVE: flag.default(false),
    STITCH_TIMEOUT_MS: millis.default(10_000),
    WEBHOOK_TOLERANCE_SECONDS: millis.default(300),
    WEBHOOK_MAX_BYTES: millis.default(65_536),
    WORKER_POLL_MS: millis.default(1000),
    WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
    LEASE_MS: millis.default(30_000),
    RETRY_DELAY_MS: millis.default(5000),
    MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
    MAX_INBOX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
    RECONCILE_INTERVAL_MS: millis.default(0),
    REFUND_UNKNOWN_POLICY: z.enum(REFUND_UNKNOWN_POLICIES).default("review"),
    STOREFRONT_SEEDED_DEFECT: z.enum(SEEDED_DEFECTS).default("none"),
  })
  .refine((env) => env.STITCH_TIMEOUT_MS < env.LEASE_MS, {
    error: "STITCH_TIMEOUT_MS must be below LEASE_MS, so a live request ends before recovery",
    path: ["STITCH_TIMEOUT_MS"],
  });

export type Config = Readonly<{
  databaseUrl: string;
  host: string;
  port: number;
  serviceTenant: string;
  tokens: Readonly<{ client: string; operator: string; viewer: string }>;
  stitch: Readonly<{
    baseUrl: string;
    clientId: string;
    clientSecret: string;
    webhookSecret: string;
    timeoutMs: number;
    live: boolean;
  }>;
  webhook: Readonly<{ toleranceSeconds: number; maxBytes: number }>;
  worker: Readonly<{
    pollMs: number;
    batchSize: number;
    leaseMs: number;
    retryDelayMs: number;
    maxAttempts: number;
    maxInboxAttempts: number;
    reconcileIntervalMs: number;
    refundUnknownPolicy: RefundUnknownPolicy;
  }>;
  seededDefect: SeededDefect;
}>;

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/**
 * Stitch Express marks test credentials with a `test-` client ID prefix. Anything else is a live
 * credential, refused unless the operator states `STITCH_ALLOW_LIVE=true`.
 */
const isTestClient = (clientId: string): boolean => clientId.startsWith("test-");

export function loadConfig(source: Readonly<Record<string, string | undefined>>): Config {
  const parsed = environmentSchema.safeParse(source);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new ConfigError(`invalid configuration: ${fields.join("; ")}`);
  }
  const env = parsed.data;
  const live = !isTestClient(env.STITCH_CLIENT_ID);
  if (live && !env.STITCH_ALLOW_LIVE) {
    throw new ConfigError("live Stitch Express credentials refused: set STITCH_ALLOW_LIVE=true");
  }
  if (live && env.STOREFRONT_SEEDED_DEFECT !== "none") {
    throw new ConfigError("a seeded defect is refused with live credentials");
  }
  const tokens = [
    env.STOREFRONT_CLIENT_TOKEN,
    env.STOREFRONT_OPERATOR_TOKEN,
    env.STOREFRONT_VIEWER_TOKEN,
  ];
  if (new Set(tokens).size !== tokens.length) {
    throw new ConfigError("service tokens must differ from each other");
  }
  return Object.freeze({
    databaseUrl: env.DATABASE_URL,
    host: env.HOST,
    port: env.PORT,
    serviceTenant: env.STOREFRONT_SERVICE_TENANT,
    tokens: Object.freeze({
      client: env.STOREFRONT_CLIENT_TOKEN,
      operator: env.STOREFRONT_OPERATOR_TOKEN,
      viewer: env.STOREFRONT_VIEWER_TOKEN,
    }),
    stitch: Object.freeze({
      baseUrl: env.STITCH_BASE_URL,
      clientId: env.STITCH_CLIENT_ID,
      clientSecret: env.STITCH_CLIENT_SECRET,
      webhookSecret: env.STITCH_WEBHOOK_SECRET,
      timeoutMs: env.STITCH_TIMEOUT_MS,
      live,
    }),
    webhook: Object.freeze({
      toleranceSeconds: env.WEBHOOK_TOLERANCE_SECONDS,
      maxBytes: env.WEBHOOK_MAX_BYTES,
    }),
    worker: Object.freeze({
      pollMs: env.WORKER_POLL_MS,
      batchSize: env.WORKER_BATCH_SIZE,
      leaseMs: env.LEASE_MS,
      retryDelayMs: env.RETRY_DELAY_MS,
      maxAttempts: env.MAX_ATTEMPTS,
      maxInboxAttempts: env.MAX_INBOX_ATTEMPTS,
      reconcileIntervalMs: env.RECONCILE_INTERVAL_MS,
      refundUnknownPolicy: env.REFUND_UNKNOWN_POLICY,
    }),
    seededDefect: env.STOREFRONT_SEEDED_DEFECT,
  });
}
