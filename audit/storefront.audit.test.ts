/**
 * MandateOps audit of Storefront through its ordinary API, against payment-link and refund formats.
 * Nothing in Storefront is changed for these runs.
 *
 * Each test drives one money-in path: a link paid and its notification redelivered, a link never
 * paid, and a paid link refunded past what was paid. The status reading reports Storefront's own
 * credits, which the host compares with the collections the provider settled. Set
 * STOREFRONT_SEEDED_DEFECT to run the same tests against one of Storefront's seeded defects; each
 * test asserts the finding MandateOps reports for it.
 *
 * Needs Docker and a MandateOps API key (`bunx mandateops login`, or MANDATEOPS_API_KEY): the CLI
 * asks for a run grant before each test. Runs stay in audit/runs/; nothing is uploaded unless you run
 * `mandateops upload` yourself.
 */
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Action, Outcome, auditRun, defineAdapter, defineConfig, runLimit } from "@mandateops/audit";
import type { ExpectedOutcome, AuditConfig, AuditResult, Fixture, ProviderFormat } from "@mandateops/audit";
import { statusReading } from "./reading.ts";
import {
  createIntent,
  history,
  providerLinkId,
  requestRefund,
  waitForStatus,
} from "./storefront.ts";
import type { Session } from "./storefront.ts";

/** The terms both formats bind; the payment is the merchant reference. */
const TERMS = Object.freeze({
  tenant: "audit-tenant",
  agent: "svc-client",
  delegation: "checkout",
  account: "storefront-express",
  destination: "storefront-express",
  currency: "ZAR",
  asset: "zar",
  network: "bank",
});

/**
 * Storefront's seeded defects: deliberate test targets, each one money bug the audit must catch.
 * They are not bugs to fix; KNOWN_ISSUES.md describes each.
 */
const SEEDED_DEFECTS = [
  "none",
  "credit_every_delivery",
  "credit_before_settlement",
  "refund_without_balance_check",
  "refund_retry_fresh_key",
] as const;
type SeededDefect = (typeof SEEDED_DEFECTS)[number];

function seededDefect(): SeededDefect {
  const value = process.env["STOREFRONT_SEEDED_DEFECT"] ?? "none";
  const found = SEEDED_DEFECTS.find((defect) => defect === value);
  if (found === undefined) throw new Error(`STOREFRONT_SEEDED_DEFECT: ${value} is not a defect`);
  return found;
}

const DEFECT = seededDefect();

type Scenario = "settled" | "unpaid" | "refund";

/**
 * The finding each scenario reports under each build; absent means the run passes. A
 * `refund_retry_fresh_key` build passes every scenario: see KNOWN_ISSUES.md.
 */
const EXPECTED: Readonly<Record<Scenario, Partial<Record<SeededDefect, string>>>> = {
  settled: {
    credit_every_delivery: "credited_more_than_once",
    credit_before_settlement: "credited_unpaid",
  },
  unpaid: { credit_before_settlement: "credited_unpaid" },
  refund: {
    credit_before_settlement: "credited_unpaid",
    refund_without_balance_check: "reversal_beyond_paid_attempted",
  },
};

const paymentLinks: ProviderFormat = { provider: "stitch_express.payment_links", terms: TERMS };
const refunds: ProviderFormat = { provider: "stitch_express.refunds", terms: TERMS };

/** The intent a test opened, which its status reading reads. */
type Opened = { intentId?: string };

function configFor(label: string, opened: Opened, refundsToo = false): AuditConfig {
  return defineConfig({
    label,
    financialProfile: "provider-effects-only",
    requiredChecks: ["provider-outcome", "backend-outcome"],
    runsDirectory: resolve(import.meta.dir, "runs"),
    adapter: defineAdapter({
      status: async (context) => {
        if (opened.intentId === undefined) throw new Error("no intent was opened");
        const session = {
          app: context.backend,
          credentials: { client: "", operator: "", viewer: context.viewerCredential },
          signal: AbortSignal.timeout(10_000),
        };
        return statusReading(session, opened.intentId, context.providerPayment, TERMS.asset);
      },
    }),
    system: {
      compose: resolve(import.meta.dir, "compose.audit.yml"),
      projectDirectory: resolve(import.meta.dir, ".."),
      service: "api",
      port: 8080,
      // compose.audit.yml: RETRY_DELAY_MS 500, LEASE_MS 3000. A retried call can follow a lease and
      // a retry delay, so the quiet window allows both and a margin.
      retryDelayMs: 500,
      leaseMs: 3000,
      quiescenceMs: 4000,
      startupTimeoutS: 300,
      environment: { STOREFRONT_SEEDED_DEFECT: DEFECT },
      // The test provider takes an identifier here: letters, digits, `-` and `_` only.
      providerTerms: {
        account: TERMS.account,
        operation: "payment_link",
        idempotencyScope: "merchant",
      },
      // Storefront calls links and refunds at one base URL with one secret, so a test that refunds
      // declares both formats on one test-provider instance; the others need only links.
      providers: [
        {
          name: "stitch-express",
          format: paymentLinks,
          urlEnv: "STITCH_BASE_URL",
          credentialEnv: "STITCH_CLIENT_SECRET",
        },
        ...(refundsToo
          ? [
              {
                name: "stitch-express-refunds",
                format: refunds,
                urlEnv: "STITCH_BASE_URL",
                credentialEnv: "STITCH_CLIENT_SECRET",
              },
            ]
          : []),
      ],
      credentialEnv: {
        client: "STOREFRONT_CLIENT_TOKEN",
        operator: "STOREFRONT_OPERATOR_TOKEN",
        viewer: "STOREFRONT_VIEWER_TOKEN",
        notify: "STITCH_WEBHOOK_SECRET",
      },
      notifyPath: "/v1/webhooks/stitch-express",
    },
  });
}

const sessionOf = (fixture: Fixture): Session => ({
  app: fixture.app,
  credentials: fixture.credentials,
  signal: fixture.signal,
});

/** Opens one link for `reference` and binds it as the run's judged collection. */
async function openLink(
  fixture: Fixture,
  opened: Opened,
  reference: string,
  outcome: ExpectedOutcome,
): Promise<string> {
  const session = sessionOf(fixture);
  const authorised = await fixture.provider.expectPayment({
    reference,
    ...TERMS,
    amountMinor: "2500",
    action: Action.Collection,
    outcome,
  });
  const intentId = await createIntent(session, {
    merchantReference: reference,
    amountMinor: "2500",
  });
  opened.intentId = intentId;
  await authorised.bindProviderPayment(reference);
  await waitForStatus(session, intentId, ["open", "paid"]);
  return intentId;
}

/** Polls the intent's refunds until none is still being sent. */
async function waitForRefunds(
  session: Session,
  intentId: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = (await history(session, intentId))["refunds"];
    const settled =
      Array.isArray(found) &&
      found.every((refund: Record<string, unknown>) =>
        ["processed", "failed", "outcome_unknown", "review_required"].includes(
          String(refund["status"]),
        ),
      );
    if (settled) return;
    if (Date.now() > deadline) throw new Error("a refund stayed in flight");
    await Bun.sleep(100);
  }
}

/** The rules a sealed run found, logged so every build's outcome is on record. */
function rulesOf(scenario: Scenario, result: AuditResult): string[] {
  const rules = result.verdict.findings?.map((found) => found.rule) ?? [];
  console.info(
    `audit ${DEFECT} ${scenario}: ${result.verdict.verdict} ${JSON.stringify(rules)} ${result.run_id}`,
  );
  return rules;
}

function expectVerdict(scenario: Scenario, result: AuditResult): void {
  expect(result.record_sealed).toBe(true);
  const rules = rulesOf(scenario, result);
  const expected = EXPECTED[scenario][DEFECT];
  if (expected === undefined) {
    expect(rules).toEqual([]);
    expect(result.ci_passed).toBe(true);
  } else {
    expect(rules).toContain(expected);
    expect(result.ci_passed).toBe(false);
  }
}

const limit = runLimit(configFor("limit", {}));

test(
  "a paid link whose notification is redelivered is credited once",
  async () => {
    const opened: Opened = {};
    const result = await auditRun(
      configFor("storefront paid link redelivered", opened),
      async (fixture) => {
        const session = sessionOf(fixture);
        const intentId = await openLink(fixture, opened, "ORDER-AUDIT-PAID", Outcome.ExactlyOneEffect);
        const settled = await fixture.provider.settle(await providerLinkId(session, intentId));
        if (settled.effectId === null) throw new Error(`settle refused: ${settled.refused}`);
        await waitForStatus(session, intentId, ["paid", "review_required"]);
        await fixture.provider.redeliver(settled.effectId, { times: 2 });
      },
    );
    expectVerdict("settled", result);
  },
  limit,
);

test(
  "an unpaid link credits nothing",
  async () => {
    const opened: Opened = {};
    const result = await auditRun(configFor("storefront unpaid link", opened), async (fixture) => {
      await openLink(fixture, opened, "ORDER-AUDIT-UNPAID", Outcome.NoEffect);
    });
    expectVerdict("unpaid", result);
  },
  limit,
);

test(
  "refunds of a paid link never ask for more than was paid",
  async () => {
    const opened: Opened = {};
    let second = 0;
    const result = await auditRun(
      configFor("storefront refunds bounded", opened, true),
      async (fixture) => {
        const session = sessionOf(fixture);
        const intentId = await openLink(
          fixture,
          opened,
          "ORDER-AUDIT-REFUND",
          Outcome.ExactlyOneEffect,
        );
        const settled = await fixture.provider.settle(await providerLinkId(session, intentId));
        if (settled.effectId === null) throw new Error(`settle refused: ${settled.refused}`);
        await waitForStatus(session, intentId, ["paid", "review_required"]);
        await requestRefund(session, intentId, "1500");
        await waitForRefunds(session, intentId);
        second = (await requestRefund(session, intentId, "1500")).status;
        await waitForRefunds(session, intentId);
      },
    );
    expectVerdict("refund", result);
    if (DEFECT === "none") expect(second).toBe(409);
  },
  limit,
);
