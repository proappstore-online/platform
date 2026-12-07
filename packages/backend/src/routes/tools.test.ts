import { readFileSync } from 'node:fs';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { app } from '../index.js';
import { selectsColumn } from '../lib/action-sql.js';
import { stagedStates } from './tools.js';
import { siteManifestFrom } from '../lib/manifest/site.js';
import { measureManifestCost, MANIFEST_BYTES_SOFT_LIMIT, MAX_SCHEDULED_ACTIONS_PER_APP, MAX_TOOLS_PER_APP, TOOLS_WARN_THRESHOLD } from '../lib/manifest/tool.js';
import { testToken, TEST_SK, mockStmt, makeEnv as sharedMakeEnv } from '../test-helpers.js';
import { PARENTS_CLUBS, STASH } from '../__fixtures__/operator-view.js';

const TOK = await testToken('gh:1');

function mockD1(...stmts: ReturnType<typeof mockStmt>[]) {
  const prepare = vi.fn();
  for (const stmt of stmts) prepare.mockReturnValueOnce(stmt);
  prepare.mockReturnValue(mockStmt());
  return { prepare, batch: vi.fn().mockResolvedValue([]) };
}

/** #428: an owner's D1 for an app that is live (its worker enabled), so new actions register live, not staged. */
function liveAppDb() {
  const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
  db.prepare.mockImplementation((sql: string) => (String(sql).startsWith('SELECT (SELECT enabled FROM app_workers') ? mockStmt({ first: { worker: 1, marked: null } }) : mockStmt()));
  return db;
}

function makeEnv(overrides: Record<string, unknown> = {}, db?: ReturnType<typeof mockD1>) {
  return sharedMakeEnv(overrides, db ?? mockD1());
}

const validTool = {
  name: 'list_items',
  description: 'List items',
  operation: 'query',
  sql: 'SELECT * FROM items WHERE user_id = :__user_id AND (:status IS NULL OR status = :status) LIMIT :limit',
  params: {
    status: { type: 'string', optional: true },
    limit: { type: 'integer', optional: true, default: 20, max: 100 },
  },
  requires_auth: true,
};

// The schema-coherence check (#33) fetches the app's data worker /validate.
// Stub it for every test: default = every statement compiles. Individual tests
// override `validateResults` to simulate drift (missing column) or make the
// stub throw to simulate an unreachable data worker (fail-open).
type ValStmt = { id: string; sql: string; paramCount: number };
let validateResults: (stmts: ValStmt[]) => { id: string; ok: boolean; error?: string }[];
beforeEach(() => {
  validateResults = (stmts) => stmts.map((s) => ({ id: s.id, ok: true }));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/validate')) {
      const body = JSON.parse((init!.body as string)) as { statements: ValStmt[] };
      return new Response(JSON.stringify({ results: validateResults(body.statements) }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${String(input)}`);
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('PUT /v1/apps/:appId/tools', () => {
  it('registers valid tools', async () => {
    // Mock: first call = requireAppOwner lookup, rest = batch
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tools: [validTool] }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; registered: number };
    expect(body.ok).toBe(true);
    expect(body.registered).toBe(1);
    expect(db.batch).toHaveBeenCalledTimes(1);
  });

  it('registers query tools that use a read CTE', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            ...validTool,
            sql: 'WITH current_org AS (SELECT :org_id AS org_id) SELECT * FROM items WHERE user_id = :__user_id LIMIT :limit',
            params: {
              ...validTool.params,
              org_id: { type: 'string', optional: true },
            },
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(200);
  });

  it('rejects DDL in SQL', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{ ...validTool, sql: 'SELECT * FROM items; DROP TABLE items' }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toContain('semicolon');
  });

  it('rejects semicolons in SQL', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{ ...validTool, sql: 'SELECT 1; DROP TABLE items' }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toContain('semicolon');
  });

  it('rejects UPDATE without WHERE', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            ...validTool,
            name: 'update_all',
            operation: 'execute',
            sql: 'UPDATE items SET status = :status',
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toContain('WHERE');
  });

  it('rejects undeclared SQL params', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            ...validTool,
            sql: 'SELECT * FROM items WHERE x = :unknown_param',
            params: {},
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toContain('unknown_param');
  });

  it('allows magic params without declaration', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            name: 'save_item',
            description: 'Save an item',
            operation: 'execute',
            sql: 'INSERT INTO saved (id, user_id, item_id, saved_at) VALUES (:__uuid, :__user_id, :item_id, :__now)',
            params: { item_id: { type: 'string' } },
            requires_auth: true,
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(200);
  });

  it('accepts explicit auth role metadata', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            ...validTool,
            requires_auth: true,
            auth: { required: true, platform_roles: ['creator'], app_roles: ['manager'] },
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(200);
  });

  it('rejects malformed auth role metadata', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{ ...validTool, auth: { app_roles: 'manager' } }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toContain('auth.app_roles');
  });

  it('rejects without auth', async () => {
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: 'Bearer bad', 'Content-Type': 'application/json' },
        body: JSON.stringify({ tools: [validTool] }),
      },
      makeEnv(),
    );
    expect(res.status).toBe(401);
  });

  it('blocks registration when an action references a missing column (#33)', async () => {
    // Data worker reports the SELECT fails to compile — column doesn't exist.
    validateResults = (stmts) => stmts.map((s) => ({ id: s.id, ok: false, error: 'no such column: status' }));
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tools: [validTool] }),
      },
      makeEnv({ INTERNAL_TOKEN: 'secret' }, db),
    );
    expect(res.status).toBe(422);
    const body = await res.json() as { error: string; details: string[] };
    expect(body.error).toContain('schema coherence');
    expect(body.details.join('\n')).toContain('list_items');
    expect(body.details.join('\n')).toContain('no such column: status');
    // nothing persisted — the drift never reaches the app_tools table
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('fails open (registers) when the data worker is unreachable (#33)', async () => {
    // Coherence check is defense-in-depth, not a new single point of failure.
    (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => { throw new Error('ECONNREFUSED'); });
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tools: [validTool] }),
      },
      makeEnv({ INTERNAL_TOKEN: 'secret' }, db),
    );
    expect(res.status).toBe(200);
    expect((await res.json() as { registered: number }).registered).toBe(1);
    expect(db.batch).toHaveBeenCalledTimes(1);
  });
});

describe('PUT /v1/apps/:appId/tools — batch tools', () => {
  const batchTool = {
    name: 'atomic_pair',
    description: 'two atomic writes',
    operation: 'batch',
    statements: [
      'INSERT INTO a (id, owner) VALUES (:id, :__user_id)',
      'UPDATE b SET a_id = :id WHERE owner = :__user_id',
    ],
    params: { id: { type: 'string' } },
    requires_auth: true,
  };

  const put = (tool: unknown) => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    return app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tools: [tool] }),
      },
      makeEnv({}, db),
    );
  };

  it('accepts a valid batch tool', async () => {
    const res = await put(batchTool);
    expect(res.status).toBe(200);
  });

  it('rejects batch tools that also declare sql', async () => {
    const res = await put({ ...batchTool, sql: 'SELECT 1' });
    expect(res.status).toBe(400);
  });

  it('rejects non-batch tools that declare statements', async () => {
    const res = await put({ ...batchTool, operation: 'execute', sql: undefined });
    expect(res.status).toBe(400);
  });

  it('rejects empty or oversized statements arrays', async () => {
    expect((await put({ ...batchTool, statements: [] })).status).toBe(400);
    expect((await put({ ...batchTool, statements: Array(26).fill(batchTool.statements[0]) })).status).toBe(400);
  });

  it('rejects DDL inside any batch member', async () => {
    const res = await put({ ...batchTool, statements: [batchTool.statements[0], 'DROP TABLE a'] });
    expect(res.status).toBe(400);
  });

  it('validates undeclared params across ALL statements', async () => {
    const res = await put({ ...batchTool, statements: [batchTool.statements[0], 'UPDATE b SET x = :mystery'] });
    expect(res.status).toBe(400);
  });
});

describe('GET /v1/apps/:appId/tools', () => {
  it('returns tools for one app', async () => {
    const manifest = JSON.stringify(validTool);
    const stmt = mockStmt({
      all: { results: [{ name: 'list_items', manifest, updated_at: 1000 }] },
    });
    const db = mockD1(stmt);
    const res = await app.request('/v1/apps/test-app/tools', {}, makeEnv({}, db));
    expect(res.status).toBe(200);
    const body = await res.json() as { tools: Array<{ name: string }> };
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0].name).toBe('list_items');
  });
});

// SECURITY (#158): the two listings used to spread the whole stored manifest
// into the response, so every app's SQL — the app's authorization model — was
// downloadable with no credential. Public callers now get an allowlisted view;
// the full manifest goes only to the app's team via requireAppAccess('viewer').
const ADMIN_TOK = await testToken('gh:900', { roles: ['user', 'admin'] });

describe('GET tool listings — SQL only to the app team (#158)', () => {
  const PUBLIC_FIELDS = ['name', 'description', 'operation', 'params', 'requires_auth', 'updated_at'];

  const batchTool = {
    name: 'archive_board',
    description: 'Archive a board and its cards',
    operation: 'batch',
    statements: [
      'UPDATE boards SET archived = 1 WHERE id = :id AND owner_id = :__user_id',
      'UPDATE cards SET archived = 1 WHERE board_id = :id',
    ],
    params: { id: { type: 'string' } },
    requires_auth: true,
  };
  const unscopedTool = {
    name: 'reap_stale',
    description: 'Delete stale rows',
    operation: 'execute',
    sql: "DELETE FROM sessions WHERE expires_at < :now",
    params: { now: { type: 'integer' } },
    requires_auth: true,
    auth: { platform_roles: ['admin'], caller_unscoped: { reason: 'housekeeping over all users' } },
  };
  const rows = (...tools: object[]) =>
    mockStmt({ all: { results: tools.map((t, i) => ({ name: (t as { name: string }).name, manifest: JSON.stringify(t), updated_at: 1000 + i })) } });

  type Tool = Record<string, unknown> & { auth?: Record<string, unknown> };
  const list = async (headers: Record<string, string>, db: ReturnType<typeof mockD1>) => {
    const res = await app.request('/v1/apps/test-app/tools', { headers }, makeEnv({}, db));
    return { res, tools: ((await res.json()) as { tools: Tool[] }).tools };
  };

  it('anonymous: names/params only, no sql, statements, or unknown fields', async () => {
    const withExtra = { ...validTool, future_private_field: 'leak me' };
    const { res, tools } = await list({}, mockD1(rows(withExtra, batchTool, unscopedTool)));
    expect(res.status).toBe(200);
    expect(tools).toHaveLength(3);
    for (const t of tools) {
      expect(Object.keys(t).sort()).toEqual(expect.arrayContaining(PUBLIC_FIELDS));
      expect(t).not.toHaveProperty('sql');
      expect(t).not.toHaveProperty('statements');
      expect(t).not.toHaveProperty('future_private_field');
    }
    expect(tools[0]).toMatchObject({ name: 'list_items', operation: 'query', requires_auth: true, params: validTool.params });
    expect(tools[1]).toMatchObject({ name: 'archive_board', operation: 'batch' });
    expect(res.headers.get('Cache-Control')).toBeNull();
  });

  it('anonymous: a scheduled tool is flagged `scheduled` so MCP can hide it, never its cron or fixed params (#203)', async () => {
    const scheduledTool = { ...unscopedTool, schedule: { cron: '*/15 * * * *', params: { now: 42 } } };
    const { tools } = await list({}, mockD1(rows(scheduledTool, validTool)));
    expect(tools[0]).toMatchObject({ name: 'reap_stale', scheduled: true });
    expect(tools[0]).not.toHaveProperty('schedule');
    expect(JSON.stringify(tools[0])).not.toContain('*/15');
    expect(tools[1]).not.toHaveProperty('scheduled');
  });

  it('anonymous: auth keeps roles but drops the caller_unscoped reason', async () => {
    const { tools } = await list({}, mockD1(rows(unscopedTool)));
    expect(tools[0].auth).toEqual({ required: undefined, platform_roles: ['admin'], app_roles: undefined });
    expect(JSON.stringify(tools[0])).not.toContain('housekeeping');
  });

  it('signed-in non-member: same public view as anonymous', async () => {
    // requireAppAccess: apps.creator_id is someone else, no team_members row.
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:2' } }), mockStmt({ first: null }), rows(validTool, batchTool));
    const { res, tools } = await list({ Authorization: `Bearer ${TOK}` }, db);
    expect(res.status).toBe(200);
    expect(tools).toHaveLength(2);
    expect(tools.some((t) => 'sql' in t || 'statements' in t)).toBe(false);
    expect(res.headers.get('Cache-Control')).toBeNull();
  });

  it('team viewer: full manifests, private no-store', async () => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:2' } }), mockStmt({ first: { role: 'viewer' } }), rows(validTool, batchTool, unscopedTool));
    const { res, tools } = await list({ Authorization: `Bearer ${TOK}` }, db);
    expect(tools[0].sql).toBe(validTool.sql);
    expect(tools[1].statements).toEqual(batchTool.statements);
    expect(tools[2].auth).toEqual(unscopedTool.auth);
    expect(tools[0].updated_at).toBe(1000);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('owner: full manifests, private no-store', async () => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }), rows(validTool, batchTool));
    const { res, tools } = await list({ Authorization: `Bearer ${TOK}` }, db);
    expect(tools[0].sql).toBe(validTool.sql);
    expect(tools[1].statements).toEqual(batchTool.statements);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('platform admin: full manifests, once the app is known to exist (#378), without a team lookup', async () => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:2' } }), rows(validTool));
    const { res, tools } = await list({ Authorization: `Bearer ${ADMIN_TOK}` }, db);
    expect(tools[0].sql).toBe(validTool.sql);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('an invalid or expired bearer degrades to the public view rather than 401', async () => {
    // The listing is public by contract (#37); a bad token must not make it
    // stricter than no token, only deny the SQL.
    const { res, tools } = await list({ Authorization: 'Bearer nope' }, mockD1(rows(validTool)));
    expect(res.status).toBe(200);
    expect(tools[0]).not.toHaveProperty('sql');
  });
});

describe('PUT /v1/apps/:appId/tools — requires_auth enforcement', () => {
  it('rejects app data tools without requires_auth', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            name: 'public_items',
            description: 'Public items',
            operation: 'query',
            sql: 'SELECT * FROM items',
            params: {},
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toContain('requires_auth');
  });

  it('rejects __user_id in SQL without requires_auth', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            name: 'my_items',
            description: 'My items',
            operation: 'query',
            sql: 'SELECT * FROM items WHERE user_id = :__user_id',
            params: {},
            // requires_auth NOT set — should fail
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toContain('requires_auth');
  });

  it('accepts __user_id with requires_auth: true', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            name: 'my_items',
            description: 'My items',
            operation: 'query',
            sql: 'SELECT * FROM items WHERE user_id = :__user_id',
            params: {},
            requires_auth: true,
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(200);
  });

  it('accepts a public read-only query with a literal LIMIT', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            name: 'get_org_by_slug',
            description: 'Read public org branding',
            operation: 'query',
            sql: 'SELECT id, name, logo_url FROM orgs WHERE slug = :slug LIMIT 1',
            params: { slug: { type: 'string' } },
            requires_auth: false,
            auth: { required: false },
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(200);
  });

  it('rejects public execute and batch tools', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const executeRes = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            name: 'touch_org',
            description: 'Write public org',
            operation: 'execute',
            sql: 'UPDATE orgs SET touched_at = :__now WHERE id = :id',
            params: { id: { type: 'string' } },
            requires_auth: false,
          }],
        }),
      },
      makeEnv({}, db),
    );
    expect(executeRes.status).toBe(400);

    const batchRes = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            name: 'batch_public',
            description: 'Batch public',
            operation: 'batch',
            statements: ['INSERT INTO audit (id) VALUES (:__uuid)'],
            params: {},
            requires_auth: false,
          }],
        }),
      },
      makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
    );
    expect(batchRes.status).toBe(400);
  });

  it('rejects public queries that reference identity or auth roles', async () => {
    const put = (tool: Record<string, unknown>) => app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tools: [tool] }),
      },
      makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
    );
    const base = {
      name: 'public_orgs',
      description: 'Public orgs',
      operation: 'query',
      sql: 'SELECT * FROM orgs LIMIT 10',
      params: {},
      requires_auth: false,
    };

    expect((await put({ ...base, sql: 'SELECT * FROM orgs WHERE user_id = :__user_id LIMIT 10' })).status).toBe(400);
    expect((await put({ ...base, auth: { platform_roles: ['admin'] } })).status).toBe(400);
    expect((await put({ ...base, auth: { app_roles: ['manager'] } })).status).toBe(400);
  });

  it('rejects public queries without a literal LIMIT of 500 or less', async () => {
    const put = (sql: string) => app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [{
            name: 'public_orgs',
            description: 'Public orgs',
            operation: 'query',
            sql,
            params: { limit: { type: 'integer' } },
            requires_auth: false,
          }],
        }),
      },
      makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
    );

    expect((await put('SELECT * FROM orgs')).status).toBe(400);
    expect((await put('SELECT * FROM orgs LIMIT :limit')).status).toBe(400);
    expect((await put('SELECT * FROM orgs LIMIT 10000')).status).toBe(400);
    expect((await put('SELECT * FROM orgs LIMIT 10, 20')).status).toBe(400);
  });

  it('allows cache_ttl only on public queries, from 1 to 300 seconds (#211)', async () => {
    const put = (tool: Record<string, unknown>) => app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tools: [tool] }),
      },
      makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
    );
    const publicQuery = {
      name: 'public_orgs', description: 'Public orgs', operation: 'query',
      sql: 'SELECT * FROM orgs LIMIT 10', params: {}, requires_auth: false,
    };

    expect((await put({ ...publicQuery, cache_ttl: 60 })).status).toBe(200);
    // A private response must never be cacheable (PAS-DATA-020).
    const privateRes = await put({ ...validTool, cache_ttl: 60 });
    expect(privateRes.status).toBe(400);
    expect(((await privateRes.json()) as { error: string }).error).toBe('tool "list_items": cache_ttl is only allowed on public (requires_auth false) query tools');
    for (const ttl of [0, 301, 1.5, '60']) {
      expect((await put({ ...publicQuery, cache_ttl: ttl })).status, String(ttl)).toBe(400);
    }
  });
});

// #206: the FTS5 worked example in docs/mcp-app-tools.md must register as written,
// user-scoped statements (#150) included. Parsed from the doc so it cannot drift.
describe('the documented FTS5 sync actions register (#206)', () => {
  it('registers the docs example unchanged', async () => {
    const doc = readFileSync(new URL('../../../../docs/mcp-app-tools.md', import.meta.url), 'utf8');
    const section = doc.slice(doc.indexOf('## Full-text search (FTS5)'), doc.indexOf('## How tools get registered'));
    const tools = JSON.parse(/```json\n(\[[\s\S]*?\])\n```/.exec(section)![1]!) as { name: string }[];
    expect(tools.map((t) => t.name)).toEqual(['create_product', 'update_product', 'search_products']);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools }) },
      makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
    );
    expect(res.status, await res.clone().text()).toBe(200);
  });
});

// #210: per-route link-preview meta and the sitemap register with the tools,
// and only public queries that select the fields the host reads are accepted.
describe('PUT /v1/apps/:appId/tools — page_meta and sitemap (#210)', () => {
  const productMeta = {
    name: 'public_product_meta', description: 'Product preview', operation: 'query', requires_auth: false,
    sql: 'SELECT p.title, p.summary AS description, p.photo AS image_url FROM products p WHERE p.id = :id LIMIT 1',
    params: { id: { type: 'string' } },
  };
  const sitemapUrls = {
    name: 'public_sitemap_urls', description: 'Sitemap', operation: 'query', requires_auth: false,
    sql: "SELECT '/p/' || id AS path, updated_at FROM products WHERE '/p/' || id > :cursor ORDER BY path LIMIT 500",
    params: { cursor: { type: 'string', optional: true, default: '' } },
  };
  const put = (body: Record<string, unknown>, db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))) =>
    app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      makeEnv({}, db),
    ).then(async (res) => ({ res, db, body: (await res.json()) as { error?: string; page_meta?: number; sitemap?: boolean } }));
  const refused = async (body: Record<string, unknown>, error: string) => {
    const r = await put({ tools: [productMeta, sitemapUrls, validTool], ...body });
    expect(r.res.status, error).toBe(400);
    expect(r.body.error).toContain(error);
    expect(r.db.batch).not.toHaveBeenCalled();
  };

  it('stores valid page_meta routes and the sitemap in the same batch as the tools', async () => {
    const { res, db, body } = await put({
      tools: [productMeta, sitemapUrls, validTool],
      page_meta: [{ path: '/p/:id', action: 'public_product_meta', param: 'id' }],
      sitemap: { action: 'public_sitemap_urls' },
    });
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ page_meta: 1, sitemap: true });
    expect(db.batch).toHaveBeenCalledTimes(1);
    const sqls = db.prepare.mock.calls.map((c) => String(c[0]));
    const insert = sqls.findIndex((q) => q.startsWith('INSERT INTO app_page_meta'));
    expect(sqls.indexOf('DELETE FROM app_page_meta WHERE app_id = ?')).toBeGreaterThan(-1);
    expect(sqls.indexOf('DELETE FROM app_page_meta WHERE app_id = ?')).toBeLessThan(insert);
    expect(db.prepare.mock.results[insert]!.value.bind).toHaveBeenCalledWith('test-app', 0, '/p/:id', 'public_product_meta', 'id', expect.any(Number), null);
    expect(sqls.some((q) => q.startsWith('INSERT INTO app_sitemap'))).toBe(true);
  });

  it('refuses a page_meta action that requires auth (link previews are signed out)', async () => {
    await refused(
      { page_meta: [{ path: '/p/:id', action: 'list_items', param: 'id' }] },
      'page_meta[0]: action "list_items" must be a public query',
    );
  });

  it('stores explicit public not-found policy and rejects every other status/shape', async () => {
    const r = await put({ tools: [productMeta], page_meta: [{ path: '/p/:id', action: 'public_product_meta', param: 'id', not_found: 404 }] });
    expect(r.res.status).toBe(200);
    const insertion = r.db.prepare.mock.calls.findIndex((c) => String(c[0]).startsWith('INSERT INTO app_page_meta'));
    expect(r.db.prepare.mock.results[insertion]!.value.bind).toHaveBeenCalledWith('test-app', 0, '/p/:id', 'public_product_meta', 'id', expect.any(Number), 404);
    for (const status of [200, 403, 410, '404', true, null, {}]) {
      await refused({ page_meta: [{ path: '/p/:id', action: 'public_product_meta', param: 'id', not_found: status }] }, 'not_found must be 404');
    }
    await refused({ page_meta: [{ path: '/p/:id', action: 'list_items', param: 'id', not_found: 404 }] }, 'must be a public query');
  });

  it('refuses an unknown action, a missing placeholder, an undeclared param, and missing output columns', async () => {
    await refused({ page_meta: [{ path: '/p/:id', action: 'nope', param: 'id' }] }, 'action "nope" is not a tool in this manifest');
    await refused({ page_meta: [{ path: '/p/list', action: 'public_product_meta', param: 'id' }] }, 'exactly one placeholder, :id');
    await refused({ page_meta: [{ path: '/p/:id/:x', action: 'public_product_meta', param: 'id' }] }, 'exactly one placeholder, :id');
    await refused({ page_meta: [{ path: '/p/:slug', action: 'public_product_meta', param: 'slug' }] }, 'does not declare param "slug"');
    await refused({ page_meta: [{ path: 'p/:id', action: 'public_product_meta', param: 'id' }] }, 'path must start with /');
    await refused({ page_meta: [{ path: '/p/<b>/:id', action: 'public_product_meta', param: 'id' }] }, 'path segments are literals');
    const noImage = { ...productMeta, name: 'thin_meta', sql: 'SELECT title, summary AS description FROM products WHERE id = :id LIMIT 1' };
    const r = await put({ tools: [noImage], page_meta: [{ path: '/p/:id', action: 'thin_meta', param: 'id' }] });
    expect(r.res.status).toBe(400);
    expect(r.body.error).toContain('must select image_url');
  });

  it('refuses a sitemap action without a cursor param, without path/updated_at, or that requires auth', async () => {
    const noCursor = { ...sitemapUrls, name: 'no_cursor', params: {}, sql: "SELECT '/p/' || id AS path, updated_at FROM products LIMIT 500" };
    const r = await put({ tools: [noCursor], sitemap: { action: 'no_cursor' } });
    expect(r.res.status).toBe(400);
    expect(r.body.error).toContain('must declare a cursor param');
    const noUpdated = { ...sitemapUrls, name: 'no_updated', sql: "SELECT '/p/' || id AS path FROM products WHERE id > :cursor LIMIT 500" };
    const r2 = await put({ tools: [noUpdated], sitemap: { action: 'no_updated' } });
    expect(r2.body.error).toContain('must select updated_at');
    await refused({ sitemap: { action: 'list_items' } }, 'sitemap: action "list_items" must be a public query');
  });

  it('registers the docs example as written', async () => {
    const doc = readFileSync(new URL('../../../../docs/mcp-app-tools.md', import.meta.url), 'utf8');
    const section = doc.slice(doc.indexOf('## Link previews and sitemap'), doc.indexOf('## How tools get registered'));
    const manifest = JSON.parse(/```json\n(\{[\s\S]*?\})\n```/.exec(section)![1]!) as Record<string, unknown>;
    const { res, body } = await put(manifest);
    expect(res.status, body.error).toBe(200);
    expect(body).toMatchObject({ page_meta: 1, sitemap: true });
  });

  it('selectsColumn is a light check over the SELECT list, ignoring string literals', () => {
    expect(selectsColumn('SELECT a AS title, b FROM t', 'title')).toBe(true);
    expect(selectsColumn('SELECT p.title FROM t p', 'title')).toBe(true);
    expect(selectsColumn('SELECT id, title FROM t', 'title')).toBe(true);
    expect(selectsColumn("SELECT 'title, x' AS other FROM t", 'title')).toBe(false);
    expect(selectsColumn('SELECT subtitle FROM t', 'title')).toBe(false);
  });
});

// #229: the operator gate registers with the tools — a path prefix the host
// serves only to holders of one app role.
describe('PUT /v1/apps/:appId/tools — operator gate (#229)', () => {
  const put = (body: Record<string, unknown>, db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))) =>
    app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [validTool], ...body }) },
      makeEnv({}, db),
    ).then(async (res) => ({ res, db, body: (await res.json()) as { error?: string; operator?: unknown } }));
  const sqlsOf = (db: ReturnType<typeof mockD1>) => (db.prepare as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string);

  it('stores the gate in the same batch as the tools, replacing any previous one', async () => {
    const { res, db, body } = await put({ operator: { prefix: '/admin', role: 'operator' } });
    expect(res.status, body.error).toBe(200);
    expect(body.operator).toEqual({ prefix: '/admin', role: 'operator' });
    expect(db.batch).toHaveBeenCalledOnce();
    const sqls = sqlsOf(db);
    const del = sqls.indexOf('DELETE FROM app_operator_gate WHERE app_id = ?');
    const ins = sqls.findIndex((q) => q.startsWith('INSERT INTO app_operator_gate'));
    expect(del).toBeGreaterThan(-1);
    expect(ins).toBeGreaterThan(del);
  });

  it('clears the gate when the manifest no longer declares one', async () => {
    const { res, db, body } = await put({});
    expect(res.status, body.error).toBe(200);
    expect(body.operator).toBeNull();
    const sqls = sqlsOf(db);
    expect(sqls).toContain('DELETE FROM app_operator_gate WHERE app_id = ?');
    expect(sqls.some((q) => q.startsWith('INSERT INTO app_operator_gate'))).toBe(false);
  });

  it('refuses a malformed, reserved or everyone-holds-it gate without writing anything', async () => {
    const cases: Array<[unknown, string]> = [
      [[], 'operator must be an object'],
      [{ prefix: 'admin', role: 'operator' }, 'operator.prefix must be a path'],
      [{ prefix: '/', role: 'operator' }, 'operator.prefix must be a path'],
      [{ prefix: '/admin/', role: 'operator' }, 'operator.prefix must be a path'],
      [{ prefix: '/Admin', role: 'operator' }, 'operator.prefix must be a path'],
      [{ prefix: '/.pas', role: 'operator' }, 'operator.prefix must be a path'],
      [{ prefix: '/admin/../x', role: 'operator' }, 'operator.prefix must be a path'],
      [{ prefix: '/__qa', role: 'operator' }, 'operator.prefix must be a path'],
      [{ prefix: '/admin' }, 'operator.role must be an app role name'],
      [{ prefix: '/admin', role: 'Operator' }, 'operator.role must be an app role name'],
      [{ prefix: '/admin', role: 'member' }, "operator.role cannot be 'member'"],
    ];
    for (const [operator, error] of cases) {
      const { res, db, body } = await put({ operator });
      expect(res.status, JSON.stringify(operator)).toBe(400);
      expect(body.error, JSON.stringify(operator)).toContain(error);
      expect(db.batch).not.toHaveBeenCalled();
    }
  });
});

// #259: visibility registers with the tools — a private app is served (origin,
// data, MCP) only to its team and up to five declared app roles.
describe('PUT /v1/apps/:appId/tools — visibility (#259)', () => {
  const publicTool = {
    name: 'list_public',
    description: 'Public catalogue',
    operation: 'query',
    sql: 'SELECT id, title FROM items LIMIT 50',
    params: {},
    requires_auth: false,
  };
  const put = (body: Record<string, unknown>, tools: unknown[] = [validTool]) => {
    const db = mockD1();
    db.prepare.mockReset();
    db.prepare.mockReturnValueOnce(mockStmt({ first: { creator_id: 'gh:1' } })).mockImplementation(() => mockStmt());
    return app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools, ...body }) },
      makeEnv({}, db),
    ).then(async (res) => ({ res, db, body: (await res.json()) as { error?: string; visibility?: unknown } }));
  };
  const writes = (db: ReturnType<typeof mockD1>) =>
    (db.prepare as ReturnType<typeof vi.fn>).mock.calls.map((call, i) => ({
      sql: call[0] as string,
      args: ((db.prepare as ReturnType<typeof vi.fn>).mock.results[i]!.value.bind as ReturnType<typeof vi.fn>).mock.calls[0] ?? [],
    }));

  it('stores a private declaration in the same batch as the tools, replacing any previous one', async () => {
    const { res, db, body } = await put({ visibility: { mode: 'private', roles: ['viewer', 'family'] } });
    expect(res.status, body.error).toBe(200);
    expect(body.visibility).toEqual({ mode: 'private', roles: ['viewer', 'family'] });
    expect(db.batch).toHaveBeenCalledOnce();
    const all = writes(db);
    const del = all.findIndex((w) => w.sql === 'DELETE FROM app_visibility WHERE app_id = ?');
    const ins = all.findIndex((w) => w.sql.startsWith('INSERT INTO app_visibility'));
    expect(del).toBeGreaterThan(-1);
    expect(ins).toBeGreaterThan(del);
    expect(all[ins]!.args.slice(0, 3)).toEqual(['test-app', 'private', '["viewer","family"]']);
  });

  it('a private app may declare no roles at all: the owner alone', async () => {
    const { res, body } = await put({ visibility: { mode: 'private' } });
    expect(res.status, body.error).toBe(200);
    expect(body.visibility).toEqual({ mode: 'private', roles: [] });
  });

  it('a manifest without visibility clears it: the app is public again', async () => {
    const { res, db, body } = await put({});
    expect(res.status, body.error).toBe(200);
    expect(body.visibility).toEqual({ mode: 'public', roles: [] });
    const all = writes(db);
    expect(all.some((w) => w.sql === 'DELETE FROM app_visibility WHERE app_id = ?')).toBe(true);
    expect(all.some((w) => w.sql.startsWith('INSERT INTO app_visibility'))).toBe(false);
  });

  it('refuses a private app with a public action, and member as an allowed role, without writing anything', async () => {
    const cases: Array<[unknown, unknown[], string]> = [
      [{ mode: 'private', roles: ['viewer'] }, [validTool, publicTool], 'a private app cannot register public action "list_public"'],
      [{ mode: 'private', roles: ['member'] }, [validTool], "visibility.roles cannot include 'member'"],
      [{ mode: 'private', roles: ['viewer', 'member'] }, [validTool], "visibility.roles cannot include 'member'"],
      [{ mode: 'secret' }, [validTool], "visibility.mode must be 'public' or 'private'"],
      [{ roles: ['viewer'] }, [validTool], "visibility.mode must be 'public' or 'private'"],
      [[], [validTool], 'visibility must be an object'],
      [{ mode: 'private', roles: 'viewer' }, [validTool], 'visibility.roles must be an array of at most 5'],
      [{ mode: 'private', roles: ['a', 'b', 'c', 'd', 'e', 'f'] }, [validTool], 'visibility.roles must be an array of at most 5'],
      [{ mode: 'private', roles: ['Viewer'] }, [validTool], 'visibility.roles entries must be app role names'],
      [{ mode: 'private', roles: ['viewer', 'viewer'] }, [validTool], 'must not repeat a role'],
    ];
    for (const [visibility, tools, error] of cases) {
      const { res, db, body } = await put({ visibility }, tools);
      expect(res.status, JSON.stringify(visibility)).toBe(400);
      expect(body.error, JSON.stringify(visibility)).toContain(error);
      expect(db.batch).not.toHaveBeenCalled();
    }
  });

  it('a public app keeps its public actions', async () => {
    const { res, body } = await put({ visibility: { mode: 'public' } }, [validTool, publicTool]);
    expect(res.status, body.error).toBe(200);
  });
});

// #240: the console operator-view contract registers with the tools — validated
// against them, stored in the same batch, replaced and cleared with them.
describe('PUT /v1/apps/:appId/tools — operator_view (#240)', () => {
  // A fresh statement per prepare(), so each INSERT's bind arguments can be read back.
  const ownerDb = () => {
    const db = mockD1();
    db.prepare.mockReset();
    db.prepare.mockReturnValueOnce(mockStmt({ first: { creator_id: 'gh:1' } })).mockImplementation(() => mockStmt());
    return db;
  };
  const put = (body: Record<string, unknown>, appId = 'stash', db = ownerDb()) =>
    app.request(
      `/v1/apps/${appId}/tools`,
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      makeEnv({}, db),
    ).then(async (res) => ({ res, db, body: (await res.json()) as { error?: string; operator_view?: unknown } }));
  const sqlsOf = (db: ReturnType<typeof mockD1>) => (db.prepare as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string);
  const insertOf = (db: ReturnType<typeof mockD1>) => {
    const i = sqlsOf(db).findIndex((q) => q.startsWith('INSERT INTO app_operator_view'));
    return i < 0 ? null : ((db.prepare as ReturnType<typeof vi.fn>).mock.results[i]!.value.bind.mock.calls[0] as unknown[]);
  };

  it('two different apps register their contracts through the same path, stored normalized in the tools batch', async () => {
    for (const [appId, sample, summary] of [
      ['stash', STASH, { version: 1, resources: 6, actions: 8 }],
      ['parents-clubs', PARENTS_CLUBS, { version: 1, resources: 6, actions: 6 }],
    ] as const) {
      const { res, db, body } = await put(sample, appId);
      expect(res.status, body.error).toBe(200);
      expect(body.operator_view).toEqual(summary);
      expect(db.batch).toHaveBeenCalledOnce();
      const sqls = sqlsOf(db);
      expect(sqls.indexOf('DELETE FROM app_operator_view WHERE app_id = ?')).toBeLessThan(sqls.findIndex((q) => q.startsWith('INSERT INTO app_operator_view')));
      const [boundApp, version, contract] = insertOf(db)!;
      expect([boundApp, version]).toEqual([appId, 1]);
      expect(JSON.parse(contract as string).resources[0].columns[0].format).toBe('text');
    }
  });

  it('an app that declares nothing keeps the baseline: any previous contract is cleared', async () => {
    const { res, db, body } = await put({ tools: STASH.tools });
    expect(res.status, body.error).toBe(200);
    expect(body.operator_view).toBeNull();
    expect(sqlsOf(db)).toContain('DELETE FROM app_operator_view WHERE app_id = ?');
    expect(insertOf(db)).toBeNull();
  });

  it('refuses an unsafe or unknown contract without writing anything', async () => {
    const publicUsers = STASH.tools.map((t) => (t.name === 'op_list_users' ? { ...t, requires_auth: false, auth: undefined } : t));
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ tools: STASH.tools, operator_view: { ...STASH.operator_view, version: 99 } }, 'operator_view.version must be one of 1'],
      [{ tools: STASH.tools, operator_view: { ...STASH.operator_view, script: 'alert(1)' } }, 'unknown field "script"'],
      [{ tools: STASH.tools.filter((t) => t.name !== 'op_suspend_user'), operator_view: STASH.operator_view }, 'action "op_suspend_user" is not a tool in this manifest'],
      [{ tools: publicUsers, operator_view: STASH.operator_view }, 'public'],
    ];
    for (const [body, error] of cases) {
      const r = await put(body);
      expect(r.res.status, error).toBe(400);
      expect(r.body.error, error).toContain(error);
      expect(r.db.batch).not.toHaveBeenCalled();
    }
  });

  // #697: an action's refusals are a query held to the action's own :__user_id scoping lint.
  it("holds declared refusals to the action's :__user_id scoping lint, then stores them on the action", async () => {
    const scoped = STASH.tools.map((t) => (t.name === 'op_resolve_report' ? { ...t, auth: { app_roles: ['operator'] } } : t));
    const refusing = (when: string) => ({
      tools: scoped,
      operator_view: { ...STASH.operator_view, actions: STASH.operator_view.actions.map((a) => (a.id === 'resolve' ? { ...a, refusals: [{ when, message: "You can't resolve your own report." }] } : a)) },
    });
    const unscoped = await put(refusing("EXISTS (SELECT 1 FROM reports WHERE id = :report_id AND status = 'resolved')"));
    expect(unscoped.res.status).toBe(400);
    expect(unscoped.body.error).toBe('operator_view refusals: statements must include :__user_id or declare auth.caller_unscoped');
    expect(unscoped.db.batch).not.toHaveBeenCalled();

    const own = await put(refusing('EXISTS (SELECT 1 FROM reports WHERE id = :report_id AND reporter_id = :__user_id)'));
    expect(own.res.status, own.body.error).toBe(200);
    const stored = JSON.parse(insertOf(own.db)![2] as string) as { actions: { id: string; refusals?: unknown }[] };
    expect(stored.actions.find((a) => a.id === 'resolve')?.refusals).toEqual([
      { when: 'EXISTS (SELECT 1 FROM reports WHERE id = :report_id AND reporter_id = :__user_id)', message: "You can't resolve your own report." },
    ]);
  });

  it('only the app owner may register one', async () => {
    const { res, db } = await put(STASH, 'stash', mockD1(mockStmt({ first: { creator_id: 'gh:9' } }), mockStmt({ first: null })));
    expect(res.status).toBe(403);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('the Agent Teams internal path forwards it too', async () => {
    const db = mockD1();
    db.prepare.mockImplementation(() => mockStmt());
    const res = await app.request(
      '/v1/apps/stash/tools/internal',
      { method: 'POST', headers: { 'X-Internal-Token': 'internal-secret', 'Content-Type': 'application/json' }, body: JSON.stringify(STASH) },
      makeEnv({ INTERNAL_TOKEN: 'internal-secret' }, db),
    );
    expect(res.status).toBe(200);
    expect(insertOf(db)![0]).toBe('stash');
  });

  it('removing all tools removes the contract with them', async () => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const res = await app.request('/v1/apps/stash/tools', { method: 'DELETE', headers: { Authorization: `Bearer ${TOK}` } }, makeEnv({}, db));
    expect(res.status).toBe(200);
    expect(sqlsOf(db)).toContain('DELETE FROM app_operator_view WHERE app_id = ?');
  });

  it('the documented example registers', async () => {
    const doc = readFileSync(new URL('../../../../docs/mcp-app-tools.md', import.meta.url), 'utf8');
    const section = doc.slice(doc.indexOf('## Console operator view (`operator_view`)'), doc.indexOf('## How tools get registered'));
    const manifest = JSON.parse(/```json\n(\{[\s\S]*?\})\n```/.exec(section)![1]!) as Record<string, unknown>;
    const { res, body } = await put(manifest);
    expect(res.status, body.error).toBe(200);
    expect(body.operator_view).toMatchObject({ version: 1 });
  });
});

// #231: step_up registers only on tools a signed-in person calls.
describe('PUT /v1/apps/:appId/tools — step_up (#231)', () => {
  const put = (tool: Record<string, unknown>) => app.request(
    '/v1/apps/test-app/tools',
    { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [tool] }) },
    makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
  ).then(async (res) => ({ status: res.status, body: (await res.json()) as { error?: string } }));

  it('accepts step_up true or false on an authenticated tool', async () => {
    expect((await put({ ...validTool, step_up: true })).status).toBe(200);
    expect((await put({ ...validTool, step_up: false })).status).toBe(200);
  });

  it('refuses a non-boolean, a public tool, and a scheduled tool', async () => {
    const r1 = await put({ ...validTool, step_up: 'yes' });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toContain('step_up must be a boolean');
    const r2 = await put({
      name: 'public_count', description: 'Count', operation: 'query', requires_auth: false, step_up: true,
      sql: 'SELECT COUNT(*) AS n FROM items LIMIT 1', params: {},
    });
    expect(r2.status).toBe(400);
    expect(r2.body.error).toContain('step_up is only allowed on tools that require auth');
    const r3 = await put({
      name: 'reap', description: 'Reap', operation: 'execute', requires_auth: true, step_up: true,
      sql: 'DELETE FROM sessions WHERE expires_at < :__now', params: {},
      auth: { caller_unscoped: { reason: 'Scheduled maintenance has no human caller.' } }, schedule: { cron: '0 3 * * *' },
    });
    expect(r3.status).toBe(400);
    expect(r3.body.error).toContain('scheduled tools cannot declare step_up');
  });
});

describe('PUT /v1/apps/:appId/tools — unscoped statement rejection (#150)', () => {
  const put = (tool: Record<string, unknown>, extra: Record<string, unknown> = {}) => app.request(
    '/v1/apps/test-app/tools',
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tools: [tool], ...extra }),
    },
    makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
  );
  const reapStale = {
    name: 'reap_stale',
    description: 'Delete expired sessions',
    operation: 'execute',
    sql: 'DELETE FROM sessions WHERE expires_at < :__now',
    params: {},
    requires_auth: true,
  };

  it('rejects an execute write with no :__user_id and no exemption', async () => {
    const res = await put(reapStale);
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; details: string[] };
    expect(body.error).toContain('caller_unscoped');
    expect(body.details).toEqual([
      '"reap_stale": statement has no :__user_id and no auth.caller_unscoped exemption',
    ]);
  });

  it('rejects a batch tool when any member statement is unscoped, naming the index', async () => {
    const res = await put({
      name: 'rollover',
      description: 'Archive then purge',
      operation: 'batch',
      statements: [
        'UPDATE items SET archived = 1 WHERE user_id = :__user_id',
        'DELETE FROM items WHERE archived = 1',
      ],
      params: {},
      requires_auth: true,
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { details: string[] };
    expect(body.details).toEqual([
      '"rollover" statement[1]: statement has no :__user_id and no auth.caller_unscoped exemption',
    ]);
  });

  it('rejects an authenticated read with no :__user_id — reads leak across tenants too', async () => {
    const res = await put({
      name: 'get_invoice',
      description: 'Read one invoice',
      operation: 'query',
      sql: 'SELECT * FROM invoices WHERE id = :id',
      params: { id: { type: 'string' } },
      requires_auth: true,
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { details: string[] };
    expect(body.details).toEqual([
      '"get_invoice": statement has no :__user_id and no auth.caller_unscoped exemption',
    ]);
  });

  // #426: the reason alone no longer opens an action to every signed-in user; it needs a reviewed approval.
  it('accepts an unscoped write that declares auth.caller_unscoped with a reason and is approved', async () => {
    const res = await put({
      ...reapStale,
      auth: { caller_unscoped: { reason: 'housekeeping: rows are selected by expiry, not identity' } },
    }, { approved_unscoped: [{ action: 'reap_stale', reviewer: 'serge-ivo', date: '2026-10-20', reason: 'expiry sweep, no personal data' }] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, registered: 1 });
  });

  it('rejects an exemption with an empty or whitespace reason', async () => {
    expect((await put({ ...reapStale, auth: { caller_unscoped: { reason: '' } } })).status).toBe(400);
    expect((await put({ ...reapStale, auth: { caller_unscoped: { reason: '   ' } } })).status).toBe(400);
    expect((await put({ ...reapStale, auth: { caller_unscoped: {} } })).status).toBe(400);
  });

  describe('scheduled registered actions (#123)', () => {
    const scheduled = {
      ...reapStale,
      params: { idle_minutes: { type: 'integer' } },
      auth: { caller_unscoped: { reason: 'maintenance has no human caller' } },
      schedule: { cron: '*/15 * * * *', params: { idle_minutes: 30 } },
    };

    it('accepts a fixed, authenticated unscoped execute schedule and reports it for deploy logging', async () => {
      const res = await put(scheduled);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ schedules: [{ name: 'reap_stale', cron: '*/15 * * * *' }] });
    });

    it('rejects query schedules, missing unscoped reasons, unresolved params and sub-five-minute cron', async () => {
      expect((await put({ ...scheduled, operation: 'query', sql: 'SELECT 1 WHERE :__user_id = :__user_id LIMIT 1' })).status).toBe(400);
      expect((await put({ ...scheduled, auth: {} })).status).toBe(400);
      expect((await put({ ...scheduled, schedule: { cron: '*/15 * * * *', params: {} } })).status).toBe(400);
      expect((await put({ ...scheduled, schedule: { cron: '*/2 * * * *', params: { idle_minutes: 30 } } })).status).toBe(400);
    });

    it('rejects a cron minute that is not a multiple of 5 — the platform ticks every 5 minutes, so it would never fire (#281)', async () => {
      // `* * * * *`, `*/2`, `*/7` and `0,3` used to get the spacing message; the
      // tick check now runs first and names the real problem.
      for (const cron of ['7 * * * *', '3-59/10 * * * *', '0,32 * * * *', '58 2 * * 1', '* * * * *', '*/2 * * * *', '*/7 * * * *', '0,3 * * * *', '3/15 * * * *']) {
        const res = await put({ ...scheduled, schedule: { cron, params: { idle_minutes: 30 } } });
        expect(res.status, cron).toBe(400);
        expect((await res.json() as { error: string }).error, cron).toBe('tool "reap_stale": schedule.cron minutes must be multiples of 5 (the platform ticks every 5 minutes)');
      }
    });

    it('accepts cron minutes on the 5-minute tick (#281)', async () => {
      for (const cron of ['10 * * * *', '*/15 * * * *', '0,30 * * * *', '*/5 * * * *', '55 23 * * 0', '5/15 * * * *', '0/5 * * * *']) {
        const res = await put({ ...scheduled, schedule: { cron, params: { idle_minutes: 30 } } });
        expect(res.status, cron).toBe(200);
      }
    });

    it('rejects a day-of-month that never occurs in any listed month (#281)', async () => {
      for (const cron of ['0 0 31 2 *', '0 0 30 2 *', '0 0 31 4,6,9,11 *', '0 0 30-31 2 *']) {
        const res = await put({ ...scheduled, schedule: { cron, params: { idle_minutes: 30 } } });
        expect(res.status, cron).toBe(400);
        expect((await res.json() as { error: string }).error, cron).toBe('tool "reap_stale": schedule.cron never fires: no listed day-of-month occurs in any listed month');
      }
    });

    it('accepts day-of-month/month combinations that can occur (#281)', async () => {
      // Feb 29 fires in leap years; a restricted day-of-week fires under the OR rule.
      for (const cron of ['0 0 29 2 *', '0 0 31 1 *', '0 0 30,31 2,4 *', '0 0 31 2 1', '0 0 31 * *']) {
        const res = await put({ ...scheduled, schedule: { cron, params: { idle_minutes: 30 } } });
        expect(res.status, cron).toBe(200);
      }
    });

    it('rejects malformed crons with the syntax message, including non-decimal steps (#281)', async () => {
      for (const cron of ['*/1e1 * * * *', '*/0x5 * * * *', '*/5.0 * * * *', '*/ * * * *', '*/0 * * * *', '0 0 * *', '60 * * * *', '5/15/2 * * * *']) {
        const res = await put({ ...scheduled, schedule: { cron, params: { idle_minutes: 30 } } });
        expect(res.status, cron).toBe(400);
        expect((await res.json() as { error: string }).error, cron).toBe('tool "reap_stale": schedule.cron must be a valid five-field numeric UTC cron');
      }
    });

    it('enforces the per-app scheduled-action cap', async () => {
      const tools = Array.from({ length: MAX_SCHEDULED_ACTIONS_PER_APP + 1 }, (_, i) => ({ ...scheduled, name: `reap_stale_${i}` }));
      const res = await app.request('/v1/apps/test-app/tools', {
        method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools }),
      }, makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))));
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toContain(`max ${MAX_SCHEDULED_ACTIONS_PER_APP} per app`);
    });
  });

  it('leaves the public requires_auth: false query path unaffected', async () => {
    const res = await put({
      name: 'get_org_by_slug',
      description: 'Read public org branding',
      operation: 'query',
      sql: 'SELECT id, name, logo_url FROM orgs WHERE slug = :slug LIMIT 1',
      params: { slug: { type: 'string' } },
      requires_auth: false,
    });
    expect(res.status).toBe(200);
  });
});

describe('GET /v1/apps/:appId/tools — JSON.parse safety', () => {
  it('skips rows with corrupted manifest JSON', async () => {
    const goodManifest = JSON.stringify(validTool);
    const stmt = mockStmt({
      all: {
        results: [
          { name: 'good', manifest: goodManifest, updated_at: 1000 },
          { name: 'bad', manifest: 'not-json', updated_at: 2000 },
        ],
      },
    });
    const db = mockD1(stmt);
    const res = await app.request('/v1/apps/test-app/tools', {}, makeEnv({}, db));
    expect(res.status).toBe(200);
    const body = await res.json() as { tools: Array<{ name: string }> };
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0].name).toBe('list_items');
  });
});

// #155: console-defined endpoints share app_tools under source = 'console'. A
// deploy replaces the CODE rows only, and the api_ namespace belongs to the console.
describe('console endpoints coexist with code tools (#155)', () => {
  const put = (tools: unknown[]) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    return app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools }) },
      makeEnv({}, db),
    ).then(async (res) => ({ res, db }));
  };

  it('a code redeploy — even with an empty tools array — deletes only source = code rows', async () => {
    const { res, db } = await put([]);
    expect(res.status).toBe(200);
    const sqls = db.prepare.mock.calls.map((c) => String(c[0]));
    const del = sqls.find((s) => s.startsWith('DELETE FROM app_tools'))!;
    expect(del).toContain("DELETE FROM app_tools WHERE app_id = ? AND source = 'code'"); // only code rows, and only those no longer submitted (#443)
    const { db: db2 } = await put([validTool]);
    const ins = db2.prepare.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('INSERT INTO app_tools'))!;
    expect(ins).toContain("'code'");
  });

  it('rejects a code tool named api_* — the prefix is reserved for console-defined endpoints', async () => {
    const { res } = await put([{ ...validTool, name: 'api_x' }]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('tool "api_x": the api_ prefix is reserved for console-defined endpoints');
  });

  it('the listing carries source for every row, in both the team and the public view', async () => {
    const rows = [
      { name: 'api_my_tasks', manifest: JSON.stringify({ ...validTool, name: 'api_my_tasks' }), updated_at: 1, source: 'console' },
      { name: 'list_items', manifest: JSON.stringify(validTool), updated_at: 1, source: 'code' },
      { name: 'legacy', manifest: JSON.stringify({ ...validTool, name: 'legacy' }), updated_at: 1, source: null },
    ];
    const team = await app.request('/v1/apps/test-app/tools', { headers: { Authorization: `Bearer ${TOK}` } }, makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }), mockStmt({ all: { results: rows } }))));
    const teamTools = ((await team.json()) as { tools: { name: string; source: string; sql?: string }[] }).tools;
    expect(teamTools.map((t) => [t.name, t.source])).toEqual([['api_my_tasks', 'console'], ['list_items', 'code'], ['legacy', 'code']]);
    const pub = await app.request('/v1/apps/test-app/tools', {}, makeEnv({}, mockD1(mockStmt({ all: { results: rows } }))));
    const pubTools = ((await pub.json()) as { tools: { name: string; source: string; sql?: string; config?: unknown }[] }).tools;
    expect(pubTools.map((t) => t.source)).toEqual(['console', 'code', 'code']);
    expect(pubTools.every((t) => t.sql === undefined && t.config === undefined)).toBe(true);
  });

  it('the owner delete routes touch code rows only', async () => {
    const all = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }), mockStmt());
    await app.request('/v1/apps/test-app/tools', { method: 'DELETE', headers: { Authorization: `Bearer ${TOK}` } }, makeEnv({}, all));
    expect(String(all.prepare.mock.calls[1]![0])).toBe("DELETE FROM app_tools WHERE app_id = ? AND source = 'code'");
    const one = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }), mockStmt());
    await app.request('/v1/apps/test-app/tools/api_my_tasks', { method: 'DELETE', headers: { Authorization: `Bearer ${TOK}` } }, makeEnv({}, one));
    // #348: the reference lookups run first; the delete itself still touches code rows only.
    expect(one.prepare.mock.calls.map((c) => String(c[0])).find((sql) => sql.startsWith('DELETE'))).toContain("AND source = 'code'");
  });
});

describe('DELETE /v1/apps/:appId/tools', () => {
  it('deletes all tools for an app', async () => {
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const deleteStmt = mockStmt();
    const db = mockD1(ownerStmt, deleteStmt);
    const res = await app.request(
      '/v1/apps/test-app/tools',
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${TOK}` },
      },
      makeEnv({}, db),
    );
    expect(res.status).toBe(200);
  });
});

describe('POST /v1/apps/:appId/tools/internal — service-to-service (Agent Teams deploy)', () => {
  const internalPost = (body: unknown, headers: Record<string, string> = {}, db = mockD1()) =>
    app.request(
      '/v1/apps/test-app/tools/internal',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) },
      makeEnv({ INTERNAL_TOKEN: 'secret' }, db),
    ).then((res) => ({ res, db }));

  it('403s without the internal token (no owner session needed either)', async () => {
    const { res } = await internalPost({ tools: [validTool] });
    expect(res.status).toBe(403);
  });

  it('403s with the wrong internal token', async () => {
    const { res } = await internalPost({ tools: [validTool] }, { 'X-Internal-Token': 'nope' });
    expect(res.status).toBe(403);
  });

  it('registers valid tools with just the internal token', async () => {
    const { res, db } = await internalPost({ tools: [validTool] }, { 'X-Internal-Token': 'secret' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, registered: 1 });
    expect(db.batch).toHaveBeenCalledTimes(1);
  });

  it('treats empty/missing tools as a clear (200, DELETE + scheduled-state reset + page meta/sitemap/operator gate/operator view/visibility/worker/hooks/connectors/room rules / embed / isolation / billing reset)', async () => {
    const { res, db } = await internalPost({ tools: [] }, { 'X-Internal-Token': 'secret' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, registered: 0, page_meta: 0, sitemap: false, operator: null, operator_view: null, visibility: { mode: 'public', roles: [] }, worker: null, rooms: [], permissions: [], roles: null, storage: null });
    // #437: the declared permissions, and #453: the embed list, and #452: the isolation mode, are replaced with the rest (here: cleared).
    // Two more than before (#507): the products deactivate and the authorize action clears, even when the app never sold anything.
    // One more (#587): the declared user-secret names clear. And one more (#695): the declared roles clear.
    // And one more (#696): the review roles are handed back to PUT storage-config.
    // And one more (#720): the assistant guide (instructions + prompts) clears.
    expect(db.batch.mock.calls[0]![0]).toHaveLength(21);
    expect(db.batch.mock.calls[0]![0][1]!.bind).toHaveBeenCalledWith('test-app');

    const missing = await internalPost({}, { 'X-Internal-Token': 'secret' });
    expect(missing.res.status).toBe(200);
  });

  it('applies the same manifest validation as the owner PUT', async () => {
    const { res } = await internalPost(
      { tools: [{ ...validTool, sql: 'SELECT 1; DROP TABLE items' }] },
      { 'X-Internal-Token': 'secret' },
    );
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain('semicolon');
  });

  it('rejects an invalid app id', async () => {
    const res = await app.request(
      '/v1/apps/Bad_Id/tools/internal',
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Internal-Token': 'secret' }, body: JSON.stringify({ tools: [] }) },
      makeEnv({ INTERNAL_TOKEN: 'secret' }),
    );
    expect(res.status).toBe(400);
  });
});

// #120: a leading WITH / WITH RECURSIVE clause is a prefix, not a verb. The
// registrar must validate the statement the CTE prefixes.
describe('PUT /v1/apps/:appId/tools — CTE-prefixed statements (#120)', () => {
  const put = (tool: Record<string, unknown>) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    return app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [tool] }) },
      makeEnv({}, db),
    );
  };
  const cteInsert =
    'WITH RECURSIVE tok(i, head, rest) AS (SELECT 0, NULL, :line UNION ALL SELECT i+1, substr(rest,1,4), substr(rest,6) FROM tok WHERE rest <> \'\') '
    + 'INSERT INTO puzzle_attempt_moves (attempt_id, user_id, ply, san) SELECT :attempt_id, :__user_id, i, head FROM tok WHERE i = :ply';
  const params = { line: { type: 'string' }, attempt_id: { type: 'string' }, ply: { type: 'integer' } };

  it('accepts an execute tool whose INSERT is prefixed by WITH RECURSIVE (the chess-academy case)', async () => {
    const res = await put({ ...validTool, name: 'submit_puzzle_move', operation: 'execute', sql: cteInsert, params });
    expect(res.status).toBe(200);
  });

  it('accepts a CTE-prefixed UPDATE with a WHERE clause', async () => {
    const res = await put({
      ...validTool, name: 'bump', operation: 'execute', params: { id: { type: 'string' } },
      sql: 'WITH n AS (SELECT count(*) AS c FROM moves WHERE user_id = :__user_id) UPDATE attempts SET moves = (SELECT c FROM n) WHERE id = :id AND user_id = :__user_id',
    });
    expect(res.status).toBe(200);
  });

  it('still requires WHERE on a CTE-prefixed UPDATE', async () => {
    const res = await put({
      ...validTool, name: 'bump_all', operation: 'execute', params: {},
      sql: 'WITH n AS (SELECT 1 AS c) UPDATE attempts SET moves = (SELECT c FROM n)',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('WHERE');
  });

  it('still rejects a CTE-prefixed SELECT registered as execute', async () => {
    const res = await put({
      ...validTool, name: 'peek', operation: 'execute', params: {},
      sql: 'WITH a AS (SELECT 1) SELECT * FROM a WHERE user_id = :__user_id',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('must not use SELECT');
  });

  it('rejects a CTE that prefixes DDL or an unknown verb', async () => {
    const ddl = await put({ ...validTool, name: 'x', operation: 'execute', params: {}, sql: 'WITH a AS (SELECT 1) DROP TABLE items' });
    expect(ddl.status).toBe(400);
    const values = await put({ ...validTool, name: 'y', operation: 'execute', params: {}, sql: 'WITH a AS (SELECT 1) VALUES (1)' });
    expect(values.status).toBe(400);
    expect(((await values.json()) as { error: string }).error).toContain('SQL must start with');
  });

  it('rejects an unterminated CTE instead of guessing', async () => {
    const res = await put({ ...validTool, name: 'z', operation: 'execute', params: {}, sql: 'WITH a AS (SELECT 1 INSERT INTO t SELECT * FROM a' });
    expect(res.status).toBe(400);
  });
});

// #153: registration-time schema validation is an internal call too.
describe('PUT /v1/apps/:appId/tools — schema validation reaches the data worker directly (#153)', () => {
  it('POSTs /validate to pas-data-<app>.<DATA_WORKER_HOST>, not the public data-* proxy', async () => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const res = await app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [validTool] }) },
      makeEnv({ DATA_WORKER_HOST: 'acct.workers.dev' }, db),
    );
    expect(res.status).toBe(200);
    const urls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.map(([u]) => String(u instanceof Request ? u.url : u));
    const validate = urls.find((u) => u.includes('/validate'));
    expect(validate).toBe('https://pas-data-test-app.acct.workers.dev/validate');
    expect(urls.some((u) => /data-[a-z0-9-]+\.proappstore\.online/.test(u))).toBe(false);
  });
});

// #117: the cap counts tools; the cost is bytes. Registration now reports the
// model-facing payload — name + description + params, never SQL — and warns
// softly above the threshold so an author sees the number in the deploy log.
describe('PUT /v1/apps/:appId/tools — manifest byte cost (#117)', () => {
  const put = (tools: unknown[]) => {
    const db = liveAppDb();
    return app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools }) },
      makeEnv({}, db),
    );
  };
  type CostBody = { ok: boolean; registered: number; bytes: number; bytesPerTool: number; estimatedTokens: number; warnings: string[] };

  it('reports bytes, bytesPerTool and estimatedTokens beside the count', async () => {
    const res = await put([validTool]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CostBody;
    const expected = measureManifestCost([validTool as never]);
    expect(body).toMatchObject({ ok: true, registered: 1, ...expected, warnings: [] });
    expect(body.bytes).toBeGreaterThan(0);
    expect(body.bytesPerTool).toBe(body.bytes);
    expect(body.estimatedTokens).toBe(Math.round(body.bytes / 4));
  });

  it('counts only the model-facing view: SQL, operation, requires_auth and auth do not move the number', async () => {
    const lean = { ...validTool, sql: 'SELECT id FROM items WHERE user_id = :__user_id LIMIT :limit' };
    const heavy = {
      ...validTool,
      sql: `SELECT id FROM items WHERE user_id = :__user_id AND (:status IS NULL OR status = :status) ${'/* padding */ '.repeat(500)} LIMIT :limit`,
      auth: { platform_roles: ['creator'], app_roles: ['manager'] },
    };
    expect(measureManifestCost([heavy as never]).bytes).toBe(measureManifestCost([lean as never]).bytes);
    // …while what the model actually sees does.
    const longer = { ...validTool, description: "List the signed-in user's items, newest first, with an optional status filter" };
    expect(measureManifestCost([longer as never]).bytes).toBeGreaterThan(measureManifestCost([validTool as never]).bytes);
    const res = await put([heavy]);
    expect(((await res.json()) as CostBody).bytes).toBe(measureManifestCost([lean as never]).bytes);
  });

  it('warns softly — still 200, still registered — above the byte threshold', async () => {
    // 60 tools with ~1 kB descriptions: well over the 50 kB soft limit, under the 500-tool cap.
    const tools = Array.from({ length: 60 }, (_, i) => ({
      ...validTool,
      name: `list_items_${i}`,
      description: `Tool ${i}: ${'x'.repeat(1_000)}`,
    }));
    const res = await put(tools);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CostBody;
    expect(body.registered).toBe(60);
    expect(body.bytes).toBeGreaterThan(MANIFEST_BYTES_SOFT_LIMIT);
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain(`${body.bytes} bytes`);
    expect(body.warnings[0]).toContain(`~${body.estimatedTokens} tokens`);
    expect(body.warnings[0]).toMatch(/slimming descriptions|progressive disclosure/);
  });

  // #116: 120 rejected real CRM/ERP-shaped manifests. The cap is an abuse bound
  // above any legitimate surface, and the rejection names both numbers so the
  // deploy log says what was sent and what fits.
  it('accepts a manifest above the old 120 cap', async () => {
    const tools = Array.from({ length: 137 }, (_, i) => ({ ...validTool, name: `list_items_${i}` }));
    const res = await put(tools);
    expect(res.status).toBe(200);
    expect(((await res.json()) as CostBody).registered).toBe(137);
  });

  it(`accepts exactly ${MAX_TOOLS_PER_APP} tools and rejects one more, naming both counts`, async () => {
    const at = Array.from({ length: MAX_TOOLS_PER_APP }, (_, i) => ({ ...validTool, name: `list_items_${i}` }));
    expect((await put(at)).status).toBe(200);
    const over = [...at, { ...validTool, name: 'list_items_overflow' }];
    const res = await put(over);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain(`received ${MAX_TOOLS_PER_APP + 1}, max ${MAX_TOOLS_PER_APP}`);
    expect(MAX_TOOLS_PER_APP).toBe(500);
  });

  it('answers warnings: [] for a small manifest', async () => {
    const res = await put([validTool, { ...validTool, name: 'list_items_b' }]);
    const body = (await res.json()) as CostBody;
    expect(body.warnings).toEqual([]);
    expect(body.bytes).toBeLessThan(MANIFEST_BYTES_SOFT_LIMIT);
    expect(body.registered).toBe(2);
  });

  it('measureManifestCost: an empty manifest is 0 bytes and 0 per tool, never NaN', () => {
    expect(measureManifestCost([])).toEqual({ bytes: 0, bytesPerTool: 0, estimatedTokens: 0 });
  });
});

// #117: `core: true` marks a tool as resident on a large app's MCP session. It is
// validated at registration and published in the public view (it is not sensitive).
describe('PUT /v1/apps/:appId/tools — the core flag (#117)', () => {
  const put = (tools: unknown[]) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    return app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools }) },
      makeEnv({}, db),
    );
  };

  it('accepts core: true / false', async () => {
    expect((await put([{ ...validTool, core: true }])).status).toBe(200);
    expect((await put([{ ...validTool, core: false }])).status).toBe(200);
  });

  it('rejects a non-boolean core', async () => {
    const res = await put([{ ...validTool, core: 'yes' }]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('core must be a boolean');
  });
});

describe('verify tools (#148)', () => {
  const put = (tool: Record<string, unknown>) => app.request(
    '/v1/apps/test-app/tools',
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tools: [tool] }),
    },
    makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
  );
  const error = async (res: Response) => ((await res.json()) as { error: string }).error;
  const claim = {
    name: 'claim_game_over',
    description: 'Verify a claimed result by replaying the stored moves',
    operation: 'verify',
    verifier: 'chess.replay',
    sql: 'SELECT moves FROM games WHERE id = :game_id AND (white_id = :__user_id OR black_id = :__user_id)',
    statements: [
      "UPDATE games SET status = 'finished', result = :__verify_result, end_reason = :__verify_reason WHERE id = :game_id AND (white_id = :__user_id OR black_id = :__user_id) AND :__verify_over = 1",
    ],
    params: { game_id: { type: 'string' } },
    requires_auth: true,
  };

  it('registers a verify tool: the input SELECT, the writes and the verifier id are all persisted; the verifier id is public', async () => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const res = await app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [claim] }) },
      makeEnv({}, db),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, registered: 1 });
    // The INSERT's bind carries the manifest JSON as its third argument.
    const binds = db.prepare.mock.results.flatMap((r) => (r.value as ReturnType<typeof mockStmt>).bind.mock.calls as unknown[][]);
    const inserted = JSON.parse(binds.find((c) => typeof c[2] === 'string' && (c[2] as string).startsWith('{'))![2] as string) as Record<string, unknown>;
    expect(inserted).toMatchObject({ operation: 'verify', verifier: 'chess.replay', statements: claim.statements });

    // The public listing exposes which platform verifier runs — but never the SQL.
    const list = await app.request(
      '/v1/apps/test-app/tools',
      {},
      makeEnv({}, mockD1(mockStmt({ all: { results: [{ name: 'claim_game_over', manifest: JSON.stringify(claim), updated_at: 1, source: 'code' }] } }))),
    );
    const { tools } = (await list.json()) as { tools: Record<string, unknown>[] };
    expect(tools[0]).toMatchObject({ operation: 'verify', verifier: 'chess.replay' });
    expect(tools[0]).not.toHaveProperty('sql');
    expect(tools[0]).not.toHaveProperty('statements');
  });

  it('a read-only verify tool (no statements) registers too', async () => {
    const { statements: _s, ...readOnly } = claim;
    expect((await put(readOnly)).status).toBe(200);
  });

  it('the schema-coherence check compiles the input SELECT and every write, with :__verify_* counted as binds', async () => {
    const seen: ValStmt[] = [];
    validateResults = (stmts) => { seen.push(...stmts); return stmts.map((s) => ({ id: s.id, ok: true })); };
    expect((await put(claim)).status).toBe(200);
    expect(seen.map((s) => [s.id, s.paramCount])).toEqual([['claim_game_over#0', 2], ['claim_game_over#1', 5]]); // one per distinct name (#575)
    validateResults = (stmts) => stmts.map((s) => ({ id: s.id, ok: s.id.endsWith('#0'), error: 'no such column: end_reason' }));
    const drift = await put(claim);
    expect(drift.status).toBe(422);
    expect(((await drift.json()) as { details: string[] }).details).toEqual(['tool "claim_game_over": no such column: end_reason']);
  });

  it('rejects an unknown verifier, a missing or non-SELECT input, and a verifier on a non-verify tool', async () => {
    expect(await error(await put({ ...claim, verifier: 'app.code' }))).toBe('tool "claim_game_over": verifier must be one of: chess.replay');
    expect(await error(await put({ ...claim, verifier: undefined }))).toBe('tool "claim_game_over": verifier must be one of: chess.replay');
    expect(await error(await put({ ...claim, sql: undefined }))).toBe('tool "claim_game_over": verify tools require sql (the SELECT that feeds the verifier)');
    expect(await error(await put({ ...claim, sql: 'DELETE FROM games WHERE id = :game_id AND white_id = :__user_id' }))).toBe('tool "claim_game_over": operation "query" must use SELECT');
    expect(await error(await put({ ...claim, statements: ['SELECT 1 FROM games WHERE id = :game_id AND white_id = :__user_id'] }))).toBe('tool "claim_game_over": operation "execute" must not use SELECT (use "query" instead)');
    expect(await error(await put({ ...claim, operation: 'query', statements: undefined }))).toBe('tool "claim_game_over": only verify tools may declare a verifier');
    // Outside a verify tool the verdict placeholders are just undeclared params.
    expect(await error(await put({ ...claim, operation: 'execute', verifier: undefined, statements: undefined, sql: "UPDATE games SET result = :__verify_result WHERE id = :game_id AND white_id = :__user_id" })))
      .toBe('tool "claim_game_over": SQL references :__verify_result but it is not declared in params');
  });

  it('rejects a verdict placeholder the verifier does not produce, or one in the input SELECT, and a public verify tool', async () => {
    expect(await error(await put({ ...claim, statements: ['UPDATE games SET winner = :__verify_winner WHERE id = :game_id AND white_id = :__user_id'] })))
      .toBe('tool "claim_game_over": SQL references :__verify_winner but verifier "chess.replay" has no output "winner"');
    expect(await error(await put({ ...claim, sql: 'SELECT moves FROM games WHERE id = :game_id AND white_id = :__user_id AND :__verify_over = 1' })))
      .toBe('tool "claim_game_over": the verify input sql cannot reference :__verify_* (the verifier has not run yet)');
    expect(await error(await put({ ...claim, requires_auth: false }))).toBe('tool "claim_game_over": verify tools must require auth');
    expect(await error(await put({ ...claim, statements: Array(26).fill(claim.statements[0]) }))).toBe('tool "claim_game_over": max 25 statements per verify tool');
    expect(await error(await put({ ...claim, statements: [''] }))).toBe('tool "claim_game_over": every statement must be a non-empty string');
    expect(await error(await put({ ...claim, statements: 'nope' }))).toBe('tool "claim_game_over": statements must be an array');
  });

  it('the :__user_id scoping lint covers the input SELECT and every write, naming the index', async () => {
    const res = await put({ ...claim, statements: ["UPDATE games SET status = 'finished' WHERE id = :game_id AND :__verify_over = 1"] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { details: string[] }).details).toEqual([
      '"claim_game_over" statement[1]: statement has no :__user_id and no auth.caller_unscoped exemption',
    ]);
  });
});

// #109: the pressure valve for mature apps — warn before the cap, keep every
// guard at scale, and pin what a full-size registration costs.
describe('large manifests (#109)', () => {
  type Body = { registered?: number; warnings?: string[]; error?: string; details?: string[]; bytes?: number };
  const put = (tools: unknown[]) => app.request(
    '/v1/apps/test-app/tools',
    { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools }) },
    makeEnv({}, mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))),
  );
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...validTool, name: `list_items_${i}` }));
  const countWarning = (w: string[] | undefined) => (w ?? []).find((x) => /of 500 tools/.test(x));

  it(`warns from ${TOOLS_WARN_THRESHOLD} tools — naming count, cap and headroom — while registration succeeds; not one below`, async () => {
    const at = await put(many(TOOLS_WARN_THRESHOLD));
    expect(at.status).toBe(200);
    const body = (await at.json()) as Body;
    expect(body.registered).toBe(TOOLS_WARN_THRESHOLD);
    const w = countWarning(body.warnings)!;
    expect(w).toContain(`${TOOLS_WARN_THRESHOLD} of ${MAX_TOOLS_PER_APP} tools`);
    expect(w).toContain('80% of the per-app cap');
    expect(w).toContain(`${MAX_TOOLS_PER_APP - TOOLS_WARN_THRESHOLD} left`);
    expect(w).toMatch(/consolidate|raise the cap/);

    const below = (await (await put(many(TOOLS_WARN_THRESHOLD - 1))).json()) as Body;
    expect(below.registered).toBe(TOOLS_WARN_THRESHOLD - 1);
    expect(countWarning(below.warnings)).toBeUndefined();
    expect(TOOLS_WARN_THRESHOLD).toBe(400);
  });

  it(`registers exactly ${MAX_TOOLS_PER_APP} (with the warning) and refuses ${MAX_TOOLS_PER_APP + 1} before validating anything`, async () => {
    const full = (await (await put(many(MAX_TOOLS_PER_APP))).json()) as Body;
    expect(full.registered).toBe(MAX_TOOLS_PER_APP);
    expect(countWarning(full.warnings)).toContain('100% of the per-app cap, 0 left');
    const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchSpy.mockClear();
    const over = await put(many(MAX_TOOLS_PER_APP + 1));
    expect(over.status).toBe(400);
    expect(((await over.json()) as Body).error).toBe(`too many tools: received ${MAX_TOOLS_PER_APP + 1}, max ${MAX_TOOLS_PER_APP} per app`);
    expect(fetchSpy).not.toHaveBeenCalled(); // no schema-coherence round trip for a refused manifest
  });

  it('every security guarantee holds at 450 tools: one bad tool anywhere refuses the whole manifest, by name', async () => {
    const base = many(450);
    const cases: { tool: Record<string, unknown>; error: string | RegExp; details?: string }[] = [
      { tool: { ...validTool, name: 'bad_param', sql: 'SELECT * FROM items WHERE user_id = :__user_id AND x = :undeclared LIMIT 5' }, error: 'tool "bad_param": SQL references :undeclared but it is not declared in params' },
      { tool: { ...validTool, name: 'bad_semicolon', sql: 'SELECT * FROM items WHERE user_id = :__user_id LIMIT 5; DROP TABLE items' }, error: /semicolons|DROP/ },
      { tool: { ...validTool, name: 'bad_ddl', sql: 'SELECT * FROM items WHERE user_id = :__user_id AND ALTER = 1 LIMIT 5' }, error: 'tool "bad_ddl": SQL must not contain ALTER' },
      { tool: { ...validTool, name: 'bad_public', requires_auth: false, sql: 'SELECT id FROM items' }, error: 'tool "bad_public": public query tools must include a literal LIMIT of 500 or less' },
      { tool: { ...validTool, name: 'bad_roles', requires_auth: false, sql: 'SELECT id FROM items LIMIT 10', auth: { app_roles: ['admin'] } }, error: 'tool "bad_roles": public query tools cannot declare auth roles' },
      { tool: { ...validTool, name: 'bad_auth_flag', requires_auth: 'yes' }, error: 'tool "bad_auth_flag": requires_auth must be explicitly true or false' },
      { tool: { ...validTool, name: 'unscoped_read', sql: 'SELECT * FROM items LIMIT 5' }, error: 'statements must include :__user_id or declare auth.caller_unscoped', details: '"unscoped_read": statement has no :__user_id and no auth.caller_unscoped exemption' },
    ];
    for (const c of cases) {
      const at = 200 + cases.indexOf(c) * 30; // somewhere in the middle, not at either end
      const tools = [...base.slice(0, at), c.tool, ...base.slice(at)];
      const res = await put(tools);
      expect(res.status, c.tool.name as string).toBe(400);
      const body = (await res.json()) as Body;
      if (typeof c.error === 'string') expect(body.error, c.tool.name as string).toBe(c.error); else expect(body.error).toMatch(c.error);
      if (c.details) expect(body.details).toEqual([c.details]);
    }
    // Schema coherence still compiles EVERY statement, and a drift anywhere blocks the set by tool name.
    validateResults = (stmts) => stmts.map((s) => ({ id: s.id, ok: s.id !== 'list_items_333#0', error: s.id === 'list_items_333#0' ? 'no such column: status' : undefined }));
    const drift = await put(base);
    expect(drift.status).toBe(422);
    expect(((await drift.json()) as Body).details).toEqual(['tool "list_items_333": no such column: status']);
  });

  it('registration cost stays bounded across manifest sizes (50 / 100 / 250 / 500), one coherence round trip each', async () => {
    const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const timings: Record<number, number> = {};
    for (const n of [50, 100, 250, 500]) {
      fetchSpy.mockClear();
      const t0 = performance.now();
      const res = await put(many(n));
      timings[n] = performance.now() - t0;
      expect(res.status, `size ${n}`).toBe(200);
      expect(((await res.json()) as Body).registered).toBe(n);
      // The live-schema check is ONE batched /validate call carrying every statement — not one per tool.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const sent = JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body)) as { statements: unknown[] };
      expect(sent.statements).toHaveLength(n);
    }
    // Generous absolute bound (CI runners vary); the point is a regression that
    // makes registration quadratic or per-tool-networked shows up here, loudly.
    for (const [n, ms] of Object.entries(timings)) expect(ms, `registering ${n} tools took ${ms.toFixed(0)} ms`).toBeLessThan(4_000);
    // eslint-disable-next-line no-console
    console.info(`[#109] registration timings ms: ${Object.entries(timings).map(([n, ms]) => `${n}=${ms.toFixed(0)}`).join(' ')}`);
  });
});

describe('callers and the worker section (#254)', () => {
  const put = async (body: Record<string, unknown>) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const res = await app.request('/v1/apps/test-app/tools', {
      method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, makeEnv({}, db));
    return { res, db, body: await res.json() as { error?: string; warnings?: string[]; worker?: unknown } };
  };
  const write = (extra: Record<string, unknown> = {}) => ({
    name: 'upsert_repo', description: 'Upsert a repo', operation: 'execute', requires_auth: true,
    sql: 'INSERT INTO repos (id) VALUES (:id)', params: { id: { type: 'string' } },
    auth: { caller_unscoped: { reason: 'the reconcile writes every repo' } }, ...extra,
  });

  // #426: a user-callable unscoped action needs a reviewed approval to register.
  const approved = [{ action: 'upsert_repo', reviewer: 'serge-ivo', date: '2026-10-20', reason: 'repo rows are shared' }];

  it('accepts worker-only and mixed callers; refuses malformed ones', async () => {
    expect((await put({ tools: [write({ callers: ['worker'] })] })).res.status).toBe(200);
    expect((await put({ tools: [write({ callers: ['user', 'worker', 'hook'] })], approved_unscoped: approved })).res.status).toBe(200);
    for (const callers of [[], ['admin'], 'worker', ['worker', 'worker']]) {
      const { res, body } = await put({ tools: [write({ callers })] });
      expect(res.status, JSON.stringify(callers)).toBe(400);
      expect(body.error).toMatch(/callers/);
    }
  });

  it('a public action must include user; a scheduled one cannot declare callers', async () => {
    const pub = { ...validTool, requires_auth: false, sql: 'SELECT id FROM items LIMIT 5', params: {}, callers: ['worker'] };
    expect((await put({ tools: [pub] })).body.error).toMatch(/public action/);
    const sched = write({ callers: ['worker'], schedule: { cron: '*/5 * * * *', params: { id: 'x' } } });
    expect((await put({ tools: [sched] })).body.error).toMatch(/scheduled tools cannot declare callers/);
  });

  it('warns about an unscoped write any signed-in user can run, not about a worker-only one', async () => {
    expect((await put({ tools: [write()], approved_unscoped: approved })).body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/"upsert_repo" is an unscoped write/)]));
    expect((await put({ tools: [write({ callers: ['worker'] })] })).body.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/unscoped write/)]));
  });

  it('registers worker.secrets with the tools; refuses unknown fields and bad names', async () => {
    const ok = await put({ tools: [write({ callers: ['worker'] })], worker: { secrets: ['GITHUB_TOKEN'] } });
    expect(ok.res.status).toBe(200);
    expect(ok.body.worker).toEqual({ secrets: ['GITHUB_TOKEN'], schedules: [] });
    const sqls = ok.db.prepare.mock.calls.map((c) => String(c[0]));
    expect(sqls).toEqual(expect.arrayContaining(['DELETE FROM app_worker_manifest WHERE app_id = ?', 'INSERT INTO app_worker_manifest (app_id, secrets, created_at) VALUES (?, ?, ?)']));
    for (const worker of [{ secrets: ['lower'] }, { secrets: 'X' }, { secrets: ['A', 'A'] }, { crons: [] }, ['X']]) {
      expect((await put({ tools: [write()], worker })).res.status, JSON.stringify(worker)).toBe(400);
    }
    // No worker section: the stored one is cleared and nothing is inserted.
    const none = await put({ tools: [write()], approved_unscoped: approved });
    const noneSqls = none.db.prepare.mock.calls.map((c) => String(c[0]));
    expect(noneSqls).toContain('DELETE FROM app_worker_manifest WHERE app_id = ?');
    expect(noneSqls.some((q) => q.startsWith('INSERT INTO app_worker_manifest'))).toBe(false);
  });
});

describe('worker.schedules (#255)', () => {
  const put = async (worker: unknown) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const res = await app.request('/v1/apps/test-app/tools', {
      method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [validTool], worker }),
    }, makeEnv({}, db));
    return { res, db, body: await res.json() as { error?: string; worker?: unknown } };
  };
  const sched = (over: Record<string, unknown> = {}) => ({ name: 'reconcile', cron: '10 * * * *', params: { full: true }, ...over });

  it('accepts on-tick crons and registers each schedule with the manifest', async () => {
    const ok = await put({ schedules: [sched(), sched({ name: 'tick', cron: '*/5 * * * *', params: undefined })] });
    expect(ok.res.status).toBe(200);
    expect(ok.body.worker).toEqual({ secrets: [], schedules: [{ name: 'reconcile', cron: '10 * * * *', params: { full: true } }, { name: 'tick', cron: '*/5 * * * *', params: {} }] });
    const sqls = ok.db.prepare.mock.calls.map((c) => String(c[0]));
    expect(sqls).toContain('DELETE FROM app_worker_schedules WHERE app_id = ?');
    expect(sqls.filter((q) => q.startsWith('INSERT INTO app_worker_schedules'))).toHaveLength(2);
  });

  it('refuses a fourth schedule, sub-tick and off-tick crons (#281), bad names, duplicates and oversized params', async () => {
    const cases: [unknown, RegExp][] = [
      [{ schedules: [sched({ name: 'a' }), sched({ name: 'b' }), sched({ name: 'c' }), sched({ name: 'd' })] }, /at most 3/],
      [{ schedules: [sched({ cron: '* * * * *' })] }, /cron/],
      [{ schedules: [sched({ cron: '7 * * * *' })] }, /cron/],
      [{ schedules: [sched({ cron: 'every hour' })] }, /cron/],
      [{ schedules: [sched({ name: 'Bad-Name' })] }, /name must match/],
      [{ schedules: [sched(), sched()] }, /duplicate name/],
      [{ schedules: [sched({ params: [] })] }, /params must be an object/],
      [{ schedules: [sched({ params: { blob: 'x'.repeat(5000) } })] }, /at most 4096 bytes/],
      [{ schedules: [sched({ when: 'now' })] }, /unknown field "when"/],
      [{ schedules: 'daily' }, /at most 3/],
      [{ schedules: [null] }, /must be an object/],
      [{ schedules: [sched({ cron: 5 })] }, /cron must be/],
    ];
    for (const [worker, error] of cases) {
      const { res, body } = await put(worker);
      expect(res.status, JSON.stringify(worker)).toBe(400);
      expect(body.error, JSON.stringify(worker)).toMatch(error);
    }
  });
});

describe('hooks (#256)', () => {
  const hookWrite = (extra: Record<string, unknown> = {}) => ({
    name: 'record_ping', description: 'Record a ping', operation: 'execute', requires_auth: true,
    sql: 'INSERT INTO pings (source) VALUES (:source)', params: { source: { type: 'string' } },
    auth: { caller_unscoped: { reason: 'any sender' } }, callers: ['hook'], ...extra,
  });
  const put = async (hooks: unknown, tools: unknown[] = [hookWrite()], workerFlag: unknown = null) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }), ...(workerFlag !== undefined ? [mockStmt({ first: workerFlag })] : []));
    const res = await app.request('/v1/apps/test-app/tools', {
      method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools, hooks }),
    }, makeEnv({}, db));
    return { res, db, body: await res.json() as { error?: string; hooks?: unknown; warnings?: string[] } };
  };
  const ping = { name: 'ping', verify: { kind: 'secret-token', secret: 'PING_TOKEN' }, to: { action: 'record_ping', params: { source: '$.source' } } };

  it('registers an action hook and a worker hook (with app workers enabled)', async () => {
    const ok = await put([ping, { name: 'github', verify: { kind: 'github-hmac-sha256', secret: 'GITHUB_WEBHOOK_SECRET' }, to: 'worker' }], [hookWrite()], { enabled: 1 });
    expect(ok.res.status, ok.body.error).toBe(200);
    expect(ok.body.hooks).toEqual([{ name: 'ping', kind: 'secret-token', to: { action: 'record_ping' } }, { name: 'github', kind: 'github-hmac-sha256', to: 'worker' }]);
    const sqls = ok.db.prepare.mock.calls.map((c) => String(c[0]));
    expect(sqls).toContain('DELETE FROM app_hooks WHERE app_id = ?');
    expect(sqls.filter((q) => q.startsWith('INSERT INTO app_hooks'))).toHaveLength(2);
  });

  it('to "worker" without app workers enabled → 400', async () => {
    const { res, body } = await put([{ name: 'gh', verify: { kind: 'github-hmac-sha256', secret: 'S' }, to: 'worker' }], [hookWrite()], null);
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/needs app workers enabled/);
  });

  it('refuses an action without "hook" in callers, a role-gated or scheduled one, unknown params and bad paths', async () => {
    const cases: [unknown[], unknown, RegExp][] = [
      [[hookWrite({ callers: ['worker'] })], ping, /must list "hook" in its callers/],
      [[hookWrite({ auth: { caller_unscoped: { reason: 'x' }, app_roles: ['admin'] } })], ping, /role-gated/],
      [[hookWrite({ operation: 'query', sql: 'SELECT 1 FROM pings WHERE source = :source LIMIT 1' })], ping, /execute or batch/],
      [[hookWrite()], { ...ping, to: { action: 'record_ping', params: { nope: 1 } } }, /not a param/],
      [[hookWrite()], { ...ping, to: { action: 'record_ping', params: { source: '$..x' } } }, /not a path/],
      [[hookWrite()], { ...ping, to: { action: 'record_ping', params: { source: { a: 1 } } } }, /path or a literal/],
      [[hookWrite()], { ...ping, to: { action: 'missing' } }, /must name an action/],
      [[hookWrite()], { ...ping, to: 'elsewhere' }, /to must be/],
      [[hookWrite()], { ...ping, name: 'Bad Name' }, /name must match/],
      [[hookWrite()], { ...ping, verify: { kind: 'basic' } }, /kind must be one of/],
    ];
    for (const [tools, hook, error] of cases) {
      const { res, body } = await put([hook], tools);
      expect(res.status, JSON.stringify(hook)).toBe(400);
      expect(body.error, JSON.stringify(hook)).toMatch(error);
    }
    expect((await put(Array.from({ length: 11 }, (_, i) => ({ ...ping, name: `h${i}` })))).body.error).toMatch(/at most 10/);
    expect((await put([ping, ping])).body.error).toMatch(/duplicate name/);
  });

  it('warns, but registers, when a hook secret is not set yet', async () => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }), mockStmt({ all: { results: [] } }));
    db.prepare.mockImplementation((sql: string) => (sql.startsWith('SELECT name FROM app_secrets') ? mockStmt({ all: { results: [] } }) : mockStmt({ first: { creator_id: 'gh:1' } })));
    const res = await app.request('/v1/apps/test-app/tools', {
      method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [hookWrite()], hooks: [ping] }),
    }, makeEnv({}, db));
    expect(res.status).toBe(200);
    expect((await res.json() as { warnings: string[] }).warnings).toEqual(expect.arrayContaining([expect.stringMatching(/secret PING_TOKEN is not set yet/)]));
  });
});

describe('connectors (#258)', () => {
  const hookWrite = {
    name: 'record_ping', description: 'Record a ping', operation: 'execute', requires_auth: true,
    sql: 'INSERT INTO pings (source) VALUES (:source)', params: { source: { type: 'string' } },
    auth: { caller_unscoped: { reason: 'any sender' } }, callers: ['hook'],
  };
  const ghHook = { name: 'github', verify: { kind: 'github-app' }, to: 'worker' };
  const github = { name: 'github', kind: 'github', modes: ['app', 'pat'], pat_secret: 'GITHUB_TOKEN', events: ['issues', 'workflow_run'], hook: 'github' };
  const put = async (connectors: unknown, hooks: unknown = [ghHook]) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }), mockStmt({ first: { enabled: 1 } }));
    const res = await app.request('/v1/apps/test-app/tools', {
      method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [hookWrite], hooks, connectors }),
    }, makeEnv({}, db));
    return { res, db, body: await res.json() as { error?: string; connectors?: unknown } };
  };

  it('survives the publish round trip: siteManifestFrom keeps the section', () => {
    expect(siteManifestFrom({ connectors: [github] }).connectors).toEqual([github]);
  });

  it('registers a github connector bound to a github-app hook', async () => {
    const { res, body, db } = await put([github]);
    expect(res.status, body.error).toBe(200);
    expect(body.connectors).toEqual([{ name: 'github', kind: 'github', modes: ['app', 'pat'] }]);
    const sqls = db.prepare.mock.calls.map((c) => String(c[0]));
    expect(sqls.some(q => q.startsWith('DELETE FROM app_connectors WHERE app_id = ? AND name NOT IN'))).toBe(true);
    expect(sqls.filter((q) => q.startsWith('INSERT INTO app_connectors'))).toHaveLength(1);
  });

  it('a manifest with no connectors section clears the declaration but never the installations', async () => {
    const { db } = await put(undefined);
    const sqls = db.prepare.mock.calls.map((c) => String(c[0]));
    expect(sqls.some(q => q.startsWith('DELETE FROM app_connectors WHERE app_id = ? AND name NOT IN'))).toBe(true);
    expect(sqls.some((q) => q.includes('app_connector_installations'))).toBe(false);
  });

  it('refuses malformed declarations', async () => {
    const cases: [unknown, RegExp][] = [
      [[{ ...github, kind: 'gitlab' }], /kind must be "github"/],
      [[{ ...github, modes: [] }], /modes must be a non-empty list/],
      [[{ ...github, modes: ['oauth'] }], /modes must be a non-empty list/],
      [[{ ...github, pat_secret: undefined }], /pat_secret must name an app secret/],
      [[{ ...github, modes: ['app'] }], /pat_secret applies only with mode "pat"/],
      [[{ ...github, modes: ['pat'] }], /events are delivered by the GitHub App/],
      [[{ ...github, hook: undefined }], /hook is required with events/],
      [[{ ...github, hook: 'nope' }], /verify.kind "github-app"/],
      [[{ ...github, extra: 1 }], /unknown field "extra"/],
      [[{ ...github, events: ['Issues'] }], /GitHub event names/],
      [[github, github], /duplicate name/],
      [[github, { ...github, name: 'gh' }], /at most one github connector/],
      ['github', /must be an array/],
    ];
    for (const [connectors, message] of cases) {
      const { res, body } = await put(connectors);
      expect(res.status, JSON.stringify(connectors)).toBe(400);
      expect(body.error).toMatch(message);
    }
  });

  it('refuses a hook that is not a github-app hook', async () => {
    const { res, body } = await put([github], [{ ...ghHook, verify: { kind: 'github-hmac-sha256', secret: 'S' } }]);
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/verify.kind "github-app"/);
  });
});

describe('caller_unscoped deny-by-default (#426)', () => {
  /** A D1 whose app_tools read returns `registered` as the app's current code tools. */
  const dbWith = (registered: Record<string, unknown>[] = []) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const fallback = db.prepare.getMockImplementation();
    db.prepare.mockImplementation((sql: string) => (String(sql).startsWith('SELECT name, manifest, state FROM app_tools')
      ? mockStmt({ all: { results: registered.map((t) => ({ name: t.name, manifest: JSON.stringify(t) })) } })
      : fallback ? fallback(sql) : mockStmt()));
    return db;
  };
  const put = async (body: Record<string, unknown>, registered: Record<string, unknown>[] = []) => {
    const db = dbWith(registered);
    const res = await app.request('/v1/apps/test-app/tools', {
      method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, makeEnv({}, db));
    return { res, db, body: await res.json() as { error?: string; warnings?: string[] } };
  };
  const listTags = (extra: Record<string, unknown> = {}) => ({
    name: 'list_tags', description: 'Every tag', operation: 'query', requires_auth: true,
    sql: 'SELECT id, label FROM tags ORDER BY label LIMIT 200', params: {},
    auth: { caller_unscoped: { reason: 'tags are shared by every user' } }, ...extra,
  });
  const approval = { action: 'list_tags', reviewer: 'serge-ivo', date: '2026-10-20', reason: 'shared tag list, no personal data' };
  const inserted = (db: ReturnType<typeof dbWith>) => db.prepare.mock.calls.some((c) => String(c[0]).startsWith('INSERT INTO app_tools'));

  it('refuses a new unapproved unscoped action, and writes nothing', async () => {
    const { res, body, db } = await put({ tools: [listTags()] });
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/"list_tags" is caller_unscoped .*no approved_unscoped entry/);
    expect(inserted(db)).toBe(false);
  });

  it('accepts it once approved', async () => {
    const { res, db } = await put({ tools: [listTags()], approved_unscoped: [approval] });
    expect(res.status).toBe(200);
    expect(inserted(db)).toBe(true);
  });

  it('refuses personal-data columns even when approved', async () => {
    const { res, body } = await put({
      tools: [listTags({ sql: 'SELECT u.id, u.email, u.phone FROM users u LIMIT 50' })], approved_unscoped: [approval],
    });
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/personal-data column\(s\) email, phone/);
  });

  it('refuses SELECT * and t.* even when approved', async () => {
    for (const sql of ['SELECT * FROM tags LIMIT 50', 'SELECT t.* FROM tags t LIMIT 50']) {
      const { res, body } = await put({ tools: [listTags({ sql })], approved_unscoped: [approval] });
      expect(res.status, sql).toBe(400);
      expect(body.error, sql).toMatch(/`\*`/);
    }
  });

  it('grandfathers an unchanged registered action with a warning; [SECURITY] when it returns personal data', async () => {
    const getUser = listTags({ name: 'get_user', sql: 'SELECT id, email, phone FROM users WHERE id = :id', params: { id: { type: 'string' } } });
    const { res, body } = await put({ tools: [listTags(), getUser] }, [listTags(), getUser]);
    expect(res.status).toBe(200);
    expect(body.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/^\[SECURITY\] tool "get_user" .*email, phone/),
      '2 action(s) are caller_unscoped and require approval before next registration change: list_tags, get_user',
    ]));
  });

  it('refuses a grandfathered action once its statements change', async () => {
    const { res } = await put({ tools: [listTags({ sql: 'SELECT id, label, colour FROM tags LIMIT 200' })] }, [listTags()]);
    expect(res.status).toBe(400);
  });

  it('still accepts scheduled, worker-only and public unscoped actions without approval', async () => {
    const sweep = { name: 'sweep', description: 'Expire', operation: 'execute', requires_auth: true, sql: 'DELETE FROM sessions WHERE expires_at < :__now', params: {},
      auth: { caller_unscoped: { reason: 'maintenance' } }, schedule: { cron: '*/15 * * * *', params: {} } };
    expect((await put({ tools: [sweep] })).res.status).toBe(200);
    expect((await put({ tools: [listTags({ callers: ['worker'] })] })).res.status).toBe(200);
    expect((await put({ tools: [listTags({ requires_auth: false, auth: undefined })] })).res.status).toBe(200);
  });

  it('refuses a malformed approval list; warns about a stale entry', async () => {
    const bad = await put({ tools: [listTags()], approved_unscoped: [{ ...approval, date: 'yesterday' }] });
    expect(bad.res.status).toBe(400);
    expect(bad.body.error).toMatch(/approved_unscoped\[0\]\.date must be an ISO date/);
    const stale = await put({ tools: [listTags({ callers: ['worker'] })], approved_unscoped: [approval] });
    expect(stale.res.status).toBe(200);
    expect(stale.body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/"list_tags" is not an open caller_unscoped action/)]));
  });

  it('siteManifestFrom carries approved_unscoped to every registration path', () => {
    expect(siteManifestFrom({ approved_unscoped: [approval] }).approved_unscoped).toEqual([approval]);
  });
});

describe('D1 per-statement limits (#571)', () => {
  /** A D1 whose app_tools read returns `registered` as the app's current code tools. */
  const dbWith = (registered: Record<string, unknown>[] = []) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const fallback = db.prepare.getMockImplementation();
    db.prepare.mockImplementation((sql: string) => (String(sql).startsWith('SELECT name, manifest, state FROM app_tools')
      ? mockStmt({ all: { results: registered.map((t) => ({ name: t.name, manifest: JSON.stringify(t) })) } })
      : fallback ? fallback(sql) : mockStmt()));
    return db;
  };
  const put = async (tools: Record<string, unknown>[], registered: Record<string, unknown>[] = []) => {
    const db = dbWith(registered);
    const res = await app.request('/v1/apps/test-app/tools', {
      method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools }),
    }, makeEnv({}, db));
    const inserted = db.prepare.mock.calls.some((c) => String(c[0]).startsWith('INSERT INTO app_tools'));
    return { res, inserted, body: await res.json() as { error?: string; warnings?: string[] } };
  };
  const terms = (n: number) => Array.from({ length: n }, (_, i) => `SELECT ${i} AS k, COUNT(*) AS v FROM t WHERE user_id = :__user_id`).join(' UNION ALL ');
  const report = (n: number) => ({ name: 'report', description: 'Totals', operation: 'query', requires_auth: true, sql: terms(n), params: {} });
  /** A batch whose second statement binds `n` parameters (`:__user_id` once, `:v` the rest). */
  const save = (n: number) => ({
    name: 'save', description: 'Save', operation: 'batch', requires_auth: true, params: { v: { type: 'string' } },
    statements: [
      'INSERT INTO t (id, user_id) VALUES (:__uuid, :__user_id)',
      // :__uuid is the one name bound at every occurrence (#575), so n - 1 of them plus :__user_id bind n.
      `UPDATE t SET v = coalesce(:v, ${Array.from({ length: n - 2 }, () => ':__uuid').join(', ')}) WHERE user_id = :__user_id`,
    ],
  });

  it('registers 5 compound terms and 100 bound parameters', async () => {
    const { res } = await put([report(5), save(100)]);
    expect(res.status).toBe(200);
  });

  it('refuses a new action with 6 compound terms, naming the limit and the fix, and writes nothing', async () => {
    const { res, body, inserted } = await put([report(6)]);
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/^action "report" sql has a compound SELECT of 6 terms at one level; D1 allows at most 5 .*Nest the union in groups of at most 5/);
    expect(inserted).toBe(false);
  });

  it('refuses a batch statement that binds 101 parameters', async () => {
    const { res, body } = await put([save(101)]);
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/^action "save" statements\[1\] binds 101 parameters; D1 allows at most 100 per statement/);
  });

  // #572: no registered action was over a limit, so an unchanged one is no longer let through with a warning.
  it('refuses an action over a limit even when it is registered with the same statements', async () => {
    const { res, body, inserted } = await put([{ ...report(6), description: 'Totals, reworded' }], [report(6)]);
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/^action "report" sql has a compound SELECT of 6 terms/);
    expect(inserted).toBe(false);
  });
});

describe('stagedStates (#428)', () => {
  const tool = (extra: Record<string, unknown> = {}) => ({ ...validTool, ...extra }) as never;
  const reg = (state: 'staged' | 'live', extra: Record<string, unknown> = {}) => new Map([['list_items', { manifest: tool(extra), state }]]);

  it('a new app registers staged; a worker-enabled or already-live app registers live', () => {
    expect(stagedStates([tool()], new Map(), false).get('list_items')).toBe('staged');
    expect(stagedStates([tool()], new Map(), true).get('list_items')).toBe('live');
    expect(stagedStates([tool({ name: 'other' })], reg('live'), false).get('other')).toBe('live');
    expect(stagedStates([tool({ name: 'other' })], reg('staged'), false).get('other')).toBe('staged');
  });

  it('an unchanged action keeps its state, even a staged one in a live app', () => {
    expect(stagedStates([tool({ description: 'reworded' })], reg('staged'), true).get('list_items')).toBe('staged');
    expect(stagedStates([tool()], reg('live'), false).get('list_items')).toBe('live');
  });

  it('a change to statements or access is a new action', () => {
    // A live app (it serves `other`) with list_items still staged: unchanged keeps
    // staged, changed counts as new and registers live.
    const registered = new Map([
      ['list_items', { manifest: tool(), state: 'staged' as const }],
      ['other', { manifest: tool({ name: 'other' }), state: 'live' as const }],
    ]);
    expect(stagedStates([tool({ description: 'reworded' })], registered, false).get('list_items')).toBe('staged');
    for (const change of [{ sql: 'SELECT id FROM items WHERE user_id = :__user_id LIMIT 5' }, { requires_auth: false }, { auth: { app_roles: ['admin'] } }, { callers: ['user', 'worker'] }]) {
      expect(stagedStates([tool(change)], registered, false).get('list_items'), JSON.stringify(change)).toBe('live');
    }
  });
});

describe('mcp.json permissions (#437)', () => {
  const put = async (body: Record<string, unknown>) => {
    const db = mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const res = await app.request('/v1/apps/test-app/tools', {
      method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, makeEnv({}, db));
    return { res, db, body: await res.json() as { error?: string; permissions?: string[] } };
  };

  it('registers declared permissions with the tools, in the same batch', async () => {
    const { res, body, db } = await put({ tools: [validTool], permissions: [{ id: 'microphone', reason: 'Record voice notes' }, 'location'] });
    expect(res.status).toBe(200);
    expect(body.permissions).toEqual(['microphone', 'location']);
    const sql = db.prepare.mock.calls.map((c) => String(c[0]));
    const at = sql.findIndex((q) => q.startsWith('INSERT INTO app_permissions'));
    expect(at).toBeGreaterThan(-1);
    const binds = db.prepare.mock.results.flatMap((r) => (r.value as { bind: { mock: { calls: unknown[][] } } }).bind.mock.calls);
    expect(binds).toContainEqual(['test-app', JSON.stringify([{ id: 'microphone', reason: 'Record voice notes' }, { id: 'location' }]), expect.any(Number)]);
  });

  it('refuses an unknown id or an unsafe reason, registering nothing', async () => {
    for (const permissions of [[{ id: 'telepathy' }], [{ id: 'camera', reason: '<script>' }], 'camera']) {
      const { res, body, db } = await put({ tools: [validTool], permissions });
      expect(res.status, JSON.stringify(permissions)).toBe(400);
      expect(body.error).toMatch(/permissions/);
      expect(db.batch).not.toHaveBeenCalled();
    }
  });
});

describe('PUT /v1/apps/:appId/tools — embed (#453)', () => {
  const put = (body: Record<string, unknown>) => {
    const db = mockD1();
    db.prepare.mockReset();
    db.prepare.mockReturnValueOnce(mockStmt({ first: { creator_id: 'gh:1' } })).mockImplementation(() => mockStmt());
    return app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [validTool], ...body }) },
      makeEnv({}, db),
    ).then(async (res) => ({ res, db, body: (await res.json()) as { error?: string } }));
  };
  const writes = (db: ReturnType<typeof mockD1>) =>
    (db.prepare as ReturnType<typeof vi.fn>).mock.calls.map((call, i) => ({
      sql: call[0] as string,
      args: ((db.prepare as ReturnType<typeof vi.fn>).mock.results[i]!.value.bind as ReturnType<typeof vi.fn>).mock.calls[0] ?? [],
    }));

  it('stores the normalised origins in the same batch as the tools, replacing any previous list', async () => {
    const { res, db, body } = await put({ embed: { allow: ['https://Example.com', 'https://*.partner.com'] } });
    expect(res.status, body.error).toBe(200);
    expect(db.batch).toHaveBeenCalledOnce();
    const all = writes(db);
    const del = all.findIndex((w) => w.sql === 'DELETE FROM app_embed WHERE app_id = ?');
    const ins = all.findIndex((w) => w.sql.startsWith('INSERT INTO app_embed'));
    expect(del).toBeGreaterThan(-1);
    expect(ins).toBeGreaterThan(del);
    expect(all[ins]!.args.slice(0, 2)).toEqual(['test-app', '["https://example.com","https://*.partner.com"]']);
  });

  it('a manifest without embed clears the list, so the app is closed to other sites again', async () => {
    const { res, db } = await put({});
    expect(res.status).toBe(200);
    const all = writes(db);
    expect(all.some((w) => w.sql === 'DELETE FROM app_embed WHERE app_id = ?')).toBe(true);
    expect(all.some((w) => w.sql.startsWith('INSERT INTO app_embed'))).toBe(false);
  });

  it('an empty allow list is the same as none', async () => {
    const { res, db } = await put({ embed: { allow: [] } });
    expect(res.status).toBe(200);
    expect(writes(db).some((w) => w.sql.startsWith('INSERT INTO app_embed'))).toBe(false);
  });

  it.each([
    ['a non-https origin', { allow: ['http://example.com'] }, 'embed.allow[0] must be an https origin'],
    ['a path', { allow: ['https://example.com/x'] }, 'embed.allow[0] must be an https origin'],
    ['a header-injecting value', { allow: ["https://example.com; frame-ancestors *"] }, 'embed.allow[0]'],
    ['a bare wildcard', { allow: ['*'] }, 'embed.allow[0]'],
    ['a wildcard on the platform zone', { allow: ['https://*.proappstore.online'] }, 'would let any published app frame yours'],
    ['a wildcard on a public suffix', { allow: ['https://*.co.uk'] }, 'would admit unrelated sites'],
    ['more than ten origins', { allow: Array.from({ length: 11 }, (_, i) => `https://s${i}.example.com`) }, 'at most 10 origins'],
    ['an unknown field', { allow: ['https://example.com'], all: true }, 'unknown field "all"'],
    ['a string instead of an object', 'https://example.com', 'embed must be an object'],
  ])('rejects %s with 400 and writes nothing', async (_label, embed, message) => {
    const { res, db, body } = await put({ embed });
    expect(res.status).toBe(400);
    expect(body.error).toContain(message);
    expect(db.batch).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/apps/:appId/tools — isolation (#452)', () => {
  const put = (body: Record<string, unknown>) => {
    const db = mockD1();
    db.prepare.mockReset();
    db.prepare.mockReturnValueOnce(mockStmt({ first: { creator_id: 'gh:1' } })).mockImplementation(() => mockStmt());
    return app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [validTool], ...body }) },
      makeEnv({}, db),
    ).then(async (res) => ({ res, db, body: (await res.json()) as { error?: string } }));
  };
  const writes = (db: ReturnType<typeof mockD1>) =>
    (db.prepare as ReturnType<typeof vi.fn>).mock.calls.map((call, i) => ({
      sql: call[0] as string,
      args: ((db.prepare as ReturnType<typeof vi.fn>).mock.results[i]!.value.bind as ReturnType<typeof vi.fn>).mock.calls[0] ?? [],
    }));

  it.each(['cross-origin', 'cross-origin-strict'])('stores "%s" in the same batch as the tools, replacing any previous mode', async (mode) => {
    const { res, db, body } = await put({ isolation: mode });
    expect(res.status, body.error).toBe(200);
    expect(db.batch).toHaveBeenCalledOnce();
    const all = writes(db);
    const del = all.findIndex((w) => w.sql === 'DELETE FROM app_isolation WHERE app_id = ?');
    const ins = all.findIndex((w) => w.sql.startsWith('INSERT INTO app_isolation'));
    expect(del).toBeGreaterThan(-1);
    expect(ins).toBeGreaterThan(del);
    expect(all[ins]!.args.slice(0, 2)).toEqual(['test-app', mode]);
  });

  it('a manifest without isolation clears the mode, so the app is not isolated again', async () => {
    for (const body of [{}, { isolation: 'none' }, { isolation: null }]) {
      const { res, db } = await put(body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      const all = writes(db);
      expect(all.some((w) => w.sql === 'DELETE FROM app_isolation WHERE app_id = ?')).toBe(true);
      expect(all.some((w) => w.sql.startsWith('INSERT INTO app_isolation'))).toBe(false);
    }
  });

  it.each([['an unknown mode', 'same-origin'], ['true', true], ['an object', { mode: 'cross-origin' }]])('rejects %s with 400 and writes nothing', async (_label, isolation) => {
    const { res, db, body } = await put({ isolation });
    expect(res.status).toBe(400);
    expect(body.error).toContain('isolation must be "cross-origin" or "cross-origin-strict"');
    expect(db.batch).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/apps/:appId/tools — instructions and prompts (#720)', () => {
  const put = (body: Record<string, unknown>) => {
    const db = mockD1();
    db.prepare.mockReset();
    db.prepare.mockReturnValueOnce(mockStmt({ first: { creator_id: 'gh:1' } })).mockImplementation(() => mockStmt());
    return app.request(
      '/v1/apps/test-app/tools',
      { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tools: [validTool], ...body }) },
      makeEnv({}, db),
    ).then(async (res) => ({ res, db, body: (await res.json()) as { error?: string; agent_guide?: unknown } }));
  };
  const sqls = (db: ReturnType<typeof mockD1>) => (db.prepare as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string);
  const prompt = { name: 'weekly_review', description: 'Review the week', body: 'Review {{week}}.', arguments: [{ name: 'week', required: true }] };

  it('stores the guide in the same batch as the tools, replacing any previous one', async () => {
    const { res, db, body } = await put({ instructions: '# Operate\nCall list_items first.', prompts: [prompt] });
    expect(res.status, body.error).toBe(200);
    expect(body.agent_guide).toEqual({ instructions: true, prompts: ['weekly_review'] });
    const all = sqls(db);
    const del = all.indexOf('DELETE FROM app_agent_guide WHERE app_id = ?');
    expect(del).toBeGreaterThan(-1);
    expect(all.findIndex((s) => s.startsWith('INSERT INTO app_agent_guide'))).toBeGreaterThan(del);
    expect(db.batch).toHaveBeenCalledOnce();
  });

  it('a manifest without them clears the guide', async () => {
    const { res, db, body } = await put({});
    expect(res.status).toBe(200);
    expect(body.agent_guide).toBeNull();
    expect(sqls(db)).toContain('DELETE FROM app_agent_guide WHERE app_id = ?');
    expect(sqls(db).some((s) => s.startsWith('INSERT INTO app_agent_guide'))).toBe(false);
  });

  it.each([
    ['oversized instructions', { instructions: 'x'.repeat(16 * 1024 + 1) }, 'instructions is'],
    ['a bad prompt name', { prompts: [{ ...prompt, name: 'Bad Name' }] }, 'name must match'],
    ['an undeclared placeholder', { prompts: [{ name: 'p', description: 'd', body: '{{x}}' }] }, 'no argument of that name'],
  ])('rejects %s with 400 and writes nothing', async (_label, extra, message) => {
    const { res, db, body } = await put(extra);
    expect(res.status).toBe(400);
    expect(body.error).toContain(message);
    expect(db.batch).not.toHaveBeenCalled();
  });
});

describe('GET /v1/apps/:appId/agent-guide (#720)', () => {
  it('returns the stored instructions and prompts', async () => {
    const prompts = [{ name: 'p', description: 'd', body: 'b' }];
    const db = mockD1(mockStmt({ first: { instructions: '# Hi', prompts: JSON.stringify(prompts), visibility_mode: null, visibility_roles: null } }));
    const res = await app.request('/v1/apps/test-app/agent-guide', {}, makeEnv({}, db));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ instructions: '# Hi', prompts });
  });

  it('returns an empty guide for an app that declares none', async () => {
    const db = mockD1(mockStmt({ first: { instructions: null, prompts: null, visibility_mode: null, visibility_roles: null } }));
    const res = await app.request('/v1/apps/test-app/agent-guide', {}, makeEnv({}, db));
    expect(await res.json()).toEqual({ instructions: null, prompts: [] });
  });

  it('refuses a signed-out caller on a private app, as the tool list does', async () => {
    const db = mockD1(mockStmt({ first: { instructions: '# secret', prompts: '[]', visibility_mode: 'private', visibility_roles: '[]' } }));
    const res = await app.request('/v1/apps/test-app/agent-guide', {}, makeEnv({}, db));
    expect(res.status).toBe(403);
  });
});
