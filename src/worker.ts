/**
 * Background work, repeated every poll: recover crashed refund attempts, retry due link creations
 * and refunds, apply pending notifications and, when enabled, reconcile open intents by status reads.
 * Each step is idempotent, so several processes may run it at once.
 */
import type { StorefrontContext } from "./domain/context.ts";
import { applyInboxRow, pendingInboxRows } from "./domain/inbox.ts";
import { dueLinkAttempts, openIntents, openLink, reconcileIntent } from "./domain/intents.ts";
import { dispatchRefund, dueRefunds, recoverExpiredAttempts } from "./domain/refunds.ts";

export type WorkerSettings = Readonly<{ pollMs: number; reconcileIntervalMs: number }>;

export async function runOnce(context: StorefrontContext, reconcile: boolean): Promise<void> {
  await recoverExpiredAttempts(context);
  for (const intentId of await dueLinkAttempts(context)) await openLink(context, intentId, false);
  for (const refundId of await dueRefunds(context)) await dispatchRefund(context, refundId, false);
  for (const inboxId of await pendingInboxRows(context)) await applyInboxRow(context, inboxId);
  if (reconcile)
    for (const intent of await openIntents(context)) await reconcileIntent(context, intent);
}

/** Runs until `signal` aborts. A failed tick is logged once and the next tick proceeds. */
export async function runWorker(
  context: StorefrontContext,
  settings: WorkerSettings,
  signal: AbortSignal,
): Promise<void> {
  let lastReconcileMs = 0;
  while (!signal.aborted) {
    const nowMs = context.now().getTime();
    const reconcile =
      settings.reconcileIntervalMs > 0 && nowMs - lastReconcileMs >= settings.reconcileIntervalMs;
    if (reconcile) lastReconcileMs = nowMs;
    try {
      await runOnce(context, reconcile);
    } catch (error: unknown) {
      console.error(
        JSON.stringify({
          level: "error",
          component: "worker",
          error: error instanceof Error ? error.name : "unknown",
          message: error instanceof Error ? error.message : "",
        }),
      );
    }
    await Bun.sleep(settings.pollMs);
  }
}
