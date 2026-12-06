import { Hono, type Context } from 'hono';
import { lintMigration, lintRebuild } from '../lib/migration-lint.js';
import { splitSqlStatements } from '../../../data-worker/src/sql-statements.js';
import { internalTokenOk } from '@proappstore/build-core';
import type { Env } from '../types.js';
import { verifyGithubOidc, type OidcClaims } from '../lib/github-oidc.js';
import { HttpError, requireAdmin, requireAppOwner } from '../lib/auth.js';
import { dataWorkerUrl } from '../lib/data-worker-url.js';
import { replaceAppTools } from './tools.js';
import { explainToolSet } from '../lib/manifest/tool-set.js';
import type { ToolManifest } from '../lib/action-sql.js';
import { siteManifestFrom, type SiteManifest } from '../lib/manifest/site.js';
import { isAppRepository } from '../lib/app-deploy-oidc.js';
import { ensureMirrorTable } from '../lib/entitlement-mirror.js';
import { attestReferralReadiness } from '../lib/promoters/readiness.js';
import { wrap } from '../lib/route-wrap.js';

/**
 * Keyless deploy credentials.
 *
 * An app repo's GitHub Actions runner authenticates with a GitHub OIDC token
 * (no stored secret) and gets back short-lived R2 credentials scoped to ONLY
 * that app's object prefix. This replaces standing per-repo/org R2 secrets:
 *   - no secret lives in any repo (works on a Free org with private repos),
 *   - one app can never touch another's objects (prefix-scoped),
 *   - credentials expire in minutes; rotation/audit is centralized here.
 *
 * The app id, and therefore the R2 prefix, is derived from the VERIFIED
 * `repository` claim — a repo can only ever mint credentials for its own app.
 */

const BUCKET = 'pas-apps';
/** Audience the deploy workflow must request its OIDC token for. */
const AUDIENCE = 'https://api.proappstore.online';
/** Only the main branch may deploy — matches the workflow's `push: [main]`
 *  trigger. Pinning the ref stops any other branch/workflow in the repo from
 *  minting deploy credentials. */
const DEPLOY_REF = 'refs/heads/main';
const TTL_SECONDS = 900; // 15 min — long enough for a build+sync, short-lived.

export const deployRoutes = new Hono<{ Bindings: Env }>();

/**
 * The OIDC preamble shared by the keyless deploy routes: a GitHub Actions token
 * for our audience, from the app's authorized repository, on main.
 * Returns the verified claims, or the refusal to send.
 */
async function authorizeDeployOidc(
  c: Context<{ Bindings: Env }>,
  appId: string,
): Promise<{ claims: OidcClaims } | { refusal: Response }> {
  // 1. GitHub OIDC token from Authorization: Bearer <jwt>
  const auth = c.req.header('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return { refusal: c.json({ error: 'missing OIDC token' }, 401) };

  // 2. Verify it's a genuine GitHub Actions token for our audience
  let claims: OidcClaims;
  try {
    claims = await verifyGithubOidc(token, { audience: AUDIENCE });
  } catch (e) {
    return { refusal: c.json({ error: `OIDC verification failed: ${(e as Error).message}` }, 401) };
  }

  // 3. Resolve the app's repository, including explicitly pinned transfers.
  //    A repo can only ever mint credentials for its own app's prefix.
  if (!isAppRepository(claims, appId)) {
    return { refusal: c.json({ error: `repository ${claims.repository} is not authorized for app ${appId}` }, 403) };
  }
  if (claims.ref !== DEPLOY_REF) {
    return { refusal: c.json({ error: `ref ${claims.ref ?? '(none)'} not authorized — deploys must run from ${DEPLOY_REF}` }, 403) };
  }
  return { claims };
}

deployRoutes.post('/apps/:appId/deploy-credentials', async (c) => {
  const appId = c.req.param('appId');
  if (!/^[a-z][a-z0-9-]*$/.test(appId) || appId.length > 58) {
    return c.json({ error: 'invalid app id' }, 400);
  }

  // 1–3. GitHub OIDC token, verified and authorized for this app.
  const oidc = await authorizeDeployOidc(c, appId);
  if ('refusal' in oidc) return oidc.refusal;
  const { claims } = oidc;

  // 4. Mint short-lived, prefix-scoped R2 credentials via the R2 API.
  const parentKey = c.env.R2_PARENT_ACCESS_KEY_ID;
  if (!parentKey || !c.env.CF_API_TOKEN || !c.env.CF_ACCOUNT_ID) {
    return c.json({ error: 'deploy credential minting not configured' }, 503);
  }
  const prefix = `apps/${appId}/`;

  let result: { accessKeyId: string; secretAccessKey: string; sessionToken: string } | undefined;
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${c.env.CF_ACCOUNT_ID}/r2/temp-access-credentials`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${c.env.CF_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          bucket: BUCKET,
          parentAccessKeyId: parentKey,
          permission: 'object-read-write',
          ttlSeconds: TTL_SECONDS,
          prefixes: [prefix],
        }),
      },
    );
    const data = (await res.json()) as {
      success: boolean;
      result?: { accessKeyId: string; secretAccessKey: string; sessionToken: string };
      errors?: unknown;
    };
    if (!res.ok || !data.success || !data.result) {
      return c.json({ error: 'failed to mint R2 credentials', detail: data.errors ?? `status ${res.status}` }, 502);
    }
    result = data.result;
  } catch (e) {
    return c.json({ error: `R2 credential request failed: ${(e as Error).message}` }, 502);
  }

  // Record/invalidate before returning upload credentials. If this fails we must
  // not hand out credentials that can overwrite a previously verified deployment.
  let deployId: number | null = null;
  try {
    const audit = await c.env.DB.prepare(
      `INSERT INTO deploy_audit (app_id, repository, ref, sha, prefix, minted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(appId, claims.repository, claims.ref ?? '', claims.sha ?? null, prefix, Date.now())
      .run();
    deployId = audit.meta?.last_row_id ?? null;
  } catch (e) {
    console.error(`deploy_audit insert failed for ${appId}: ${(e as Error).message}`);
    return c.json({ error: 'could not record deployment' }, 503);
  }

  return c.json({
    accessKeyId: result.accessKeyId,
    secretAccessKey: result.secretAccessKey,
    sessionToken: result.sessionToken,
    bucket: BUCKET,
    prefix,
    endpoint: `https://${c.env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    expiresInSeconds: TTL_SECONDS,
    repository: claims.repository,
    sha: claims.sha ?? null,
    deploy_id: deployId,
  });
});

deployRoutes.post('/apps/:appId/referral-readiness/oidc', wrap(async (c) => {
  const appId = c.req.param('appId')!;
  const oidc = await authorizeDeployOidc(c, appId);
  if ('refusal' in oidc) return oidc.refusal;
  const readiness = await attestReferralReadiness(c.env.DB, appId, oidc.claims.repository, oidc.claims.sha,
    await c.req.json().catch(() => null));
  return c.json({ referral_tracking: readiness });
}));

/**
 * Keyless tools registration: the deploy workflow ships the repo's mcp.json
 * here so registered actions never drift from the committed manifest. Same
 * trust model as deploy-credentials — the VERIFIED `repository` claim must be
 * this org's repo named exactly the app id, deploying from main.
 */
deployRoutes.put('/apps/:appId/tools/oidc', async (c) => {
  const appId = c.req.param('appId');
  if (!/^[a-z][a-z0-9-]*$/.test(appId) || appId.length > 58) {
    return c.json({ error: 'invalid app id' }, 400);
  }

  const oidc = await authorizeDeployOidc(c, appId);
  if ('refusal' in oidc) return oidc.refusal;

  // The deploy workflow sends the whole mcp.json: tools plus page_meta / sitemap (#210), operator (#229), operator_view (#240) and visibility (#259).
  const body = await c.req.json<{ tools?: unknown } & SiteManifest>().catch(() => null);
  const { status, payload } = await replaceAppTools(c.env.DB, appId, body?.tools ?? [], c.env, siteManifestFrom(body));
  return c.json(payload, status as 200 | 400 | 422);
});

/**
 * Keyless EXPLAIN gate (#707). The deploy workflow sends the repo's mcp.json and the
 * platform compiles EVERY statement against the app's live D1 (`EXPLAIN`, executes
 * nothing, registers nothing) — the check an app repo used to run with a Cloudflare
 * token for platform D1. Same trust model as tools/oidc: the VERIFIED repository
 * claim must be this org's repo named exactly the app id, from main. 200 = every
 * statement compiles; 422 = at least one does not (all are listed); 503 = the
 * data worker could not be reached, so nothing is proven either way.
 */
deployRoutes.post('/apps/:appId/tools/explain/oidc', wrap(async (c) => {
  const appId = c.req.param('appId')!;
  if (!/^[a-z][a-z0-9-]*$/.test(appId) || appId.length > 58) return c.json({ error: 'invalid app id' }, 400);
  const oidc = await authorizeDeployOidc(c, appId);
  if ('refusal' in oidc) return oidc.refusal;

  const body = await c.req.json<{ tools?: unknown }>().catch(() => null);
  const tools = body?.tools ?? [];
  if (!Array.isArray(tools) || tools.some((t) => t === null || typeof t !== 'object' || typeof (t as { name?: unknown }).name !== 'string')) {
    return c.json({ error: 'tools must be an array of tool manifests' }, 400);
  }
  const report = await explainToolSet(c.env, appId, tools as ToolManifest[]);
  if (report.unavailable) return c.json({ ok: false, error: 'could not reach the app database to compile the actions', ...report }, 503);
  if (report.failures.length > 0) {
    return c.json({ ok: false, error: `${report.failures.length} action statement(s) do not compile against the live database`, ...report }, 422);
  }
  return c.json({ ok: true, ...report });
}));

/**
 * Deploy-time D1 migrations (Phase 1 of #32). The deploy workflow POSTs the repo's
 * migrations here BEFORE it registers mcp.json actions, so schema is current before
 * any action SQL that references it goes live — closing the "owner must open the app
 * to migrate" skew that 500'd users (chess-academy 2026-07-11). Same trust model as
 * deploy-credentials/tools/oidc: the VERIFIED repo claim must be this org's repo named
 * exactly the app id, from main.
 *
 * The automated path is restricted to ADDITIVE DDL (CREATE / ALTER … ADD / INSERT) —
 * a compromised repo can't DROP/RENAME its way through history via CI. Destructive
 * changes stay on the in-browser OWNER path (`app.db.migrate`), which is a human.
 */
// The additive-only lint reads each statement from the SQLite tokenizer's token
// stream (lib/migration-lint.ts, #455), the same tokenizer the data worker uses to
// split what it runs, so the lint judges exactly the statements the executor cuts.
// An FTS5 index is the one virtual table allowed (#206); the index is kept in sync by
// the app's batch actions, and a trigger body's writes are allowed with a warning.

/**
 * Split a migration body into statements exactly as the data worker's `/migrate`
 * does: the same function (packages/data-worker/src/sql-statements.ts). The lint must
 * see the statements the executor runs, or text judged harmless here could run as its
 * own statement there.
 */
export function splitMigrationStatements(sql: string): string[] {
  return splitSqlStatements(sql);
}

type MigrationLintError = { statement: string; reason: string };

/** Returns the first unsafe statement (whole, with the rule that refused it), or null if all pass. */
export function forbiddenMigrationStatement(sql: string): MigrationLintError | null {
  const { error } = lintMigration(sql);
  return error ? { statement: error.statement, reason: error.reason } : null;
}

/**
 * Validate the migrations are additive-only and forward them to the app's data
 * worker. Shared by the OIDC path (CLI/self-service deploys), internal path
 * (Agent Teams deploy stage), and admin repair path so the additive-only
 * guarantee lives in ONE place. Returns an HTTP status + JSON body for the
 * caller to hand back.
 */
async function applyMigrations(
  env: Env,
  appId: string,
  migrations: unknown,
  source: 'oidc' | 'internal' | 'admin' | 'owner',
): Promise<{ status: 200 | 400 | 422 | 502; body: Record<string, unknown> }> {
  if (!Array.isArray(migrations)) {
    return { status: 400, body: { error: 'migrations must be an array of {name, sql}' } };
  }

  const warnings: string[] = [];
  for (const m of migrations as { name?: unknown; sql?: unknown; rebuild?: unknown }[]) {
    if (typeof m?.name !== 'string' || typeof m?.sql !== 'string') {
      return { status: 400, body: { error: 'each migration must be {name, sql}' } };
    }
    // #701: `rebuild` declares a table rebuild; the platform, not the app, writes its copy, DROP and RENAME.
    const rebuild = m.rebuild !== undefined;
    const { error: bad, warnings: lintWarnings } = rebuild ? lintRebuild(m.rebuild, m.sql) : lintMigration(m.sql);
    warnings.push(...lintWarnings.map((x) => `migration "${m.name}": ${x}`));
    if (bad) {
      return {
        status: 422,
        body: {
          error: rebuild
            ? `migration "${m.name}" is not a valid table rebuild — ${bad.reason}: ${bad.statement}`
            : `migration "${m.name}" is not backward-compatible — ${bad.reason}. Use expand/contract: add nullable/defaulted schema first, deploy compatible code, then contract later if still needed: ${bad.statement}`,
        },
      };
    }
  }

  // #510: guarantee the (empty) `_pas_entitlements` mirror exists before anything below touches the app's D1 — every deploy, not just
  // apps that turn out to use billing, since an empty table is harmless and the gap otherwise lasts until the first entitlement event.
  try {
    await ensureMirrorTable(env, appId);
  } catch (e) {
    const detail = (e as Error).message;
    await recordMigrationAudit(env, appId, source, 'failed', null, null, `ensure _pas_entitlements failed: ${detail}`);
    return { status: 502, body: { error: `ensure _pas_entitlements failed: ${detail}` } };
  }

  if (migrations.length === 0) return { status: 200, body: { ok: true, applied: [], note: 'no migrations' } };

  // Forward straight to the app's data worker on its workers.dev host with the platform
  // internal token — the same trusted path the actions executor uses (#153, #303 N20),
  // never the public data-* proxy hop. A missing DATA_WORKER_HOST throws inside the try,
  // so it is recorded as a failed migration. The data worker's _migrations table makes
  // this idempotent.
  let res: Response;
  try {
    res = await fetch(dataWorkerUrl(env, appId, '/migrate'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.INTERNAL_TOKEN ? { 'X-Internal-Token': env.INTERNAL_TOKEN } : {}),
      },
      body: JSON.stringify({ migrations }),
    });
  } catch (e) {
    await recordMigrationAudit(env, appId, source, 'failed', null, null, `migrate forward failed: ${(e as Error).message}`);
    return { status: 502, body: { error: `migrate forward failed: ${(e as Error).message}` } };
  }
  const raw = await res.text();
  let data: unknown = raw;
  try { data = raw ? JSON.parse(raw) : {}; } catch { /* keep text */ }
  if (!res.ok) {
    await recordMigrationAudit(env, appId, source, 'failed', null, null, `data worker /migrate failed (${res.status}): ${raw.slice(0, 500)}`);
    const status = res.status === 422 ? 422 : 502;
    return { status, body: { error: `data worker /migrate failed (${res.status})`, detail: data } };
  }
  const result = (data && typeof data === 'object' ? data : {}) as { applied?: string[]; already?: string[] };
  await recordMigrationAudit(env, appId, source, 'applied', result.applied ?? null, result.already ?? null, null);
  return { status: 200, body: { ok: true, ...result, ...(warnings.length ? { warnings } : {}) } };
}

/** Record one migrate attempt so pending/failed migrations are visible (#33).
 *  Best-effort — an audit write must never change the migrate outcome. */
async function recordMigrationAudit(
  env: Env,
  appId: string,
  source: 'oidc' | 'internal' | 'admin' | 'owner',
  status: 'applied' | 'failed',
  applied: string[] | null,
  already: string[] | null,
  detail: string | null,
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO migration_audit (app_id, source, status, applied, already, detail, ran_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(appId, source, status, applied ? JSON.stringify(applied) : null, already ? JSON.stringify(already) : null, detail, Date.now())
      .run();
  } catch (e) {
    console.error(`migration_audit insert failed for ${appId}: ${(e as Error).message}`);
  }
}

deployRoutes.post('/apps/:appId/migrate/oidc', async (c) => {
  const appId = c.req.param('appId');
  if (!/^[a-z][a-z0-9-]*$/.test(appId) || appId.length > 58) {
    return c.json({ error: 'invalid app id' }, 400);
  }

  const oidc = await authorizeDeployOidc(c, appId);
  if ('refusal' in oidc) return oidc.refusal;

  const body = await c.req.json<{ migrations?: unknown }>().catch(() => null);
  const { status, body: payload } = await applyMigrations(c.env, appId, body?.migrations, 'oidc');
  return c.json(payload, status);
});

/**
 * Owner-session migrate path (#459): `pas publish` has no GitHub OIDC token —
 * it authenticates with the owner's session Bearer token, same as the
 * owner-session `PUT /apps/:appId/tools` it already calls. Without this route,
 * `pas create` + `pas publish` (no intervening `git push`, so CI's migrate/oidc
 * step never runs) registered mcp.json straight after /v1/provision against a
 * still-empty D1, so the default template's own list_items/get_item/create_item
 * failed schema coherence on a fresh app. `pas publish` now calls this BEFORE
 * registering tools, mirroring the deploy workflow's migrate-then-register order.
 * Same additive-only guard as the OIDC/internal/admin paths.
 */
deployRoutes.post('/apps/:appId/migrate', async (c) => {
  const appId = c.req.param('appId');
  if (!/^[a-z][a-z0-9-]*$/.test(appId) || appId.length > 58) {
    return c.json({ error: 'invalid app id' }, 400);
  }
  try {
    await requireAppOwner(c, appId);
  } catch (e) {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 401 | 403);
    throw e;
  }
  const body = await c.req.json<{ migrations?: unknown }>().catch(() => null);
  const { status, body: payload } = await applyMigrations(c.env, appId, body?.migrations, 'owner');
  return c.json(payload, status);
});

/**
 * Internal migrate path for the Agent Teams deploy stage: agent-built apps have
 * no OIDC token, so the deploy stage POSTs the working tree's migrations.json
 * here over the PAS_BACKEND binding with the shared INTERNAL_TOKEN — the same
 * trust model as tools/internal, applied BEFORE tools/internal so schema is
 * current before actions register. Same additive-only guard as the OIDC path.
 */
deployRoutes.post('/apps/:appId/migrate/internal', async (c) => {
  if (!internalTokenOk(c.req.header('X-Internal-Token'), c.env.INTERNAL_TOKEN)) {
    return c.json({ error: 'forbidden' }, 403);
  }
  const appId = c.req.param('appId');
  if (!/^[a-z][a-z0-9-]*$/.test(appId) || appId.length > 58) {
    return c.json({ error: 'invalid app id' }, 400);
  }
  const body = await c.req.json<{ migrations?: unknown }>().catch(() => null);
  const { status, body: payload } = await applyMigrations(c.env, appId, body?.migrations, 'internal');
  return c.json(payload, status);
});

/**
 * Admin repair endpoint (#35). This is the human-operated recovery path for an
 * app whose repo deploy is blocked or whose previous migration partially failed.
 * It intentionally reuses applyMigrations so repair SQL stays additive-only and
 * produces the same migration_audit visibility as normal deploys.
 */
deployRoutes.post('/apps/:appId/migrate/admin', async (c) => {
  try {
    await requireAdmin(c);
  } catch (e) {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 401 | 403);
    throw e;
  }
  const appId = c.req.param('appId');
  if (!/^[a-z][a-z0-9-]*$/.test(appId) || appId.length > 58) {
    return c.json({ error: 'invalid app id' }, 400);
  }
  const body = await c.req.json<{ migrations?: unknown }>().catch(() => null);
  const { status, body: payload } = await applyMigrations(c.env, appId, body?.migrations, 'admin');
  return c.json(payload, status);
});

/**
 * Schema/migration status for an app (#33 Phase 2 — console visibility).
 * Owner-only. Returns the recent migrate attempts from migration_audit so the
 * console (or `curl`) can show "last migration: applied/failed at T, ran [..]"
 * instead of drift being silent. `lastFailed` is the surfacing signal.
 */
deployRoutes.get('/apps/:appId/schema-status', async (c) => {
  const appId = c.req.param('appId');
  if (!/^[a-z][a-z0-9-]*$/.test(appId) || appId.length > 58) {
    return c.json({ error: 'invalid app id' }, 400);
  }
  await requireAppOwner(c, appId);

  const rows = await c.env.DB.prepare(
    `SELECT source, status, applied, already, detail, ran_at
       FROM migration_audit WHERE app_id = ? ORDER BY ran_at DESC LIMIT 20`,
  ).bind(appId).all<{ source: string; status: string; applied: string | null; already: string | null; detail: string | null; ran_at: number }>();

  const history = (rows.results ?? []).map((r) => ({
    source: r.source,
    status: r.status,
    applied: r.applied ? JSON.parse(r.applied) as string[] : [],
    already: r.already ? JSON.parse(r.already) as string[] : [],
    detail: r.detail,
    ranAt: r.ran_at,
  }));

  const last = history[0] ?? null;
  return c.json({
    appId,
    last,
    // The surfacing signal: unresolved drift = the most recent attempt failed.
    // Null once a later attempt succeeds past it (drift resolved).
    hasUnresolvedFailure: last?.status === 'failed',
    history,
  });
});

/**
 * Fleet migration reconcile report (#35). Admin/internal, read-only.
 *
 * This is the operator queue for migration repair: apps whose latest migrate
 * attempt failed are actionable, while apps with no audit history are unknown
 * (often pre-migrations.json or no DB usage) and should be checked before
 * assuming drift. The scheduled GitHub workflow calls this with INTERNAL_TOKEN
 * and fails on `failed` so drift becomes visible in Actions.
 */
deployRoutes.get('/migrations/reconcile', async (c) => {
  if (!internalTokenOk(c.req.header('X-Internal-Token'), c.env.INTERNAL_TOKEN)) {
    try {
      await requireAdmin(c);
    } catch (e) {
      if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 401 | 403);
      throw e;
    }
  }
  const includeOk = c.req.query('includeOk') === 'true';
  const rows = await c.env.DB.prepare(
    `SELECT a.id AS app_id, a.creator_id,
            ma.source, ma.status, ma.applied, ma.already, ma.detail, ma.ran_at
       FROM apps a
       LEFT JOIN migration_audit ma
         ON ma.app_id = a.id
        AND ma.ran_at = (SELECT MAX(m2.ran_at) FROM migration_audit m2 WHERE m2.app_id = a.id)
      ORDER BY a.id`,
  ).all<{
    app_id: string;
    creator_id: string;
    source: string | null;
    status: string | null;
    applied: string | null;
    already: string | null;
    detail: string | null;
    ran_at: number | null;
  }>();

  const apps = (rows.results ?? []).map((r) => ({
    appId: r.app_id,
    creatorId: r.creator_id,
    state: r.status === 'failed' ? 'failed' : r.status ? 'ok' : 'no_history',
    last: r.status ? {
      source: r.source,
      status: r.status,
      applied: r.applied ? JSON.parse(r.applied) as string[] : [],
      already: r.already ? JSON.parse(r.already) as string[] : [],
      detail: r.detail,
      ranAt: r.ran_at,
    } : null,
  })).filter((r) => includeOk || r.state !== 'ok');

  return c.json({
    generatedAt: Date.now(),
    counts: {
      failed: apps.filter((a) => a.state === 'failed').length,
      noHistory: apps.filter((a) => a.state === 'no_history').length,
      okIncluded: apps.filter((a) => a.state === 'ok').length,
    },
    apps,
  });
});
