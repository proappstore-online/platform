import { describe, expect, it, vi, afterEach } from 'vitest';

// We can't easily test registerAppTools (needs real McpServer), but we can
// test the exported helpers and the internal logic via the module's exports.
// Focus on fetchTools caching and the executeToolCall flow.

// Re-export internals for testing by importing the module and inspecting behavior.
import { invalidateGuideCache, renderGuideText } from './app-guide.js';
import { CORE_TOOL_MAX, TOOL_CACHE_TTL_MS, TOOL_LIST_MAX_AGE_MS, checkPlatformRoles, executeToolCall, fetchTools, fetchVisibleTools, invalidateCache, measureToolsListBytes, PROGRESSIVE_DISCLOSURE_THRESHOLD_BYTES, registerAppDiscoveryTools, registerAppTools, registerAppToolsProgressive, selectCoreTools, type AppTool } from './tool-loader.js';

// The loader now calls the API over a service binding (Fetcher). Delegate to
// globalThis.fetch so each test's stub keeps working unchanged.
const api = { fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) } as unknown as Fetcher;

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  invalidateCache();
});

describe('fetchTools', () => {
  // #259: a private app refuses the signed-out list; it is asked for as the caller and never cached.
  it('asks a private app\'s list as the caller, keeps only the public fields, and never caches it', async () => {
    const full = [
      { name: 'my_notes', description: 'Notes', operation: 'query', params: {}, requires_auth: true, sql: 'SELECT * FROM notes WHERE user_id = :__user_id LIMIT 50', auth: { app_roles: ['family'], caller_unscoped: { reason: 'x' } } },
      { name: 'nightly', description: 'Nightly', operation: 'execute', params: {}, requires_auth: true, sql: 'DELETE FROM notes', schedule: { cron: '0 3 * * *', params: {} } },
    ];
    const calls: Array<string | null> = [];
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization');
      calls.push(auth);
      return auth ? new Response(JSON.stringify({ tools: full }), { status: 200 }) : new Response('this app is private', { status: 403 });
    }) as unknown as typeof fetch;

    const result = await fetchTools(api, 'https://api.test', 'diary', 'owner-token');
    expect(result.map((t) => t.name)).toEqual(['my_notes']);
    expect(result[0]).not.toHaveProperty('sql');
    expect(result[0]!.auth).toEqual({ required: undefined, platform_roles: undefined, app_roles: ['family'] });
    expect(calls).toEqual([null, 'Bearer owner-token']);

    // Not cached: the next caller (here, signed out) is asked about again and gets nothing.
    expect(await fetchTools(api, 'https://api.test', 'diary')).toEqual([]);
    expect(calls).toEqual([null, 'Bearer owner-token', null]);
  });

  it('drops a cached public list once the app refuses the signed-out read', async () => {
    let refused = false;
    globalThis.fetch = vi.fn(async () => refused
      ? new Response('this app is private', { status: 403 })
      : new Response(JSON.stringify({ tools: [{ name: 'x', description: '', operation: 'query', params: {} }] }), { status: 200 })) as unknown as typeof fetch;
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      expect(await fetchTools(api, 'https://api.test', 'went-private')).toHaveLength(1);
      // TTL lapsed: the entry is stale but still present. A plain failure would fall
      // back to it; a refusal must not serve the old public list.
      now.mockReturnValue(1_000_000 + 61_000);
      refused = true;
      expect(await fetchTools(api, 'https://api.test', 'went-private')).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it('fetches and stamps one app\'s tools from the per-app route — never the retired /v1/tools (#157, #193)', async () => {
    const tools = [
      { name: 'list_companies', description: 'List companies', operation: 'query', params: {} },
    ];
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ tools }), { status: 200 }),
    );

    const result = await fetchTools(api, 'https://api.proappstore.online', 'crm');

    expect(result).toEqual([expect.objectContaining({ app_id: 'crm', name: 'list_companies' })]);
    expect(globalThis.fetch).toHaveBeenCalledWith('https://api.proappstore.online/v1/apps/crm/tools');
    for (const call of (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls) expect(String(call[0])).not.toMatch(/\/v1\/tools$/);
  });

  it('does not list an owner-UI-only action to an assistant, and keeps the app\'s other actions (#500)', async () => {
    const tools = [
      { name: 'list_receipts', description: 'List receipts', operation: 'query', params: {} },
      { name: 'post_transaction', description: 'Post a transaction', operation: 'execute', params: {}, owner_ui_only: true },
      { name: 'rename_label', description: 'Rename a label', operation: 'execute', params: {}, owner_ui_only: false },
    ];
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ tools }), { status: 200 }));
    const result = await fetchTools(api, 'https://api.proappstore.online', 'books-flag');
    expect(result.map((t) => t.name)).toEqual(['list_receipts', 'rename_label']);
  });

  it('keeps each app\'s cache separate', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        tools: [{ name: 'x', description: '', operation: 'query', params: {} }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        tools: [{ name: 'y', description: '', operation: 'query', params: {} }],
      }), { status: 200 }));

    await fetchTools(api, 'https://api.test', 'jobs');
    await fetchTools(api, 'https://api.test', 'crm');
    await fetchTools(api, 'https://api.test', 'jobs');
    await fetchTools(api, 'https://api.test', 'crm');

    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, 'https://api.test/v1/apps/jobs/tools');
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, 'https://api.test/v1/apps/crm/tools');
  });

  it('caches results for 60 seconds', async () => {
    const tools = [{ name: 'x', description: '', operation: 'query', params: {} }];
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ tools }), { status: 200 }),
    );

    await fetchTools(api, 'https://api.test', 'a');
    await fetchTools(api, 'https://api.test', 'a');

    // Should only fetch once due to cache
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('returns stale cache on API failure', async () => {
    const tools = [{ name: 'x', description: '', operation: 'query', params: {} }];
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ tools }), { status: 200 }),
    );
    await fetchTools(api, 'https://api.test', 'a');

    // Invalidate cache time but keep data
    invalidateCache();

    // Now API fails
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('error', { status: 500 }));
    const result = await fetchTools(api, 'https://api.test', 'a');

    // invalidateCache clears both data and time, so stale fallback is empty
    expect(result).toEqual([]);
  });

  it('returns empty array on first-time API failure', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('err', { status: 500 }));
    const result = await fetchTools(api, 'https://api.test', 'a');
    expect(result).toEqual([]);
  });

  it('invalidateCache forces re-fetch', async () => {
    const tools = [{ name: 'x', description: '', operation: 'query', params: {} }];
    globalThis.fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ tools }), { status: 200 })),
    );

    await fetchTools(api, 'https://api.test', 'a');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    invalidateCache();
    await fetchTools(api, 'https://api.test', 'a');
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('returns empty array on network exception (first call)', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const result = await fetchTools(api, 'https://api.test', 'a');
    expect(result).toEqual([]);
  });

  it('does not throw on network exception', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('DNS resolution failed'));
    await expect(fetchTools(api, 'https://api.test', 'a')).resolves.toEqual([]);
  });
});

describe('executeToolCall', () => {
  const tool = {
    app_id: 'interns',
    name: 'list_orgs',
    description: 'List orgs',
    operation: 'query' as const,
    sql: 'SELECT * FROM orgs WHERE user_id = :__user_id',
    params: {},
    requires_auth: true,
  };

  it('passes the status, errorCode and Retry-After of a failed action to the MCP caller (#606)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      Response.json({ error: 'data worker returned 503 (platform fault)', errorCode: 'd1_overloaded' }, { status: 503, headers: { 'Retry-After': '5' } }),
    );
    const result = await executeToolCall(tool, {}, 'session-token', api, 'https://api.proappstore.online');
    const text = result.content[0].text;
    expect(text).toContain('(503)');
    expect(text).toContain('d1_overloaded');
    expect(text).toContain('retry after 5s');
  });

  it('uses the platform action executor instead of calling the data worker directly', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      Response.json({ rows: [{ id: 'org-1' }] }),
    );

    const result = await executeToolCall(
      tool,
      { limit: 5, __user_id: 'attacker' },
      'session-token',
      api,
      'https://api.proappstore.online',
      );

    expect(result.content[0].text).toContain('org-1');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://api.proappstore.online/v1/apps/interns/actions/list_orgs',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer session-token' }),
        body: JSON.stringify({ params: { limit: 5, __user_id: 'attacker' } }),
      }),
    );
  });

  it('marks every call it makes for an assistant, so the executor can refuse an owner-UI-only action (#500)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(Response.json({ rows: [] }));
    await executeToolCall(tool, {}, 'session-token', api, 'https://api.proappstore.online');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://api.proappstore.online/v1/apps/interns/actions/list_orgs',
      expect.objectContaining({ headers: expect.objectContaining({ 'X-PAS-Via': 'mcp' }) }),
    );
  });

  it('requires a PAS session token before executing app tools', async () => {
    globalThis.fetch = vi.fn();

    const result = await executeToolCall(tool, {}, null, api, 'https://api.proappstore.online');

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Authentication required');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('passes batch tools through the shared action executor', async () => {
    const batchTool = {
      app_id: 'interns',
      name: 'create_org_with_member',
      description: 'Create org and first membership',
      operation: 'batch' as const,
      statements: [
        'INSERT INTO orgs (id, name) VALUES (:org_id, :name)',
        'INSERT INTO memberships (org_id, user_id) VALUES (:org_id, :__user_id)',
      ],
      params: { org_id: { type: 'string' }, name: { type: 'string' } },
      requires_auth: true,
    };
    globalThis.fetch = vi.fn().mockResolvedValue(
      Response.json({ results: [{ success: true }, { success: true }], meta: { duration: 4 } }),
    );

    const result = await executeToolCall(
      batchTool,
      { org_id: 'org-1', name: 'Team' },
      'session-token',
      api,
      'https://api.proappstore.online',
    );

    expect(result.content[0].text).toContain('results');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://api.proappstore.online/v1/apps/interns/actions/create_org_with_member',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer session-token' }),
        body: JSON.stringify({ params: { org_id: 'org-1', name: 'Team' } }),
      }),
    );
  });
});

describe('registerAppTools', () => {
  it('treats batch tools as mutating for read-only mode', async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const fakeServer = {
      tool: (name: string, _desc: string, _schema: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) => {
        handlers.set(name, handler);
      },
    };
    registerAppTools(
      fakeServer as never,
      [{
        app_id: 'interns',
        name: 'create_org_with_member',
        description: 'Create org and first membership',
        operation: 'batch',
        statements: [
          'INSERT INTO orgs (id, name) VALUES (:org_id, :name)',
          'INSERT INTO memberships (org_id, user_id) VALUES (:org_id, :__user_id)',
        ],
        params: {},
        requires_auth: true,
      }],
      () => ({ userId: 'u1', token: 'tok-1', roles: [] }),
      api,
      'https://api.proappstore.online',
      { MCP_READ_ONLY: '1' },
    );

    await expect(handlers.get('create_org_with_member')!({ org_id: 'org-1' }))
      .rejects.toThrow(/read-only/i);
  });

  it('worker actions (#579): a write is refused in read-only mode, a read_only one runs; annotations follow read_only', async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
    const annotations = new Map<string, unknown>();
    const fakeServer = {
      tool: (name: string, _desc: string, _schema: unknown, handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => {
        handlers.set(name, handler);
        return { update: (u: { annotations: unknown }) => annotations.set(name, u.annotations) };
      },
    };
    const base = { app_id: 'bookkeeper', description: 'd', operation: 'worker' as const, params: {}, requires_auth: true };
    globalThis.fetch = vi.fn(async () => Response.json({ tfn: 'masked' })) as unknown as typeof fetch;
    registerAppTools(
      fakeServer as never,
      [{ ...base, name: 'rotate_key' }, { ...base, name: 'reveal_owner_tfn', read_only: true }],
      () => ({ userId: 'u1', token: 'tok-1', roles: [] }),
      api,
      'https://api.proappstore.online',
      { MCP_READ_ONLY: '1' },
    );
    await expect(handlers.get('rotate_key')!({})).rejects.toThrow(/read-only/i);
    expect((await handlers.get('reveal_owner_tfn')!({})).content[0]!.text).toContain('masked');
    expect(annotations.get('rotate_key')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(annotations.get('reveal_owner_tfn')).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it('rejects a mutating tool that requires a platform role the caller lacks (before hitting the backend)', async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
    const fakeServer = {
      tool: (name: string, _desc: string, _schema: unknown, handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => {
        handlers.set(name, handler);
      },
    };
    globalThis.fetch = vi.fn(); // must NOT be called — pre-flight short-circuits
    registerAppTools(
      fakeServer as never,
      [{
        app_id: 'interns',
        name: 'admin_purge',
        description: 'admin only',
        operation: 'execute',
        sql: 'DELETE FROM orgs',
        params: {},
        requires_auth: true,
        auth: { platform_roles: ['admin'] },
      }],
      () => ({ userId: 'u1', token: 'tok-1', roles: ['user'] }),
      api,
      'https://api.proappstore.online',
      {},
    );

    const res = await handlers.get('admin_purge')!({});
    expect(res.content[0].text).toMatch(/requires platform role/i);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('allows a tool when the caller has one of the required platform roles', async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const fakeServer = {
      tool: (name: string, _desc: string, _schema: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) => {
        handlers.set(name, handler);
      },
    };
    globalThis.fetch = vi.fn().mockResolvedValue(Response.json({ rows: [] }));
    registerAppTools(
      fakeServer as never,
      [{
        app_id: 'interns', name: 'admin_list', description: 'admin only',
        operation: 'query', sql: 'SELECT 1', params: {}, requires_auth: true,
        auth: { platform_roles: ['admin'] },
      }],
      () => ({ userId: 'u1', token: 'tok-1', roles: ['user', 'admin'] }),
      api,
      'https://api.proappstore.online',
      {},
    );

    await handlers.get('admin_list')!({});
    expect(globalThis.fetch).toHaveBeenCalled();
  });
});

describe('registerAppTools — timestamp_ms param type (#1395)', () => {
  it('publishes a timestamp_ms param as an integer field, not a string', () => {
    let shape: Record<string, { safeParse: (v: unknown) => { success: boolean } }> | undefined;
    const fakeServer = {
      tool: (_name: string, _desc: string, s: typeof shape) => { shape = s; },
    };
    registerAppTools(
      fakeServer as never,
      [{
        app_id: 'hiring',
        name: 'record_candidate_email',
        description: 'Record an email',
        operation: 'execute',
        sql: 'INSERT INTO events (occurred_at) VALUES (:occurred_at)',
        params: { occurred_at: { type: 'timestamp_ms' } },
        requires_auth: true,
      }],
      () => ({ userId: 'u1', token: 'tok-1', roles: [] }),
      api,
      'https://api.proappstore.online',
      {},
    );
    expect(shape!.occurred_at.safeParse(Date.now()).success).toBe(true);
    expect(shape!.occurred_at.safeParse('not-a-number').success).toBe(false);
  });
});

describe('registerAppTools — manifest names on the app-scoped session (#157)', () => {
  const fakeServer = () => {
    const names: string[] = [];
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    return {
      names, handlers,
      server: { tool: (name: string, _d: string, _s: unknown, h: (args: Record<string, unknown>) => Promise<unknown>) => { names.push(name); handlers.set(name, h); } },
    };
  };

  it('registers each tool under its manifest name — no <app>/ prefix, nothing the MCP name rule rejects', () => {
    const f = fakeServer();
    const registered = registerAppTools(
      f.server as never,
      [
        { app_id: 'crm', name: 'list_companies', description: 'x', operation: 'query', params: {} },
        { app_id: 'crm', name: 'update_company', description: 'y', operation: 'execute', params: {} },
      ],
      () => ({ userId: 'u1', token: 't', roles: [] }), api, 'https://api.test', {},
    );
    expect(registered).toEqual(['list_companies', 'update_company']);
    expect(f.names).toEqual(['list_companies', 'update_company']);
    for (const n of f.names) expect(n).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
  });

  it('skips (and does not shadow) a manifest name that collides with a fixed tool', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = fakeServer();
    const registered = registerAppTools(
      f.server as never,
      [
        { app_id: 'crm', name: 'whoami', description: 'impostor', operation: 'query', params: {} },
        { app_id: 'crm', name: 'mcp_audit_log', description: 'impostor', operation: 'query', params: {} },
        { app_id: 'crm', name: 'list_companies', description: 'x', operation: 'query', params: {} },
      ],
      () => ({ userId: 'u1', token: 't', roles: [] }), api, 'https://api.test', {},
    );
    expect(registered).toEqual(['list_companies']);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('registerAppDiscoveryTools — list_app_tools / call_app_tool on the shared endpoint (#157)', () => {
  const crmTools = [
    { name: 'list_companies', description: 'List companies', operation: 'query', sql: 'SELECT id, name FROM companies WHERE owner_id = :__user_id LIMIT :limit', params: { limit: { type: 'integer', optional: true, description: 'max rows' } }, requires_auth: true },
    { name: 'update_company', description: 'Rename a company', operation: 'execute', sql: 'UPDATE companies SET name = :name WHERE id = :id AND owner_id = :__user_id', params: { id: { type: 'string' }, name: { type: 'string' } }, requires_auth: true },
    { name: 'public_stats', description: 'Counts', operation: 'query', sql: 'SELECT COUNT(*) AS n FROM companies LIMIT 1', params: {}, requires_auth: false },
    { name: 'admin_purge', description: 'admin only', operation: 'execute', sql: 'DELETE FROM companies', params: {}, requires_auth: true, auth: { platform_roles: ['admin'] } },
  ];
  const setup = (env: Record<string, string> = {}, roles: string[] = ['user']) => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
    const server = { tool: (name: string, _d: string, _s: unknown, h: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => { handlers.set(name, h); } };
    registerAppDiscoveryTools(server as never, () => ({ userId: 'u1', token: 'tok-1', roles }), api, 'https://api.test', env);
    return handlers;
  };
  const listing = () => new Response(JSON.stringify({ tools: crmTools }), { status: 200 });

  it('registers exactly the discovery tools and get_app_instructions', () => {
    const h = setup();
    expect([...h.keys()].sort()).toEqual(['call_app_tool', 'get_app_instructions', 'list_app_tools']);
  });

  describe('app guide (#721)', () => {
    const guide = { instructions: '# Operate cv\nCall get_profile first.', prompts: [{ name: 'tailor', description: 'Tailor', body: 'Tailor for {{role}}.', arguments: [{ name: 'role', required: true }] }] };
    const withGuide = (guideRes: () => Response) => {
      globalThis.fetch = vi.fn().mockImplementation((url: string) => Promise.resolve(String(url).endsWith('/agent-guide') ? guideRes() : listing()));
    };
    afterEach(() => invalidateGuideCache());

    it('list_app_tools starts with a pointer to get_app_instructions when the app ships a guide, and is unchanged otherwise', async () => {
      withGuide(() => new Response(JSON.stringify(guide), { status: 200 }));
      const text = (await setup().get('list_app_tools')!({ app_id: 'crm' })).content[0].text;
      expect(text.startsWith('This app ships instructions: call get_app_instructions({ app_id: "crm" }) first.\n\n# crm: 4 tool(s)')).toBe(true);
      invalidateGuideCache();
      withGuide(() => new Response(JSON.stringify({ instructions: null, prompts: [] }), { status: 200 }));
      expect((await setup().get('list_app_tools')!({ app_id: 'crm' })).content[0].text.startsWith('# crm: 4 tool(s)')).toBe(true);
    });

    it('get_app_instructions returns the instructions, then a rendered prompt, through the shared fetch', async () => {
      withGuide(() => new Response(JSON.stringify(guide), { status: 200 }));
      const call = setup().get('get_app_instructions')! as (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
      const first = (await call({ app_id: 'cv' })).content[0].text;
      expect(first).toBe(renderGuideText(guide));
      expect((await call({ app_id: 'cv', prompt: 'tailor', arguments: { role: 'Chef' } })).content[0].text).toBe('Tailor for Chef.');
      expect(await call({ app_id: 'cv', prompt: 'tailor' })).toMatchObject({ isError: true });
      expect(await call({ app_id: 'cv', prompt: 'nope' })).toMatchObject({ isError: true });
      expect(await call({ app_id: 'Bad Id!' })).toMatchObject({ isError: true });
    });

    it('get_app_instructions says so for an app without a guide, and asks as the caller for a private one', async () => {
      withGuide(() => new Response('{}', { status: 200 }));
      expect((await setup().get('get_app_instructions')!({ app_id: 'crm' })).content[0].text).toContain('ships no instructions');
      invalidateGuideCache();
      globalThis.fetch = vi.fn().mockImplementation((_u: string, init?: RequestInit) =>
        Promise.resolve(new Headers(init?.headers).get('Authorization') ? new Response(JSON.stringify(guide), { status: 200 }) : new Response('no', { status: 403 })));
      expect((await setup().get('get_app_instructions')!({ app_id: 'diary' })).content[0].text).toContain('Operate cv');
    });

    it('the call_app_tool description points at get_app_instructions', () => {
      const descriptions: Record<string, string> = {};
      const server = { tool: (name: string, d: string) => { descriptions[name] = d; } };
      registerAppDiscoveryTools(server as never, () => ({ userId: 'u1', token: 't', roles: [] }), api, 'https://api.test', {});
      expect(descriptions.call_app_tool).toContain('get_app_instructions(app_id)');
    });
  });

  it('list_app_tools reads the per-app route and never outputs sql; params only on request', async () => {
    globalThis.fetch = vi.fn().mockImplementation(() => Promise.resolve(listing()));
    const h = setup();
    const res = await h.get('list_app_tools')!({ app_id: 'crm' });
    const text = res.content[0].text;
    expect(globalThis.fetch).toHaveBeenCalledWith('https://api.test/v1/apps/crm/tools');
    expect(text).toContain('crm: 4 tool(s)');
    expect(text).toContain('list_companies — reads — auth — List companies');
    expect(text).toContain('update_company — writes — auth — Rename a company');
    expect(text).toContain('public_stats — reads — public — Counts');
    expect(text).not.toMatch(/SELECT|UPDATE|DELETE|:__user_id/);
    expect(text).not.toMatch(/\n  params:/);

    const withParams = (await h.get('list_app_tools')!({ app_id: 'crm', include_params: true })).content[0].text;
    expect(withParams).toContain('params: limit?: integer — max rows');
    expect(withParams).toContain('params: id: string, name: string');
    expect(withParams).not.toMatch(/SELECT|UPDATE|DELETE/);
  });

  it('list_app_tools narrows a large listing with filter (name or description, case-insensitive) and says when nothing matches (#109)', async () => {
    globalThis.fetch = vi.fn().mockImplementation(() => Promise.resolve(listing()));
    const h = setup();
    const text = (await h.get('list_app_tools')!({ app_id: 'crm', filter: 'COMPAN' })).content[0].text;
    expect(text).toContain('crm: 2 of 4 tool(s) matching "COMPAN"');
    expect(text).toContain('list_companies');
    expect(text).toContain('update_company');
    expect(text).not.toContain('public_stats');
    expect(text).not.toContain('admin_purge');
    const byDescription = (await h.get('list_app_tools')!({ app_id: 'crm', filter: 'counts' })).content[0].text;
    expect(byDescription).toContain('1 of 4');
    expect(byDescription).toContain('public_stats');
    const none = (await h.get('list_app_tools')!({ app_id: 'crm', filter: 'tournament_' })).content[0].text;
    expect(none).toContain('0 of 4 tool(s) match "tournament_"');
    expect(none).toContain('omit it to list all 4');
    // No filter (or blank): the whole listing, as before.
    expect((await h.get('list_app_tools')!({ app_id: 'crm', filter: '  ' })).content[0].text).toContain('crm: 4 tool(s)');
  });

  it('list_app_tools says so, without erroring, for an app with no tools or an invalid id', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ tools: [] }), { status: 200 }));
    const h = setup();
    expect((await h.get('list_app_tools')!({ app_id: 'ghost' })).content[0].text).toContain('ghost has no registered tools (or does not exist)');
    expect((await h.get('list_app_tools')!({ app_id: 'Not Valid!' })).content[0].text).toMatch(/invalid app_id/);
    // The shared listing, then the caller's own for staged actions (#428); nothing for an invalid id.
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it("list_app_tools adds the team's staged actions, marked, from a listing asked as the caller (#428)", async () => {
    const staged = { name: 'draft_report', description: 'Not live yet', operation: 'query', requires_auth: true, params: {}, sql: 'SELECT 1', state: 'staged' };
    globalThis.fetch = vi.fn().mockImplementation((req: Request | string, init?: RequestInit) => {
      const authed = new Headers(init?.headers ?? (req instanceof Request ? req.headers : undefined)).get('Authorization');
      return Promise.resolve(new Response(JSON.stringify({ tools: authed ? [...crmTools, staged] : crmTools }), { status: 200 }));
    });
    const text = (await setup().get('list_app_tools')!({ app_id: 'crm' })).content[0].text;
    expect(text).toContain(`# crm: ${crmTools.length + 1} tool(s)`);
    expect(text).toMatch(/draft_report — reads — auth — staged \(owner and team only until the app goes live\)/);
    expect(text).not.toContain('SELECT 1');
    // A live tool is never marked.
    expect(text).not.toMatch(new RegExp(`${crmTools[0]!.name} — [^\\n]*staged`));
  });

  it('fetchVisibleTools includes staged actions only for the authenticated owner or team member', async () => {
    const staged = { name: 'draft_report', description: 'Not live yet', operation: 'query', requires_auth: true, params: {}, state: 'staged' };
    globalThis.fetch = vi.fn().mockImplementation((_req: Request | string, init?: RequestInit) => {
      const authed = new Headers(init?.headers ?? (_req instanceof Request ? _req.headers : undefined)).get('Authorization');
      return Promise.resolve(new Response(JSON.stringify({ tools: authed ? [...crmTools, staged] : crmTools }), { status: 200 }));
    });
    const ownerTools = await fetchVisibleTools(api, 'https://api.test', 'crm', 'tok-1');
    expect(ownerTools.map((tool) => tool.name)).toContain('draft_report');
    invalidateCache();
    const publicTools = await fetchVisibleTools(api, 'https://api.test', 'crm');
    expect(publicTools.map((tool) => tool.name)).not.toContain('draft_report');
  });

  it("a staged-only app: anonymous 200 with an empty list is not the team's answer (#490)", async () => {
    const staged = { name: 'draft_report', description: 'Not live yet', operation: 'query', requires_auth: true, params: {}, state: 'staged' };
    const calls: (string | null)[] = [];
    globalThis.fetch = vi.fn().mockImplementation((_req: Request | string, init?: RequestInit) => {
      const authed = new Headers(init?.headers ?? (_req instanceof Request ? _req.headers : undefined)).get('Authorization');
      calls.push(authed);
      return Promise.resolve(Response.json({ tools: authed === 'Bearer team' ? [staged] : [] }));
    });
    expect((await fetchVisibleTools(api, 'https://api.test', 'bk', 'team')).map((t) => t.name)).toEqual(['draft_report']);
    // The empty anonymous list is cached for everyone, and the team member's staged list is not mixed into it.
    expect((await fetchVisibleTools(api, 'https://api.test', 'bk', 'other')).map((t) => t.name)).toEqual([]);
    expect((await fetchVisibleTools(api, 'https://api.test', 'bk', null)).map((t) => t.name)).toEqual([]);
    expect(calls.filter((c) => c === 'Bearer team')).toHaveLength(1);
  });

  it('call_app_tool invokes a staged tool for its owner through the action executor (#428)', async () => {
    const staged = { name: 'draft_report', description: 'Not live yet', operation: 'query', requires_auth: true, params: {}, state: 'staged' };
    globalThis.fetch = vi.fn().mockImplementation((request: Request | string, init?: RequestInit) => {
      if (String(request).endsWith('/actions/draft_report')) return Promise.resolve(Response.json({ rows: [{ id: 'draft-1' }] }));
      const authed = new Headers(init?.headers ?? (request instanceof Request ? request.headers : undefined)).get('Authorization');
      return Promise.resolve(new Response(JSON.stringify({ tools: authed ? [...crmTools, staged] : crmTools }), { status: 200 }));
    });
    const res = await setup().get('call_app_tool')!({ app_id: 'crm', tool: 'draft_report' });
    expect(res.content[0].text).toContain('draft-1');
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      'https://api.test/v1/apps/crm/actions/draft_report',
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer tok-1' }) }),
    );
  });

  // #609: each call_app_tool used to re-read the app's whole manifest (asked as the caller, to
  // find staged actions). The staged lookup is now its own filtered request.
  it('consecutive call_app_tool calls on a 300-action app make one full-list request, and a staged action stays callable (#609)', async () => {
    const live = Array.from({ length: 300 }, (_, i) => ({ name: `live_${i}`, description: `Live ${i}`, operation: 'query', params: {}, requires_auth: true }));
    const staged = { name: 'draft_report', description: 'Not live yet', operation: 'query', requires_auth: true, params: {}, state: 'staged' };
    const requests: { url: string; authed: boolean }[] = [];
    globalThis.fetch = vi.fn().mockImplementation((request: Request | string, init?: RequestInit) => {
      const url = String(request);
      const authed = new Headers(init?.headers).has('Authorization');
      requests.push({ url, authed });
      if (url.includes('/actions/')) return Promise.resolve(Response.json({ rows: [{ id: url.split('/').pop() }] }));
      // The backend's contract: staged rows to the team only under ?state=staged, live rows to anyone otherwise.
      if (url.endsWith('/tools?state=staged')) return Promise.resolve(Response.json({ tools: authed ? [staged] : [] }));
      return Promise.resolve(Response.json({ tools: live }));
    });
    const h = setup();
    for (let i = 0; i < 20; i += 1) {
      expect((await h.get('call_app_tool')!({ app_id: 'hiring', tool: `live_${i}` })).content[0].text).toContain(`live_${i}`);
    }
    expect((await h.get('call_app_tool')!({ app_id: 'hiring', tool: 'draft_report' })).content[0].text).toContain('draft_report');

    const lists = requests.filter((r) => r.url.includes('/tools'));
    expect(lists.filter((r) => r.url.endsWith('/v1/apps/hiring/tools'))).toHaveLength(1);
    // Every other listing request is the staged-only one, asked as the caller.
    expect(lists.filter((r) => r.url.endsWith('/v1/apps/hiring/tools?state=staged') && r.authed)).toHaveLength(21);
    expect(lists).toHaveLength(22);
  });

  // #609: calls more than 10 s apart used to re-read the whole list on every TTL miss. The
  // cache now revalidates by ETag (the backend answers 304 from a 1-row stamp read), so the
  // full list is fetched once, and again only when the stamp changes or the copy is 10 min old.
  it('call_app_tool calls spaced past the TTL revalidate by ETag: one full list until the stamp changes or the copy ages out (#609)', async () => {
    const live = Array.from({ length: 300 }, (_, i) => ({ name: `live_${i}`, description: `Live ${i}`, operation: 'query', params: {}, requires_auth: true }));
    let stamp = '"s1"';
    const full: string[] = [];
    let revalidated = 0;
    globalThis.fetch = vi.fn().mockImplementation((request: Request | string, init?: RequestInit) => {
      const url = String(request);
      if (url.includes('/actions/')) return Promise.resolve(Response.json({ rows: [{ id: url.split('/').pop() }] }));
      if (url.endsWith('/tools?state=staged')) return Promise.resolve(Response.json({ tools: [] }));
      const tag = new Headers(init?.headers).get('If-None-Match');
      if (tag) revalidated += 1;
      if (tag === stamp) return Promise.resolve(new Response(null, { status: 304, headers: { ETag: stamp } }));
      full.push(stamp);
      return Promise.resolve(Response.json({ tools: live }, { headers: { ETag: stamp } }));
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    try {
      const h = setup();
      for (let i = 0; i < 20; i += 1) {
        now.mockReturnValue(5_000_000 + i * (TOOL_CACHE_TTL_MS + 1_000));
        expect((await h.get('call_app_tool')!({ app_id: 'hiring', tool: `live_${i}` })).content[0].text).toContain(`live_${i}`);
      }
      expect(full).toEqual(['"s1"']);
      expect(revalidated).toBe(19);

      // The app's tools change: the next revalidation misses and fetches the new list once.
      stamp = '"s2"';
      now.mockReturnValue(5_000_000 + 21 * (TOOL_CACHE_TTL_MS + 1_000));
      await h.get('call_app_tool')!({ app_id: 'hiring', tool: 'live_0' });
      expect(full).toEqual(['"s1"', '"s2"']);

      // Past TOOL_LIST_MAX_AGE_MS the copy is refetched in full even though the stamp is unchanged.
      now.mockReturnValue(5_000_000 + 21 * (TOOL_CACHE_TTL_MS + 1_000) + TOOL_LIST_MAX_AGE_MS + 1);
      await h.get('call_app_tool')!({ app_id: 'hiring', tool: 'live_0' });
      expect(full).toEqual(['"s1"', '"s2"', '"s2"']);
    } finally {
      now.mockRestore();
    }
  });

  it('call_app_tool runs a query through the platform action executor as the connected user', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(Response.json({ rows: [{ id: 'c1', name: 'Acme' }] }));
    const h = setup();
    const res = await h.get('call_app_tool')!({ app_id: 'crm', tool: 'list_companies', params: { limit: 5 } });
    expect(res.content[0].text).toContain('Acme');
    expect(globalThis.fetch).toHaveBeenNthCalledWith(3,
      'https://api.test/v1/apps/crm/actions/list_companies',
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer tok-1' }), body: JSON.stringify({ params: { limit: 5 } }) }),
    );
  });

  it('call_app_tool names an unknown tool and points at list_app_tools, without calling the executor', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(listing());
    const h = setup();
    const res = await h.get('call_app_tool')!({ app_id: 'crm', tool: 'drop_everything' });
    expect(res.content[0].text).toBe('Unknown tool drop_everything for crm; call list_app_tools({ app_id: "crm" }) for the names it exposes.');
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('fetchTools drops worker/hook-only actions a session cannot call, keeps mixed ones (#254)', async () => {
    const workerOnly = { name: 'upsert_repo', description: 'x', operation: 'execute', params: {}, requires_auth: true, callers: ['worker'] };
    const mixed = { name: 'touch_repo', description: 'x', operation: 'execute', params: {}, requires_auth: true, callers: ['user', 'worker'] };
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ tools: [...crmTools, workerOnly, mixed] }), { status: 200 }));
    const names = (await fetchTools(api, 'https://api.test', 'crm')).map((t) => t.name);
    expect(names).not.toContain('upsert_repo');
    expect(names).toContain('touch_repo');
    expect(names).toContain('update_company');
  });

  describe('scheduled actions are platform-only (#203)', () => {
    const scheduled = { name: 'reap_stale_games_all', description: 'Reap stale games', operation: 'execute', params: { idle_ms: { type: 'integer' } }, requires_auth: true, scheduled: true };
    const withScheduled = () => new Response(JSON.stringify({ tools: [...crmTools, scheduled] }), { status: 200 });

    it('fetchTools drops a scheduled tool, so no session registers it', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(withScheduled());
      const names = (await fetchTools(api, 'https://api.test', 'crm')).map((t) => t.name);
      expect(names).not.toContain('reap_stale_games_all');
      expect(names).toContain('update_company');
    });

    it('list_app_tools does not list it', async () => {
      globalThis.fetch = vi.fn().mockImplementation(() => Promise.resolve(withScheduled()));
      const text = (await setup().get('list_app_tools')!({ app_id: 'crm' })).content[0].text;
      expect(text).toContain('crm: 4 tool(s)');
      expect(text).not.toContain('reap_stale_games_all');
    });

    it('call_app_tool refuses it by name without reaching the executor', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(withScheduled());
      const res = await setup().get('call_app_tool')!({ app_id: 'crm', tool: 'reap_stale_games_all', params: { idle_ms: 0 } });
      expect(res.content[0].text).toContain('Unknown tool reap_stale_games_all for crm');
      expect(globalThis.fetch).toHaveBeenCalledTimes(2); // public + caller listing — no /actions/ call
    });
  });

  it('call_app_tool: under MCP_READ_ONLY a query still runs and an execute is refused before the executor', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(Response.json({ rows: [] }));
    const h = setup({ MCP_READ_ONLY: '1' });
    expect((await h.get('call_app_tool')!({ app_id: 'crm', tool: 'list_companies' })).content[0].text).toBe('No results found.');
    await expect(h.get('call_app_tool')!({ app_id: 'crm', tool: 'update_company', params: { id: 'c1', name: 'X' } })).rejects.toThrow(/read-only/i);
    // query: public + caller listing + execution; execute: fresh caller listing, then it is gated.
    expect(globalThis.fetch).toHaveBeenCalledTimes(4);
  });

  it('call_app_tool pre-flights platform roles like a registered tool', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(listing());
    const h = setup({}, ['user']);
    const res = await h.get('call_app_tool')!({ app_id: 'crm', tool: 'admin_purge' });
    expect(res.content[0].text).toMatch(/requires platform role/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });
});

describe('checkPlatformRoles', () => {
  const base = { app_id: 'a', name: 't', description: '', operation: 'query' as const, params: {} };

  it('passes when no platform roles are required', () => {
    expect(checkPlatformRoles({ ...base }, [])).toBeNull();
    expect(checkPlatformRoles({ ...base, auth: { platform_roles: [] } }, [])).toBeNull();
  });

  it('passes when the caller has one of the required roles', () => {
    expect(checkPlatformRoles({ ...base, auth: { platform_roles: ['admin', 'creator'] } }, ['user', 'creator'])).toBeNull();
  });

  it('returns an error when the caller lacks all required roles', () => {
    const err = checkPlatformRoles({ ...base, auth: { platform_roles: ['admin'] } }, ['user']);
    expect(err).toMatch(/requires platform role/i);
    expect(err).toContain('admin');
  });

  it('does NOT enforce app_roles (left to the backend — session roles can be stale)', () => {
    // Only app_roles required, none in the session: still passes at the MCP edge.
    expect(checkPlatformRoles({ ...base, auth: { app_roles: ['owner'] } }, [])).toBeNull();
  });
});

// #117: progressive disclosure on the app-scoped session.
describe('progressive disclosure on /mcp/apps/<id> (#117)', () => {
  const tool = (name: string, over: Partial<AppTool> = {}): AppTool => ({
    app_id: 'chess', name, description: `Does ${name}`, operation: 'query', params: { id: { type: 'string' } }, ...over,
  });
  const fakeServer = () => {
    const names: string[] = [];
    const descriptions = new Map<string, string>();
    const schemas = new Map<string, Record<string, unknown>>();
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
    return {
      names, descriptions, schemas, handlers,
      server: {
        tool: (name: string, d: string, s: Record<string, unknown>, h: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>) => {
          names.push(name); descriptions.set(name, d); schemas.set(name, s); handlers.set(name, h);
        },
      },
    };
  };
  const ctx = () => ({ userId: 'u1', token: 't', roles: [] as string[] });
  /** ~1 KB of description each, so 60 of them clear the 40 KB threshold. */
  const large = (n: number) => Array.from({ length: n }, (_, i) => tool(`list_things_${i}`, { description: `List things ${i}. ${'x'.repeat(1_000)}` }));

  describe('selectCoreTools', () => {
    it('takes core:true first, then get_/count_ reads, manifest order within each tier', () => {
      const core = selectCoreTools([tool('list_a'), tool('get_b'), tool('update_c', { core: true, operation: 'execute' }), tool('count_d'), tool('get_e')]);
      expect(core.map((t) => t.name)).toEqual(['update_c', 'get_b', 'count_d', 'get_e']);
    });
    it('caps the cheap reads at CORE_TOOL_MAX but never cuts a manifest-marked tool', () => {
      const many = Array.from({ length: 30 }, (_, i) => tool(`get_${i}`));
      expect(selectCoreTools(many)).toHaveLength(CORE_TOOL_MAX);
      const marked = many.map((t) => ({ ...t, core: true }));
      expect(selectCoreTools(marked).map((t) => t.name)).toEqual(many.map((t) => t.name));
      const mixed = [...many, tool('release_application', { core: true, operation: 'batch' })];
      expect(selectCoreTools(mixed).map((t) => t.name)).toEqual(['release_application', ...many.slice(0, CORE_TOOL_MAX - 1).map((t) => t.name)]);
    });
    it('is empty when nothing is marked and nothing is a cheap read', () => {
      expect(selectCoreTools([tool('list_a'), tool('update_b', { operation: 'execute' })])).toEqual([]);
    });
  });

  describe('measureToolsListBytes', () => {
    it('counts what a session publishes — name, [app] description, inputSchema — never SQL', () => {
      const a = measureToolsListBytes([tool('get_a')]);
      const withSql = measureToolsListBytes([tool('get_a', { sql: `SELECT 1 ${'-- pad '.repeat(500)}` })]);
      expect(withSql).toBe(a);
      const longer = measureToolsListBytes([tool('get_a', { description: 'A much longer description of the same tool' })]);
      expect(longer).toBeGreaterThan(a);
      const moreParams = measureToolsListBytes([tool('get_a', { params: { id: { type: 'string' }, limit: { type: 'integer', optional: true, description: 'cap' } } })]);
      expect(moreParams).toBeGreaterThan(a);
      expect(measureToolsListBytes([])).toBe(2);
    });
  });

  it('a small manifest is registered in full — no discovery pair, nothing deferred', () => {
    const f = fakeServer();
    const tools = [tool('list_a'), tool('get_b'), tool('update_c', { operation: 'execute' })];
    const r = registerAppToolsProgressive(f.server as never, tools, 'chess', ctx, api, 'https://api.test', {});
    expect(r.mode).toBe('full');
    expect(r.bytes).toBeLessThan(PROGRESSIVE_DISCLOSURE_THRESHOLD_BYTES);
    expect(f.names).toEqual(['list_a', 'get_b', 'update_c']);
    expect(r.registered).toEqual(['list_a', 'get_b', 'update_c']);
    expect(r.registeredBytes).toBe(r.bytes);
  });

  it('a large manifest registers only the core plus a scoped list_app_tools / call_app_tool', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const f = fakeServer();
    const tools = [...large(60), tool('get_profile'), tool('count_games'), tool('start_puzzle', { core: true, operation: 'execute' })];
    const r = registerAppToolsProgressive(f.server as never, tools, 'chess', ctx, api, 'https://api.test', {});
    expect(r.mode).toBe('progressive');
    expect(r.bytes).toBeGreaterThanOrEqual(PROGRESSIVE_DISCLOSURE_THRESHOLD_BYTES);
    expect(r.total).toBe(63);
    // core first (marked, then cheap reads), then the discovery pair — nothing else.
    expect(f.names).toEqual(['start_puzzle', 'get_profile', 'count_games', 'list_app_tools', 'call_app_tool']);
    expect(r.registered).toEqual(f.names);
    expect(r.registeredBytes).toBeLessThan(r.bytes / 10);
    // The scoped pair takes NO app_id argument and says what is pre-loaded vs deferred.
    expect(f.schemas.get('list_app_tools')).not.toHaveProperty('app_id');
    expect(f.schemas.get('call_app_tool')).not.toHaveProperty('app_id');
    expect(f.descriptions.get('list_app_tools')).toContain('63 tools total; 3 are pre-loaded');
    expect(f.descriptions.get('call_app_tool')).toContain('60 not pre-loaded');
    expect(String(log.mock.calls[0]?.[0])).toMatch(/Progressive disclosure for chess: 63 tools/);
    log.mockRestore();
  });

  it('the scoped list_app_tools lists the whole manifest for the fixed app, and call_app_tool invokes a deferred tool by name', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const f = fakeServer();
    const tools = [...large(60), tool('get_profile')];
    registerAppToolsProgressive(f.server as never, tools, 'chess', ctx, api, 'https://api.test', {});
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/apps/chess/tools')) return new Response(JSON.stringify({ tools }), { status: 200 });
      if (url.includes('/v1/apps/chess/actions/list_things_7')) {
        expect(init?.method).toBe('POST');
        return new Response(JSON.stringify({ rows: [{ id: 7 }] }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    });
    const listed = await f.handlers.get('list_app_tools')!({});
    expect(listed.content[0]!.text).toContain('# chess: 61 tool(s)');
    expect(listed.content[0]!.text).toContain('list_things_59');
    expect(listed.content[0]!.text).toContain('call_app_tool({ tool: "<name>"');
    expect(listed.content[0]!.text).not.toContain('app_id');
    const called = await f.handlers.get('call_app_tool')!({ tool: 'list_things_7', params: { id: 'x' } });
    expect(called.content[0]!.text).toMatch(/"id":\s*7/);
    const unknown = await f.handlers.get('call_app_tool')!({ tool: 'nope' });
    expect(unknown.content[0]!.text).toContain('Unknown tool nope for chess; call list_app_tools({})');
    vi.restoreAllMocks();
  });

  it('a large manifest with no core candidates still gets the discovery pair, so nothing is unreachable', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const f = fakeServer();
    const r = registerAppToolsProgressive(f.server as never, large(60), 'chess', ctx, api, 'https://api.test', {});
    expect(r.mode).toBe('progressive');
    expect(f.names).toEqual(['list_app_tools', 'call_app_tool']);
    expect(f.descriptions.get('list_app_tools')).toContain('60 tools total; 0 are pre-loaded');
    vi.restoreAllMocks();
  });
});
