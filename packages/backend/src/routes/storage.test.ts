import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { app } from '../index.js';
import { testToken, TEST_SK, mockStmt, mockD1, makeEnv as sharedMakeEnv } from '../test-helpers.js';
import { forgetAppVisibility } from '../lib/visibility.js';
import { signPlaybackUrl } from '../lib/playback-url.js';

const TOK = await testToken('gh:1');
const TOK_B = await testToken('gh:2');
const OUTSIDER = await testToken('gh:3');

function makeStorage(overrides: Partial<R2Bucket> = {}): R2Bucket {
  return {
    put: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    delete: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue({ objects: [] }),
    head: vi.fn().mockResolvedValue(null),
    createMultipartUpload: vi.fn(),
    resumeMultipartUpload: vi.fn(),
    ...overrides,
  } as unknown as R2Bucket;
}

function makeEnv(overrides: Record<string, unknown> = {}, db?: ReturnType<typeof mockD1>) {
  return sharedMakeEnv({ STORAGE: makeStorage(), ...overrides }, db);
}

beforeEach(() => {
  globalThis.fetch = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({ id: 'gh:1', login: 'tester', avatarUrl: null, roles: ['user'], appRoles: {} }),
      { status: 200 },
    ),
  );
});
describe('PUT /v1/apps/:appId/storage/* — upload', () => {
  it('returns 401 without auth', async () => {
    const res = await app.request(
      '/v1/apps/myapp/storage/photo.png',
      {
        method: 'PUT',
        headers: { Authorization: 'Bearer bad', 'Content-Type': 'image/png' },
        body: new Uint8Array([1, 2, 3]),
      },
      makeEnv(),
    );
    expect(res.status).toBe(401);
  });

  it('returns 400 for text/html content type', async () => {
    const res = await app.request(
      '/v1/apps/myapp/storage/page.html',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'text/html' },
        body: new Uint8Array([60, 104, 116, 109, 108, 62]),
      },
      makeEnv(),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('content type not allowed');
  });

  it('returns 400 for application/javascript content type', async () => {
    const res = await app.request(
      '/v1/apps/myapp/storage/script.js',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/javascript' },
        body: new Uint8Array([97, 108, 101, 114, 116]),
      },
      makeEnv(),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('content type not allowed');
  });

  it('returns 400 for image/svg+xml content type', async () => {
    const res = await app.request(
      '/v1/apps/myapp/storage/image.svg',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'image/svg+xml' },
        body: new Uint8Array([60, 115, 118, 103, 62]),
      },
      makeEnv(),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('content type not allowed');
  });

  it('returns 400 for text/javascript content type', async () => {
    const res = await app.request(
      '/v1/apps/myapp/storage/code.js',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'text/javascript' },
        body: new Uint8Array([1]),
      },
      makeEnv(),
    );
    expect(res.status).toBe(400);
  });

  it('returns 400 for application/xhtml+xml content type', async () => {
    const res = await app.request(
      '/v1/apps/myapp/storage/doc.xhtml',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/xhtml+xml' },
        body: new Uint8Array([1]),
      },
      makeEnv(),
    );
    expect(res.status).toBe(400);
  });

  it('returns 200 for image/png', async () => {
    const storage = makeStorage();
    const res = await app.request(
      '/v1/apps/myapp/storage/photo.png',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'image/png' },
        body: new Uint8Array([137, 80, 78, 71]),
      },
      makeEnv({ STORAGE: storage }),
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { key: string; size: number; contentType: string };
    expect(data.key).toBe('photo.png');
    expect(data.contentType).toBe('image/png');
    expect(storage.put).toHaveBeenCalledTimes(1);
  });

  it('returns 200 for application/pdf', async () => {
    const storage = makeStorage();
    const res = await app.request(
      '/v1/apps/myapp/storage/doc.pdf',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/pdf' },
        body: new Uint8Array([37, 80, 68, 70]),
      },
      makeEnv({ STORAGE: storage }),
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { contentType: string };
    expect(data.contentType).toBe('application/pdf');
  });

  it('returns 200 for application/json', async () => {
    const storage = makeStorage();
    const res = await app.request(
      '/v1/apps/myapp/storage/data.json',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: new Uint8Array(Buffer.from('{"x":1}')),
      },
      makeEnv({ STORAGE: storage }),
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { contentType: string };
    expect(data.contentType).toBe('application/json');
  });

  it('strips charset parameters from content-type before storing', async () => {
    const storage = makeStorage();
    const res = await app.request(
      '/v1/apps/myapp/storage/data.txt',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'text/plain; charset=utf-8' },
        body: new Uint8Array(Buffer.from('hello')),
      },
      makeEnv({ STORAGE: storage }),
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { contentType: string };
    // charset parameter must be stripped
    expect(data.contentType).toBe('text/plain');
    expect(data.contentType).not.toContain('charset');

    const putCall = vi.mocked(storage.put).mock.calls[0];
    const putOpts = putCall[2] as { httpMetadata: { contentType: string } };
    expect(putOpts.httpMetadata.contentType).toBe('text/plain');
  });

  it('does not strip content type when no parameters present', async () => {
    const storage = makeStorage();
    const res = await app.request(
      '/v1/apps/myapp/storage/img.png',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'image/png' },
        body: new Uint8Array([1, 2, 3]),
      },
      makeEnv({ STORAGE: storage }),
    );
    expect(res.status).toBe(200);
    const data = await res.json() as { contentType: string };
    expect(data.contentType).toBe('image/png');
  });

  it('returns 400 for empty file', async () => {
    const res = await app.request(
      '/v1/apps/myapp/storage/empty.png',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'image/png' },
        body: new Uint8Array([]),
      },
      makeEnv(),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('empty file');
  });

  it('scopes uploaded file key under user id', async () => {
    const storage = makeStorage();
    await app.request(
      '/v1/apps/myapp/storage/notes/draft.txt',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'text/plain' },
        body: new Uint8Array(Buffer.from('draft')),
      },
      makeEnv({ STORAGE: storage }),
    );
    const putCall = vi.mocked(storage.put).mock.calls[0];
    const key = putCall[0] as string;
    expect(key).toBe('myapp/gh:1/notes/draft.txt');
  });

  it('uses _public prefix for public files when user is app owner', async () => {
    const storage = makeStorage();
    // requireAppOwner needs DB to return the app with matching creator_id
    const ownerStmt = mockStmt({ first: { creator_id: 'gh:1' } });
    const db = mockD1(ownerStmt);
    const res = await app.request(
      '/v1/apps/myapp/storage/_public/logo.png',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'image/png' },
        body: new Uint8Array([1, 2, 3]),
      },
      makeEnv({ STORAGE: storage }, db),
    );
    expect(res.status).toBe(200);
    const putCall = vi.mocked(storage.put).mock.calls[0]!;
    const key = putCall[0] as string;
    expect(key).toBe('myapp/_public/logo.png');
    expect(key).not.toContain('gh:1');
  });

  it('_userpub: any signed-in user (non-owner) uploads public content under their own id', async () => {
    const storage = makeStorage();
    // DB owner is someone else — proves this is NOT owner-gated (requireUser, not requireAppOwner).
    const db = mockD1(mockStmt({ first: { creator_id: 'someone-else' } }));
    const res = await app.request(
      '/v1/apps/myapp/storage/_userpub/ratings/abc/photo.jpg',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': 'image/jpeg' },
        body: new Uint8Array([1, 2, 3]),
      },
      makeEnv({ STORAGE: storage }, db),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { key: string };
    // server namespaces by the caller's id (from the token), publicUrl-ready
    expect(body.key).toBe('u/gh:1/ratings/abc/photo.jpg');
    const putKey = vi.mocked(storage.put).mock.calls[0]![0] as string;
    expect(putKey).toBe('myapp/_public/u/gh:1/ratings/abc/photo.jpg');
  });
});

// #207: DELETE mirrors the PUT namespacing, so user-public uploads can be removed
// by their uploader or taken down by the app team, and a wrong key is a 404.
describe('DELETE /v1/apps/:appId/storage/* — namespaced deletion (#207)', () => {

  /** An R2 fake with real state, so "deleted, then GET is 404" is observable. */
  function bucket(keys: string[]) {
    const objects = new Map(keys.map((k) => [k, new Uint8Array([1, 2, 3])]));
    const storage = makeStorage({
      head: vi.fn(async (key: string) => (objects.has(key) ? { key } : null)) as unknown as R2Bucket['head'],
      get: vi.fn(async (key: string) => {
        const bytes = objects.get(key);
        return bytes ? { body: bytes, httpEtag: '"e"', writeHttpMetadata: () => {} } : null;
      }) as unknown as R2Bucket['get'],
      delete: vi.fn(async (key: string) => { objects.delete(key); }) as unknown as R2Bucket['delete'],
    });
    return { storage, objects };
  }
  const del = (path: string, token: string, e: ReturnType<typeof makeEnv>) =>
    app.request(`/v1/apps/myapp/storage/${path}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }, e);
  const A_FILE = 'myapp/_public/u/gh:1/p/1.jpg';

  it('lets the uploader delete their own user-public file, which is then gone from the public URL', async () => {
    const { storage, objects } = bucket([A_FILE]);
    const e = makeEnv({ STORAGE: storage });
    expect((await app.request('/v1/apps/myapp/public/u/gh:1/p/1.jpg', {}, e)).status).toBe(200);

    expect((await del('_userpub/p/1.jpg', TOK, e)).status).toBe(204);
    expect(objects.has(A_FILE)).toBe(false);
    expect((await app.request('/v1/apps/myapp/public/u/gh:1/p/1.jpg', {}, e)).status).toBe(404);
  });

  it('scopes _userpub deletion to the caller: user B addresses their own namespace, never A\'s', async () => {
    const { storage, objects } = bucket([A_FILE]);
    const res = await del('_userpub/p/1.jpg', TOK_B, makeEnv({ STORAGE: storage }));
    expect(res.status).toBe(404);
    expect(storage.head).toHaveBeenCalledWith('myapp/_public/u/gh:2/p/1.jpg');
    expect(storage.delete).not.toHaveBeenCalled();
    expect(objects.has(A_FILE)).toBe(true);
  });

  it('lets a team admin take down any user\'s public upload by its returned key; a non-team user gets 403', async () => {
    const admin = bucket([A_FILE]);
    const asAdmin = await del('_public/u/gh:1/p/1.jpg', TOK_B, makeEnv({ STORAGE: admin.storage },
      mockD1(mockStmt({ first: { creator_id: 'gh:99' } }), mockStmt({ first: { role: 'admin' } }))));
    expect(asAdmin.status).toBe(204);
    expect(admin.objects.has(A_FILE)).toBe(false);

    const outsider = bucket([A_FILE]);
    const asOutsider = await del('_public/u/gh:1/p/1.jpg', OUTSIDER, makeEnv({ STORAGE: outsider.storage },
      mockD1(mockStmt({ first: { creator_id: 'gh:99' } }), mockStmt({ first: null }))));
    expect(asOutsider.status).toBe(403);
    expect(outsider.objects.has(A_FILE)).toBe(true);
  });

  it('does not let the uploader use the team takedown path, even for their own file', async () => {
    const { storage, objects } = bucket([A_FILE]);
    const res = await del('_public/u/gh:1/p/1.jpg', TOK, makeEnv({ STORAGE: storage },
      mockD1(mockStmt({ first: { creator_id: 'gh:99' } }), mockStmt({ first: null }))));
    expect(res.status).toBe(403);
    expect(objects.has(A_FILE)).toBe(true);
  });

  it('keeps owner-curated _public assets owner-only: a team admin gets 403, the owner deletes', async () => {
    const ASSET = 'myapp/_public/banner.png';
    const admin = bucket([ASSET]);
    const asAdmin = await del('_public/banner.png', TOK_B, makeEnv({ STORAGE: admin.storage },
      mockD1(mockStmt({ first: { creator_id: 'gh:1' } }), mockStmt({ first: { role: 'admin' } }))));
    expect(asAdmin.status).toBe(403);
    expect(admin.objects.has(ASSET)).toBe(true);

    const owner = bucket([ASSET]);
    const asOwner = await del('_public/banner.png', TOK, makeEnv({ STORAGE: owner.storage },
      mockD1(mockStmt({ first: { creator_id: 'gh:1' } }))));
    expect(asOwner.status).toBe(204);
    expect(owner.objects.has(ASSET)).toBe(false);
  });

  it('keeps private deletion scoped to the caller\'s own prefix', async () => {
    const A_PRIVATE = 'myapp/gh:1/notes/a.txt';
    const mine = bucket([A_PRIVATE]);
    expect((await del('notes/a.txt', TOK, makeEnv({ STORAGE: mine.storage }))).status).toBe(204);
    expect(mine.objects.has(A_PRIVATE)).toBe(false);

    const theirs = bucket([A_PRIVATE]);
    expect((await del('notes/a.txt', TOK_B, makeEnv({ STORAGE: theirs.storage }))).status).toBe(404);
    expect(theirs.objects.has(A_PRIVATE)).toBe(true);
  });

  it('answers 404 for a key that does not exist, in every namespace', async () => {
    const { storage } = bucket([]);
    const owner = () => makeEnv({ STORAGE: storage }, mockD1(mockStmt({ first: { creator_id: 'gh:1' } })));
    expect((await del('_userpub/nope.jpg', TOK, owner())).status).toBe(404);
    expect((await del('_public/u/gh:2/nope.jpg', TOK, owner())).status).toBe(404);
    expect((await del('_public/nope.jpg', TOK, owner())).status).toBe(404);
    expect((await del('nope.txt', TOK, owner())).status).toBe(404);
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('requires a session', async () => {
    const { storage } = bucket([A_FILE]);
    const res = await app.request('/v1/apps/myapp/storage/_userpub/p/1.jpg', { method: 'DELETE' }, makeEnv({ STORAGE: storage }));
    expect(res.status).toBe(401);
    expect(storage.delete).not.toHaveBeenCalled();
  });
});

// #208: review uploads. Readers are the uploader and live holders of the app's
// declared review roles — never the team, never 'member', never cached.
describe('review uploads — _review namespace, reviewer roles, audit (#208)', () => {
  const CERT = 'myapp/_review/u/gh:1/cert.pdf';
  type State = {
    objects: Map<string, Uint8Array>; config: string[] | null; roles: Map<string, string[]>;
    team: Map<string, string>; creator: string; audit: unknown[][]; auditFails: boolean; retention: number | null;
    /** #696: the roles the app declares in mcp.json (its owner holds them), and whether mcp.json owns review_roles. */
    declared: string[]; fromManifest: boolean;
  };
  let state: State;
  beforeEach(() => {
    state = {
      objects: new Map(), config: ['moderator'], roles: new Map([['gh:2', ['moderator']]]),
      team: new Map([['gh:9', 'admin']]), creator: 'gh:8', audit: [], auditFails: false, retention: null,
      declared: [], fromManifest: false,
    };
  });

  function storage(): R2Bucket {
    return makeStorage({
      put: vi.fn(async (key: string, body: ArrayBuffer) => { state.objects.set(key, new Uint8Array(body)); }) as unknown as R2Bucket['put'],
      head: vi.fn(async (key: string) => (state.objects.has(key) ? { key } : null)) as unknown as R2Bucket['head'],
      get: vi.fn(async (key: string) => {
        const bytes = state.objects.get(key);
        return bytes ? { body: bytes, httpEtag: '"e"', writeHttpMetadata: (h: Headers) => h.set('content-type', 'application/pdf') } : null;
      }) as unknown as R2Bucket['get'],
      delete: vi.fn(async (key: string) => { state.objects.delete(key); }) as unknown as R2Bucket['delete'],
    });
  }
  function db() {
    const answer = (sql: string, args: unknown[]): { first?: unknown; all?: unknown; run?: unknown } => {
      if (sql.includes('FROM app_declared_roles')) {
        // heldAppRoles: the caller's grants, plus every declared role when they own the app.
        const id = args[1] as string;
        const owner = state.creator === id || state.team.get(id) === 'owner';
        return { all: { results: [
          ...(state.roles.get(id) ?? []).map((role_name) => ({ role_name, source: 'grant' })),
          ...(owner ? state.declared.map((role_name) => ({ role_name, source: 'owner' })) : []),
        ] } };
      }
      if (sql.includes('SELECT creator_id FROM apps')) return { first: { creator_id: state.creator } };
      if (sql.includes('FROM team_members')) return { first: state.team.has(args[1] as string) ? { role: state.team.get(args[1] as string) } : null };
      if (sql.includes('INSERT INTO app_storage_config')) {
        // (app, roles, days, actor, at, setRoles, setDays): an absent field keeps its value.
        if (args[5]) state.config = JSON.parse(args[1] as string);
        if (args[6]) state.retention = args[2] as number | null;
        return { run: {} };
      }
      if (sql.includes('SELECT review_retention_days, review_roles_from_manifest FROM app_storage_config')) {
        return { first: { review_retention_days: state.retention, review_roles_from_manifest: state.fromManifest ? 1 : 0 } };
      }
      if (sql.includes('FROM app_storage_config')) return { first: state.config ? { review_roles: JSON.stringify(state.config) } : null };
      if (sql.includes('INSERT INTO storage_review_access')) {
        if (state.auditFails) throw new Error('D1 unavailable');
        state.audit.push(args); return { run: {} };
      }
      if (sql.includes('FROM storage_review_access')) {
        return { all: { results: state.audit.map(([, owner_id, path, actor_id, action, created_at]) => ({ owner_id, path, actor_id, action, created_at })) } };
      }
      return {};
    };
    return {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () => answer(sql, args).first ?? null,
          all: async () => answer(sql, args).all ?? { results: [] },
          run: async () => answer(sql, args).run ?? { meta: {} },
        }),
      }),
    } as unknown as ReturnType<typeof mockD1>;
  }
  const env = () => makeEnv({ STORAGE: storage() }, db());
  const req = (method: string, path: string, token?: string, init: RequestInit = {}) =>
    app.request(path, { method, ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers as Record<string, string> ?? {}) } }, env());
  const upload = (type = 'application/pdf', path = '_review/cert.pdf') =>
    req('PUT', `/v1/apps/myapp/storage/${path}`, TOK, { body: new Uint8Array([37, 80, 68, 70]), headers: { 'Content-Type': type } });
  const read = (token?: string, path = '_review/u/gh:1/cert.pdf') => req('GET', `/v1/apps/myapp/storage/${path}`, token);

  it('stores an upload privately under the uploader and returns its review path; documents only', async () => {
    const res = await upload();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ key: '_review/u/gh:1/cert.pdf', url: '/v1/apps/myapp/storage/_review/u/gh:1/cert.pdf' });
    expect(state.objects.has(CERT)).toBe(true);
    for (const type of ['text/html', 'application/xml', 'image/svg+xml', 'application/octet-stream']) {
      expect((await upload(type, '_review/x')).status, type).toBe(400);
    }
  });

  it('a user without the role gets 403; the declared reviewer gets 200, private no-store, and is audited', async () => {
    await upload();
    const denied = await read(OUTSIDER);
    expect(denied.status).toBe(403);
    expect(state.audit).toEqual([]);

    const ok = await read(TOK_B);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(new Uint8Array([37, 80, 68, 70]));
    expect(state.audit).toEqual([['myapp', 'gh:1', 'cert.pdf', 'gh:2', 'read', expect.any(Number)]]);
  });

  it('revocation is immediate: revoking the role, or removing it from the config, denies the next read', async () => {
    await upload();
    expect((await read(TOK_B)).status).toBe(200);
    state.roles.set('gh:2', []);
    expect((await read(TOK_B)).status).toBe(403);
    state.roles.set('gh:2', ['moderator']);
    state.config = ['verifier'];
    expect((await read(TOK_B)).status).toBe(403);
    state.config = null; // no config at all: nobody but the uploader
    expect((await read(TOK_B)).status).toBe(403);
  });

  it('the uploader reads their own upload without an audit row', async () => {
    await upload();
    const res = await read(TOK);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(state.audit).toEqual([]);
  });

  it('the app team and the app creator are not reviewers', async () => {
    await upload();
    state.team.set('gh:3', 'admin');
    state.creator = 'gh:3';
    expect((await read(OUTSIDER)).status).toBe(403);
  });

  it('the owner holds the review roles the app declares in mcp.json roles, audited like any reviewer (#696)', async () => {
    await upload();
    state.creator = 'gh:3';
    expect((await read(OUTSIDER)).status).toBe(403); // `moderator` is not declared: only a grant counts
    state.declared = ['moderator'];
    expect((await read(OUTSIDER)).status).toBe(200);
    expect(state.audit).toEqual([['myapp', 'gh:1', 'cert.pdf', 'gh:3', 'read', expect.any(Number)]]);
    state.config = ['verifier'];
    expect((await read(OUTSIDER)).status).toBe(403); // a declared role that is not a review role opens nothing
    state.creator = 'gh:8';
    state.team.set('gh:3', 'owner');
    state.config = ['moderator'];
    expect((await read(OUTSIDER)).status).toBe(200); // a team owner too
    state.team.set('gh:3', 'admin');
    expect((await read(OUTSIDER)).status).toBe(403); // but not a team admin
  });

  it("a stale config naming 'member' grants nothing", async () => {
    await upload();
    state.config = ['member'];
    state.roles.set('gh:3', ['member']);
    expect((await read(OUTSIDER)).status).toBe(403);
  });

  it('is never public: unauthenticated /public/_review is 404 and unauthenticated /storage/_review is 401', async () => {
    await upload();
    expect((await req('GET', '/v1/apps/myapp/public/_review/u/gh:1/cert.pdf')).status).toBe(404);
    expect((await req('GET', '/v1/apps/myapp/public/u/gh:1/cert.pdf')).status).toBe(404);
    expect((await read()).status).toBe(401);
  });

  it('an encoded user id (as the SDK sends it) addresses the same file for the uploader and the reviewer', async () => {
    await upload();
    expect((await read(TOK, '_review/u/gh%3A1/cert.pdf')).status).toBe(200);
    expect((await read(TOK_B, '_review/u/gh%3A1/cert.pdf')).status).toBe(200);
    expect(state.audit).toEqual([['myapp', 'gh:1', 'cert.pdf', 'gh:2', 'read', expect.any(Number)]]);
    expect((await read(TOK, '_review/u/%E0%A4%A/cert.pdf')).status).toBe(400);
  });

  it('refuses a malformed review path and answers 404 for a missing file only after authorization', async () => {
    expect((await read(TOK, '_review/cert.pdf')).status).toBe(400);
    expect((await read(OUTSIDER, '_review/u/gh:1/nope.pdf')).status).toBe(403); // no existence oracle for strangers
    expect((await read(TOK_B, '_review/u/gh:1/nope.pdf')).status).toBe(404);
  });

  it('fails closed when the audit cannot be written: nothing is served or deleted', async () => {
    await upload();
    state.auditFails = true;
    expect((await read(TOK_B)).status).toBe(500);
    expect((await req('DELETE', '/v1/apps/myapp/storage/_review/u/gh:1/cert.pdf', TOK_B)).status).toBe(500);
    expect(state.objects.has(CERT)).toBe(true);
  }, 10_000);

  it('the uploader or a reviewer may delete (the reviewer audited); anyone else gets 403', async () => {
    await upload();
    expect((await req('DELETE', '/v1/apps/myapp/storage/_review/u/gh:1/cert.pdf', OUTSIDER)).status).toBe(403);
    expect(state.objects.has(CERT)).toBe(true);
    expect((await req('DELETE', '/v1/apps/myapp/storage/_review/u/gh:1/cert.pdf', TOK_B)).status).toBe(204);
    expect(state.objects.has(CERT)).toBe(false);
    expect(state.audit).toEqual([['myapp', 'gh:1', 'cert.pdf', 'gh:2', 'delete', expect.any(Number)]]);
    await upload();
    state.audit = [];
    expect((await req('DELETE', '/v1/apps/myapp/storage/_review/u/gh:1/cert.pdf', TOK)).status).toBe(204);
    expect(state.audit).toEqual([]);
  });

  it('storage-config: team admin declares roles; member and malformed roles are refused; others get 403', async () => {
    const put = (token: string, review_roles: unknown) =>
      req('PUT', '/v1/apps/myapp/storage-config', token, { body: JSON.stringify({ review_roles }), headers: { 'Content-Type': 'application/json' } });
    const ADMIN = await testToken('gh:9');
    const ok = await put(ADMIN, ['verifier', 'verifier', 'moderator']);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ review_roles: ['verifier', 'moderator'], review_roles_from_manifest: false, review_retention_days: null, effective_review_retention_days: 30 });
    expect(state.config).toEqual(['verifier', 'moderator']);
    expect((await put(ADMIN, ['member'])).status).toBe(400);
    expect((await put(ADMIN, ['Bad Role'])).status).toBe(400);
    expect((await put(ADMIN, 'moderator')).status).toBe(400);
    expect((await put(TOK_B, ['moderator'])).status).toBe(403); // a reviewer is not the team
    const got = await req('GET', '/v1/apps/myapp/storage-config', ADMIN);
    expect(await got.json()).toEqual({ review_roles: ['verifier', 'moderator'], review_roles_from_manifest: false, review_retention_days: null, effective_review_retention_days: 30 });
  });

  it('storage-config: review_retention_days is 1–365 or null, set alone without touching the roles (#307)', async () => {
    const ADMIN = await testToken('gh:9');
    const put = (token: string, body: unknown) =>
      req('PUT', '/v1/apps/myapp/storage-config', token, { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    const ok = await put(ADMIN, { review_retention_days: 7 });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ review_roles: ['moderator'], review_roles_from_manifest: false, review_retention_days: 7, effective_review_retention_days: 7 });
    expect(state.config).toEqual(['moderator']); // roles kept
    for (const bad of [0, 366, 1.5, '30', true]) expect((await put(ADMIN, { review_retention_days: bad })).status).toBe(400);
    expect(state.retention).toBe(7);
    expect((await put(ADMIN, { review_roles: ['verifier'] })).status).toBe(200);
    expect(state.retention).toBe(7); // retention kept
    const reset = await put(ADMIN, { review_retention_days: null });
    expect(await reset.json()).toEqual({ review_roles: ['verifier'], review_roles_from_manifest: false, review_retention_days: null, effective_review_retention_days: 30 });
    expect((await put(ADMIN, {})).status).toBe(400);
    expect((await put(TOK_B, { review_retention_days: 7 })).status).toBe(403);
  });

  it('storage-config: review_roles declared in mcp.json cannot be changed here; the same list and the retention still can (#696)', async () => {
    const ADMIN = await testToken('gh:9');
    const put = (body: unknown) =>
      req('PUT', '/v1/apps/myapp/storage-config', ADMIN, { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    state.fromManifest = true;
    const refused = await put({ review_roles: ['verifier'] });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('storage.review_roles');
    expect(state.config).toEqual(['moderator']);
    expect((await put({ review_roles: ['verifier'], review_retention_days: 7 })).status).toBe(409); // nothing is half-applied
    expect(state.retention).toBeNull();

    // Rideshare's Staff screen re-sends what it read: the same list is a no-op, not a conflict.
    const same = await put({ review_roles: ['moderator', 'moderator'], review_retention_days: 7 });
    expect(same.status).toBe(200);
    expect(await same.json()).toEqual({ review_roles: ['moderator'], review_roles_from_manifest: true, review_retention_days: 7, effective_review_retention_days: 7 });
    expect((await put({ review_roles: ['member'] })).status).toBe(400); // validated before the lock is consulted
  });

  it('storage-review-access: the team admin reads the audit trail; a reviewer cannot', async () => {
    await upload();
    await read(TOK_B);
    const trail = await req('GET', '/v1/apps/myapp/storage-review-access', await testToken('gh:9'));
    expect(trail.status).toBe(200);
    expect(await trail.json()).toEqual({ access: [{ owner_id: 'gh:1', path: 'cert.pdf', actor_id: 'gh:2', action: 'read', created_at: expect.any(Number) }] });
    expect((await req('GET', '/v1/apps/myapp/storage-review-access', TOK_B)).status).toBe(403);
  });

  it('leaves the existing private namespace unchanged', async () => {
    const put = await req('PUT', '/v1/apps/myapp/storage/notes/a.txt', TOK, { body: 'hi', headers: { 'Content-Type': 'text/plain' } });
    expect(put.status).toBe(200);
    expect(state.objects.has('myapp/gh:1/notes/a.txt')).toBe(true);
    // #220: a private download is never cached (it used to be `public, immutable`).
    expect((await req('GET', '/v1/apps/myapp/storage/notes/a.txt', TOK)).headers.get('cache-control')).toBe('private, no-store');
  });
});

// #216: objects already stored with an active-document type (e.g. an SVG
// listing icon uploaded before the rule) are served sandboxed, so opening one
// directly cannot run script on the API origin. Raster files are unchanged.
describe('GET /v1/apps/:appId/public/* — active documents are sandboxed (#216)', () => {
  const serve = (key: string, contentType: string) => {
    const storage = makeStorage({
      get: vi.fn(async (k: string) => (k === `myapp/_public/${key}` ? {
        body: new Uint8Array([1]), httpEtag: '"e"', writeHttpMetadata: (h: Headers) => h.set('content-type', contentType),
      } : null)) as unknown as R2Bucket['get'],
    });
    return app.request(`/v1/apps/myapp/public/${key}`, {}, makeEnv({ STORAGE: storage }));
  };
  const SANDBOX = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

  it('serves stored SVG, XML, XHTML and HTML with a sandboxing CSP', async () => {
    for (const [key, type] of [
      ['listing/icon-1.svg', 'image/svg+xml'],
      ['u/gh:1/feed.xml', 'application/xml'],
      ['u/gh:1/page.xml', 'text/xml; charset=utf-8'],
      ['legacy/page.xhtml', 'application/xhtml+xml'],
      ['legacy/page.html', 'text/html'],
    ] as const) {
      const res = await serve(key, type);
      expect(res.status, key).toBe(200);
      expect(res.headers.get('content-security-policy'), key).toBe(SANDBOX);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('sandboxes a .svg key even when its stored type is generic', async () => {
    expect((await serve('listing/icon-2.svg', 'application/octet-stream')).headers.get('content-security-policy')).toBe(SANDBOX);
  });

  it('leaves raster images and PDFs as they were (no sandbox, still cached)', async () => {
    for (const [key, type] of [['listing/icon-3.png', 'image/png'], ['u/gh:1/doc.pdf', 'application/pdf']] as const) {
      const res = await serve(key, type);
      expect(res.headers.get('content-security-policy'), key).toBeNull();
      expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    }
  });
});

// #219: the documented 1000-files-per-user-per-app limit is enforced per
// namespace, before the body is read; replacements and owner assets are free.
describe('PUT /v1/apps/:appId/storage/* — file limit (#219)', () => {
  function bucket(opts: { existing?: number; exists?: boolean } = {}) {
    return makeStorage({
      head: vi.fn(async () => (opts.exists ? { key: 'x' } : null)) as unknown as R2Bucket['head'],
      list: vi.fn(async ({ limit }: { limit: number }) => ({
        objects: Array.from({ length: Math.min(opts.existing ?? 0, limit) }, (_, i) => ({ key: `k${i}` })),
      })) as unknown as R2Bucket['list'],
    });
  }
  const upload = (path: string, storage: R2Bucket, type = 'image/png', db?: ReturnType<typeof mockD1>) => app.request(
    `/v1/apps/myapp/storage/${path}`,
    { method: 'PUT', headers: { Authorization: `Bearer ${TOK}`, 'Content-Type': type }, body: new Uint8Array([1, 2, 3]) },
    makeEnv({ STORAGE: storage }, db),
  );

  it('the 1,001st new file in a namespace is a 403 that says what to do, and nothing is stored', async () => {
    const storage = bucket({ existing: 1000 });
    const res = await upload('notes/new.png', storage);
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/file limit reached \(1000 files per user per app here\); delete files/);
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('under the limit (999 files) uploads as before', async () => {
    const storage = bucket({ existing: 999 });
    expect((await upload('notes/new.png', storage)).status).toBe(200);
    expect(storage.put).toHaveBeenCalledTimes(1);
  });

  it('replacing an existing key at the limit is allowed, without a list (cost)', async () => {
    const storage = bucket({ existing: 1000, exists: true });
    expect((await upload('notes/old.png', storage)).status).toBe(200);
    expect(storage.list).not.toHaveBeenCalled();
  });

  it('counts each namespace separately, on the caller-scoped prefix, with one bounded list', async () => {
    for (const [path, prefix] of [
      ['notes/a.png', 'myapp/gh:1/'],
      ['_userpub/p/a.png', 'myapp/_public/u/gh:1/'],
      ['_review/cert.pdf', 'myapp/_review/u/gh:1/'],
    ] as const) {
      const storage = bucket();
      await upload(path, storage, path.endsWith('.pdf') ? 'application/pdf' : 'image/png');
      expect(storage.list, path).toHaveBeenCalledTimes(1);
      expect(storage.list, path).toHaveBeenCalledWith({ prefix, limit: 1000 });
    }
  });

  it("owner-curated _public assets are not counted", async () => {
    const storage = bucket({ existing: 5000 });
    const res = await upload('_public/banner.png', storage, 'image/png', mockD1(mockStmt({ first: { creator_id: 'gh:1' } })));
    expect(res.status).toBe(200);
    expect(storage.list).not.toHaveBeenCalled();
  });

  it('is checked before the body and content type: at the limit even a blocked type is a 403, not a 400', async () => {
    const storage = bucket({ existing: 1000 });
    expect((await upload('notes/page.html', storage, 'text/html')).status).toBe(403);
  });

  it('an unauthenticated upload is refused before any storage call', async () => {
    const storage = bucket();
    const res = await app.request('/v1/apps/myapp/storage/notes/a.png', { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: new Uint8Array([1]) }, makeEnv({ STORAGE: storage }));
    expect(res.status).toBe(401);
    expect(storage.head).not.toHaveBeenCalled();
    expect(storage.list).not.toHaveBeenCalled();
  });
});

// #220: the private download URL carries no user id, so a cacheable answer let
// a browser serve one user's file to the next account on the same browser.
describe('GET /v1/apps/:appId/storage/* — cache headers and isolation (#220)', () => {
  // Two users with a file at the SAME path, plus a public and a review object.
  const objects = new Map<string, string>([
    ['myapp/gh:1/notes/contract.pdf', 'alice-contract'],
    ['myapp/gh:2/notes/contract.pdf', 'bob-contract'],
    ['myapp/_public/banner.png', 'banner'],
    ['myapp/_review/u/gh:1/cert.pdf', 'cert'],
  ]);
  const storage = () => makeStorage({
    get: vi.fn(async (key: string) => {
      const body = objects.get(key);
      return body === undefined ? null : {
        body: new TextEncoder().encode(body), httpEtag: `"${key}"`,
        // A stored cache-control must not leak through on a private read.
        writeHttpMetadata: (h: Headers) => { h.set('content-type', 'application/pdf'); h.set('cache-control', 'public, max-age=31536000, immutable'); },
      };
    }) as unknown as R2Bucket['get'],
  });
  const get = (path: string, token?: string) => app.request(path, token ? { headers: { Authorization: `Bearer ${token}` } } : {}, makeEnv({ STORAGE: storage() }));

  it('a private download is `private, no-store` with Vary: Authorization — never public or immutable', async () => {
    const res = await get('/v1/apps/myapp/storage/notes/contract.pdf', TOK);
    expect(res.status).toBe(200);
    const cc = res.headers.get('cache-control')!;
    expect(cc).toBe('private, no-store');
    expect(cc).not.toMatch(/public|immutable|max-age/);
    // The CORS layer appends Origin; Authorization must be among the keys.
    expect(res.headers.get('vary')!.split(',').map((v) => v.trim())).toContain('Authorization');
    expect(res.headers.get('etag')).toBe('"myapp/gh:1/notes/contract.pdf"');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('two users requesting the same path each get their own object', async () => {
    const alice = await get('/v1/apps/myapp/storage/notes/contract.pdf', TOK);
    const bob = await get('/v1/apps/myapp/storage/notes/contract.pdf', TOK_B);
    expect(await alice.text()).toBe('alice-contract');
    expect(await bob.text()).toBe('bob-contract');
    expect((await get('/v1/apps/myapp/storage/notes/contract.pdf', OUTSIDER)).status).toBe(404);
  });

  it('public downloads are publicly cacheable, briefly: public, max-age=300, never immutable (#378)', async () => {
    const res = await get('/v1/apps/myapp/public/banner.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
  });

  it('_review downloads are unchanged: private, no-store', async () => {
    const res = await get('/v1/apps/myapp/storage/_review/u/gh:1/cert.pdf', TOK);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});

// #714: a single byte range on public downloads, so a browser can seek within media. Synthetic objects only.
describe('GET /v1/apps/:appId/public/* — byte-range downloads (#714)', () => {
  /** 100 bytes whose value is their index, so a slice shows exactly which bytes were served. */
  const BYTES = Uint8Array.from({ length: 100 }, (_, i) => i);
  const ETAG = '"v1"';
  const gets: unknown[] = [];
  const storage = (type = 'video/mp4', exists = true) => makeStorage({
    get: vi.fn(async (k: string, opts?: { range?: { offset: number; length: number } }) => {
      gets.push(opts ?? null);
      if (!exists || k !== 'myapp/_public/clip.mp4') return null;
      const slice = opts?.range ? BYTES.slice(opts.range.offset, opts.range.offset + opts.range.length) : BYTES;
      return {
        size: BYTES.length, body: new Response(slice).body, httpEtag: ETAG,
        writeHttpMetadata: (h: Headers) => h.set('content-type', type),
      };
    }) as unknown as R2Bucket['get'],
  });
  const get = (range?: string, extra: Record<string, string> = {}, env = makeEnv({ STORAGE: storage() }), path = 'clip.mp4') =>
    app.request(`/v1/apps/myapp/public/${path}`, { headers: { ...(range ? { Range: range } : {}), ...extra } }, env);
  const bytes = async (res: Response) => [...new Uint8Array(await res.arrayBuffer())];
  const slice = (a: number, b: number) => [...BYTES.slice(a, b + 1)];

  beforeEach(() => { gets.length = 0; forgetAppVisibility(); });
  afterEach(() => forgetAppVisibility());

  it('serves a partial range as 206 with Content-Range, Content-Length and Accept-Ranges', async () => {
    const res = await get('bytes=0-9');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-9/100');
    expect(res.headers.get('content-length')).toBe('10');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(await bytes(res)).toEqual(slice(0, 9));
  });

  it('serves open-ended, suffix and whole-object ranges, clamping past the end', async () => {
    for (const [header, from, to] of [
      ['bytes=50-', 50, 99], ['bytes=-10', 90, 99], ['bytes=0-99', 0, 99], ['bytes=90-500', 90, 99], ['bytes=-500', 0, 99], ['BYTES=5-6', 5, 6], ['bytes=99-99', 99, 99],
    ] as const) {
      const res = await get(header);
      expect(res.status, header).toBe(206);
      expect(res.headers.get('content-range'), header).toBe(`bytes ${from}-${to}/100`);
      expect(res.headers.get('content-length'), header).toBe(String(to - from + 1));
      expect(await bytes(res), header).toEqual(slice(from, to));
    }
  });

  it('fetches only the requested slice from storage', async () => {
    await get('bytes=10-19');
    expect(gets).toContainEqual({ range: { offset: 10, length: 10 } });
  });

  it('answers a request with no range as before: 200, whole body, Accept-Ranges advertised, no Content-Range', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-range')).toBeNull();
    expect(res.headers.get('etag')).toBe(ETAG);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await bytes(res)).toEqual([...BYTES]);
  });

  it('ignores a malformed, multi-range, other-unit or inverted Range and serves 200', async () => {
    for (const header of ['bytes=abc', 'bytes=', 'bytes=-', 'bytes=0-9,20-29', 'items=0-9', 'bytes=9-0', 'bytes=1-2-3', '0-9', 'bytes=a-b']) {
      const res = await get(header);
      expect(res.status, header).toBe(200);
      expect(res.headers.get('content-range'), header).toBeNull();
      expect((await bytes(res)).length, header).toBe(100);
    }
  });

  it('answers an unsatisfiable range with 416 and Content-Range: bytes */size', async () => {
    for (const header of ['bytes=100-', 'bytes=150-200', 'bytes=-0']) {
      const res = await get(header);
      expect(res.status, header).toBe(416);
      expect(res.headers.get('content-range'), header).toBe('bytes */100');
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(await bytes(res), header).toEqual([]);
    }
  });

  it('never lets a cache keep a 416 for a plain GET, and keeps the type and etag', async () => {
    const res = await get('bytes=100-');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('etag')).toBe(ETAG);
    expect(res.headers.get('content-type')).toBe('video/mp4');
  });

  it('honors If-Range only for the current strong etag; otherwise the whole object', async () => {
    const match = await get('bytes=0-9', { 'If-Range': ETAG });
    expect(match.status).toBe(206);
    expect(await bytes(match)).toEqual(slice(0, 9));
    for (const stale of ['"v0"', `W/${ETAG}`, 'Wed, 21 Oct 2015 07:28:00 GMT']) {
      const res = await get('bytes=0-9', { 'If-Range': stale });
      expect(res.status, stale).toBe(200);
      expect((await bytes(res)).length, stale).toBe(100);
    }
  });

  it('keeps nosniff and the active-document sandbox on 200, 206 and 416', async () => {
    const SANDBOX = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    const svg = makeStorage({
      get: vi.fn(async (_k: string, opts?: { range?: { offset: number; length: number } }) => ({
        size: 100, body: new Response(BYTES.slice(0, opts?.range?.length ?? 100)).body, httpEtag: ETAG,
        writeHttpMetadata: (h: Headers) => h.set('content-type', 'image/svg+xml'),
      })) as unknown as R2Bucket['get'],
    });
    for (const [range, status] of [[undefined, 200], ['bytes=0-9', 206], ['bytes=200-', 416]] as const) {
      const res = await get(range, {}, makeEnv({ STORAGE: svg }), 'logo.svg');
      expect(res.status).toBe(status);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe(SANDBOX);
    }
    // A raster stays unsandboxed on a partial answer, as on a full one.
    expect((await get('bytes=0-9')).headers.get('content-security-policy')).toBeNull();
  });

  it('exposes Content-Range and Accept-Ranges to a cross-origin script', async () => {
    const res = await get('bytes=0-9');
    expect(res.headers.get('access-control-expose-headers')).toBe('Content-Range, Accept-Ranges');
  });

  it('is a 404, not a 416, for a missing object whatever the range', async () => {
    for (const range of ['bytes=0-9', 'bytes=999-', undefined]) {
      expect((await get(range, {}, makeEnv({ STORAGE: storage('video/mp4', false) }))).status).toBe(404);
    }
  });

  it('is a 404 when the object vanishes between the size lookup and the slice', async () => {
    let calls = 0;
    const racing = makeStorage({
      get: vi.fn(async () => (calls++ === 0
        ? { size: 100, body: new Response(BYTES).body, httpEtag: ETAG, writeHttpMetadata: (h: Headers) => h.set('content-type', 'video/mp4') }
        : null)) as unknown as R2Bucket['get'],
    });
    expect((await get('bytes=0-9', {}, makeEnv({ STORAGE: racing }))).status).toBe(404);
  });

  describe('a private app (#259): the gate runs first and the answer stays private', () => {
    const db = (visibility: { mode: string; roles: string }) => {
      const stmt = (q: string, args: unknown[] = []) => ({
        bind: (...a: unknown[]) => stmt(q, a),
        // The app's creator is gh:1: the owner is on the team (isAppTeam binds appId, userId); anyone else is not.
        first: async () => (q.includes('app_visibility') ? visibility : q.includes('FROM apps') && args[1] === 'gh:1' ? { 1: 1 } : null),
        all: async () => ({ results: [] }),
        run: async () => ({ meta: { changes: 0 } }),
      });
      return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
    };
    const PRIVATE = { mode: 'private', roles: '[]' };

    it('serves the owner a 206 that is private, no-store', async () => {
      const res = await get('bytes=0-9', { Authorization: `Bearer ${TOK}` }, makeEnv({ STORAGE: storage(), DB: db(PRIVATE) }));
      expect(res.status).toBe(206);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('content-range')).toBe('bytes 0-9/100');
    });

    it('refuses a caller the gate refuses exactly as it does without a range: no size, no range, no bytes', async () => {
      const env = () => makeEnv({ STORAGE: storage(), DB: db(PRIVATE) });
      for (const auth of [{}, { Authorization: `Bearer ${OUTSIDER}` }]) {
        forgetAppVisibility();
        const plain = await get(undefined, auth, env());
        forgetAppVisibility();
        const ranged = await get('bytes=0-9', auth, env());
        forgetAppVisibility();
        const unsat = await get('bytes=500-', auth, env());
        expect([ranged.status, unsat.status]).toEqual([plain.status, plain.status]);
        expect([401, 403]).toContain(plain.status);
        for (const r of [ranged, unsat]) {
          expect(r.headers.get('content-range')).toBeNull();
          expect(r.headers.get('accept-ranges')).toBeNull();
          expect(await r.text()).toBe(await plain.clone().text());
        }
      }
      expect(gets).toHaveLength(0); // storage was never touched for a refused caller
    });
  });
});

// #715: protected media, served only through an expiring, app- and object-bound URL. Synthetic bytes only.
describe('protected media: _protected/ objects and GET /v1/apps/:appId/media/* (#715)', () => {
  const BYTES = Uint8Array.from({ length: 100 }, (_, i) => i);
  const VTT = new TextEncoder().encode('WEBVTT\n\n00:00.000 --> 00:01.000\nhello\n');
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  const reads: string[] = [];
  const bucket = () => makeStorage({
    get: vi.fn(async (k: string, opts?: { range?: { offset: number; length: number } }) => {
      reads.push(k);
      const o = objects.get(k);
      if (!o) return null;
      const bytes = opts?.range ? o.bytes.slice(opts.range.offset, opts.range.offset + opts.range.length) : o.bytes;
      return { size: o.bytes.length, body: new Response(bytes).body, httpEtag: '"p1"', writeHttpMetadata: (h: Headers) => h.set('content-type', o.type) };
    }) as unknown as R2Bucket['get'],
    head: vi.fn(async (k: string) => (objects.has(k) ? {} : null)) as unknown as R2Bucket['head'],
    put: vi.fn(async (k: string, body: ArrayBuffer, o?: { httpMetadata?: { contentType?: string } }) => { objects.set(k, { bytes: new Uint8Array(body), type: o?.httpMetadata?.contentType ?? '' }); }) as unknown as R2Bucket['put'],
    delete: vi.fn(async (k: string) => { objects.delete(k); }) as unknown as R2Bucket['delete'],
  });
  const env = () => makeEnv({ STORAGE: bucket() });
  const signed = async (appId: string, key: string, ttl = 300, now?: number) => (await signPlaybackUrl({ SESSION_SIGNING_KEY: TEST_SK }, appId, key, ttl, now)).url;
  const get = (url: string, headers: Record<string, string> = {}, e = env()) => app.request(url, { headers }, e);
  const bytes = async (res: Response) => [...new Uint8Array(await res.arrayBuffer())];

  beforeEach(() => {
    objects.clear(); reads.length = 0; forgetAppVisibility();
    objects.set('myapp/_protected/lessons/intro.mp4', { bytes: BYTES, type: 'video/mp4' });
    objects.set('myapp/_protected/lessons/en.vtt', { bytes: VTT, type: 'text/vtt' });
    objects.set('other/_protected/lessons/intro.mp4', { bytes: BYTES.map((b) => 255 - b), type: 'video/mp4' });
    objects.set('myapp/_public/banner.png', { bytes: BYTES, type: 'image/png' });
    objects.set('myapp/gh:1/secret.txt', { bytes: BYTES, type: 'text/plain' });
  });

  describe('valid playback', () => {
    it('serves the whole object to a request with no session, privately', async () => {
      const res = await get(await signed('myapp', 'lessons/intro.mp4'));
      expect(res.status).toBe(200);
      expect(await bytes(res)).toEqual([...BYTES]);
      expect(res.headers.get('content-type')).toBe('video/mp4');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('access-control-expose-headers')).toBe('Content-Range, Accept-Ranges');
      expect(res.headers.get('set-cookie')).toBeNull();
    });

    it('serves byte ranges exactly as the public route does (#714): partial, suffix, open-ended, unsatisfiable, ignored', async () => {
      const url = await signed('myapp', 'lessons/intro.mp4');
      const part = await get(url, { Range: 'bytes=10-19' });
      expect(part.status).toBe(206);
      expect(part.headers.get('content-range')).toBe('bytes 10-19/100');
      expect(part.headers.get('content-length')).toBe('10');
      expect(part.headers.get('cache-control')).toBe('private, no-store');
      expect(await bytes(part)).toEqual([...BYTES.slice(10, 20)]);
      expect((await bytes(await get(url, { Range: 'bytes=-5' })))).toEqual([...BYTES.slice(95)]);
      expect((await get(url, { Range: 'bytes=90-' })).headers.get('content-range')).toBe('bytes 90-99/100');
      const unsat = await get(url, { Range: 'bytes=100-' });
      expect(unsat.status).toBe(416);
      expect(unsat.headers.get('content-range')).toBe('bytes */100');
      expect((await get(url, { Range: 'bytes=abc' })).status).toBe(200);
      expect((await get(url, { Range: 'bytes=0-9,20-29' })).status).toBe(200);
    });

    it('serves captions as text/vtt, privately, with ranges', async () => {
      const res = await get(await signed('myapp', 'lessons/en.vtt'));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/vtt');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.text()).toContain('WEBVTT');
      expect((await get(await signed('myapp', 'lessons/en.vtt'), { Range: 'bytes=0-5' })).status).toBe(206);
    });

    it('serves an active-document type sandboxed, as the public route does', async () => {
      objects.set('myapp/_protected/doc.xml', { bytes: BYTES, type: 'application/xml' });
      expect((await get(await signed('myapp', 'doc.xml'))).headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
      expect((await get(await signed('myapp', 'lessons/intro.mp4'))).headers.get('content-security-policy')).toBeNull();
    });

    it('keeps the nosniff, cache and ETag headers on 206 and 416 too', async () => {
      const url = await signed('myapp', 'lessons/intro.mp4');
      for (const range of ['bytes=0-9', 'bytes=500-']) {
        const res = await get(url, { Range: range });
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('referrer-policy')).toBe('no-referrer');
        expect(res.headers.get('etag')).toBe('"p1"');
        expect(res.headers.get('cache-control')).toBe(range === 'bytes=0-9' ? 'private, no-store' : 'no-store');
      }
    });
  });

  describe('unsigned, expired and tampered requests never read the bucket', () => {
    it('401 with no exp and no sig', async () => {
      const res = await get('/v1/apps/myapp/media/lessons/intro.mp4');
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(reads).toEqual([]);
    });

    it('403 once expired', async () => {
      const url = await signed('myapp', 'lessons/intro.mp4', 60, Math.floor(Date.now() / 1000) - 120);
      const res = await get(url);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain('expired');
      expect(reads).toEqual([]);
    });

    it('403 when the object, the app, the expiry or the signature is changed', async () => {
      const url = await signed('myapp', 'lessons/intro.mp4');
      const q = new URL(url, 'https://x').searchParams;
      const exp = q.get('exp')!;
      const sig = q.get('sig')!;
      const tampered = [
        `/v1/apps/myapp/media/lessons/en.vtt?exp=${exp}&sig=${sig}`, // another object
        `/v1/apps/other/media/lessons/intro.mp4?exp=${exp}&sig=${sig}`, // another app
        `/v1/apps/myapp/media/lessons/intro.mp4?exp=${Number(exp) + 3000}&sig=${sig}`, // a longer life
        `/v1/apps/myapp/media/lessons/intro.mp4?exp=${exp}&sig=${sig.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'))}`,
        `/v1/apps/myapp/media/lessons/intro.mp4?exp=${exp}&sig=${'0'.repeat(64)}`,
        `/v1/apps/myapp/media/lessons/intro.mp4?exp=${exp}`, // no signature
        `/v1/apps/myapp/media/lessons/intro.mp4?sig=${sig}`, // no expiry
        `/v1/apps/myapp/media/lessons/intro.mp4?exp=abc&sig=${sig}`,
      ];
      for (const path of tampered) {
        const res = await get(path);
        expect(res.status, path).toBe(403);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
      }
      expect(reads).toEqual([]);
    });

    it('a sign-in cannot stand in for a signature: a valid session alone is still unsigned', async () => {
      expect((await get('/v1/apps/myapp/media/lessons/intro.mp4', { Authorization: `Bearer ${TOK}` })).status).toBe(401);
    });
  });

  describe('cross-app and out-of-prefix requests', () => {
    it("a link signed for one app does not open another app's object of the same key", async () => {
      const url = await signed('myapp', 'lessons/intro.mp4');
      const asOther = url.replace('/apps/myapp/', '/apps/other/');
      expect((await get(asOther)).status).toBe(403);
      expect(reads).toEqual([]);
      // And its own app serves its own bytes, not the other app's.
      expect(await bytes(await get(url))).toEqual([...BYTES]);
    });

    it('a signature cannot be used to reach any other prefix of the app', async () => {
      for (const key of ['../_public/banner.png', '../gh:1/secret.txt', '_public/banner.png', 'a/../../_public/banner.png', '%2e%2e/_public/banner.png', 'lessons/../intro.mp4']) {
        // The platform refuses to sign such a key at all, so forge a link by hand with a signature borrowed from a real one.
        const real = new URL(await signed('myapp', 'lessons/intro.mp4'), 'https://x').searchParams;
        const res = await get(`/v1/apps/myapp/media/${key}?exp=${real.get('exp')}&sig=${real.get('sig')}`);
        expect([403, 404], key).toContain(res.status);
        expect(res.status, key).not.toBe(200);
      }
      expect(reads.filter((k) => !k.startsWith('myapp/_protected/') && !k.startsWith('myapp/_protected'))).toEqual([]);
      expect(reads).not.toContain('myapp/_public/banner.png');
      expect(reads).not.toContain('myapp/gh:1/secret.txt');
    });

    it('an object outside _protected/ cannot be signed for at all, so it has no link to serve', async () => {
      await expect(signed('myapp', '../_public/banner.png')).rejects.toBeInstanceOf(TypeError);
      // A key that is valid but names a path that only exists elsewhere is a plain 404.
      expect((await get(await signed('myapp', 'banner.png'))).status).toBe(404);
      expect((await get(await signed('myapp', 'secret.txt'))).status).toBe(404);
    });

    it('404 for a signed link to an object that is gone', async () => {
      const url = await signed('myapp', 'lessons/intro.mp4');
      objects.delete('myapp/_protected/lessons/intro.mp4');
      const res = await get(url);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    });
  });

  describe('protected objects are reachable by no other route', () => {
    it('the public route and the private routes do not serve them', async () => {
      for (const path of ['/v1/apps/myapp/public/_protected/lessons/intro.mp4', '/v1/apps/myapp/public/lessons/intro.mp4', '/v1/apps/myapp/public/../_protected/lessons/intro.mp4']) {
        expect((await get(path)).status, path).toBe(404);
      }
      const ownerDb = () => mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
      const res = await app.request('/v1/apps/myapp/storage/_protected/lessons/intro.mp4', { headers: { Authorization: `Bearer ${TOK}` } }, makeEnv({ STORAGE: bucket() }, ownerDb()));
      expect(res.status).toBe(404); // the owner's own private namespace, which holds nothing there
      expect(reads).not.toContain('myapp/_protected/lessons/intro.mp4');
    });

    it('is not listed by GET /files', async () => {
      const storage = bucket();
      (storage.list as ReturnType<typeof vi.fn>).mockImplementation(async ({ prefix }: { prefix: string }) => ({ objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: 1, uploaded: new Date() })) }));
      const res = await app.request('/v1/apps/myapp/files', { headers: { Authorization: `Bearer ${TOK}` } }, makeEnv({ STORAGE: storage }));
      expect(JSON.stringify(await res.json())).not.toContain('_protected');
    });
  });

  describe('uploading and deleting protected media is the app owner\'s alone', () => {
    const ownerDb = () => mockD1(mockStmt({ first: { creator_id: 'gh:1' } }));
    const put = (path: string, token: string | null, db?: ReturnType<typeof mockD1>, type = 'video/mp4') =>
      app.request(`/v1/apps/myapp/storage/${path}`, { method: 'PUT', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': type }, body: new Uint8Array([1, 2, 3]) }, makeEnv({ STORAGE: bucket() }, db));

    it('the owner writes to <app>/_protected/<path> and gets no plain URL back', async () => {
      const res = await put('_protected/lessons/new.mp4', TOK, ownerDb());
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ key: '_protected/lessons/new.mp4', size: 3, contentType: 'video/mp4' });
      expect(body).not.toHaveProperty('url');
      expect(objects.has('myapp/_protected/lessons/new.mp4')).toBe(true);
    });

    it('anyone who is not the owner is refused, signed in or not', async () => {
      const notOwner = () => mockD1(mockStmt({ first: { creator_id: 'gh:99' } }));
      expect((await put('_protected/x.mp4', null)).status).toBe(401);
      expect((await put('_protected/x.mp4', TOK_B, notOwner())).status).toBe(403);
      expect((await put('_protected/x.mp4', OUTSIDER, notOwner())).status).toBe(403);
      expect(objects.has('myapp/_protected/x.mp4')).toBe(false);
    });

    it('refuses empty, dot and traversal segments and an encoded traversal', async () => {
      // (A literal `/./` or `/../` never reaches the route: the URL parser collapses it first; the key rule is unit-tested in playback-url.test.ts.)
      for (const path of ['_protected/', '_protected/a//b.mp4', '_protected/a%2f..%2fb.mp4', '_protected/a%2e%2e%2fb.mp4', '_protected/a b.mp4', '_protected/a\b.mp4', `_protected/${'x'.repeat(600)}`]) {
        const res = await put(path, TOK, ownerDb());
        expect([400, 404], path).toContain(res.status);
        expect(res.status).not.toBe(200);
      }
      expect([...objects.keys()].filter((k) => k.includes('..'))).toEqual([]);
    });

    it('still refuses the active content types a public upload refuses', async () => {
      expect((await put('_protected/page.html', TOK, ownerDb(), 'text/html')).status).toBe(400);
      expect((await put('_protected/en.vtt', TOK, ownerDb(), 'text/vtt')).status).toBe(200);
    });

    it('the owner deletes it, a missing one is a 404, and nobody else can', async () => {
      const del = (path: string, token: string, db: ReturnType<typeof mockD1>) =>
        app.request(`/v1/apps/myapp/storage/${path}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }, makeEnv({ STORAGE: bucket() }, db));
      expect((await del('_protected/lessons/intro.mp4', TOK_B, mockD1(mockStmt({ first: { creator_id: 'gh:99' } })))).status).toBe(403);
      expect(objects.has('myapp/_protected/lessons/intro.mp4')).toBe(true);
      expect((await del('_protected/lessons/intro.mp4', TOK, ownerDb())).status).toBe(204);
      expect(objects.has('myapp/_protected/lessons/intro.mp4')).toBe(false);
      expect((await del('_protected/lessons/intro.mp4', TOK, ownerDb())).status).toBe(404);
    });
  });
});
