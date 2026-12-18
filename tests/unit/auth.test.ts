import { describe, expect, test } from "bun:test";
import { bearerFrom, serviceAccounts, staticDirectory } from "../../src/auth.ts";

const directory = staticDirectory([
  ...serviceAccounts("tenant-a", {
    client: "a-client-token-0123456789abcdef",
    operator: "a-operator-token-0123456789abcd",
    viewer: "a-viewer-token-0123456789abcdef",
  }),
]);

describe("service accounts", () => {
  test("resolve each token to its tenant and roles", () => {
    const operator = directory.resolve("a-operator-token-0123456789abcd");
    expect(operator?.tenantId).toBe("tenant-a");
    expect([...(operator?.roles ?? [])]).toEqual(["merchant", "refunder"]);
    expect([...(directory.resolve("a-viewer-token-0123456789abcdef")?.roles ?? [])]).toEqual([
      "viewer",
    ]);
  });

  test("refuse unknown, truncated and extended tokens", () => {
    expect(directory.resolve("a-client-token-0123456789abcde")).toBeNull();
    expect(directory.resolve("a-client-token-0123456789abcdef0")).toBeNull();
    expect(directory.resolve("")).toBeNull();
  });

  test("read only well-formed Bearer headers", () => {
    expect(bearerFrom("Bearer abc")).toBe("abc");
    expect(bearerFrom("bearer abc")).toBeNull();
    expect(bearerFrom("Bearer a b")).toBeNull();
    expect(bearerFrom(null)).toBeNull();
  });
});
