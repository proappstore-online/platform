import { SELF, env, fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BASE, mockNetwork, resetTables, seedApp, seedUser, session } from './helpers';

/**
 * #716: multipart uploads against real R2 and D1 (workerd). Synthetic bytes only: a repeating 10 MiB
 * pattern stands in for video. The 200 MB case moves 200,000,000 real bytes through the real routes.
 */
const MIB10 = 10 * 1024 * 1024;
const MAX = 200_000_000;
const APP = 'bigapp';
const PATTERN = Uint8Array.from({ length: MIB10 }, (_, i) => (i * 7) & 255);
const slice = (n: number) => PATTERN.subarray(0, n);

let tok: Record<string, string>;
const as = (uid: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${tok[uid]}`, ...extra });
const api = (path: string, init: RequestInit = {}) => SELF.fetch(`${BASE}/v1/apps/${APP}/storage-uploads${path}`, init);
const init = (uid: string, body: object) => api('', { method: 'POST', headers: as(uid, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
const part = (uid: string, id: string, n: number, bytes: Uint8Array) => api(`/${id}/parts/${n}`, { method: 'PUT', headers: as(uid), body: bytes });
const complete = (uid: string, id: string) => api(`/${id}/complete`, { method: 'POST', headers: as(uid) });
const sizes = (total: number) => Array.from({ length: Math.ceil(total / MIB10) }, (_, i) => Math.min(MIB10, total - i * MIB10));
async function uploadAll(uid: string, id: string, total: number, skip: number[] = []) {
  for (const [i, n] of sizes(total).entries()) if (!skip.includes(i + 1)) expect((await part(uid, id, i + 1, slice(n))).status).toBe(200);
}
async function clearBucket() {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.STORAGE.list({ prefix: `${APP}/`, ...(cursor ? { cursor } : {}) });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (let i = 0; i < keys.length; i += 500) await env.STORAGE.delete(keys.slice(i, i + 500));
}

beforeEach(async () => {
  mockNetwork();
  await resetTables();
  await env.DB.prepare('DELETE FROM app_visibility').run();
  await env.DB.prepare('DELETE FROM storage_multipart_uploads').run();
  await env.DB.prepare('DELETE FROM storage_multipart_parts').run();
  for (const u of ['gh:1', 'gh:2', 'gh:3']) await seedUser(u);
  await seedApp(APP, 'gh:1');
  tok = { 'gh:1': await session('gh:1'), 'gh:2': await session('gh:2'), 'gh:3': await session('gh:3') };
  await clearBucket();
});
afterEach(async () => {
  fetchMock.assertNoPendingInterceptors();
  await clearBucket();
});

describe('multipart size limit (#716)', () => {
  it('accepts exactly 200,000,000 bytes end to end and refuses one byte more', async () => {
    const over = await init('gh:2', { writeId: 'over-limit-1', path: 'v/over.mp4', size: MAX + 1, contentType: 'video/mp4' });
    expect(over.status).toBe(413);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM storage_multipart_uploads').first<{ n: number }>()).toEqual({ n: 0 });

    const start = await init('gh:2', { writeId: 'max-limit-01', path: 'v/max.mp4', size: MAX, contentType: 'video/mp4' });
    expect(start.status).toBe(200);
    const body = (await start.json()) as { partSize: number; partCount: number };
    expect(body.partSize).toBe(MIB10);
    expect(body.partCount).toBe(20);
    await uploadAll('gh:2', 'max-limit-01', MAX);
    const done = await complete('gh:2', 'max-limit-01');
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ key: 'v/max.mp4', size: MAX, contentType: 'video/mp4', writeId: 'max-limit-01' });
    const head = await env.STORAGE.head(`${APP}/gh:2/v/max.mp4`);
    expect(head?.size).toBe(MAX);
    expect(head?.httpMetadata?.contentType).toBe('video/mp4');
  }, 120_000);

  it('rejects empty, fractional and blocked-type uploads, and parts of the wrong size', async () => {
    expect((await init('gh:2', { writeId: 'bad-size-001', path: 'a.bin', size: 0 })).status).toBe(400);
    expect((await init('gh:2', { writeId: 'bad-size-002', path: 'a.bin', size: 1.5 })).status).toBe(400);
    expect((await init('gh:2', { writeId: 'bad-type-001', path: 'a.html', size: 5, contentType: 'text/html' })).status).toBe(400);
    expect((await init('gh:2', { writeId: 'short', path: 'a.bin', size: 5 })).status).toBe(400);
    const total = MIB10 + 5;
    expect((await init('gh:2', { writeId: 'sized-write1', path: 'a.bin', size: total })).status).toBe(200);
    expect((await part('gh:2', 'sized-write1', 1, slice(MIB10 - 1))).status).toBe(400);
    expect((await part('gh:2', 'sized-write1', 1, slice(MIB10).subarray(0, MIB10 - 1))).status).toBe(400);
    expect((await part('gh:2', 'sized-write1', 2, slice(6))).status).toBe(413);
    expect((await part('gh:2', 'sized-write1', 2, slice(4))).status).toBe(400);
    expect((await part('gh:2', 'sized-write1', 3, slice(5))).status).toBe(400);
    expect((await part('gh:2', 'sized-write1', 0, slice(5))).status).toBe(400);
  });
});

describe('resume and duplicate operations (#716)', () => {
  it('resumes with the same write id, tolerates a duplicate part, and completes only when every part is in', async () => {
    const total = 2 * MIB10 + 123;
    const a = await init('gh:2', { writeId: 'resume-0001', path: 'r/a.mp4', size: total, contentType: 'video/mp4' });
    expect(a.status).toBe(200);
    expect(((await a.json()) as { resumed: boolean }).resumed).toBe(false);
    await uploadAll('gh:2', 'resume-0001', total, [2]);

    const again = await init('gh:2', { writeId: 'resume-0001', path: 'r/a.mp4', size: total, contentType: 'video/mp4' });
    const resumed = (await again.json()) as { resumed: boolean; parts: { partNumber: number }[] };
    expect(resumed.resumed).toBe(true);
    expect(resumed.parts.map((p) => p.partNumber)).toEqual([1, 3]);
    const status = (await (await api('/resume-0001', { headers: as('gh:2') })).json()) as { parts: unknown[] };
    expect(status.parts).toHaveLength(2);

    const early = await complete('gh:2', 'resume-0001');
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'parts missing', missing: [2] });
    expect(await env.STORAGE.head(`${APP}/gh:2/r/a.mp4`)).toBeNull();

    expect((await part('gh:2', 'resume-0001', 1, slice(MIB10))).status).toBe(200); // duplicate part
    expect((await part('gh:2', 'resume-0001', 2, slice(MIB10))).status).toBe(200);
    expect((await complete('gh:2', 'resume-0001')).status).toBe(200);
    expect((await env.STORAGE.head(`${APP}/gh:2/r/a.mp4`))?.size).toBe(total);
    const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM storage_multipart_uploads').first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it('refuses to reuse a write id for a different upload', async () => {
    expect((await init('gh:2', { writeId: 'reuse-id-01', path: 'x.bin', size: 10 })).status).toBe(200);
    expect((await init('gh:2', { writeId: 'reuse-id-01', path: 'y.bin', size: 10 })).status).toBe(409);
    expect((await init('gh:2', { writeId: 'reuse-id-01', path: 'x.bin', size: 11 })).status).toBe(409);
  });

  it('a lost completion response: repeating complete with the original write id has no second effect', async () => {
    const total = MIB10 + 77;
    await init('gh:2', { writeId: 'lost-resp-01', path: 'l/a.mp4', size: total, contentType: 'video/mp4' });
    await uploadAll('gh:2', 'lost-resp-01', total);
    const first = await complete('gh:2', 'lost-resp-01'); // the response the client "lost"
    expect(first.status).toBe(200);
    const etag = (await env.STORAGE.head(`${APP}/gh:2/l/a.mp4`))!.etag;
    const completedAt = (await env.DB.prepare('SELECT completed_at FROM storage_multipart_uploads').first<{ completed_at: number }>())!.completed_at;

    const retry = await complete('gh:2', 'lost-resp-01');
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(await first.json());
    expect((await env.STORAGE.head(`${APP}/gh:2/l/a.mp4`))!.etag).toBe(etag);
    expect((await env.DB.prepare('SELECT completed_at FROM storage_multipart_uploads').first<{ completed_at: number }>())!.completed_at).toBe(completedAt);
    expect((await env.STORAGE.list({ prefix: `${APP}/gh:2/` })).objects).toHaveLength(1);
    // initiate with the same id after completion reports it done and creates nothing
    const reinit = await init('gh:2', { writeId: 'lost-resp-01', path: 'l/a.mp4', size: total, contentType: 'video/mp4' });
    expect(((await reinit.json()) as { state: string }).state).toBe('completed');
    expect((await part('gh:2', 'lost-resp-01', 1, slice(MIB10))).status).toBe(409);
    expect((await api('/lost-resp-01', { method: 'DELETE', headers: as('gh:2') })).status).toBe(409);
  });

  it('a completion that reached R2 but not D1 is finished by the retry, not failed', async () => {
    await init('gh:2', { writeId: 'half-done-01', path: 'h/a.bin', size: 300 });
    await uploadAll('gh:2', 'half-done-01', 300);
    expect((await complete('gh:2', 'half-done-01')).status).toBe(200);
    await env.DB.prepare("UPDATE storage_multipart_uploads SET state = 'open', completed_at = NULL").run();
    expect((await complete('gh:2', 'half-done-01')).status).toBe(200);
    const row = await env.DB.prepare('SELECT state FROM storage_multipart_uploads').first<{ state: string }>();
    expect(row?.state).toBe('completed');
  });

  it('two completes at once finish one upload', async () => {
    await init('gh:2', { writeId: 'concurrent-01', path: 'c/a.bin', size: 300 });
    await uploadAll('gh:2', 'concurrent-01', 300);
    const [a, b] = await Promise.all([complete('gh:2', 'concurrent-01'), complete('gh:2', 'concurrent-01')]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await env.STORAGE.list({ prefix: `${APP}/gh:2/` })).objects).toHaveLength(1);
  });

  it('abort frees the slot and is repeatable; an expired upload refuses parts and is reaped', async () => {
    await init('gh:2', { writeId: 'abort-me-001', path: 'ab/a.bin', size: 300 });
    expect((await api('/abort-me-001', { method: 'DELETE', headers: as('gh:2') })).status).toBe(204);
    expect((await api('/abort-me-001', { method: 'DELETE', headers: as('gh:2') })).status).toBe(204);
    expect((await part('gh:2', 'abort-me-001', 1, slice(300))).status).toBe(409);

    await init('gh:2', { writeId: 'expires-001', path: 'ex/a.bin', size: 300 });
    await env.DB.prepare("UPDATE storage_multipart_uploads SET expires_at = ?1 WHERE write_id = 'expires-001'").bind(Date.now() - 1000).run();
    expect((await part('gh:2', 'expires-001', 1, slice(300))).status).toBe(410);
    expect((await complete('gh:2', 'expires-001')).status).toBe(410);
    const { reapMultipartUploads } = await import('../../../backend/src/routes/storage-multipart');
    expect((await reapMultipartUploads(env)).aborted).toBe(1);
    expect((await env.DB.prepare("SELECT state FROM storage_multipart_uploads WHERE write_id = 'expires-001'").first<{ state: string }>())?.state).toBe('aborted');
  });
});

describe('file quota (#716)', () => {
  const fill = async (uid: string, n: number) => {
    for (let i = 0; i < n; i += 100) await Promise.all(Array.from({ length: Math.min(100, n - i) }, (_, j) => env.STORAGE.put(`${APP}/${uid}/fill/${i + j}`, 'x')));
  };

  it('two competing uploads at 999 files: exactly one wins, the namespace ends at 1,000', async () => {
    await fill('gh:2', 999);
    const [a, b] = await Promise.all([
      init('gh:2', { writeId: 'race-write-a', path: 'new/a.bin', size: 300 }),
      init('gh:2', { writeId: 'race-write-b', path: 'new/b.bin', size: 300 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 403]);
    const winner = a.status === 200 ? 'race-write-a' : 'race-write-b';
    const loser = a.status === 200 ? 'race-write-b' : 'race-write-a';
    expect(await (a.status === 403 ? a : b).text()).toContain('file limit reached');

    await uploadAll('gh:2', winner, 300);
    expect((await complete('gh:2', winner)).status).toBe(200);
    expect((await env.STORAGE.list({ prefix: `${APP}/gh:2/`, limit: 1000 })).objects).toHaveLength(1000);
    // the loser cannot sneak in afterwards, nor can a fresh write
    expect((await init('gh:2', { writeId: loser, path: loser.endsWith('a') ? 'new/a.bin' : 'new/b.bin', size: 300 })).status).toBe(403);
    expect((await init('gh:2', { writeId: 'late-writer-1', path: 'new/c.bin', size: 300 })).status).toBe(403);
    // replacing an existing file needs no slot
    expect((await init('gh:2', { writeId: 'replace-0001', path: 'fill/5', size: 300 })).status).toBe(200);
  }, 60_000);

  it('an abandoned reservation frees the slot; a different user and the _public scope are not counted against it', async () => {
    await fill('gh:2', 999);
    expect((await init('gh:2', { writeId: 'hold-slot-01', path: 'new/a.bin', size: 300 })).status).toBe(200);
    expect((await init('gh:2', { writeId: 'hold-slot-02', path: 'new/b.bin', size: 300 })).status).toBe(403);
    expect((await init('gh:3', { writeId: 'other-user-01', path: 'new/b.bin', size: 300 })).status).toBe(200);
    expect((await init('gh:1', { writeId: 'owner-pub-001', path: '_public/pub.bin', size: 300 })).status).toBe(200);
    expect((await api('/hold-slot-01', { method: 'DELETE', headers: as('gh:2') })).status).toBe(204);
    expect((await init('gh:2', { writeId: 'hold-slot-02', path: 'new/b.bin', size: 300 })).status).toBe(200);
    // an expired reservation stops counting
    await env.DB.prepare("UPDATE storage_multipart_uploads SET expires_at = ?1 WHERE write_id = 'hold-slot-02'").bind(Date.now() - 1).run();
    expect((await init('gh:2', { writeId: 'hold-slot-03', path: 'new/c.bin', size: 300 })).status).toBe(200);
  }, 60_000);

  it('does not complete over the limit if a single-request upload took the slot meanwhile', async () => {
    await fill('gh:2', 998);
    await init('gh:2', { writeId: 'squeeze-001', path: 'new/a.bin', size: 300 });
    await uploadAll('gh:2', 'squeeze-001', 300);
    await env.STORAGE.put(`${APP}/gh:2/fill/x1`, 'x');
    await env.STORAGE.put(`${APP}/gh:2/fill/x2`, 'x');
    expect((await complete('gh:2', 'squeeze-001')).status).toBe(403);
    expect(await env.STORAGE.head(`${APP}/gh:2/new/a.bin`)).toBeNull();
  }, 60_000);
});

describe('authorization (#716)', () => {
  it('requires a session for every call', async () => {
    expect((await api('', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await api('/some-write-id', {})).status).toBe(401);
    expect((await api('/some-write-id/parts/1', { method: 'PUT', body: 'x' })).status).toBe(401);
    expect((await api('/some-write-id/complete', { method: 'POST' })).status).toBe(401);
    expect((await api('/some-write-id', { method: 'DELETE' })).status).toBe(401);
  });

  it("another user cannot read, add parts to, complete or abort someone's upload", async () => {
    await init('gh:2', { writeId: 'victim-0001', path: 'v/a.bin', size: 300 });
    await uploadAll('gh:2', 'victim-0001', 300);
    expect((await api('/victim-0001', { headers: as('gh:3') })).status).toBe(404);
    expect((await part('gh:3', 'victim-0001', 1, slice(300))).status).toBe(404);
    expect((await complete('gh:3', 'victim-0001')).status).toBe(404);
    expect((await api('/victim-0001', { method: 'DELETE', headers: as('gh:3') })).status).toBe(404);
    // the same write id from another user is a separate upload in their own namespace
    expect((await init('gh:3', { writeId: 'victim-0001', path: 'v/a.bin', size: 300 })).status).toBe(200);
    expect((await env.STORAGE.head(`${APP}/gh:2/v/a.bin`))).toBeNull();
    expect((await complete('gh:2', 'victim-0001')).status).toBe(200);
    expect((await env.STORAGE.head(`${APP}/gh:2/v/a.bin`))?.size).toBe(300);
    expect((await env.STORAGE.head(`${APP}/gh:3/v/a.bin`))).toBeNull();
  });

  it('_public uploads are owner-only; _userpub is per user; _review and _protected are refused', async () => {
    expect((await init('gh:2', { writeId: 'pub-by-user1', path: '_public/p.bin', size: 300 })).status).toBe(403);
    expect((await init('gh:1', { writeId: 'pub-by-owner', path: '_public/p.bin', size: 300 })).status).toBe(200);
    await uploadAll('gh:1', 'pub-by-owner', 300);
    // a user who is not the owner cannot finish the owner's upload even with the id
    expect((await complete('gh:2', 'pub-by-owner')).status).toBe(404);
    expect((await complete('gh:1', 'pub-by-owner')).status).toBe(200);
    expect((await env.STORAGE.head(`${APP}/_public/p.bin`))?.size).toBe(300);

    expect((await init('gh:2', { writeId: 'userpub-0001', path: '_userpub/p.bin', size: 300 })).status).toBe(200);
    await uploadAll('gh:2', 'userpub-0001', 300);
    const done = await complete('gh:2', 'userpub-0001');
    expect(await done.json()).toMatchObject({ key: 'u/gh:2/p.bin' });
    expect((await env.STORAGE.head(`${APP}/_public/u/gh:2/p.bin`))?.size).toBe(300);

    expect((await init('gh:2', { writeId: 'review-00001', path: '_review/p.pdf', size: 300 })).status).toBe(400);
    expect((await init('gh:1', { writeId: 'protect-0001', path: '_protected/p.mp4', size: 300 })).status).toBe(400);
  });

  it('the single-request upload path still works and keeps its 50 MB cap', async () => {
    const ok = await SELF.fetch(`${BASE}/v1/apps/${APP}/storage/single.bin`, { method: 'PUT', headers: as('gh:2', { 'Content-Type': 'application/octet-stream' }), body: slice(1000) });
    expect(ok.status).toBe(200);
    const big = await SELF.fetch(`${BASE}/v1/apps/${APP}/storage/big.bin`, { method: 'PUT', headers: as('gh:2', { 'Content-Type': 'application/octet-stream' }), body: new Uint8Array(50 * 1024 * 1024 + 1) });
    expect(big.status).toBe(413);
  });
});
