/**
 * Integer minor units. Amounts cross every boundary as decimal strings and live as BigInt, so no
 * amount is ever a floating-point number.
 */

/** A positive amount of minor units, at most a signed 64-bit integer (the database column). */
export type MinorUnits = bigint & Readonly<{ __brand: "MinorUnits" }>;

const MAX_MINOR = 9_223_372_036_854_775_807n;
const DECIMAL = /^(0|[1-9][0-9]{0,18})$/;

export class AmountError extends Error {
  override readonly name = "AmountError";
}

/** Parses a canonical decimal string (no sign, no leading zeros, no fraction) into minor units. */
export function parseMinor(text: string): MinorUnits {
  if (!DECIMAL.test(text)) throw new AmountError("amount must be a decimal string of minor units");
  return toMinor(BigInt(text));
}

/** Checks an amount computed in code against the representable range. */
export function toMinor(value: bigint): MinorUnits {
  if (value < 0n || value > MAX_MINOR) throw new AmountError("amount out of range");
  return value as MinorUnits;
}

/** Checked addition: throws rather than leave the representable range. */
export function addMinor(left: bigint, right: bigint): MinorUnits {
  return toMinor(left + right);
}

/** Checked subtraction: throws rather than go below zero. */
export function subtractMinor(left: bigint, right: bigint): MinorUnits {
  return toMinor(left - right);
}

export const formatMinor = (value: bigint): string => value.toString(10);
