/** Expected command outcomes, mapped to HTTP only at the transport boundary. */

export type Failure =
  | Readonly<{ kind: "not_found" }>
  | Readonly<{ kind: "conflict"; reason: string }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

export type Result<T> =
  Readonly<{ ok: true; created: boolean; value: T }> | Readonly<{ ok: false; failure: Failure }>;

export const succeeded = <T>(value: T, created = false): Result<T> => ({
  ok: true,
  created,
  value,
});

export const failed = <T>(failure: Failure): Result<T> => ({ ok: false, failure });

/** Thrown inside a transaction to roll it back with an expected failure. */
export class Rejection extends Error {
  override readonly name = "Rejection";
  constructor(readonly failure: Failure) {
    super(failure.kind);
  }
}

/** Runs a transactional body, turning a `Rejection` into a failed result after rollback. */
export async function rejectable<T>(body: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await body();
  } catch (error: unknown) {
    if (error instanceof Rejection) return failed(error.failure);
    throw error;
  }
}
