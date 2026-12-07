import { SELF, env, fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BASE, mockNetwork, resetTables, seedApp, seedUser, session } from './helpers';

/**
 * #714: single byte ranges on public downloads, against real R2 and D1 (workerd).
 * The object is 256 synthetic bytes whose value is their index: no media, no live data.
 */
const KEY = 'rangeapp/_public/clip.bin';
const URL_ = `${BASE}/v1/apps/rangeapp/public/clip.bin`;
const BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);
const read = async (res: Response) => [...new Uint8Array(await res.arrayBuffer())];
const get = (range?: string, headers: Record<string, string> = {}) =>
  SELF.fetch(URL_, { headers: { ...(range ? { Range: range } : {}), ...headers } });

beforeEach(async () => {
  mockNetwork();
  await resetTables();
  await env.DB.prepare('DELETE FROM app_visibility').run();
  await seedUser('gh:1', 'owner');
  await seedApp('rangeapp', 'gh:1');
  await env.STORAGE.put(KEY, BYTES, { httpMetadata: { contentType: 'video/mp4' } });
});
afterEach(async () => {
  fetchMock.assertNoPendingInterceptors();
  await env.STORAGE.delete(KEY);
});

describe('public download byte ranges (#714)', () => {
  it('no Range: 200, whole object, Accept-Ranges advertised', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-range')).toBeNull();
    expect(await read(res)).toEqual([...BYTES]);
  });

  it('bytes=0-9: 206 with the first ten bytes', async () => {
    const res = await get('bytes=0-9');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-9/256');
    expect(res.headers.get('content-length')).toBe('10');
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(res.headers.get('access-control-expose-headers')).toBe('Content-Range, Accept-Ranges');
    expect(await read(res)).toEqual([...BYTES.slice(0, 10)]);
  });

  it('suffix, open-ended and clamped ranges return exactly their bytes', async () => {
    for (const [header, from, to] of [['bytes=-5', 251, 255], ['bytes=250-', 250, 255], ['bytes=100-9999', 100, 255], ['bytes=128-128', 128, 128]] as const) {
      const res = await get(header);
      expect(res.status, header).toBe(206);
      expect(res.headers.get('content-range'), header).toBe(`bytes ${from}-${to}/256`);
      expect(res.headers.get('content-length'), header).toBe(String(to - from + 1));
      expect(await read(res), header).toEqual([...BYTES.slice(from, to + 1)]);
    }
  });

  it('an unsatisfiable range is 416 with Content-Range: bytes */256', async () => {
    for (const header of ['bytes=300-', 'bytes=256-', 'bytes=-0']) {
      const res = await get(header);
      expect(res.status, header).toBe(416);
      expect(res.headers.get('content-range'), header).toBe('bytes */256');
      expect(await read(res)).toEqual([]);
    }
  });

  it('a malformed or multi-range request is ignored: 200 and the whole object', async () => {
    for (const header of ['bytes=abc', 'bytes=0-9,20-29']) {
      const res = await get(header);
      expect(res.status, header).toBe(200);
      expect((await read(res)).length, header).toBe(256);
    }
  });

  it('If-Range: the current etag gets the range, a stale one the whole object', async () => {
    const etag = (await get()).headers.get('etag')!;
    expect((await get('bytes=0-9', { 'If-Range': etag })).status).toBe(206);
    expect((await get('bytes=0-9', { 'If-Range': '"stale"' })).status).toBe(200);
  });

  it('a missing object is 404 whatever the range', async () => {
    await env.STORAGE.delete(KEY);
    expect((await get('bytes=0-9')).status).toBe(404);
    expect((await get('bytes=900-')).status).toBe(404);
  });

  it('a private app: the owner gets a private, no-store 206; a refused caller learns nothing of the object', async () => {
    // Its own app id: the backend remembers each app's visibility for 30 s, so rangeapp is already known as public.
    const key = 'rangeprivate/_public/clip.bin';
    const url = `${BASE}/v1/apps/rangeprivate/public/clip.bin`;
    await seedApp('rangeprivate', 'gh:1');
    await env.DB.prepare("INSERT INTO app_visibility (app_id, mode, roles, created_at) VALUES ('rangeprivate', 'private', '[]', ?1)").bind(Date.now()).run();
    await env.STORAGE.put(key, BYTES, { httpMetadata: { contentType: 'video/mp4' } });
    try {
      const as = async (uid: string | null, range?: string) => SELF.fetch(url, { headers: { ...(range ? { Range: range } : {}), ...(uid ? { Authorization: `Bearer ${await session(uid)}` } : {}) } });
      const owner = await as('gh:1', 'bytes=0-9');
      expect(owner.status).toBe(206);
      expect(owner.headers.get('cache-control')).toBe('private, no-store');
      expect(await read(owner)).toEqual([...BYTES.slice(0, 10)]);
      await seedUser('gh:9', 'stranger');
      for (const range of ['bytes=0-9', 'bytes=900-', undefined]) {
        const res = await as('gh:9', range);
        expect(res.status, String(range)).toBe(403);
        expect(res.headers.get('content-range')).toBeNull();
      }
      expect((await as(null, 'bytes=0-9')).status).toBe(401);
    } finally {
      await env.STORAGE.delete(key);
      await env.DB.prepare("DELETE FROM app_visibility WHERE app_id = 'rangeprivate'").run();
    }
  });
});
