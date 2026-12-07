/**
 * What an app worker can do through its `PAS` binding (#254, ADR-009 §2, §4),
 * as plain functions over Env so they are testable without RPC. The RPC surface
 * is rpc/app-worker-api.ts; it calls `authorizeWorkerCall` first, every time.
 *
 * Identity is `system:worker`: it matches no app user, so `:__user_id`-scoped
 * reads return nothing — worker tables use `auth.caller_unscoped` — and it never
 * satisfies a role gate. Only actions whose `callers` include "worker" run.
 *
 * Errors are thrown as `WorkerCallError` with a message `"<Code>: <detail>"`:
 * Workers RPC carries an error's message across the boundary, not its class.
 */
import { MAX_WORKER_OBJECT_BYTES } from './app-worker-http.js';
import type { Env } from '../types.js';
import { actionCallers, prepareActionBatch, prepareActionQuery, referencesChildFlag, unknownParamsError, type ToolManifest } from './action-sql.js';
import { isChildAccount } from './user-flags.js';
import { activeAppWorker } from './app-worker-host.js';
import { sha256Hex } from './app-tokens.js';
import { timingSafeEqual } from './bytes.js';
import { openAppSecret } from './app-secrets.js';
import { connectorConfigured, installationToken } from './github-app.js';
import { checkWorkerLogQuota } from './app-worker-usage.js';
import { LEVELS, normalizeEntry, type NormalizedEntry } from './log-ingest.js';
import { HttpError } from './auth.js';
import type { RoleGrant } from './held-app-roles.js';
import { actionRoutes, enforceActionAuth, forwardToDataWorker, loadManifest, recordActionSuccess } from '../routes/actions.js';
import { Hono } from 'hono';
import { verifyCallerGrant } from './caller-grant.js';
import { asAppId } from './accounts/contract.js';
import { CREDENTIAL_CONTEXT_VERSION } from '@proappstore/build-core';
import { fileQuotaRefusal } from '../routes/storage.js';
import { isProtectedKey, protectedObjectKey, signPlaybackUrl } from './playback-url.js';
import { EmailError, assertNoServerDecidedFields, getSend, listIdentities, sendAppEmail, type EmailErrorCode } from './app-email.js';

export const SYSTEM_WORKER_USER = 'system:worker';
/** ADR-009 §4: `PAS` calls per invocation, counted on the invocation record. */
export const MAX_PAS_CALLS_PER_INVOCATION = 200;
/** ADR-009 §4: prepared statements per `actions.batch` (half of D1's 1,000 per invocation). */
export const MAX_BATCH_STATEMENTS = 500;
const MAX_BATCH_BODY_BYTES = 1024 * 1024;
const STORAGE_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,511}$/;

export type WorkerCallCode = 'Unauthorized' | 'TooManyCalls' | 'Forbidden' | 'NotFound' | 'BadRequest' | 'Unavailable' | 'Failed'
  // #351: PAS.rooms.publish
  | 'InvalidRoom' | 'PayloadTooLarge' | 'RateLimited';

export class WorkerCallError extends Error {
  constructor(readonly code: WorkerCallCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'WorkerCallError';
  }
}

/** The second argument of every `PAS` call (ADR-009 §2). `as` is #260's caller grant. */
interface CallCtx {
  token: string;
  /** `<envelope id>:<attempt>` — the app_worker_invocations row of the running invocation. */
  invocation: string;
  /** A caller grant from an http event (#260): run actions as that user. */
  as?: unknown;
}

/** The signed-in user a verified caller grant names (#260). */
export interface CallerIdentity { id: string; roles: string[] }

// ── Authorisation and budget ────────────────────────────────────────────────

const hexEqual = (a: string, b: string) => timingSafeEqual(new TextEncoder().encode(a), new TextEncoder().encode(b));

/**
 * Every `PAS` call, fail-closed (ADR-009 §2, §4): the app comes from the
 * binding's `props` only; the token must hash to the worker's current hash, or
 * to the previous one inside the rotation overlap; the worker must be enabled,
 * deployed and its app must exist; and the call is counted against the running
 * invocation's budget in one atomic UPDATE, so the cap holds across isolates.
 */
export async function authorizeWorkerCall(
  env: Pick<Env, 'DB' | 'SESSION_SIGNING_KEY'>, appId: string | undefined, ctx: unknown, now = Date.now(),
): Promise<{ caller: CallerIdentity | null }> {
  if (!appId) throw new WorkerCallError('Unauthorized', 'the binding carries no app');
  const call = ctx as Partial<CallCtx> | null;
  if (!call || typeof call.token !== 'string' || !call.token || typeof call.invocation !== 'string' || !call.invocation) {
    throw new WorkerCallError('Unauthorized', 'every PAS call needs { token, invocation }');
  }

  const w = await activeAppWorker(env, appId);
  const hash = await sha256Hex(call.token);
  const current = !!w?.token_hash && hexEqual(hash, w.token_hash);
  const previous = !!w?.prev_token_hash && !!w.prev_token_until && w.prev_token_until > now && hexEqual(hash, w.prev_token_hash);
  if (!w || !(current || previous)) throw new WorkerCallError('Unauthorized', 'invalid worker token for this app');
  // A caller grant (#260) must be one the platform signed for THIS app, unexpired, and for THIS invocation
  // (#318): ctx.invocation must be the grant's own `<event_id>:<attempt>`. Its budget is the one counted below,
  // and only while it runs, so a kept grant is dead outside its request. Checked before the budget, so a
  // forged, stale or borrowed grant spends nothing.
  let caller: CallerIdentity | null = null;
  if (call.as !== undefined) {
    caller = await verifyCallerGrant(env, appId, call.as, call.invocation, Math.floor(now / 1000));
    if (!caller) throw new WorkerCallError('Unauthorized', 'invalid or expired caller grant, or not for this invocation');
  }

  const counted = await env.DB.prepare(
    `UPDATE app_worker_invocations SET pas_calls = pas_calls + 1
      WHERE id = ? AND app_id = ? AND status = 'running' AND pas_calls < ?`,
  ).bind(call.invocation, appId, MAX_PAS_CALLS_PER_INVOCATION).run();
  if (!counted.meta.changes) {
    const row = await env.DB.prepare('SELECT status FROM app_worker_invocations WHERE id = ? AND app_id = ?')
      .bind(call.invocation, appId).first<{ status: string }>();
    if (row?.status === 'running') throw new WorkerCallError('TooManyCalls', `at most ${MAX_PAS_CALLS_PER_INVOCATION} PAS calls per invocation`);
    throw new WorkerCallError('Unauthorized', 'PAS calls are accepted only during a running invocation');
  }
  return { caller };
}

/** One Analytics Engine point per call (ADR-009 §4); never fails the call. */
export function recordWorkerCall(env: Pick<Env, 'APP_WORKER_CALLS'>, appId: string, method: string, action: string, outcome: string): void {
  try {
    env.APP_WORKER_CALLS?.writeDataPoint({ indexes: [appId.slice(0, 96)], blobs: [method, action, outcome], doubles: [1] });
  } catch { /* telemetry never fails a call */ }
}

// ── actions ─────────────────────────────────────────────────────────────────

interface PreparedCall {
  name: string;
  endpoint: 'query' | 'execute' | 'batch';
  /** #565: the batch statement whose physical write count is reported as budget_changes. */
  budgetIndex?: number | undefined;
  statements: { sql: string; params: unknown[] }[];
  /** The app role a caller-grant call ran under, for the success audit (#232, #695). */
  role: RoleGrant | null;
}

/**
 * The gate for one action. As `system:worker`: callers must include "worker",
 * no role gate. As a grant's user (#260): callers must include "user" and the
 * action's own role gates apply, exactly as on the HTTP actions route.
 */
async function prepareWorkerCall(
  env: Pick<Env, 'DB'>, appId: string, name: unknown, params: unknown, caller: CallerIdentity | null = null,
  manifests?: Map<string, Promise<ToolManifest>>,
  // #600: the app's worker supplies its params, so an undeclared one is refused. The platform's own callers
  // (queryAsUser for room access) pass a fixed set an action may only partly declare, and opt out.
  strictParams = true,
): Promise<PreparedCall> {
  if (typeof name !== 'string' || !name) throw new WorkerCallError('BadRequest', 'action name is required');
  if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
    throw new WorkerCallError('BadRequest', `params of "${name}" must be an object`);
  }
  let manifest: ToolManifest;
  try {
    // A batch repeats one action hundreds of times: read each manifest once per batch (#312).
    let pending = manifests?.get(name);
    if (!pending) { pending = loadManifest(env.DB, appId, name); manifests?.set(name, pending); }
    manifest = await pending;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw new WorkerCallError('NotFound', `action "${name}" is not registered`);
    throw e;
  }
  if (manifest.schedule !== undefined) throw new WorkerCallError('Forbidden', `"${name}" is a scheduled action; only the platform scheduler runs it`);
  let role: RoleGrant | null = null;
  if (caller) {
    if (!actionCallers(manifest).includes('user')) throw new WorkerCallError('Forbidden', `"${name}" does not list "user" in its callers`);
    // A grant carries no sign-in time, so it can never satisfy a step-up.
    if (manifest.step_up) throw new WorkerCallError('Forbidden', `"${name}" needs a recent sign-in, which a worker request cannot carry`);
    try {
      // #535: a worker-forwarded grant is intrinsically app_bound to this one app — it never reaches
      // `requireUser`/`principalFor`, but the context is correct to state regardless.
      role = await enforceActionAuth(env.DB, appId, manifest, {
        id: caller.id, login: caller.id, avatarUrl: null, roles: caller.roles,
        credentialContext: { v: CREDENTIAL_CONTEXT_VERSION, kind: 'app_bound', appId: asAppId(appId) },
      });
    } catch (e) {
      if (e instanceof HttpError) throw new WorkerCallError('Forbidden', `"${name}": ${e.message}`);
      throw e;
    }
  } else {
    if (!actionCallers(manifest).includes('worker')) throw new WorkerCallError('Forbidden', `"${name}" does not list "worker" in its callers`);
    if (manifest.auth?.app_roles?.length || manifest.auth?.platform_roles?.length) {
      throw new WorkerCallError('Forbidden', `"${name}" is role-gated; system:worker holds no role`);
    }
  }
  const input = (params ?? {}) as Record<string, unknown>;
  const unknownParams = strictParams ? unknownParamsError(manifest, input) : null;
  if (unknownParams) throw new WorkerCallError('BadRequest', `"${name}": ${unknownParams}`);
  const userId = caller?.id ?? SYSTEM_WORKER_USER;
  // #513: a worker acting for a user binds that user's child flag; system:worker is not a person.
  const isChild = caller && referencesChildFlag(manifest) ? await isChildAccount(env.DB, caller.id) : false;
  try {
    switch (manifest.operation) {
      case 'query':
      case 'execute':
        return { name, endpoint: manifest.operation, statements: [prepareActionQuery(manifest, input, userId, isChild)], role };
      case 'batch':
        return { name, endpoint: 'batch', statements: prepareActionBatch(manifest, input, userId, isChild), budgetIndex: manifest.budget_statement_index, role };
      default:
        throw new WorkerCallError('Forbidden', `"${name}" is a ${manifest.operation} action, which workers cannot run`);
    }
  } catch (e) {
    if (e instanceof WorkerCallError) throw e;
    throw new WorkerCallError('BadRequest', `"${name}": ${(e as Error).message}`);
  }
}

async function dataWorker(env: Env, appId: string, endpoint: string, payload: unknown): Promise<unknown> {
  const res = await forwardToDataWorker(env, appId, endpoint, payload, null);
  const text = await res.text();
  if (!res.ok) throw new WorkerCallError(res.status >= 500 ? 'Failed' : 'BadRequest', `data worker ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new WorkerCallError('Failed', 'the data worker returned an invalid response');
  }
}

/**
 * Run one registered query action as `user`, with its role gates and
 * `:__user_id` bound to them, and return its rows (#351: a room's authorize
 * action). Platform-initiated, so no success audit row: the room re-checks its
 * peers every minute and would otherwise fill the trail.
 */
export async function queryAsUser(env: Env, appId: string, name: string, params: Record<string, unknown>, user: CallerIdentity): Promise<unknown[]> {
  // Room access (#351) sends `room` and `key`; an authorize action may declare either.
  const call = await prepareWorkerCall(env, appId, name, params, user, undefined, false);
  if (call.endpoint !== 'query') throw new WorkerCallError('Forbidden', `"${name}" must be a query action`);
  const answer = await dataWorker(env, appId, 'query', call.statements[0]) as { rows?: unknown };
  return Array.isArray(answer.rows) ? answer.rows : [];
}

/** Run one registered action as `system:worker`. Returns the data worker's answer (`rows`/`meta`, or `results` for a batch tool). */
export async function workerActionCall(env: Env, appId: string, name: unknown, params: unknown, caller: CallerIdentity | null = null): Promise<unknown> {
  const call = await prepareWorkerCall(env, appId, name, params, caller);
  const payload = call.endpoint === 'batch'
    ? { statements: call.statements, ...(call.budgetIndex === undefined ? {} : { budget_statement_index: call.budgetIndex }) }
    : call.statements[0];
  const answer = await dataWorker(env, appId, call.endpoint, payload);
  await auditAsUser(env, appId, [call], caller);
  return answer;
}

/** The role-gated success audit (#232) for actions a grant's user ran — as the HTTP route records it. */
async function auditAsUser(env: Env, appId: string, calls: PreparedCall[], caller: CallerIdentity | null): Promise<void> {
  if (!caller) return;
  for (const c of calls) if (c.role) await recordActionSuccess(env.DB, appId, c.name, { actorId: caller.id, ...c.role }, 200);
}

/**
 * Run many action invocations in ONE data-worker `/batch` — one D1 transaction,
 * all or nothing. At most `MAX_BATCH_STATEMENTS` prepared statements and
 * `MAX_BATCH_BODY_BYTES`, checked before any SQL runs. Returns, per call, the
 * results of its statements.
 */
export async function workerActionBatch(env: Env, appId: string, calls: unknown, caller: CallerIdentity | null = null): Promise<{ name: string; results: unknown[] }[]> {
  if (!Array.isArray(calls) || calls.length === 0) throw new WorkerCallError('BadRequest', 'batch takes a non-empty array of { name, params }');
  const prepared: PreparedCall[] = [];
  const manifests = new Map<string, Promise<ToolManifest>>();
  let count = 0;
  for (const c of calls as { name?: unknown; params?: unknown }[]) {
    const p = await prepareWorkerCall(env, appId, c?.name, c?.params, caller, manifests);
    count += p.statements.length;
    if (count > MAX_BATCH_STATEMENTS) throw new WorkerCallError('BadRequest', `a batch runs at most ${MAX_BATCH_STATEMENTS} prepared statements`);
    prepared.push(p);
  }
  const statements = prepared.flatMap((p) => p.statements);
  const payload = { statements };
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_BATCH_BODY_BYTES) {
    throw new WorkerCallError('BadRequest', `a batch body is at most ${MAX_BATCH_BODY_BYTES} bytes`);
  }
  const answer = await dataWorker(env, appId, 'batch', payload) as { results?: unknown[] };
  await auditAsUser(env, appId, prepared, caller);
  const results = answer.results ?? [];
  let at = 0;
  return prepared.map((p) => {
    const mine = results.slice(at, at + p.statements.length);
    at += p.statements.length;
    return { name: p.name, results: mine };
  });
}

// ── another app's public actions ───────────────────────────────────────────

const PUBLIC_ACTION_ORIGIN = 'https://api.proappstore.online';

/** The public anonymous action route, alone: its own errors answer as their status. */
const anonymousActions = new Hono<{ Bindings: Env }>()
  .route('/', actionRoutes)
  .onError((err) => err instanceof HttpError
    ? Response.json({ error: err.message }, { status: err.status })
    : Response.json({ error: 'failed' }, { status: 500 }));

/**
 * #599: run another app's public, read-only action with exactly the anonymous
 * HTTP caller's rules, by sending the request `POST /v1/apps/<app>/actions/<name>`
 * handles through that same route (no Authorization, so its anonymous path: public
 * action, no roles, literal LIMIT <= 500, visibility, published state, the
 * anonymous rate limit, the response cache). Returns the data worker's answer
 * (`{ rows, meta }`). The rate limit is per (target app, calling app).
 *
 * Every refusal of the gate - unknown app or action, a non-public or write
 * action, a private or unpublished app - answers the same `Forbidden`, so a
 * worker learns nothing an anonymous visitor could not.
 */
export async function workerAppsQuery(
  env: Env, callerAppId: string, appId: unknown, action: unknown, params: unknown, waitUntil: (p: Promise<unknown>) => void,
): Promise<unknown> {
  if (typeof appId !== 'string' || !appId) throw new WorkerCallError('BadRequest', 'app id is required');
  if (typeof action !== 'string' || !action) throw new WorkerCallError('BadRequest', 'action name is required');
  if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
    throw new WorkerCallError('BadRequest', `params of "${action}" must be an object`);
  }
  const res = await anonymousActions.fetch(
    new Request(`${PUBLIC_ACTION_ORIGIN}/apps/${encodeURIComponent(appId)}/actions/${encodeURIComponent(action)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': `worker:${callerAppId}` },
      body: JSON.stringify({ params: params ?? {} }),
    }),
    env,
    { waitUntil, passThroughOnException() {} } as unknown as ExecutionContext,
  );
  const text = await res.text();
  if (res.status === 429) throw new WorkerCallError('RateLimited', 'rate limit exceeded for public action calls');
  if (res.status === 400) throw new WorkerCallError('BadRequest', `"${action}": ${errorText(text)}`);
  // A stale public manifest that is not a bounded read-only query is a refusal like any other, not a fault.
  if (res.status >= 500 && !/^public action manifest is invalid/.test(errorText(text))) throw new WorkerCallError('Failed', `${appId}/${action} failed`);
  if (res.status !== 200) throw new WorkerCallError('Forbidden', `"${action}" is not a public read-only action of a published app`);
  try {
    return JSON.parse(text);
  } catch {
    throw new WorkerCallError('Failed', 'the data worker returned an invalid response');
  }
}

function errorText(body: string): string {
  try { return String((JSON.parse(body) as { error?: unknown }).error ?? 'bad request').slice(0, 300); } catch { return 'bad request'; }
}

// ── email (#566) ────────────────────────────────────────────────────────────

const EMAIL_CALL_CODE: Partial<Record<EmailErrorCode, WorkerCallCode>> = {
  email_not_configured: 'Unavailable', invalid_request: 'BadRequest', idempotency_conflict: 'BadRequest', not_found: 'NotFound',
  quota_app_daily: 'RateLimited', quota_identity_daily: 'RateLimited', quota_burst: 'RateLimited',
};

/** Every refusal reaches the worker as `<Code>: <stable email code>[: detail]`. */
async function emailCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof EmailError) throw new WorkerCallError(EMAIL_CALL_CODE[e.code] ?? 'Forbidden', e.message);
    throw e;
  }
}

/**
 * `PAS.email.send` (#566): the one send primitive, as the app named by the binding and as
 * `system:worker`. The app comes from the binding only; `from`, a provider id or a timestamp in
 * the input is refused. Resolves the send record; see `sendAppEmail`.
 */
export async function workerEmailSend(env: Env, appId: string, input: unknown): Promise<unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new WorkerCallError('BadRequest', 'invalid_request: the send input must be an object');
  const body = input as Record<string, unknown>;
  return emailCall(async () => {
    assertNoServerDecidedFields(body);
    return sendAppEmail(env, {
      appId, identity: body.identity as string, to: body.to as string | string[], subject: body.subject as string,
      text: body.text as string | undefined, html: body.html as string | undefined, replyTo: body.replyTo as string | undefined,
      idempotencyKey: body.idempotencyKey as string, actor: SYSTEM_WORKER_USER,
    });
  });
}

/** `PAS.email.get`: one of this app's send records with its delivery events. */
export function workerEmailGet(env: Env, appId: string, id: unknown): Promise<unknown> {
  return emailCall(() => getSend(env, appId, String(id ?? '')));
}

/** `PAS.email.identities`: this app's sender identities and whether each is usable. */
export function workerEmailIdentities(env: Env, appId: string): Promise<unknown> {
  return emailCall(() => listIdentities(env, appId));
}

// ── secrets ─────────────────────────────────────────────────────────────────

/**
 * An app secret the manifest's `worker.secrets` declares, decrypted; null for an
 * undeclared or missing name, so a removed secret degrades instead of failing
 * the worker. Never logged.
 */
export async function workerSecretGet(env: Env, appId: string, name: unknown): Promise<string | null> {
  if (typeof name !== 'string' || !name) throw new WorkerCallError('BadRequest', 'secret name is required');
  const row = await env.DB.prepare('SELECT secrets FROM app_worker_manifest WHERE app_id = ?').bind(appId).first<{ secrets: string }>();
  let declared: unknown = [];
  try { declared = JSON.parse(row?.secrets ?? '[]'); } catch { /* corrupt: declares nothing */ }
  if (!Array.isArray(declared) || !declared.includes(name)) {
    console.warn(`[app-worker] ${appId} asked for secret "${name}", which its manifest's worker.secrets does not declare`);
    return null;
  }
  if (!env.APP_SECRET_KEK) throw new WorkerCallError('Unavailable', 'app secrets are not configured on this deployment');
  return openAppSecret(env, env.APP_SECRET_KEK, appId, name);
}

// ── connectors ──────────────────────────────────────────────────────────────

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * A GitHub credential for the worker (#258 §4): an installation token covering `repo`'s
 * owner (repo-scoped when `repo` is given — GitHub enforces it), else the owner's PAT
 * secret, else null. `mode: 'pat'` forces the PAT (an installation token cannot answer
 * `viewer` / `@me`); `mode: 'app'` never falls back to it. Only for a connector the app's
 * manifest declares. Never logged.
 */
export async function workerConnectorToken(env: Env, appId: string, name: unknown, opts: unknown): Promise<string | null> {
  if (typeof name !== 'string' || !name) throw new WorkerCallError('BadRequest', 'connector name is required');
  const o = (opts ?? {}) as { repo?: unknown; mode?: unknown };
  if (typeof o !== 'object' || Array.isArray(o)) throw new WorkerCallError('BadRequest', 'options must be an object');
  if (o.repo !== undefined && (typeof o.repo !== 'string' || !REPO_RE.test(o.repo))) throw new WorkerCallError('BadRequest', 'repo must be "owner/name"');
  if (o.mode !== undefined && o.mode !== 'app' && o.mode !== 'pat') throw new WorkerCallError('BadRequest', 'mode must be "app" or "pat"');
  const repo = o.repo as string | undefined;
  const mode = o.mode as 'app' | 'pat' | undefined;

  const connector = await env.DB.prepare("SELECT modes, pat_secret FROM app_connectors WHERE app_id = ? AND name = ? AND kind = 'github'")
    .bind(appId, name).first<{ modes: string; pat_secret: string | null }>();
  if (!connector) {
    console.warn(`[app-worker] ${appId} asked for connector "${name}", which its manifest does not declare`);
    return null;
  }
  const modes = JSON.parse(connector.modes) as string[];

  if (mode !== 'pat' && modes.includes('app') && connectorConfigured(env)) {
    // An installation covers the owner; without a repo there is no owner, so the app's earliest binding.
    const owner = repo?.split('/')[0]!.toLowerCase();
    const installation = await env.DB.prepare(
      `SELECT installation_id FROM app_connector_installations WHERE app_id = ?${owner ? ' AND lower(account_login) = ?' : ''} ORDER BY created_at LIMIT 1`,
    ).bind(appId, ...(owner ? [owner] : [])).first<{ installation_id: number }>();
    if (installation) {
      const token = await installationToken(env, installation.installation_id, repo).catch(() => null);
      if (token) return token;
    }
  }
  if (mode === 'app' || !modes.includes('pat') || !connector.pat_secret) return null;
  if (!env.APP_SECRET_KEK) throw new WorkerCallError('Unavailable', 'app secrets are not configured on this deployment');
  return openAppSecret(env, env.APP_SECRET_KEK, appId, connector.pat_secret);
}

// ── storage ─────────────────────────────────────────────────────────────────

/** `${appId}/_worker/<key>`: the worker's own namespace, never a user's prefix (ADR-009 §2). */
export function workerStorageKey(appId: string, key: unknown): string {
  if (typeof key !== 'string' || !STORAGE_KEY.test(key) || key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new WorkerCallError('BadRequest', 'storage key must be a relative path of [A-Za-z0-9_.-/] (max 512 chars)');
  }
  return `${appId}/_worker/${key}`;
}

export async function workerStoragePut(env: Env, appId: string, key: unknown, body: unknown, opts?: { contentType?: unknown }): Promise<{ key: string; size: number }> {
  const objectKey = workerStorageKey(appId, key);
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body)
    : body instanceof ArrayBuffer ? new Uint8Array(body)
      : body instanceof Uint8Array ? body : null;
  if (!bytes) throw new WorkerCallError('BadRequest', 'storage body must be a string, ArrayBuffer or Uint8Array');
  if (bytes.byteLength > MAX_WORKER_OBJECT_BYTES) throw new WorkerCallError('BadRequest', `storage objects are at most ${MAX_WORKER_OBJECT_BYTES} bytes`);
  const refusal = await fileQuotaRefusal(env.STORAGE, objectKey, `${appId}/_worker/`);
  if (refusal) throw new WorkerCallError('BadRequest', refusal);
  const contentType = typeof opts?.contentType === 'string' && opts.contentType.length <= 200 ? opts.contentType : 'application/octet-stream';
  await env.STORAGE.put(objectKey, bytes, { httpMetadata: { contentType } });
  return { key: key as string, size: bytes.byteLength };
}

export async function workerStorageGet(env: Env, appId: string, key: unknown): Promise<{ body: ArrayBuffer; contentType: string } | null> {
  const object = await env.STORAGE.get(workerStorageKey(appId, key));
  if (!object) return null;
  return { body: await object.arrayBuffer(), contentType: object.httpMetadata?.contentType ?? 'application/octet-stream' };
}

/**
 * A short-lived, app- and object-bound URL for the protected object `<app>/_protected/<key>` (#715), or null
 * when there is no such object, so a worker cannot use the platform to probe keys. The worker calls this only
 * after its own code has verified that the user may see the object: the platform checks the worker, not the user.
 * The URL is relative (`/v1/apps/<app>/media/<key>?exp=&sig=`): put the API origin, or `/.pas/api` on the app's
 * own origin, in front of it.
 */
export async function workerStorageSignUrl(
  env: Pick<Env, 'STORAGE' | 'SESSION_SIGNING_KEY'>, appId: string, key: unknown, opts?: { expiresIn?: unknown },
): Promise<{ url: string; expires_at: number } | null> {
  if (!isProtectedKey(key)) throw new WorkerCallError('BadRequest', 'key must be a relative path of [A-Za-z0-9_.-/] with no empty, . or .. segment');
  const ttl = opts?.expiresIn === undefined ? undefined : opts.expiresIn;
  if (ttl !== undefined && typeof ttl !== 'number') throw new WorkerCallError('BadRequest', 'expiresIn must be a whole number of seconds');
  if (!(await env.STORAGE.head(protectedObjectKey(appId, key)))) return null;
  try {
    return await signPlaybackUrl(env, appId, key, ttl);
  } catch (e) {
    if (e instanceof RangeError) throw new WorkerCallError('BadRequest', e.message);
    throw e;
  }
}

// ── log ─────────────────────────────────────────────────────────────────────

/**
 * Append to the app's logs as `system:worker`, category `worker`, within the app's log quota. Returns whether it was stored.
 * `invocation` (`<envelope id>:<attempt>`, already authorised by the caller) is the line's trace_id (#308).
 */
export async function workerLog(env: Env, appId: string, level: unknown, message: unknown, fields: unknown, invocation: string): Promise<boolean> {
  if (typeof level !== 'string' || !(LEVELS as readonly string[]).includes(level)) throw new WorkerCallError('BadRequest', `level must be one of ${LEVELS.join(', ')}`);
  const now = Date.now();
  const entry = await normalizeEntry({ level, category: 'worker', message, ...(fields !== undefined ? { data: fields } : {}) }, now);
  if (!entry) throw new WorkerCallError('BadRequest', 'message must be a non-empty string');
  // #316: the worker's own log budget, which anonymous ingestion cannot spend. Over it the line is dropped.
  const verdict = await checkWorkerLogQuota(env, appId, 1, now);
  if (!verdict.persist) return false;
  await insertWorkerLog(env, appId, entry, invocation, 'worker', now).run();
  return true;
}

/** The app_logs row of one app-worker line: `PAS.log` (source `worker`) or console output from its tail (source `worker-console`, #308). */
export function insertWorkerLog(env: Env, appId: string, entry: NormalizedEntry, invocation: string, source: 'worker' | 'worker-console', now: number): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO app_logs (app_id, user_id, client_id, ts, level, category, message, data, build_meta, fingerprint, trace_id, source, ingested_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
  ).bind(appId, SYSTEM_WORKER_USER, entry.ts, entry.level, entry.category, entry.message, entry.data, entry.fingerprint, invocation, source, now);
}
