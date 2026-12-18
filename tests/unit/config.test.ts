import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../../src/config.ts";

const base = {
  DATABASE_URL: "postgres://localhost/storefront",
  STOREFRONT_SERVICE_TENANT: "shop",
  STOREFRONT_CLIENT_TOKEN: "client-token-0123456789abcdef",
  STOREFRONT_OPERATOR_TOKEN: "operator-token-0123456789abcd",
  STOREFRONT_VIEWER_TOKEN: "viewer-token-0123456789abcdef",
  STITCH_BASE_URL: "https://express.stitch.money",
  STITCH_CLIENT_ID: "test-0123",
  STITCH_CLIENT_SECRET: "secret",
  STITCH_WEBHOOK_SECRET: "whsec_c2VjcmV0",
};

describe("configuration", () => {
  test("accepts test credentials with operational defaults", () => {
    const config = loadConfig(base);
    expect(config.stitch.live).toBe(false);
    expect(config.seededDefect).toBe("none");
    expect(config.worker.refundUnknownPolicy).toBe("review");
  });

  test("refuses live credentials unless explicitly allowed", () => {
    expect(() => loadConfig({ ...base, STITCH_CLIENT_ID: "live-0123" })).toThrow(ConfigError);
    expect(
      loadConfig({ ...base, STITCH_CLIENT_ID: "live-0123", STITCH_ALLOW_LIVE: "true" }).stitch.live,
    ).toBe(true);
  });

  test("refuses a seeded defect with live credentials", () => {
    expect(() =>
      loadConfig({
        ...base,
        STITCH_CLIENT_ID: "live-0123",
        STITCH_ALLOW_LIVE: "true",
        STOREFRONT_SEEDED_DEFECT: "credit_every_delivery",
      }),
    ).toThrow(ConfigError);
  });

  test("refuses a provider timeout that outlives the lease, short tokens and shared tokens", () => {
    expect(() => loadConfig({ ...base, STITCH_TIMEOUT_MS: "30000", LEASE_MS: "30000" })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({ ...base, STOREFRONT_VIEWER_TOKEN: "short" })).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ...base, STOREFRONT_VIEWER_TOKEN: base.STOREFRONT_CLIENT_TOKEN }),
    ).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, STITCH_WEBHOOK_SECRET: "plain" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, STOREFRONT_SEEDED_DEFECT: "unknown" })).toThrow(ConfigError);
  });
});
