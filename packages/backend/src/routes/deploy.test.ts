import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { deployRoutes, forbiddenMigrationStatement, splitMigrationStatements } from './deploy.js';
import { splitSqlStatements } from '../../../data-worker/src/index.js';
import { _resetJwksCache } from '../lib/github-oidc.js';
import { testToken, TEST_SK } from '../test-helpers.js';

// #510: every migrate call now also pushes `ensureMirrorTable`'s `/query` (PRAGMA discovery) and `/batch` (DDL) requests to the data
// worker before anything else. Answer them harmlessly (no pre-existing table → CREATE_MIRROR) so tests about unrelated behavior keep
// passing without having to know about the mirror; tests that care about it mock these URLs themselves.
function mirrorMock(url: string): Response | null {
  if (url.includes('/query')) return new Response(JSON.stringify({ rows: [] }), { status: 200 });
  if (url.includes('/batch')) return new Response(JSON.stringify({ results: [] }), { status: 200 });
  return null;
}

const ISSUER = 'https://token.actions.githubusercontent.com';
const AUD = 'https://api.proappstore.online';
const KID = 'test-key-1';
const ACCOUNT = 'c1089bfcc43c1c6c2aa89e584e86f0bc';

function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const b64urlJson = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

let priv: CryptoKey;
let jwk: JsonWebKey;

async function makeKey() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify'],
  );
  jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
  priv = pair.privateKey;
}

async function signToken(repository = 'proappstore-online/aiuniversity', ref = 'refs/heads/main', identity: Record<string, string> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlJson({ alg: 'RS256', typ: 'JWT', kid: KID });
  const payload = b64urlJson({
    iss: ISSUER, aud: AUD, repository, repository_owner: repository.split('/')[0],
    ref, sha: 'deadbeef', iat: now, nbf: now, exp: now + 300, ...identity,
  });
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', priv, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

let auditRows: unknown[][];
let migrationRows: unknown[][] = [];
// schema-status test overrides this to serve migration_audit SELECT + ownership.
let selectResults: (sql: string) => { first?: unknown; all?: unknown } = () => ({});
const mockDB = {
  prepare: (sql: string) => ({
    all: async () => selectResults(sql).all ?? { results: [] },
    bind: (...args: unknown[]) => ({
      run: async () => {
        if (sql.includes('deploy_audit')) auditRows.push(args);
        if (sql.includes('migration_audit') && sql.includes('INSERT')) migrationRows.push(args);
        return { success: true };
      },
      first: async () => selectResults(sql).first ?? null,
      all: async () => selectResults(sql).all ?? { results: [] },
    }),
  }),
};
const ENV = { CF_API_TOKEN: 'cf-token', CF_ACCOUNT_ID: ACCOUNT, R2_PARENT_ACCESS_KEY_ID: 'parent-key-id', DB: mockDB } as never;

describe('POST /apps/:appId/deploy-credentials', () => {
  beforeEach(async () => {
    _resetJwksCache();
    auditRows = [];
    await makeKey();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/.well-known/jwks')) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      if (url.includes('/r2/temp-access-credentials')) {
        return new Response(JSON.stringify({
          success: true,
          result: { accessKeyId: 'AKIA_TMP', secretAccessKey: 'secret_tmp', sessionToken: 'session_tmp' },
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const call = (appId: string, headers: Record<string, string> = {}) =>
    deployRoutes.request(`/apps/${appId}/deploy-credentials`, { method: 'POST', headers }, ENV);

  it('mints scoped creds for a valid OIDC token', async () => {
    const res = await call('aiuniversity', { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.accessKeyId).toBe('AKIA_TMP');
    expect(body.sessionToken).toBe('session_tmp');
    expect(body.prefix).toBe('apps/aiuniversity/');
    expect(body.endpoint).toBe(`https://${ACCOUNT}.r2.cloudflarestorage.com`);
    // the CF request must be scoped to this app's prefix only
    const cfCall = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .find((c) => String(c[0]).includes('temp-access-credentials'));
    expect(JSON.parse((cfCall![1] as RequestInit).body as string).prefixes).toEqual(['apps/aiuniversity/']);
    // the mint is audited: one row bound with (app_id, repository, ref, ...)
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.slice(0, 3)).toEqual(['aiuniversity', 'proappstore-online/aiuniversity', 'refs/heads/main']);
  });

  it('401 when no token', async () => {
    expect((await call('aiuniversity')).status).toBe(401);
  });

  it('does not return upload credentials when readiness invalidation cannot be recorded (#553)', async () => {
    const response = await deployRoutes.request('/apps/aiuniversity/deploy-credentials', {
      method: 'POST', headers: { Authorization: `Bearer ${await signToken()}` },
    }, { CF_API_TOKEN: 'cf-token', CF_ACCOUNT_ID: ACCOUNT, R2_PARENT_ACCESS_KEY_ID: 'parent-key-id',
      DB: { prepare: () => { throw new Error('D1 unavailable'); } },
    } as never);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'could not record deployment' });
  });

  it('mints only the existing chess prefix for the transferred repo and refuses other refs/IDs', async () => {
    const repo = 'ChessClubs-online/chess-clubs';
    const identity = { repository_id: '1261947598', repository_owner_id: '342714948' };
    const res = await call('chess-academy', { Authorization: `Bearer ${await signToken(repo, 'refs/heads/main', identity)}` });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ prefix: 'apps/chess-academy/' });
    for (const [appId, ref, ids] of [
      ['chess-clubs', 'refs/heads/main', identity],
      ['chess-academy', 'refs/heads/feature', identity],
      ['chess-academy', 'refs/heads/main', { ...identity, repository_id: '999' }],
    ] as const) {
      expect((await call(appId, { Authorization: `Bearer ${await signToken(repo, ref, ids)}` })).status).toBe(403);
    }
  });

  it('401 on an unverifiable token', async () => {
    expect((await call('aiuniversity', { Authorization: 'Bearer not.a.jwt' })).status).toBe(401);
  });

  it('403 when the OIDC repo does not match the app id', async () => {
    const res = await call('aiuniversity', { Authorization: `Bearer ${await signToken('proappstore-online/other-app')}` });
    expect(res.status).toBe(403);
  });

  it('403 when the repo is in a different owner', async () => {
    const res = await call('aiuniversity', { Authorization: `Bearer ${await signToken('attacker/aiuniversity')}` });
    expect(res.status).toBe(403);
  });

  it('403 when the deploy is not from the main branch', async () => {
    const res = await call('aiuniversity', {
      Authorization: `Bearer ${await signToken('proappstore-online/aiuniversity', 'refs/heads/dev')}`,
    });
    expect(res.status).toBe(403);
  });

  it('400 on an invalid app id', async () => {
    const res = await call('Bad_ID', { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(400);
  });

  it('503 when parent R2 key is not configured', async () => {
    const res = await deployRoutes.request(
      '/apps/aiuniversity/deploy-credentials',
      { method: 'POST', headers: { Authorization: `Bearer ${await signToken()}` } },
      { CF_API_TOKEN: 'x', CF_ACCOUNT_ID: ACCOUNT } as never,
    );
    expect(res.status).toBe(503);
  });
});

describe('POST /apps/:appId/migrate/oidc', () => {
  let migrateBody: unknown;
  let migrateHeaders: Record<string, string>;
  const MIGRATE_ENV = { DB: mockDB, INTERNAL_TOKEN: 'internal-secret', DATA_WORKER_HOST: 'serge-the-dev.workers.dev' } as never;

  beforeEach(async () => {
    _resetJwksCache();
    await makeKey();
    migrateBody = undefined;
    migrateHeaders = {};
    migrationRows = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/.well-known/jwks')) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      if (url.includes('/migrate')) {
        migrateBody = JSON.parse((init!.body as string));
        migrateHeaders = (init!.headers as Record<string, string>);
        return new Response(JSON.stringify({ applied: ['0001_init'], already: [] }), { status: 200 });
      }
      const mirrored = mirrorMock(url);
      if (mirrored) return mirrored;
      throw new Error(`unexpected fetch: ${url}`);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const call = (appId: string, body: unknown, headers: Record<string, string> = {}) =>
    deployRoutes.request(
      `/apps/${appId}/migrate/oidc`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) },
      MIGRATE_ENV,
    );

  const additive = { name: '0001_init', sql: 'CREATE TABLE t (id TEXT PRIMARY KEY);\nALTER TABLE t ADD COLUMN note TEXT;' };

  it('forwards additive migrations to the data worker with the internal token', async () => {
    const res = await call('aiuniversity',
      { migrations: [additive] },
      { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.applied).toEqual(['0001_init']);
    // #303 N20: it hit the app's data worker on its internal workers.dev host, never the public data-* hop
    const call0 = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .find((c) => String(c[0]).includes('/migrate'));
    expect(String(call0![0])).toBe('https://pas-data-aiuniversity.serge-the-dev.workers.dev/migrate');
    expect(migrateHeaders['X-Internal-Token']).toBe('internal-secret');
    expect(migrateBody).toEqual({ migrations: [additive] });
    // the attempt is audited as applied (#33 — pending/failed migrations visible)
    expect(migrationRows).toHaveLength(1);
    expect(migrationRows[0]!.slice(0, 3)).toEqual(['aiuniversity', 'oidc', 'applied']);
  });

  // #510: the platform guarantees `_pas_entitlements` exists before an app's own migrations run, so action SQL that JOINs it from
  // day one has something to join against, instead of waiting for the first entitlement event to reach the sweep.
  describe('ensures _pas_entitlements exists before the app\'s migrations run (#510)', () => {
    it('with no pre-existing table: creates it empty, in the same batch pushed before the migrate forward', async () => {
      const res = await call('aiuniversity', { migrations: [additive] }, { Authorization: `Bearer ${await signToken()}` });
      expect(res.status).toBe(200);
      const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
      const query = calls.find((c) => String(c[0]).includes('/query'));
      expect(String(query![0])).toBe('https://pas-data-aiuniversity.serge-the-dev.workers.dev/query');
      expect(JSON.parse((query![1] as RequestInit).body as string)).toEqual({ sql: 'PRAGMA table_info(_pas_entitlements)' });
      const batch = calls.find((c) => String(c[0]).includes('/batch'));
      expect(String(batch![0])).toBe('https://pas-data-aiuniversity.serge-the-dev.workers.dev/batch');
      const { statements } = JSON.parse((batch![1] as RequestInit).body as string) as { statements: { sql: string }[] };
      expect(statements).toEqual([{ sql: expect.stringContaining('CREATE TABLE IF NOT EXISTS _pas_entitlements') }]);
      // the /query and /batch calls land before the migrate forward itself
      expect(calls.findIndex((c) => String(c[0]).includes('/batch'))).toBeLessThan(calls.findIndex((c) => String(c[0]).includes('/migrate')));
    });

    it('with a table already in its final shape: a second deploy is a no-op on the mirror (only the already-present index statement)', async () => {
      (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/.well-known/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
        if (url.includes('/migrate')) return new Response(JSON.stringify({ applied: ['0001_init'], already: [] }), { status: 200 });
        if (url.includes('/query')) {
          return new Response(JSON.stringify({
            rows: ['product', 'subject', 'status', 'period_end', 'grace_until', 'renews', 'buyer_user_id', 'version', 'updated_at'].map((name) => ({ name })),
          }), { status: 200 });
        }
        const mirrored = mirrorMock(url);
        if (mirrored) return mirrored;
        throw new Error(`unexpected fetch: ${url}`);
      });
      const res = await call('aiuniversity', { migrations: [additive] }, { Authorization: `Bearer ${await signToken()}` });
      expect(res.status).toBe(200);
      const batch = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.find((c) => String(c[0]).includes('/batch'));
      const { statements } = JSON.parse((batch![1] as RequestInit).body as string) as { statements: { sql: string }[] };
      expect(statements).toEqual([{ sql: expect.stringContaining('CREATE UNIQUE INDEX IF NOT EXISTS') }]);
    });

    it('502 and audited failed when the mirror push is refused — the migrate forward never runs', async () => {
      (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/.well-known/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
        if (url.includes('/query')) return new Response(JSON.stringify({ rows: [] }), { status: 200 });
        if (url.includes('/batch')) return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
        throw new Error(`unexpected fetch: ${url}`);
      });
      const res = await call('aiuniversity', { migrations: [additive] }, { Authorization: `Bearer ${await signToken()}` });
      expect(res.status).toBe(502);
      expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).includes('/migrate'))).toBe(false);
      expect(migrationRows).toHaveLength(1);
      expect(migrationRows[0]!.slice(0, 3)).toEqual(['aiuniversity', 'oidc', 'failed']);
    });

    it('an app migration that still creates _pas_entitlements is refused exactly as before (the linter rule is unchanged)', async () => {
      const res = await call('aiuniversity',
        { migrations: [{ name: '0061_family_billing_mode', sql: 'CREATE TABLE IF NOT EXISTS _pas_entitlements (product TEXT, subject TEXT, status TEXT, period_end TEXT, grace_until TEXT, renews TEXT, buyer_user_id TEXT, updated_at TEXT);' }] },
        { Authorization: `Bearer ${await signToken()}` });
      expect(res.status).toBe(422);
      const body = await res.json() as { error: string };
      expect(body.error).toContain('reserved-table');
      expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).includes('/query') || String(c[0]).includes('/batch') || String(c[0]).includes('/migrate'))).toBe(false);
    });
  });

  it('is idempotent — reports already-applied names back from the data worker', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/.well-known/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      if (url.includes('/migrate')) return new Response(JSON.stringify({ applied: [], already: ['0001_init'] }), { status: 200 });
      const mirrored = mirrorMock(url);
      if (mirrored) return mirrored;
      throw new Error(`unexpected fetch: ${url}`);
    });
    const res = await call('aiuniversity', { migrations: [additive] }, { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(200);
    expect((await res.json() as Record<string, unknown>).already).toEqual(['0001_init']);
  });

  it('422 on a destructive statement (DROP) — never forwarded', async () => {
    const res = await call('aiuniversity',
      { migrations: [{ name: 'x', sql: 'DROP TABLE t;' }] },
      { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(422);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).includes('/migrate'))).toBe(false);
  });

  it('422 on ALTER … RENAME and on DELETE/UPDATE', async () => {
    for (const sql of ['ALTER TABLE t RENAME TO u;', 'DELETE FROM t;', 'UPDATE t SET x=1;']) {
      const res = await call('aiuniversity', { migrations: [{ name: 'x', sql }] }, { Authorization: `Bearer ${await signToken()}` });
      expect(res.status).toBe(422);
    }
  });

  it('422 on ADD COLUMN NOT NULL without a non-null DEFAULT — never forwarded', async () => {
    for (const sql of [
      'ALTER TABLE t ADD COLUMN email TEXT NOT NULL;',
      'ALTER TABLE t ADD COLUMN email TEXT NOT NULL DEFAULT NULL;',
    ]) {
      const res = await call('aiuniversity',
        { migrations: [{ name: '0002_required', sql }] },
        { Authorization: `Bearer ${await signToken()}` });
      expect(res.status).toBe(422);
      const body = await res.json() as Record<string, unknown>;
      expect(String(body.error)).toContain('NOT NULL must include a non-null DEFAULT');
    }
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).includes('/migrate'))).toBe(false);
  });

  // #455: the route names the rule and quotes the whole statement; a trigger's body DML is allowed with a warning.
  it('422 names the rule and quotes the whole statement; nothing is forwarded', async () => {
    const stmt = `DROP TABLE ${'long_name_'.repeat(12)}x`;
    const res = await call('aiuniversity', { migrations: [{ name: '0009_x', sql: `CREATE TABLE a (id); ${stmt};` }] }, { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(422);
    const error = String(((await res.json()) as { error: string }).error);
    expect(error).toContain('no-drop: DROP removes schema or data');
    expect(error.endsWith(stmt)).toBe(true);
  });

  it('200 for a CASE … END trigger, INSERT OR IGNORE and ON DELETE CASCADE, warning about the trigger body writes', async () => {
    const sql = [
      'CREATE TABLE m (id TEXT PRIMARY KEY, w TEXT REFERENCES w(id) ON DELETE CASCADE);',
      "CREATE TRIGGER m_handle AFTER INSERT ON m BEGIN UPDATE m SET w = CASE WHEN NEW.w IS NULL THEN 'none' ELSE NEW.w END WHERE id = NEW.id; END;",
      "INSERT OR IGNORE INTO m (id) VALUES ('a');",
    ].join('\n');
    const res = await call('aiuniversity', { migrations: [{ name: '0006_triggers', sql }] }, { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(200);
    const body = await res.json() as { warnings?: string[] };
    expect(body.warnings).toEqual([expect.stringMatching(/^migration "0006_triggers": trigger m_handle runs UPDATE on future writes/)]);
  });

  it('allows ADD COLUMN when the new column is nullable or defaulted', async () => {
    for (const sql of [
      'ALTER TABLE t ADD COLUMN nickname TEXT;',
      "ALTER TABLE t ADD COLUMN status TEXT NOT NULL DEFAULT 'active';",
    ]) {
      const res = await call('aiuniversity', { migrations: [{ name: '0002_expand', sql }] }, { Authorization: `Bearer ${await signToken()}` });
      expect(res.status).toBe(200);
    }
  });

  it('422 on a non-additive leading statement (SELECT)', async () => {
    const res = await call('aiuniversity',
      { migrations: [{ name: 'x', sql: 'SELECT 1;' }] },
      { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(422);
  });

  // #701: a declared rebuild is forwarded untouched (the data worker runs it); an invalid one never leaves the backend.
  it('forwards a declared table rebuild to the data worker as-is', async () => {
    const rebuild = { name: '0004_docs_kinds', rebuild: 'docs', sql: "CREATE TABLE docs (id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('a', 'b')))" };
    const res = await call('aiuniversity', { migrations: [additive, rebuild] }, { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(200);
    expect(migrateBody).toEqual({ migrations: [additive, rebuild] });
  });

  it('422 on an invalid rebuild, without calling the data worker', async () => {
    const res = await call('aiuniversity',
      { migrations: [{ name: '0004_bad', rebuild: 'docs', sql: 'CREATE TABLE docs (id TEXT); DROP TABLE audit' }] },
      { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(422);
    expect((await res.json() as { error: string }).error).toMatch(/^migration "0004_bad" is not a valid table rebuild — rebuild: .*exactly one CREATE TABLE/);
    expect(migrateBody).toBeUndefined();
  });

  it('200 with a no-op note when migrations is empty', async () => {
    const res = await call('aiuniversity', { migrations: [] }, { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(200);
    expect((await res.json() as Record<string, unknown>).note).toBe('no migrations');
  });

  it('400 when migrations is not an array', async () => {
    const res = await call('aiuniversity', { migrations: 'nope' }, { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(400);
  });

  it('401 when no token', async () => {
    expect((await call('aiuniversity', { migrations: [additive] })).status).toBe(401);
  });

  it('403 when the OIDC repo does not match the app id', async () => {
    const res = await call('aiuniversity', { migrations: [additive] },
      { Authorization: `Bearer ${await signToken('proappstore-online/other-app')}` });
    expect(res.status).toBe(403);
  });

  it('403 when the deploy is not from main', async () => {
    const res = await call('aiuniversity', { migrations: [additive] },
      { Authorization: `Bearer ${await signToken('proappstore-online/aiuniversity', 'refs/heads/dev')}` });
    expect(res.status).toBe(403);
  });

  it('502 when the data worker rejects the migration', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/.well-known/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      if (url.includes('/migrate')) return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      const mirrored = mirrorMock(url);
      if (mirrored) return mirrored;
      throw new Error(`unexpected fetch: ${url}`);
    });
    const res = await call('aiuniversity', { migrations: [additive] }, { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(502);
    // failure is audited too, so unresolved drift is visible in schema-status
    expect(migrationRows).toHaveLength(1);
    expect(migrationRows[0]!.slice(0, 3)).toEqual(['aiuniversity', 'oidc', 'failed']);
  });

  it('without DATA_WORKER_HOST: 502, audited as failed, and never sent to the public data-* host (#303 N20)', async () => {
    const res = await deployRoutes.request('/apps/aiuniversity/migrate/oidc', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await signToken()}` },
      body: JSON.stringify({ migrations: [additive] }),
    }, { DB: mockDB, INTERNAL_TOKEN: 'internal-secret' } as never);
    expect(res.status).toBe(502);
    expect(migrateBody).toBeUndefined();
    expect(migrationRows).toHaveLength(1);
    expect(migrationRows[0]!.slice(0, 3)).toEqual(['aiuniversity', 'oidc', 'failed']);
  });

  it('preserves structured data-worker 422 migration failures for repair diagnostics', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/.well-known/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      if (url.includes('/migrate')) {
        return new Response(JSON.stringify({
          error: 'migration statement failed',
          migration: '0002_partial',
          statementIndex: 1,
          statement: 'BROKEN STATEMENT',
          detail: 'no such table: missing_parent',
          applied: ['0001_init'],
          already: [],
        }), { status: 422 });
      }
      const mirrored = mirrorMock(url);
      if (mirrored) return mirrored;
      throw new Error(`unexpected fetch: ${url}`);
    });
    const res = await call('aiuniversity', { migrations: [additive] }, { Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(422);
    const body = await res.json() as { detail: { migration: string; statementIndex: number; statement: string } };
    expect(body.detail).toMatchObject({
      migration: '0002_partial',
      statementIndex: 1,
      statement: 'BROKEN STATEMENT',
    });
  });
});

describe('GET /apps/:appId/schema-status', () => {
  const SK = TEST_SK;
  const STATUS_ENV = { DB: mockDB, SESSION_SIGNING_KEY: SK } as never;

  afterEach(() => { selectResults = () => ({}); });

  const call = (appId: string, headers: Record<string, string> = {}) =>
    deployRoutes.request(`/apps/${appId}/schema-status`, { method: 'GET', headers }, STATUS_ENV);

  it('returns migration history for the owner, flagging unresolved failure', async () => {
    selectResults = (sql) => {
      if (sql.includes('FROM apps')) return { first: { creator_id: 'gh:5' } };
      if (sql.includes('migration_audit')) {
        return { all: { results: [
          { source: 'oidc', status: 'failed', applied: null, already: JSON.stringify(['0001_init']), detail: 'data worker /migrate failed (502)', ran_at: 200 },
          { source: 'oidc', status: 'applied', applied: JSON.stringify(['0001_init']), already: null, detail: null, ran_at: 100 },
        ] } };
      }
      return {};
    };
    const res = await call('aiuniversity', { Authorization: `Bearer ${await testToken('gh:5')}` });
    expect(res.status).toBe(200);
    const body = await res.json() as { hasUnresolvedFailure: boolean; last: { status: string }; history: unknown[] };
    expect(body.hasUnresolvedFailure).toBe(true);
    expect(body.last.status).toBe('failed');
    expect(body.history).toHaveLength(2);
  });

  it('400 on an invalid app id', async () => {
    const res = await call('Bad_ID', { Authorization: `Bearer ${await testToken('gh:5')}` });
    expect(res.status).toBe(400);
  });
});

describe('GET /migrations/reconcile', () => {
  const SK = TEST_SK;
  const STATUS_ENV = { DB: mockDB, SESSION_SIGNING_KEY: SK, INTERNAL_TOKEN: 'internal-secret' } as never;

  afterEach(() => { selectResults = () => ({}); });

  const call = (headers: Record<string, string> = {}, query = '') =>
    deployRoutes.request(`/migrations/reconcile${query}`, { method: 'GET', headers }, STATUS_ENV);

  it('returns failed and no-history apps for platform admins', async () => {
    selectResults = (sql) => {
      if (sql.includes('FROM apps a')) {
        return { all: { results: [
          {
            app_id: 'broken-app',
            creator_id: 'gh:1',
            source: 'oidc',
            status: 'failed',
            applied: JSON.stringify(['0001_init']),
            already: JSON.stringify([]),
            detail: 'migration statement failed: 0002_partial#1',
            ran_at: 300,
          },
          {
            app_id: 'old-app',
            creator_id: 'gh:2',
            source: null,
            status: null,
            applied: null,
            already: null,
            detail: null,
            ran_at: null,
          },
          {
            app_id: 'healthy-app',
            creator_id: 'gh:3',
            source: 'oidc',
            status: 'applied',
            applied: JSON.stringify(['0001_init']),
            already: JSON.stringify([]),
            detail: null,
            ran_at: 200,
          },
        ] } };
      }
      return {};
    };
    const res = await call({ Authorization: `Bearer ${await testToken('gh:admin', { roles: ['user', 'admin'] })}` });
    expect(res.status).toBe(200);
    const body = await res.json() as { counts: { failed: number; noHistory: number; okIncluded: number }; apps: Array<{ appId: string; state: string; last: { detail: string } | null }> };
    expect(body.counts).toEqual({ failed: 1, noHistory: 1, okIncluded: 0 });
    expect(body.apps.map((a) => [a.appId, a.state])).toEqual([
      ['broken-app', 'failed'],
      ['old-app', 'no_history'],
    ]);
    expect(body.apps[0]!.last?.detail).toContain('0002_partial#1');
  });

  it('can include healthy apps when requested', async () => {
    selectResults = (sql) => sql.includes('FROM apps a')
      ? { all: { results: [{ app_id: 'healthy-app', creator_id: 'gh:3', source: 'oidc', status: 'applied', applied: JSON.stringify(['0001_init']), already: null, detail: null, ran_at: 200 }] } }
      : {};
    const res = await call({ Authorization: `Bearer ${await testToken('gh:admin', { roles: ['user', 'admin'] })}` }, '?includeOk=true');
    expect(res.status).toBe(200);
    const body = await res.json() as { counts: { okIncluded: number }; apps: Array<{ state: string }> };
    expect(body.counts.okIncluded).toBe(1);
    expect(body.apps[0]!.state).toBe('ok');
  });

  it('allows the scheduled internal-token report path', async () => {
    selectResults = (sql) => sql.includes('FROM apps a')
      ? { all: { results: [{ app_id: 'broken-app', creator_id: 'gh:3', source: 'internal', status: 'failed', applied: JSON.stringify([]), already: null, detail: 'boom', ran_at: 200 }] } }
      : {};
    const res = await call({ 'X-Internal-Token': 'internal-secret' });
    expect(res.status).toBe(200);
    const body = await res.json() as { counts: { failed: number }; apps: Array<{ appId: string }> };
    expect(body.counts.failed).toBe(1);
    expect(body.apps[0]!.appId).toBe('broken-app');
  });

  it('rejects non-admin users', async () => {
    const res = await call({ Authorization: `Bearer ${await testToken('gh:5')}` });
    expect(res.status).toBe(403);
  });

  it('rejects missing auth even when internal token is configured', async () => {
    const res = await call();
    expect(res.status).toBe(401);
  });
});

describe('POST /apps/:appId/migrate/internal', () => {
  let migrateBody: unknown;
  let migrateHeaders: Record<string, string>;
  const INTERNAL_ENV = { DB: mockDB, INTERNAL_TOKEN: 'internal-secret', DATA_WORKER_HOST: 'serge-the-dev.workers.dev' } as never;
  const additive = { name: '0001_init', sql: 'CREATE TABLE t (id TEXT PRIMARY KEY);' };

  beforeEach(() => {
    migrateBody = undefined;
    migrateHeaders = {};
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/migrate')) {
        migrateBody = JSON.parse((init!.body as string));
        migrateHeaders = (init!.headers as Record<string, string>);
        return new Response(JSON.stringify({ applied: ['0001_init'], already: [] }), { status: 200 });
      }
      const mirrored = mirrorMock(String(input));
      if (mirrored) return mirrored;
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const call = (headers: Record<string, string>) =>
    deployRoutes.request(
      '/apps/aiuniversity/migrate/internal',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ migrations: [additive] }) },
      INTERNAL_ENV,
    );

  it('forwards to the data worker with a valid internal token', async () => {
    const res = await call({ 'X-Internal-Token': 'internal-secret' });
    expect(res.status).toBe(200);
    expect((await res.json() as Record<string, unknown>).applied).toEqual(['0001_init']);
    expect(migrateHeaders['X-Internal-Token']).toBe('internal-secret');
    expect(migrateBody).toEqual({ migrations: [additive] });
  });

  it('403 with a wrong internal token — never forwarded', async () => {
    const res = await call({ 'X-Internal-Token': 'nope' });
    expect(res.status).toBe(403);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it('403 with no token', async () => {
    expect((await call({})).status).toBe(403);
  });

  it('422 on a destructive statement even over the internal path', async () => {
    const res = await deployRoutes.request(
      '/apps/aiuniversity/migrate/internal',
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Internal-Token': 'internal-secret' }, body: JSON.stringify({ migrations: [{ name: 'x', sql: 'DROP TABLE t;' }] }) },
      INTERNAL_ENV,
    );
    expect(res.status).toBe(422);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).includes('/migrate'))).toBe(false);
  });
});

describe('POST /apps/:appId/migrate/admin', () => {
  let migrateBody: unknown;
  let migrateHeaders: Record<string, string>;
  const SK = TEST_SK;
  const ADMIN_ENV = { DB: mockDB, SESSION_SIGNING_KEY: SK, INTERNAL_TOKEN: 'internal-secret', DATA_WORKER_HOST: 'serge-the-dev.workers.dev' } as never;
  const repair = { name: '0007_repair_missing_column', sql: "ALTER TABLE items ADD COLUMN priority TEXT DEFAULT 'normal';" };

  beforeEach(() => {
    migrationRows = [];
    migrateBody = undefined;
    migrateHeaders = {};
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/migrate')) {
        migrateBody = JSON.parse((init!.body as string));
        migrateHeaders = (init!.headers as Record<string, string>);
        return new Response(JSON.stringify({ applied: ['0007_repair_missing_column'], already: ['0001_init'] }), { status: 200 });
      }
      const mirrored = mirrorMock(String(input));
      if (mirrored) return mirrored;
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const call = (headers: Record<string, string>, migrations: unknown = [repair]) =>
    deployRoutes.request(
      '/apps/aiuniversity/migrate/admin',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ migrations }) },
      ADMIN_ENV,
    );

  it('lets platform admins run additive repair migrations', async () => {
    const res = await call({ Authorization: `Bearer ${await testToken('gh:admin', { roles: ['user', 'admin'] })}` });
    expect(res.status).toBe(200);
    const body = await res.json() as { applied: string[]; already: string[] };
    expect(body.applied).toEqual(['0007_repair_missing_column']);
    expect(body.already).toEqual(['0001_init']);
    expect(migrateHeaders['X-Internal-Token']).toBe('internal-secret');
    expect(migrateBody).toEqual({ migrations: [repair] });
    expect(migrationRows[0]!.slice(0, 3)).toEqual(['aiuniversity', 'admin', 'applied']);
  });

  it('rejects non-admin users before forwarding', async () => {
    const res = await call({ Authorization: `Bearer ${await testToken('gh:5')}` });
    expect(res.status).toBe(403);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it('keeps repair migrations under the additive-only guard', async () => {
    const res = await call(
      { Authorization: `Bearer ${await testToken('gh:admin', { roles: ['user', 'admin'] })}` },
      [{ name: 'bad', sql: 'ALTER TABLE items ADD COLUMN priority TEXT NOT NULL;' }],
    );
    expect(res.status).toBe(422);
    const body = await res.json() as { error: string };
    expect(body.error).toContain('NOT NULL must include a non-null DEFAULT');
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

// #459: `pas publish` has no GitHub OIDC token (the CLI isn't running in the
// app's own repo's CI) — it authenticates with the owner's session Bearer
// token, same as the owner-session `PUT /apps/:appId/tools` it already calls.
// Without this route, a fresh `pas create` + `pas publish` registered the
// default template's mcp.json against a still-empty D1, since CI's own
// migrate-then-register step hadn't run yet (no `git push` between the two).
describe('POST /apps/:appId/migrate (owner session)', () => {
  const SK = TEST_SK;
  const OWNER_ENV = { DB: mockDB, SESSION_SIGNING_KEY: SK, INTERNAL_TOKEN: 'internal-secret', DATA_WORKER_HOST: 'serge-the-dev.workers.dev' } as never;
  const init = { name: '0001_init', sql: 'CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY)' };

  beforeEach(() => {
    migrationRows = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, reqInit?: RequestInit) => {
      if (String(input).includes('/migrate')) {
        return new Response(JSON.stringify({ applied: ['0001_init'], already: [] }), { status: 200 });
      }
      const mirrored = mirrorMock(String(input));
      if (mirrored) return mirrored;
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); selectResults = () => ({}); });

  const call = (headers: Record<string, string>, migrations: unknown = [init]) =>
    deployRoutes.request(
      '/apps/aiuniversity/migrate',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ migrations }) },
      OWNER_ENV,
    );

  it('lets the app owner apply its own migrations', async () => {
    selectResults = (sql) => (sql.includes('FROM apps') ? { first: { creator_id: 'gh:5' } } : {});
    const res = await call({ Authorization: `Bearer ${await testToken('gh:5')}` });
    expect(res.status).toBe(200);
    const body = await res.json() as { applied: string[] };
    expect(body.applied).toEqual(['0001_init']);
    expect(migrationRows[0]!.slice(0, 3)).toEqual(['aiuniversity', 'owner', 'applied']);
  });

  it('rejects a user who does not own the app', async () => {
    selectResults = (sql) => (sql.includes('FROM apps') ? { first: { creator_id: 'gh:999' } } : {});
    const res = await call({ Authorization: `Bearer ${await testToken('gh:5')}` });
    expect(res.status).toBe(403);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it('keeps owner-session migrations under the additive-only guard', async () => {
    selectResults = (sql) => (sql.includes('FROM apps') ? { first: { creator_id: 'gh:5' } } : {});
    const res = await call(
      { Authorization: `Bearer ${await testToken('gh:5')}` },
      [{ name: 'bad', sql: 'DROP TABLE items' }],
    );
    expect(res.status).toBe(422);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

// #206: the additive-only lint reads SQL the way the data worker executes it —
// statements split on top-level semicolons, keywords checked in code, never in
// string literals — and admits FTS5 virtual tables only.
describe('forbiddenMigrationStatement — literal-aware, FTS5-only virtual tables (#206)', () => {
  const ok = (sql: string) => expect(forbiddenMigrationStatement(sql), sql).toBeNull();
  const refused = (sql: string, statement?: string) => {
    const bad = forbiddenMigrationStatement(sql);
    expect(bad, sql).not.toBeNull();
    if (statement) expect(bad!.statement).toBe(statement);
  };

  it('allows seed rows whose TEXT contains a guarded keyword', () => {
    ok("INSERT INTO categories (id, name) VALUES ('c1', 'Vacuum Pumps')");
    ok("INSERT INTO categories (id, name) VALUES ('c2', 'Drop Shipping'), ('c3', 'Update Services'), ('c4', 'It''s a DELETE')");
  });

  it('allows an FTS5 virtual table, with or without IF NOT EXISTS and a quoted name', () => {
    ok("CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(title, body, content='')");
    ok("CREATE VIRTUAL TABLE products_fts USING fts5(title, body, content='products', content_rowid='rowid', tokenize = 'porter unicode61')");
    ok('create virtual table "search idx" using FTS5 (name)');
  });

  it('still refuses every other virtual table module', () => {
    refused('CREATE VIRTUAL TABLE x USING rtree(id, a, b)');
    refused('CREATE VIRTUAL TABLE v USING fts5vocab(products_fts, row)');
    refused('CREATE VIRTUAL TABLE x USING fts4(a)');
    refused("CREATE VIRTUAL TABLE x USING csv(filename='/etc/passwd')");
  });

  it('still refuses destructive statements', () => {
    refused('DROP TABLE x');
    refused('UPDATE t SET a = 1 WHERE 1');
    refused('DELETE FROM t');
    refused('ALTER TABLE t RENAME TO u');
    refused('PRAGMA foreign_keys = OFF');
    refused('REPLACE INTO t VALUES (1)');
    refused("CREATE VIRTUAL TABLE f USING fts5(a); DROP TABLE t", 'DROP TABLE t');
  });

  it('refuses the literal-then-DROP injection on the second statement', () => {
    refused("INSERT INTO t VALUES ('a'); DROP TABLE t", 'DROP TABLE t');
  });

  it('a -- or /* inside a literal cannot hide the code after it', () => {
    // The old lint stripped comments with a regex before splitting, so it saw only
    // `INSERT INTO t VALUES ('` while the data worker ran the DROP.
    refused("INSERT INTO t VALUES ('--'); DROP TABLE t", 'DROP TABLE t');
    refused("INSERT INTO t VALUES ('/*'); DROP TABLE t; -- */", 'DROP TABLE t');
  });

  it('a ; inside a literal does not split the statement', () => {
    expect(splitMigrationStatements("INSERT INTO t VALUES ('a;b'); INSERT INTO t VALUES ('c')"))
      .toEqual(["INSERT INTO t VALUES ('a;b')", "INSERT INTO t VALUES ('c')"]);
    ok("INSERT INTO t (note) VALUES ('first; then DROP TABLE t; --')");
  });

  it('triggers are clauses and future writes, not statements (#455): allowed, a body DROP still is not', () => {
    // Was refused by keyword: the UPDATE event and a DELETE in the body are not top-level statements.
    ok('CREATE TRIGGER s AFTER UPDATE ON products BEGIN INSERT INTO log VALUES (new.id); END');
    ok('CREATE TRIGGER s AFTER INSERT ON products BEGIN DELETE FROM products_fts WHERE rowid = new.rowid; END');
    refused('CREATE TRIGGER s AFTER INSERT ON products BEGIN DROP TABLE products; END');
  });

  it('still requires a non-null DEFAULT on an added NOT NULL column, literals aside', () => {
    refused("ALTER TABLE t ADD COLUMN status TEXT NOT NULL");
    refused("ALTER TABLE t ADD COLUMN status TEXT NOT NULL DEFAULT NULL");
    ok("ALTER TABLE t ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    ok("ALTER TABLE t ADD COLUMN note TEXT DEFAULT 'NOT NULL is fine here'");
  });

  it('splits exactly like the data worker that executes the migration', () => {
    const corpus = [
      "INSERT INTO t VALUES ('a;b'); INSERT INTO t VALUES ('c')",
      "INSERT INTO t VALUES ('--'); DROP TABLE t",
      "CREATE TRIGGER a AFTER INSERT ON x BEGIN INSERT INTO y VALUES (1); INSERT INTO z VALUES (2); END; CREATE TABLE q (id)",
      'CREATE TABLE "a;b" (id); CREATE TABLE `c;d` (id); CREATE TABLE [e;f] (id)',
      "-- note; still a comment\nCREATE TABLE r (id); /* x; y */ CREATE TABLE s (id)",
      "INSERT INTO t VALUES ('it''s; fine'); BEGIN TRANSACTION; DROP TABLE t",
    ];
    for (const sql of corpus) expect(splitMigrationStatements(sql), sql).toEqual(splitSqlStatements(sql));
  });
});

// #210: the deploy workflow sends the whole mcp.json; page_meta / sitemap must
// reach registration, not be dropped with everything that is not `tools`.
describe('PUT /apps/:appId/tools/oidc — page_meta is registered with the tools (#210)', () => {
  beforeEach(async () => {
    _resetJwksCache();
    await makeKey();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/.well-known/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      if (String(input).includes('/validate')) {
        // Schema coherence (#33): every statement compiles.
        const { statements } = JSON.parse(init!.body as string) as { statements: { id: string }[] };
        return Response.json({ results: statements.map((st) => ({ id: st.id, ok: true })) });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('refuses page_meta naming a signed-in action, which a tools-only pass-through would have accepted', async () => {
    const tools = [{
      name: 'product_meta', description: 'x', operation: 'query', requires_auth: true,
      sql: 'SELECT title, description, image_url FROM products WHERE id = :id AND owner_id = :__user_id LIMIT 1',
      params: { id: { type: 'string' } },
    }];
    const res = await deployRoutes.request(
      '/apps/aiuniversity/tools/oidc',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await signToken()}` },
        body: JSON.stringify({ tools, page_meta: [{ path: '/p/:id', action: 'product_meta', param: 'id' }] }),
      },
      { DB: mockDB, DATA_WORKER_HOST: 'acct.workers.dev', INTERNAL_TOKEN: 'internal-secret' } as never,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('page_meta[0]: action "product_meta" must be a public query');
  });
  it('passes operator_view (#240) to validation: a contract naming an unregistered action is refused', async () => {
    const tools = [{
      name: 'list_mine', description: 'x', operation: 'query', requires_auth: true,
      sql: 'SELECT id FROM items WHERE owner_id = :__user_id LIMIT 50', params: {},
    }];
    const res = await deployRoutes.request(
      '/apps/aiuniversity/tools/oidc',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await signToken()}` },
        body: JSON.stringify({ tools, operator_view: { version: 1, resources: [{ id: 'u', kind: 'users', title: 'Users', action: 'missing', columns: [{ key: 'id', label: 'ID' }] }] } }),
      },
      { DB: mockDB, DATA_WORKER_HOST: 'acct.workers.dev', INTERNAL_TOKEN: 'internal-secret' } as never,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('operator_view.resources[0]: action "missing" is not a tool in this manifest');
  });
});

// #707: the keyless EXPLAIN gate. Synthetic manifests and a stubbed data worker only: no live D1, no credential.
describe('POST /apps/:appId/tools/explain/oidc (#707)', () => {
  const EXPLAIN_ENV = { DB: mockDB, DATA_WORKER_HOST: 'acct.workers.dev', INTERNAL_TOKEN: 'internal-secret' } as never;
  const tools = [
    { name: 'list_items', description: 'x', operation: 'query', requires_auth: true, sql: 'SELECT id FROM items WHERE owner_id = :__user_id' },
    { name: 'add_item', description: 'x', operation: 'batch', requires_auth: true,
      statements: ['INSERT INTO items (id, owner_id) VALUES (:id, :__user_id)', 'UPDATE items SET gone = 1 WHERE owner_id = :__user_id'] },
  ];
  let validateBodies: { statements: { id: string; sql: string; paramCount: number }[] }[];
  let validateAnswer: (id: string) => { ok: boolean; error?: string };
  let dataWorkerDown: boolean;

  beforeEach(async () => {
    _resetJwksCache();
    await makeKey();
    validateBodies = [];
    validateAnswer = () => ({ ok: true });
    dataWorkerDown = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/.well-known/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      if (url.includes('/validate')) {
        if (dataWorkerDown) throw new Error('connect ECONNREFUSED');
        const body = JSON.parse(init!.body as string) as (typeof validateBodies)[number];
        validateBodies.push(body);
        return Response.json({ results: body.statements.map((s) => ({ id: s.id, ...validateAnswer(s.id) })) });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const explain = async (body: unknown, token?: string, appId = 'aiuniversity') =>
    deployRoutes.request(`/apps/${appId}/tools/explain/oidc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    }, EXPLAIN_ENV);

  it('compiles every statement of every action, batch members included, and registers nothing', async () => {
    const res = await explain({ tools }, await signToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, checked: 3, failures: [], unavailable: false });
    expect(validateBodies).toHaveLength(1);
    expect(validateBodies[0]!.statements.map((s) => s.id)).toEqual(['list_items#0', 'add_item#0', 'add_item#1']);
    // The statement D1 will run: placeholders numbered, a bind count per statement.
    expect(validateBodies[0]!.statements[0]!.paramCount).toBeGreaterThan(0);
  });

  it('422 names every statement that does not compile, not only a missing column', async () => {
    validateAnswer = (id) => id === 'add_item#1' ? { ok: false, error: 'no such column: gone' }
      : id === 'list_items#0' ? { ok: false, error: 'near "FROMM": syntax error' } : { ok: true };
    const res = await explain({ tools }, await signToken());
    expect(res.status).toBe(422);
    const body = await res.json() as { ok: boolean; failures: { tool: string; statement: number; error: string }[] };
    expect(body.ok).toBe(false);
    expect(body.failures).toEqual([
      { tool: 'list_items', statement: 1, error: 'near "FROMM": syntax error' },
      { tool: 'add_item', statement: 2, error: 'no such column: gone' },
    ]);
  });

  it('503, never a pass, when the data worker cannot be reached', async () => {
    dataWorkerDown = true;
    const res = await explain({ tools }, await signToken());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, unavailable: true });
  });

  it('an app with no SQL actions passes without calling the data worker', async () => {
    const res = await explain({ tools: [{ name: 'hook', operation: 'worker' }] }, await signToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, checked: 0 });
    expect(validateBodies).toHaveLength(0);
  });

  it('400 on a malformed manifest', async () => {
    expect((await explain({ tools: 'nope' }, await signToken())).status).toBe(400);
    expect((await explain({ tools: [null] }, await signToken())).status).toBe(400);
    expect(validateBodies).toHaveLength(0);
  });

  describe('authorization is the deploy boundary: nothing is compiled for a caller that fails it', () => {
    it('401 without a token or with an unverifiable one', async () => {
      expect((await explain({ tools })).status).toBe(401);
      expect((await explain({ tools }, 'not.a.jwt')).status).toBe(401);
    });
    it('403 for another repository, another owner, or a branch other than main', async () => {
      for (const token of [
        await signToken('proappstore-online/other-app'),
        await signToken('attacker/aiuniversity'),
        await signToken('proappstore-online/aiuniversity', 'refs/heads/dev'),
      ]) expect((await explain({ tools }, token)).status).toBe(403);
    });
    it('400 on an invalid app id', async () => {
      expect((await explain({ tools }, await signToken(), 'Bad_ID')).status).toBe(400);
    });
    it('only the transferred chess repo, pinned by id, may check chess-academy', async () => {
      const repo = 'ChessClubs-online/chess-clubs';
      const identity = { repository_id: '1261947598', repository_owner_id: '342714948' };
      expect((await explain({ tools }, await signToken(repo, 'refs/heads/main', identity), 'chess-academy')).status).toBe(200);
      expect((await explain({ tools }, await signToken(repo, 'refs/heads/main', { ...identity, repository_id: '1' }), 'chess-academy')).status).toBe(403);
    });
    it('a refused caller never reaches the data worker', async () => {
      await explain({ tools }, await signToken('proappstore-online/other-app'));
      expect(validateBodies).toHaveLength(0);
    });
  });
});
