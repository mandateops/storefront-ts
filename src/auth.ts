/**
 * Who is calling and what they may do. Credentials resolve to a principal bound to one tenant; every
 * command and read is then filtered by that tenant.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export const ROLES = ["merchant", "refunder", "viewer"] as const;

export type Role = (typeof ROLES)[number];

export type Principal = Readonly<{
  subject: string;
  tenantId: string;
  roles: ReadonlySet<Role>;
}>;

/** Resolves a bearer credential to a principal, or null for an unknown credential. */
export type PrincipalDirectory = Readonly<{
  resolve: (bearer: string) => Principal | null;
}>;

export type ServiceAccount = Readonly<{ token: string; principal: Principal }>;

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/**
 * Static service accounts. Every candidate is compared, each in constant time over equal-length
 * digests, so neither the match position nor the token length leaks through timing.
 */
export function staticDirectory(accounts: readonly ServiceAccount[]): PrincipalDirectory {
  const entries = accounts.map((account) => ({
    digest: digest(account.token),
    principal: account.principal,
  }));
  return {
    resolve: (bearer) => {
      const presented = digest(bearer);
      let found: Principal | null = null;
      for (const entry of entries) {
        if (timingSafeEqual(presented, entry.digest)) found = entry.principal;
      }
      return found;
    },
  };
}

export type ServiceTokens = Readonly<{ client: string; operator: string; viewer: string }>;

/** The three service accounts of one tenant: merchant client, refund operator and read-only viewer. */
export function serviceAccounts(
  tenantId: string,
  tokens: ServiceTokens,
): readonly ServiceAccount[] {
  const account = (token: string, subject: string, roles: readonly Role[]): ServiceAccount => ({
    token,
    principal: Object.freeze({ subject, tenantId, roles: new Set(roles) }),
  });
  return [
    account(tokens.client, "svc-client", ["merchant"]),
    account(tokens.operator, "svc-operator", ["merchant", "refunder"]),
    account(tokens.viewer, "svc-viewer", ["viewer"]),
  ];
}

/** Reads a `Bearer` credential from an Authorization header value. */
export function bearerFrom(header: string | null): string | null {
  if (header === null) return null;
  const match = /^Bearer ([\x21-\x7e]{1,512})$/.exec(header);
  return match?.[1] ?? null;
}

export const hasAnyRole = (principal: Principal, roles: readonly Role[]): boolean =>
  roles.some((role) => principal.roles.has(role));
