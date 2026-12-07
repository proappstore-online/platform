import { describe, expect, it, vi } from 'vitest';
import { defineAppWorker, emailEventOf, hookBody, pasClient, type AppWorkerEnv } from './worker.js';

// #254: defineAppWorker dispatches the platform's envelope and binds every PAS
// call to the worker token and the invocation id `<event id>:<attempt>`.

function envWithPas() {
  const pas = {
    actions: { call: vi.fn(async () => ({ meta: { changes: 1 } })), batch: vi.fn(async () => []) },
    secrets: { get: vi.fn(async () => 'v') },
    storage: { put: vi.fn(async () => ({ key: 'k', size: 1 })), get: vi.fn(async () => null), signUrl: vi.fn(async () => ({ url: '/v1/apps/demo/media/k?exp=1&sig=ab', expires_at: 1 })) },
    log: vi.fn(async () => true),
    rooms: { publish: vi.fn(async () => ({ delivered: 2 })) },
    apps: { query: vi.fn(async () => ({ rows: [{ id: 'j1' }], meta: {} })) },
    mail: { send: vi.fn(async () => ({ id: 's1', status: 'accepted' })), get: vi.fn(async () => ({ id: 's1' })), identities: vi.fn(async () => []) },
    connectors: { token: vi.fn(async () => null), googleCalendar: vi.fn(async () => ({ connected: false })) },
  };
  return { pas, env: { PAS: pas, PAS_WORKER_TOKEN: 'tok', APP_ID: 'demo' } as unknown as AppWorkerEnv };
}
const envelope = (type: string, extra: Record<string, unknown> = {}) =>
  new Request('https://w/', { method: 'POST', body: JSON.stringify({ v: 1, id: 'e9', app_id: 'demo', type, name: 'sync', attempt: 2, issued_at: 5, payload: { a: 1 }, ...extra }) });

describe('pas.storage.signUrl (#715)', () => {
  it('binds the key and lifetime to the worker token and the running invocation, never to a caller grant', async () => {
    const { env, pas } = envWithPas();
    const p = pasClient(env, { id: 'e1', attempt: 1 });
    expect(await p.storage.signUrl('lessons/a.mp4', { expiresIn: 120 })).toEqual({ url: '/v1/apps/demo/media/k?exp=1&sig=ab', expires_at: 1 });
    expect(pas.storage.signUrl).toHaveBeenLastCalledWith('lessons/a.mp4', { expiresIn: 120 }, { token: 'tok', invocation: 'e1:1' });
    await p.storage.signUrl('lessons/a.mp4');
    expect(pas.storage.signUrl).toHaveBeenLastCalledWith('lessons/a.mp4', {}, { token: 'tok', invocation: 'e1:1' });
  });
});

describe('pas.email (#566)', () => {
  it('binds send, get and identities to the bare ctx, even with a caller grant, over the platform `mail` binding', async () => {
    const { env, pas } = envWithPas();
    const p = pasClient(env, { id: 'e1', attempt: 1 }, { sub: 'user' });
    const input = { identity: 'careers@betabuilders.org', to: 'a@example.com', subject: 'Hi', text: 'Hello', idempotencyKey: 'k1' };
    expect(await p.email.send(input)).toEqual({ id: 's1', status: 'accepted' });
    expect(pas.mail.send).toHaveBeenCalledWith(input, { token: 'tok', invocation: 'e1:1' });
    await p.email.get('s1');
    expect(pas.mail.get).toHaveBeenCalledWith('s1', { token: 'tok', invocation: 'e1:1' });
    await p.email.identities();
    expect(pas.mail.identities).toHaveBeenCalledWith({ token: 'tok', invocation: 'e1:1' });
  });

  it('emailEventOf parses a pas.email.* hook body and ignores any other hook', async () => {
    const { env } = envWithPas();
    let seen: unknown = 'unset';
    let other: unknown = 'unset';
    const body = JSON.stringify({ type: 'pas.email.bounced', id: 'ev1', sendId: 's1', suppressed: true });
    await defineAppWorker({ webhook: (e) => { seen = emailEventOf(e); } }).fetch(envelope('hook', { name: 'pas.email.bounced', payload: { headers: {}, body } }), env, {});
    await defineAppWorker({ webhook: (e) => { other = emailEventOf(e); } }).fetch(envelope('hook', { name: 'github', payload: { headers: {}, body } }), env, {});
    expect(seen).toMatchObject({ type: 'pas.email.bounced', id: 'ev1', suppressed: true });
    expect(other).toBeNull();
  });
});

describe('defineAppWorker (#254)', () => {
  it('runs scheduled for a schedule event with the event and a bound client', async () => {
    const { env, pas } = envWithPas();
    const scheduled = vi.fn(async (_e, p) => { await p.actions.call('upsert', { id: 1 }); });
    const res = await defineAppWorker({ scheduled }).fetch(envelope('schedule'), env, {});
    expect(res.status).toBe(200);
    expect(scheduled.mock.calls[0]![0]).toEqual({ id: 'e9', type: 'schedule', name: 'sync', attempt: 2, issuedAt: 5, payload: { a: 1 } });
    expect(pas.actions.call).toHaveBeenCalledWith('upsert', { id: 1 }, { token: 'tok', invocation: 'e9:2' });
  });

  it('runs webhook for a hook event; answers 501 without a handler and 400 for a bad body', async () => {
    const { env } = envWithPas();
    const webhook = vi.fn();
    expect((await defineAppWorker({ webhook }).fetch(envelope('hook'), env, {})).status).toBe(200);
    expect(webhook).toHaveBeenCalledTimes(1);
    expect((await defineAppWorker({ webhook }).fetch(envelope('schedule'), env, {})).status).toBe(501);
    // http events (#260) without a fetch handler are a missing route.
    expect((await defineAppWorker({}).fetch(envelope('http'), env, {})).status).toBe(404);
    expect((await defineAppWorker({ webhook }).fetch(new Request('https://w/', { method: 'POST', body: '{' }), env, {})).status).toBe(400);
  });

  it('a throwing handler is a 500 carrying its message', async () => {
    const { env } = envWithPas();
    const res = await defineAppWorker({ scheduled: () => { throw new Error('upstream 502'); } }).fetch(envelope('schedule'), env, {});
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('upstream 502');
  });
});

describe('pasClient', () => {
  it('Google connector forwards the caller grant for consent and the invocation for scheduled reads', async () => {
    const { env, pas } = envWithPas();
    const user = pasClient(env, { id: 'request', attempt: 1 }, 'signed-caller');
    await user.connectors.googleCalendar('calendar', { operation: 'start', callback_path: '/callback', return_to: '/settings' });
    expect(pas.connectors.googleCalendar).toHaveBeenLastCalledWith('calendar', { operation: 'start', callback_path: '/callback', return_to: '/settings' }, { token: 'tok', invocation: 'request:1', as: 'signed-caller' });
    const scheduled = pasClient(env, { id: 'schedule', attempt: 2 });
    await scheduled.connectors.googleCalendar('calendar', { operation: 'events', grant_id: 'grant' });
    expect(pas.connectors.googleCalendar).toHaveBeenLastCalledWith('calendar', { operation: 'events', grant_id: 'grant' }, { token: 'tok', invocation: 'schedule:2' });
  });
  it('passes the token and invocation on every namespace', async () => {
    const { env, pas } = envWithPas();
    const p = pasClient(env, { id: 'e1', attempt: 1 });
    const ctx = { token: 'tok', invocation: 'e1:1' };
    await p.actions.batch([{ name: 'a' }]);
    await p.secrets.get('S');
    await p.storage.put('k', 'v');
    await p.storage.get('k');
    await p.log('info', 'hi', { n: 1 });
    expect(pas.actions.batch).toHaveBeenCalledWith([{ name: 'a' }], ctx);
    expect(pas.secrets.get).toHaveBeenCalledWith('S', ctx);
    expect(pas.storage.put).toHaveBeenCalledWith('k', 'v', {}, ctx);
    expect(pas.storage.get).toHaveBeenCalledWith('k', ctx);
    expect(pas.log).toHaveBeenCalledWith('info', 'hi', { n: 1 }, ctx);
  });

  // #599: another app's public action is anonymous: the bare ctx, never a caller grant; params default to {}.
  it('apps.query passes the app, action, params and the bare ctx, even with a caller grant', async () => {
    const { env, pas } = envWithPas();
    const p = pasClient(env, { id: 'e1', attempt: 1 }, 'grant');
    expect(await p.apps.query('hiring', 'list_syndication_feed', { limit: 5 })).toEqual({ rows: [{ id: 'j1' }], meta: {} });
    expect(pas.apps.query).toHaveBeenCalledWith('hiring', 'list_syndication_feed', { limit: 5 }, { token: 'tok', invocation: 'e1:1' });
    await p.apps.query('hiring', 'feed');
    expect(pas.apps.query).toHaveBeenLastCalledWith('hiring', 'feed', {}, { token: 'tok', invocation: 'e1:1' });
  });

  // #351: a publish carries the worker token and invocation, never a caller grant (it is always system:worker).
  it('rooms.publish passes the room, the data and the bare ctx, even with a caller grant', async () => {
    const { env, pas } = envWithPas();
    const p = pasClient(env, { id: 'e1', attempt: 1 }, 'grant');
    expect(await p.rooms.publish('user:gh:1', { kind: 'door_updated', id: 'd1' })).toEqual({ delivered: 2 });
    expect(pas.rooms.publish).toHaveBeenCalledWith('user:gh:1', { kind: 'door_updated', id: 'd1' }, { token: 'tok', invocation: 'e1:1' });
  });

  it('refuses to run without a PAS binding', () => {
    expect(() => pasClient({}, { id: 'e', attempt: 1 })).toThrow(/no PAS binding/);
  });
});

describe('hook events (#256)', () => {
  it('hand the handler the exact body bytes and the allowlisted headers', async () => {
    const { env } = envWithPas();
    const webhook = vi.fn();
    const req = new Request('https://w/', { method: 'POST', body: JSON.stringify({
      v: 1, id: 'h1', type: 'hook', name: 'github', attempt: 1, issued_at: 1,
      payload: { headers: { 'x-github-event': 'push' }, body: '/wAQ', body_encoding: 'base64' },
    }) });
    expect((await defineAppWorker({ webhook }).fetch(req, env, {})).status).toBe(200);
    const event = webhook.mock.calls[0]![0];
    expect(event.hook.headers).toEqual({ 'x-github-event': 'push' });
    expect([...event.hook.body]).toEqual([0xff, 0x00, 0x10]);
  });

  it('hookBody decodes utf8 and base64', () => {
    expect(new TextDecoder().decode(hookBody({ body: '{"a":1}', body_encoding: 'utf8' }))).toBe('{"a":1}');
    expect([...hookBody({ body: '/wAQ', body_encoding: 'base64' })]).toEqual([0xff, 0x00, 0x10]);
    expect(hookBody({})).toEqual(new Uint8Array());
  });
});

describe('http events (#260)', () => {
  const httpEnvelope = (payload: Record<string, unknown>, caller: unknown = { grant_id: 'g', user_id: 'gh:42', roles: ['user'], exp: 9, sig: 's' }) =>
    new Request('https://w/', { method: 'POST', body: JSON.stringify({ v: 1, id: 'r1', type: 'http', attempt: 1, issued_at: 1, caller, payload }) });

  it('rebuild a standard Request (method, path, query, headers, exact body) and run actions as the caller', async () => {
    const { env, pas } = envWithPas();
    let seen: { method: string; url: string; type: string | null; bytes: number[] } | null = null;
    const res = await defineAppWorker({
      async fetch(request, p) {
        seen = { method: request.method, url: request.url, type: request.headers.get('content-type'), bytes: [...new Uint8Array(await request.arrayBuffer())] };
        await p.actions.call('my_rows');
        await p.log('info', 'hi');
        return Response.json({ ok: true }, { status: 201 });
      },
    }).fetch(httpEnvelope({ method: 'POST', path: '/v1/rows', query: 'a=1', headers: { 'content-type': 'application/octet-stream' }, body: '/wAQ', body_encoding: 'base64' }), env, {});
    expect(res.status).toBe(201);
    expect(seen).toEqual({ method: 'POST', url: 'https://demo.proappstore.online/v1/rows?a=1', type: 'application/octet-stream', bytes: [0xff, 0x00, 0x10] });
    const caller = { grant_id: 'g', user_id: 'gh:42', roles: ['user'], exp: 9, sig: 's' };
    expect(pas.actions.call).toHaveBeenCalledWith('my_rows', {}, { token: 'tok', invocation: 'r1:1', as: caller });
    // Only actions carry the grant.
    expect(pas.log).toHaveBeenCalledWith('info', 'hi', undefined, { token: 'tok', invocation: 'r1:1' });
  });

  it('answers 404 when the worker has no fetch handler; a GET carries no body', async () => {
    const { env } = envWithPas();
    expect((await defineAppWorker({}).fetch(httpEnvelope({ method: 'GET', path: '/' }), env, {})).status).toBe(404);
    const res = await defineAppWorker({ fetch: (r) => new Response(r.method) }).fetch(httpEnvelope({ method: 'GET', path: '/x', body: 'ignored', body_encoding: 'utf8' }), env, {});
    expect(await res.text()).toBe('GET');
  });
});
