import { SELF, env, fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BASE, mockNetwork, resetTables, seedApp, seedUser, session } from './helpers';
import { signPlaybackUrl } from '../../../backend/src/lib/playback-url';
import { workerStorageSignUrl } from '../../../backend/src/lib/app-worker-calls';

/**
 * #715: protected media against real R2 and D1 (workerd). A 256-byte video stand-in and a WebVTT file,
 * both synthetic. The owner uploads through the real route; the link comes from the same function the
 * worker's PAS.storage.signUrl runs; the player is a plain unauthenticated fetch.
 */
const VIDEO = 'mediaapp/_protected/lessons/intro.mp4';
const CAPTIONS = 'mediaapp/_protected/lessons/en.vtt';
const OTHER = 'mediaother/_protected/lessons/intro.mp4';
const BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);
const VTT = 'WEBVTT\n\n00:00.000 --> 00:01.000\nsynthetic caption\n';
const read = async (res: Response) => [...new Uint8Array(await res.arrayBuffer())];
const play = (path: string, headers: Record<string, string> = {}) => SELF.fetch(`${BASE}${path}`, { headers });
const sign = async (appId: string, key: string, ttl?: number) => (await workerStorageSignUrl(env, appId, key, ttl === undefined ? undefined : { expiresIn: ttl }))!.url;

beforeEach(async () => {
  mockNetwork();
  await resetTables();
  await env.DB.prepare('DELETE FROM app_visibility').run();
  await seedUser('gh:1', 'owner');
  await seedUser('gh:2', 'member');
  await seedApp('mediaapp', 'gh:1');
  await seedApp('mediaother', 'gh:1');
  await env.STORAGE.put(VIDEO, BYTES, { httpMetadata: { contentType: 'video/mp4' } });
  await env.STORAGE.put(CAPTIONS, VTT, { httpMetadata: { contentType: 'text/vtt' } });
  await env.STORAGE.put(OTHER, BYTES.map((b) => 255 - b), { httpMetadata: { contentType: 'video/mp4' } });
});
afterEach(async () => {
  fetchMock.assertNoPendingInterceptors();
  await env.STORAGE.delete([VIDEO, CAPTIONS, OTHER, 'mediaapp/_protected/uploaded.mp4', 'mediaapp/_public/pub.png']);
});

describe('protected media (#715)', () => {
  it('plays with no session: a signed URL serves the object and its byte ranges, privately', async () => {
    const url = await sign('mediaapp', 'lessons/intro.mp4');
    const whole = await play(url);
    expect(whole.status).toBe(200);
    expect(await read(whole)).toEqual([...BYTES]);
    expect(whole.headers.get('cache-control')).toBe('private, no-store');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(whole.headers.get('x-content-type-options')).toBe('nosniff');
    expect(whole.headers.get('referrer-policy')).toBe('no-referrer');
    const part = await play(url, { Range: 'bytes=0-9' });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 0-9/256');
    expect(part.headers.get('content-length')).toBe('10');
    expect(part.headers.get('cache-control')).toBe('private, no-store');
    expect(await read(part)).toEqual([...BYTES.slice(0, 10)]);
    expect(await read(await play(url, { Range: 'bytes=-5' }))).toEqual([...BYTES.slice(251)]);
    const unsat = await play(url, { Range: 'bytes=300-' });
    expect(unsat.status).toBe(416);
    expect(unsat.headers.get('content-range')).toBe('bytes */256');
    expect((await play(url, { Range: 'bytes=abc' })).status).toBe(200);
  });

  it('serves captions as text/vtt', async () => {
    const res = await play(await sign('mediaapp', 'lessons/en.vtt'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/vtt');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.text()).toBe(VTT);
  });

  it('refuses unsigned, expired and tampered requests, and serves nothing', async () => {
    const url = await sign('mediaapp', 'lessons/intro.mp4');
    const q = new URL(url, BASE).searchParams;
    expect((await play('/v1/apps/mediaapp/media/lessons/intro.mp4')).status).toBe(401);
    expect((await play('/v1/apps/mediaapp/media/lessons/intro.mp4', { Authorization: `Bearer ${await session('gh:1')}` })).status).toBe(401);
    const expired = (await signPlaybackUrl(env, 'mediaapp', 'lessons/intro.mp4', 60, Math.floor(Date.now() / 1000) - 600)).url;
    const gone = await play(expired);
    expect(gone.status).toBe(403);
    expect(await gone.text()).toContain('expired');
    for (const path of [
      `/v1/apps/mediaapp/media/lessons/en.vtt?exp=${q.get('exp')}&sig=${q.get('sig')}`,
      `/v1/apps/mediaapp/media/lessons/intro.mp4?exp=${Number(q.get('exp')) + 1800}&sig=${q.get('sig')}`,
      `/v1/apps/mediaapp/media/lessons/intro.mp4?exp=${q.get('exp')}&sig=${'0'.repeat(64)}`,
      `/v1/apps/mediaapp/media/lessons/intro.mp4?exp=${q.get('exp')}`,
    ]) {
      const res = await play(path);
      expect(res.status, path).toBe(403);
      expect(res.headers.get('content-range')).toBeNull();
    }
  });

  it("keeps apps apart: a link for one app opens nothing in another, even at the same key", async () => {
    const url = await sign('mediaapp', 'lessons/intro.mp4');
    expect((await play(url.replace('/apps/mediaapp/', '/apps/mediaother/'))).status).toBe(403);
    expect(await read(await play(await sign('mediaother', 'lessons/intro.mp4')))).toEqual([...BYTES.map((b) => 255 - b)]);
    expect(await read(await play(url))).toEqual([...BYTES]);
  });

  it('cannot be pointed out of the protected prefix, and has no link for what is not protected', async () => {
    await env.STORAGE.put('mediaapp/_public/pub.png', BYTES, { httpMetadata: { contentType: 'image/png' } });
    // A plain key names a path UNDER _protected/, where the public file is not: null, never a link to it.
    for (const key of ['pub.png', '_public/pub.png']) expect(await workerStorageSignUrl(env, 'mediaapp', key), key).toBeNull();
    for (const key of ['../_public/pub.png', 'a/../../_public/pub.png', '/abs']) {
      await expect(workerStorageSignUrl(env, 'mediaapp', key), key).rejects.toMatchObject({ code: 'BadRequest' });
    }
    const q = new URL(await sign('mediaapp', 'lessons/intro.mp4'), BASE).searchParams;
    for (const key of ['../_public/pub.png', '%2e%2e/_public/pub.png', '_public/pub.png']) {
      const res = await play(`/v1/apps/mediaapp/media/${key}?exp=${q.get('exp')}&sig=${q.get('sig')}`);
      expect(res.status, key).toBeGreaterThanOrEqual(403);
      expect(res.headers.get('content-type')).not.toBe('image/png');
    }
  });

  it('is reachable through no other route: not public, not the owner\'s private files, not the listing', async () => {
    expect((await play('/v1/apps/mediaapp/public/_protected/lessons/intro.mp4')).status).toBe(404);
    expect((await play('/v1/apps/mediaapp/public/lessons/intro.mp4')).status).toBe(404);
    const owner = { Authorization: `Bearer ${await session('gh:1')}` };
    expect((await play('/v1/apps/mediaapp/storage/_protected/lessons/intro.mp4', owner)).status).toBe(404);
    expect(JSON.stringify(await (await play('/v1/apps/mediaapp/files', owner)).json())).not.toContain('_protected');
  });

  it('the owner uploads and deletes it through the real routes; a member cannot; the upload carries no plain URL', async () => {
    const put = async (uid: string) => SELF.fetch(`${BASE}/v1/apps/mediaapp/storage/_protected/uploaded.mp4`, {
      method: 'PUT', headers: { Authorization: `Bearer ${await session(uid)}`, 'Content-Type': 'video/mp4' }, body: BYTES,
    });
    expect((await put('gh:2')).status).toBe(403);
    expect(await env.STORAGE.head('mediaapp/_protected/uploaded.mp4')).toBeNull();
    const ok = await put('gh:1');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ key: '_protected/uploaded.mp4', size: 256, contentType: 'video/mp4' });
    expect(await read(await play(await sign('mediaapp', 'uploaded.mp4')))).toEqual([...BYTES]);
    expect((await SELF.fetch(`${BASE}/v1/apps/mediaapp/storage/_protected/uploaded.mp4`, { method: 'DELETE', headers: { Authorization: `Bearer ${await session('gh:2')}` } })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/apps/mediaapp/storage/_protected/uploaded.mp4`, { method: 'DELETE', headers: { Authorization: `Bearer ${await session('gh:1')}` } })).status).toBe(204);
    expect(await workerStorageSignUrl(env, 'mediaapp', 'uploaded.mp4')).toBeNull();
  });

  it('the public route still answers ranges as #714 shipped them', async () => {
    await env.STORAGE.put('mediaapp/_public/pub.png', BYTES, { httpMetadata: { contentType: 'image/png' } });
    const res = await play('/v1/apps/mediaapp/public/pub.png', { Range: 'bytes=0-9' });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-9/256');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect((await play('/v1/apps/mediaapp/public/pub.png', { Range: 'bytes=300-' })).status).toBe(416);
  });
});
