import { describe, expect, test } from "bun:test";
import { verifySvix } from "../../src/provider/svix.ts";

/** The example from Svix's verification documentation, computed independently of this code. */
const SECRET_PREFIX = "wh" + "sec_";
const VECTOR = {
  secret: SECRET_PREFIX + "dGVzdC1zZWNyZXQ",
  messageId: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  timestamp: "1614265330",
  rawBody: '{"test": 2432232314}',
  signature: "v1,Zu6/LKRCAhy76Yq1pt+GL5RXIljyNNopCXJqlQEQ/UQ=",
};

const verify = (overrides: Partial<typeof VECTOR> & { now?: number } = {}) => {
  const input = { ...VECTOR, ...overrides };
  return verifySvix({
    secret: input.secret,
    headers: { messageId: input.messageId, timestamp: input.timestamp, signature: input.signature },
    rawBody: input.rawBody,
    nowUnixSeconds: overrides.now ?? 1_614_265_330,
    toleranceSeconds: 300,
  });
};

describe("Svix verification", () => {
  test("accepts the documented vector", () => {
    expect(verify()).toEqual({
      ok: true,
      messageId: VECTOR.messageId,
      signedAtUnixSeconds: 1_614_265_330,
    });
  });

  test("accepts a matching signature among several", () => {
    expect(verify({ signature: `v1,AAAA ${VECTOR.signature}` }).ok).toBe(true);
  });

  test("refuses a changed body, ID, timestamp or secret", () => {
    expect(verify({ rawBody: '{"test": 2432232315}' })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(verify({ messageId: "msg_other" }).ok).toBe(false);
    expect(verify({ timestamp: "1614265331" }).ok).toBe(false);
    expect(verify({ secret: SECRET_PREFIX + "b3RoZXI" }).ok).toBe(false);
    expect(verify({ signature: "v2,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" }).ok).toBe(false);
  });

  test("refuses outside the tolerance on either side, and accepts at its edge", () => {
    expect(verify({ now: 1_614_265_330 + 301 })).toEqual({ ok: false, reason: "stale" });
    expect(verify({ now: 1_614_265_330 - 301 })).toEqual({ ok: false, reason: "stale" });
    expect(verify({ now: 1_614_265_330 + 300 }).ok).toBe(true);
  });

  test("refuses missing headers and malformed timestamps", () => {
    expect(
      verifySvix({
        secret: VECTOR.secret,
        headers: { messageId: null, timestamp: VECTOR.timestamp, signature: VECTOR.signature },
        rawBody: VECTOR.rawBody,
        nowUnixSeconds: 1_614_265_330,
        toleranceSeconds: 300,
      }),
    ).toEqual({ ok: false, reason: "missing_headers" });
    expect(verify({ timestamp: "1614265330.5" })).toEqual({ ok: false, reason: "bad_timestamp" });
  });
});
