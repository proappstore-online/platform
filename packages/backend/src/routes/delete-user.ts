import { Hono } from 'hono';
import type { Env } from '../types.js';
import { HttpError, isAdminId, requireAdmin } from '../lib/auth.js';
import { APP_ID_COLUMNS } from '../lib/app-rename-columns.js';
import { countGoogleIdentities, revokeAllGoogleGrants } from '../lib/google-calendar-credentials.js';
import { USER_ID_COLUMNS, type UserIdColumn } from '../lib/user-id-columns.js';
import { wrap } from '../lib/route-wrap.js';
import { purgePrefix, userFilePrefixes } from './delete-app-account.js';
import { mcp } from './mcp-grants.js';

/**
 * #731: delete one person's whole ProAppStore account, run by a platform admin after confirming
 * the person's request. Without `confirm` it is a dry run that writes nothing and calls no provider.
 *
 * Order: end access at Google while the tokens can still be read; end MCP connections; delete
 * files; then one D1 batch that applies `USER_ID_COLUMNS`, with the `users` row last. The batch
 * commits whole or not at all and every earlier step can be repeated, so a failed run is
 * simply run again. A Google or MCP failure does not stop the deletion; the result reports it.
 *
 * Each app's own database is out of reach. `apps_to_check` lists the apps that may hold more.
 * See docs/account-deletion.md.
 */
export const deleteUserRoutes = new Hono<{ Bindings: Env }>();

/** Real sign-ins only: never a review, test or system identity, and never a bare storage segment such as `_public`. */
const PERSON_ID = /^(gh|google|cred):[^/\s]+$/;
/** Sessions are signed tokens that outlive the account: the 30-day lifetime of `mintSession`. */
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

const PERSONAL_ACCOUNT = '(SELECT id FROM accounts WHERE personal_user_id = ?1)';
/** What an operator must settle first. Each query returns the ids to look at; `?1` is the user. */
const BLOCKERS: Record<string, string> = {
  owns_apps: `SELECT id FROM apps WHERE creator_id = ?1 OR owner_account_id IN ${PERSONAL_ACCOUNT}`,
  owns_projects: `SELECT slug AS id FROM agent_projects WHERE owner_id = ?1 OR owner_account_id IN ${PERSONAL_ACCOUNT}`,
  only_owner_of_team: `SELECT m.account_id AS id FROM account_memberships m JOIN accounts a ON a.id = m.account_id AND a.kind = 'team' AND a.status <> 'deleted'
    WHERE m.user_id = ?1 AND m.role = 'owner' AND m.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM account_memberships o WHERE o.account_id = m.account_id AND o.role = 'owner' AND o.status = 'active' AND o.user_id <> ?1)`,
  open_ownership_transfer: "SELECT app_id AS id FROM app_ownership_transfers WHERE status IN ('pending', 'escalated') AND ?1 IN (from_user, to_user)",
  // Deleting the account would not stop Stripe from charging the person.
  renewing_subscription: `SELECT stripe_subscription_id AS id FROM subscriptions WHERE user_id = ?1 AND stripe_subscription_id IS NOT NULL
      AND cancel_at_period_end = 0 AND status NOT IN ('canceled', 'incomplete', 'incomplete_expired')
    UNION SELECT id FROM app_purchases WHERE buyer_user_id = ?1 AND stripe_subscription_id IS NOT NULL
      AND sub_ended_at IS NULL AND sub_cancel_at_period_end = 0 AND stripe_env = 'live'`,
  unsettled_money: `SELECT user_id AS id FROM client_balances WHERE user_id = ?1 AND balance_cents <> 0
    UNION SELECT id FROM engagements WHERE (?1 IN (client_id, developer_id) AND status = 'active')
      OR (developer_id = ?1 AND payout_month IS NULL AND total_dev_earned_cents > 0)`,
};

async function findBlockers(env: Env, userId: string): Promise<{ code: string; ids: string[] }[]> {
  const codes = Object.keys(BLOCKERS);
  const found = await env.DB.batch<{ id: string }>(codes.map((code) => env.DB.prepare(BLOCKERS[code]!).bind(userId)));
  return [
    ...(isAdminId(userId, env) ? [{ code: 'platform_admin', ids: [userId] }] : []),
    ...codes.map((code, i) => ({ code, ids: found[i]!.results.map((r) => r.id) })).filter((b) => b.ids.length),
  ];
}

type Values = Record<NonNullable<UserIdColumn['match']> | 'id', string[]>;
/** The values that identify the person in each kind of column. Only a provider-vouched email counts as theirs. */
async function identify(db: D1Database, userId: string): Promise<{ exists: boolean; values: Values }> {
  const user = await db.prepare('SELECT provider, login, email, credential_login, credential_email FROM users WHERE id = ?').bind(userId)
    .first<{ provider: string; login: string; email: string | null; credential_login: string | null; credential_email: string | null }>();
  const present = (...v: (string | null | undefined)[]) => v.filter((x): x is string => Boolean(x));
  return {
    exists: user !== null,
    values: {
      id: [userId],
      user_prefixed: [`user:${userId}`],
      github_login: present(userId, user?.provider === 'github' ? user.login : null),
      email: present(user?.email?.toLowerCase()),
      sign_in: present(userId, user?.credential_login, user?.credential_email),
    },
  };
}

const APP_TABLES = new Set(APP_ID_COLUMNS.filter((c) => c.column === 'app_id').map((c) => c.table));
const where = (c: UserIdColumn) => `${c.match === 'email' ? `lower(${c.column})` : c.column} IN (SELECT value FROM json_each(?1))`;
const bound = (c: UserIdColumn, values: Values) => JSON.stringify(values[c.match ?? 'id']);

/** Rows per listed column, and every app those rows belong to. */
async function survey(db: D1Database, values: Values) {
  const columns = USER_ID_COLUMNS.filter((c) => c.action !== 'other');
  const found = await db.batch<{ n: number; apps: string }>(columns.map((c) => db.prepare(
    `SELECT COUNT(*) AS n, ${APP_TABLES.has(c.table) ? 'json_group_array(DISTINCT app_id)' : "'[]'"} AS apps FROM ${c.table} WHERE ${where(c)}`,
  ).bind(bound(c, values))));
  const rows = columns.map(({ table, column, action, reason }, i) => ({ table, column, action, rows: found[i]!.results[0]!.n, ...(reason && { reason }) })).filter((r) => r.rows > 0);
  const apps = new Set(found.flatMap((r) => JSON.parse(r.results[0]!.apps) as (string | null)[]).filter((a): a is string => Boolean(a)));
  return { rows, apps };
}

/** The person's files in every app that has any, whether or not the app is still registered. Adds those apps to `apps`. */
async function files(env: Env, userId: string, apps: Set<string>, countOnly: boolean): Promise<number> {
  if (!countOnly) {
    const { results } = await env.DB.prepare("SELECT storage_key, r2_upload_id FROM storage_multipart_uploads WHERE user_id = ? AND state = 'open'").bind(userId).all<{ storage_key: string; r2_upload_id: string }>();
    for (const u of results) await env.STORAGE.resumeMultipartUpload(u.storage_key, u.r2_upload_id).abort().catch(() => {}); // already gone
  }
  const appIds: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await env.STORAGE.list({ delimiter: '/', ...(cursor && { cursor }) });
    appIds.push(...listed.delimitedPrefixes.map((p) => p.slice(0, -1)));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  let total = 0;
  for (const appId of appIds) {
    const counts = await Promise.all(userFilePrefixes(appId, userId).map((prefix) => purgePrefix(env.STORAGE, prefix, countOnly)));
    const n = counts.reduce((a, b) => a + b, 0);
    if (n) apps.add(appId);
    total += n;
  }
  return total;
}

/** The person's MCP connections, which would otherwise keep refreshing their own session. */
async function mcpConnections(env: Env, userId: string, revoke: boolean): Promise<{ found: number; revoked: number; failed: boolean }> {
  const result = { found: 0, revoked: 0, failed: false };
  try {
    const path = `/internal/users/${encodeURIComponent(userId)}/grants`;
    const listed = await mcp(env, path, 'GET');
    if (!listed.ok) return { ...result, failed: true };
    const { grants } = await listed.json<{ grants: { id: string }[] }>();
    result.found = grants.length;
    if (revoke) for (const g of grants) if ((await mcp(env, `${path}/${g.id}`, 'DELETE')).ok) result.revoked += 1;
    result.failed = revoke && result.revoked < result.found;
  } catch { result.failed = true; }
  return result;
}

function deletionBatch(db: D1Database, userId: string, adminId: string, values: Values, apps: Set<string>, now: number): D1PreparedStatement[] {
  return [
    // A personal account must leave `active` before its last owner can go. Others may still refer to its id.
    db.prepare("UPDATE accounts SET status = 'deleted', name = 'Deleted account', slug = 'erased-' || rowid, updated_at = ?2 WHERE personal_user_id = ?1").bind(userId, now),
    // The same marker a per-app deletion leaves: its triggers settle referrals, promotion and phone grants.
    db.prepare('INSERT INTO per_app_deleted_users (app_id, user_id, deleted_by, deleted_at) SELECT value, ?1, ?2, ?3 FROM json_each(?4) WHERE true ON CONFLICT(app_id, user_id) DO NOTHING')
      .bind(userId, adminId, now, JSON.stringify([...apps])),
    ...USER_ID_COLUMNS.filter((c) => c.action === 'delete' || c.action === 'anonymise').map((c) => db.prepare(
      c.action === 'delete' ? `DELETE FROM ${c.table} WHERE ${where(c)}` : `UPDATE ${c.table} SET ${c.column} = 'erased:' || rowid WHERE ${where(c)}`,
    ).bind(bound(c, values))),
  ];
}

deleteUserRoutes.post('/admin/users/:userId/delete', wrap(async (c) => {
  const admin = await requireAdmin(c);
  const userId = c.req.param('userId')!;
  if (!PERSON_ID.test(userId)) throw new HttpError('user id must be a gh:, google: or cred: id', 400);
  const raw = await c.req.text();
  let confirm: unknown;
  try { confirm = raw ? (JSON.parse(raw) as { confirm?: unknown } | null)?.confirm : undefined; } catch { throw new HttpError('body must be JSON', 400); }
  const required = `delete ${userId}`;
  if (confirm !== undefined && confirm !== required) throw new HttpError(`confirm must be exactly "${required}"`, 400);
  c.header('Cache-Control', 'private, no-store');

  const { env } = c;
  const { exists, values } = await identify(env.DB, userId);
  const blockers = await findBlockers(env, userId);
  const before = await survey(env.DB, values);
  const report = { user_id: userId, user_exists: exists, blockers, rows: before.rows };

  if (confirm === undefined) {
    const fileCount = await files(env, userId, before.apps, true);
    return c.json({
      dry_run: true, ...report, files: fileCount, google_identities: await countGoogleIdentities(env, userId),
      mcp_connections: await mcpConnections(env, userId, false), apps_to_check: [...before.apps].sort(), confirm_with: required,
    });
  }
  if (blockers.length) return c.json({ error: 'account_not_deletable', dry_run: false, ...report }, 409);

  const google = await revokeAllGoogleGrants(env, userId);
  const mcpResult = await mcpConnections(env, userId, true);
  const fileCount = await files(env, userId, before.apps, false);
  const now = Date.now();
  const rowsChanged = before.rows.filter((r) => r.action === 'delete' || r.action === 'anonymise').reduce((n, r) => n + r.rows, 0);
  await env.DB.batch([
    ...deletionBatch(env.DB, userId, admin.id, values, before.apps, now),
    env.DB.prepare(`INSERT INTO account_audit_events (id, actor_id, credential, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, 'user.delete', 'user', ?, ?, ?)`)
      .bind(`aud_${crypto.randomUUID()}`, admin.id, admin.credentialContext?.kind ?? 'unknown', userId, JSON.stringify({ rows: rowsChanged, files: fileCount, google, mcp: mcpResult }), now),
  ]);
  const after = await survey(env.DB, values);
  return c.json({
    dry_run: false, ...report, files: fileCount, google, mcp_connections: mcpResult,
    rows_left: after.rows.filter((r) => r.action === 'delete' || r.action === 'anonymise'),
    apps_to_check: [...before.apps].sort(),
    // A session issued before this still verifies until it expires, and could write new rows.
    run_again_after: new Date(now + SESSION_LIFETIME_MS).toISOString(),
  });
}));
