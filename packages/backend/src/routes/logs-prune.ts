/**
 * App log retention (ADR-008 §2).
 *
 * `app_logs` had no retention and nothing that deleted from it — fine while the
 * table was unused, a growth problem the moment automatic SDK capture is on,
 * because `pas` is a single D1 shared by every app.
 *
 * Follows the existing recurring-job convention (routes/payout-cron.ts): an
 * internal endpoint guarded by `X-Internal-Token`, driven by a scheduled GitHub
 * Actions workflow, rather than a Worker cron trigger. The backend has no
 * `[triggers]` block and adding one would mean restructuring the default export,
 * which service-binding callers and every route test depend on.
 *
 * Trade-off, stated so it isn't discovered later: pruning now depends on an
 * external scheduler. If the workflow silently stops, the table grows unnoticed —
 * so the response reports what remains and the workflow surfaces it.
 */

import { Hono } from 'hono';
import { internalTokenOk } from '@proappstore/build-core';
import { recordHealth } from '../lib/metric-aggregates.js';
import { HttpError } from '../lib/auth.js';
import type { Env } from '../types.js';

export const logsPruneRoutes = new Hono<{ Bindings: Env }>();

/** Detail rows older than this are deleted. The metrics tier (Analytics Engine)
 *  keeps 90 days, so trends outlive the rows they came from. */
export const RETENTION_DAYS = 30;
/** Usage counters are tiny but unbounded; keep a little history for the console. */
const USAGE_RETENTION_DAYS = 90;
/** Bound each run so one call cannot exceed D1 statement limits on a large table. */
export const PRUNE_BATCH_LIMIT = 10_000;

/**
 * Rate-limit ledgers and counters, only ever read inside their current window
 * and never deleted before: the append-only per-request ledgers (#223), and the
 * per-day / per-window counters (#27) whose migrations added a pruning index
 * but no prune. Each lists its time column's unit — `day` is a UTC YYYY-MM-DD
 * string — because a unit mix-up would delete live window rows and bypass the
 * limit.
 */
export const LEDGER_RETENTION_DAYS = 2; // > every window read: 60 s … 24 h, and the UTC day
export const RATE_LIMIT_LEDGERS = [
  { table: 'maps_usage', column: 'ts', unit: 's' },
  { table: 'sms_usage', column: 'sent_at', unit: 'ms' },
  { table: 'notification_log', column: 'sent_at', unit: 's' },
  { table: 'app_proxy_usage', column: 'day', unit: 'day' },
  { table: 'app_proxy_usage_user', column: 'day', unit: 'day' },
  { table: 'ai_daily_budget', column: 'date', unit: 'day' },
  { table: 'license_validate_attempts', column: 'window_start', unit: 'ms' }, // key = caller IP
  { table: 'provision_attempts', column: 'window_start', unit: 'ms' },
] as const;

function ledgerCutoff(cutoffMs: number, unit: (typeof RATE_LIMIT_LEDGERS)[number]['unit']): number | string {
  if (unit === 'day') return new Date(cutoffMs).toISOString().slice(0, 10);
  return unit === 's' ? Math.floor(cutoffMs / 1000) : cutoffMs;
}

/**
 * Webhook delivery log (#27): one row per hook per event, holding the full
 * payload (a `storage.uploaded` row carries the uploader's user id and key).
 * Nothing reads it back; keep a week for debugging a delivery, and drop rows
 * whose webhook was deleted. `created_at` is in seconds.
 */
export const WEBHOOK_DELIVERY_RETENTION_DAYS = 7;
/**
 * Scheduled-action run history (#27): one row per run, forever, while owners
 * see at most the latest 200 per app. Keep 30 days, like app logs. Safe for the
 * executor: due minutes come only from the current tick (no backfill), and the
 * failure breaker lives in `scheduled_action_state`, not in these rows. A
 * `claimed` or `queued` row is never deleted — it is the live-run overlap guard, and
 * stale-claim recovery (10 min) and the queued sweep (60 min, #257) finish it. `due_at` is in ms.
 */
export const SCHEDULED_RUN_RETENTION_DAYS = 30;
/** #256: inbound-hook delivery rows (the de-dupe record). */
const HOOK_DELIVERY_RETENTION_DAYS = 14;
/** #730: expired Google connection requests. The consent error page reads expired
 *  rows for its "Return to your app" link, so they outlive their 10-minute expiry. */
const GOOGLE_OAUTH_STATE_RETENTION_DAYS = 1;
const RETENTION_PRUNES = [
  {
    // #391: incident counters keep the app-log retention; the evaluator reads
    // at most the last 30 minutes plus one baseline window.
    key: 'app_metric_buckets',
    table: 'app_metric_buckets',
    where: 'bucket_start < ?',
    binds: (nowMs: number) => [cutoffMs(nowMs, RETENTION_DAYS)],
  },
  {
    key: 'webhook_deliveries',
    table: 'webhook_deliveries',
    where: 'created_at < ?',
    binds: (nowMs: number) => [Math.floor(cutoffMs(nowMs, WEBHOOK_DELIVERY_RETENTION_DAYS) / 1000)],
  },
  {
    key: 'webhook_deliveries_orphaned',
    table: 'webhook_deliveries',
    where: 'NOT EXISTS (SELECT 1 FROM app_webhooks w WHERE w.id = webhook_deliveries.webhook_id)',
    binds: () => [],
  },
  {
    key: 'scheduled_action_runs',
    table: 'scheduled_action_runs',
    where: "due_at < ? AND status NOT IN ('claimed', 'queued')",
    binds: (nowMs: number) => [cutoffMs(nowMs, SCHEDULED_RUN_RETENTION_DAYS)],
  },
  {
    // #256: inbound-hook deliveries keep 14 days — longer than GitHub's
    // redelivery window, so de-dupe holds — and never hold a body.
    key: 'app_hook_deliveries',
    table: 'app_hook_deliveries',
    where: 'received_at < ?',
    binds: (nowMs: number) => [cutoffMs(nowMs, HOOK_DELIVERY_RETENTION_DAYS)],
  },
  {
    // #275: per-app per-day app-worker usage, kept like the other usage counters.
    key: 'app_worker_usage',
    table: 'app_worker_usage',
    where: 'day < ?',
    binds: (nowMs: number) => [new Date(cutoffMs(nowMs, USAGE_RETENTION_DAYS)).toISOString().slice(0, 10)],
  },
  {
    // #253: one row per app-worker invocation, kept as long as scheduled runs.
    key: 'app_worker_invocations',
    table: 'app_worker_invocations',
    where: 'started_at < ?',
    binds: (nowMs: number) => [cutoffMs(nowMs, SCHEDULED_RUN_RETENTION_DAYS)],
  },
  {
    // #378: one row per deploy attempt, refused OIDC deploys included. Kept as
    // long as invocations, except each app's newest, which the worker status shows.
    key: 'app_worker_deploys',
    table: 'app_worker_deploys',
    where: `created_at < ? AND id != (SELECT d.id FROM app_worker_deploys d WHERE d.app_id = app_worker_deploys.app_id ORDER BY d.created_at DESC, d.id DESC LIMIT 1)`,
    binds: (nowMs: number) => [cutoffMs(nowMs, SCHEDULED_RUN_RETENTION_DAYS)],
  },
  {
    // #730: a revoked grant still holds a calendar id (often an email address)
    // and name, and nothing reads it. An active grant has no revoked_at.
    key: 'google_calendar_grants',
    table: 'google_calendar_grants',
    where: 'revoked_at IS NOT NULL',
    binds: () => [],
  },
  {
    key: 'google_calendar_oauth_states',
    table: 'google_calendar_oauth_states',
    where: 'expires_at < ?',
    binds: (nowMs: number) => [cutoffMs(nowMs, GOOGLE_OAUTH_STATE_RETENTION_DAYS)],
  },
  {
    key: 'google_calendar_context_grants',
    table: 'google_calendar_context_grants',
    where: 'revoked_at IS NOT NULL',
    binds: () => [],
  },
  {
    // Includes the requested booking email; do not retain expired hints indefinitely.
    key: 'google_calendar_context_oauth_states',
    table: 'google_calendar_context_oauth_states',
    where: 'expires_at < ?',
    binds: (nowMs: number) => [cutoffMs(nowMs, GOOGLE_OAUTH_STATE_RETENTION_DAYS)],
  },
] as const;

export function cutoffMs(nowMs: number, days: number): number {
  return nowMs - days * 24 * 60 * 60 * 1000;
}

logsPruneRoutes.post('/internal/logs/prune', async (c) => {
  if (!internalTokenOk(c.req.header('X-Internal-Token'), c.env.INTERNAL_TOKEN)) {
    throw new HttpError('forbidden', 403);
  }

  const now = Date.now();
  // Prune on `ingested_at` (server clock), never `ts` (client clock): a forged
  // far-future `ts` would otherwise make a row immortal.
  const cutoff = cutoffMs(now, RETENTION_DAYS);

  const deleted = await c.env.DB.prepare(
    `DELETE FROM app_logs WHERE id IN (
       SELECT id FROM app_logs WHERE ingested_at < ? ORDER BY ingested_at ASC LIMIT ?
     )`,
  )
    .bind(cutoff, PRUNE_BATCH_LIMIT)
    .run();

  const usageCutoffDay = new Date(cutoffMs(now, USAGE_RETENTION_DAYS)).toISOString().slice(0, 10);
  const usageDeleted = await c.env.DB.prepare('DELETE FROM app_log_usage WHERE day < ?')
    .bind(usageCutoffDay)
    .run();

  const remaining = await c.env.DB.prepare(
    'SELECT COUNT(*) AS n FROM app_logs WHERE ingested_at < ?',
  )
    .bind(cutoff)
    .first<{ n: number }>();

  const overdue = remaining?.n ?? 0;

  // Batch-bounded per table by rowid (the AUTOINCREMENT id on the ledgers; the
  // counters have composite or text keys). One ledger failing never blocks
  // app-log retention or the others.
  const ledgerCutoffMs = cutoffMs(now, LEDGER_RETENTION_DAYS);
  const ledgerRowsDeleted: Record<string, number> = {};
  const ledgerErrors: Record<string, string> = {};
  for (const { table, column, unit } of RATE_LIMIT_LEDGERS) {
    try {
      const res = await c.env.DB.prepare(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column} < ? LIMIT ?)`,
      ).bind(ledgerCutoff(ledgerCutoffMs, unit), PRUNE_BATCH_LIMIT).run();
      ledgerRowsDeleted[table] = res.meta?.changes ?? 0;
    } catch (err) {
      ledgerErrors[table] = err instanceof Error ? err.message.slice(0, 200) : 'prune failed';
      console.error(`[logs-prune] ledger prune failed table=${table}`, ledgerErrors[table]);
    }
  }
  // Same batching and isolation; reported alongside the ledgers so the prune
  // workflow's existing error and backlog checks cover them.
  for (const { key, table, where, binds } of RETENTION_PRUNES) {
    try {
      const res = await c.env.DB.prepare(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ?)`,
      ).bind(...binds(now), PRUNE_BATCH_LIMIT).run();
      ledgerRowsDeleted[key] = res.meta?.changes ?? 0;
    } catch (err) {
      ledgerErrors[key] = err instanceof Error ? err.message.slice(0, 200) : 'prune failed';
      console.error(`[logs-prune] retention prune failed key=${key}`, ledgerErrors[key]);
    }
  }

  // #391: the prune's own health; a partial run (any retention prune failed) is degraded.
  await recordHealth(c.env.DB, 'prune', '', Object.keys(ledgerErrors).length === 0, 'retention_prune_failed');

  return c.json({
    ok: true,
    retentionDays: RETENTION_DAYS,
    deleted: deleted.meta?.changes ?? 0,
    usageRowsDeleted: usageDeleted.meta?.changes ?? 0,
    // >0 means one run did not catch up. The caller should run again rather than
    // wait a day, otherwise the backlog compounds silently.
    stillOverdue: overdue,
    ledgerRetentionDays: LEDGER_RETENTION_DAYS,
    webhookDeliveryRetentionDays: WEBHOOK_DELIVERY_RETENTION_DAYS,
    scheduledRunRetentionDays: SCHEDULED_RUN_RETENTION_DAYS,
    ledgerRowsDeleted,
    // A full batch may have left expired rows behind: the caller runs again.
    ledgerBacklog: Object.values(ledgerRowsDeleted).some((n) => n >= PRUNE_BATCH_LIMIT),
    ledgerErrors,
  });
});
