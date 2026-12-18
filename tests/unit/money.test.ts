import { describe, expect, test } from "bun:test";
import { AmountError, addMinor, formatMinor, parseMinor, subtractMinor } from "../../src/money.ts";

/** A deterministic generator, so a failure reproduces. */
function* seeded(seed: number, count: number): Generator<bigint> {
  let state = BigInt(seed);
  for (let index = 0; index < count; index += 1) {
    state = (state * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    yield state % 9_223_372_036_854_775_808n;
  }
}

describe("minor units", () => {
  test("round-trip through their decimal form over 10,000 generated values", () => {
    for (const value of seeded(7, 10_000))
      expect(parseMinor(formatMinor(value))).toBe(value as never);
  });

  test("accept zero and the 64-bit maximum, refuse anything else", () => {
    expect(parseMinor("0")).toBe(0n as never);
    expect(parseMinor("9223372036854775807")).toBe(9_223_372_036_854_775_807n as never);
    for (const text of ["9223372036854775808", "-1", "01", "1.5", "1e3", " 1", "", "0x10"]) {
      expect(() => parseMinor(text)).toThrow(AmountError);
    }
  });

  test("checked arithmetic refuses to leave the range", () => {
    expect(addMinor(1n, 2n)).toBe(3n as never);
    expect(() => addMinor(9_223_372_036_854_775_807n, 1n)).toThrow(AmountError);
    expect(() => subtractMinor(1n, 2n)).toThrow(AmountError);
  });
});
