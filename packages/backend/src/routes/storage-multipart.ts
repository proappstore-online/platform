import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../types.js';
import { requireAppOwner, requireUser, HttpError, type FasUser } from '../lib/auth.js';
import { wrap } from '../lib/route-wrap.js';
import { requireVisibleUser } from '../lib/visibility.js';
import { dispatchWebhook } from '../lib/webhook-dispatch.js';
import { MAX_FILES_PER_NAMESPACE } from './storage.js';

/**
 * Resumable multipart uploads for large app media (#716). The single-request PUT
 * (routes/storage.ts) is unchanged and still caps a file at 50 MB; this path takes
 * a file of up to 200 MB (decimal) in fixed 10 MiB parts.
 *
 *   POST   /apps/:appId/storage-uploads                       initiate (or resume, same write id)
 *   GET    /apps/:appId/storage-uploads/:writeId              which parts are in
 *   PUT    /apps/:appId/storage-uploads/:writeId/parts/:n     upload (or re-upload) part n
 *   POST   /apps/:appId/storage-uploads/:writeId/complete     finish; safe to repeat
 *   DELETE /apps/:appId/storage-uploads/:writeId              abort
 *
 * Scopes: private, `_userpub/` and owner-only `_public/`. `_review/` and `_protected/`
 * are refused: their rules are unchanged. Every call is scoped to (app, caller): another
 * user's write id is a 404. The total size is declared up front and every part's size is
 * fixed by it, so the total cannot exceed the declared size, let alone the cap.
 *
 * The client chooses the write id. Repeating initiate, a part, or complete with the same
 * write id never creates a second upload, charges a second file slot, or fires a second
 * webhook; completing twice returns the same result.
 *
 * File slots: a new key in a counted namespace reserves one of the caller's 1,000 slots at
 * initiate, with a conditional INSERT, so two uploads racing for the 1,000th slot cannot
 * both win. The reservation lapses at completion (the object then counts in R2), abort or
 * expiry.
 */
const MULTIPART_MAX_FILE_SIZE = 200_000_000;
const MULTIPART_PART_SIZE = 10 * 1024 * 1024;
/** An abandoned upload stops counting, and refuses parts, after this long. */
const MULTIPART_TTL_MS = 24 * 60 * 60 * 1000;
const BLOCKED_TYPES = ['text/html', 'application/xhtml+xml', 'application/javascript', 'text/javascript', 'application/x-javascript', 'image/svg+xml'];
const LIMIT_MESSAGE = `file limit reached (${MAX_FILES_PER_NAMESPACE} files per user per app here); delete files to upload more`;
const WRITE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export const storageMultipartRoutes = new Hono<{ Bindings: Env }>();

type Scope = 'private' | 'userpub' | 'public';
interface UploadRow {
  app_id: string; user_id: string; write_id: string; scope: Scope; storage_key: string; returned_key: string;
  quota_prefix: string | null; counts_quota: number; r2_upload_id: string; content_type: string; size: number;
  part_size: number; state: 'open' | 'completed' | 'aborted'; created_at: number; expires_at: number;
}
type Ctx = Context<{ Bindings: Env }>;

const partCount = (size: number) => Math.ceil(size / MULTIPART_PART_SIZE);
const partSizeOf = (size: number, n: number) => (n < partCount(size) ? MULTIPART_PART_SIZE : size - (partCount(size) - 1) * MULTIPART_PART_SIZE);
const resultOf = (appId: string, row: UploadRow) => ({
  key: row.returned_key, size: row.size, contentType: row.content_type, writeId: row.write_id,
  url: `/v1/apps/${appId}/storage/${row.returned_key}`,
});

/** The caller's upload, or a 404 that does not say whether another user's exists. Re-checks owner rights for `_public/`. */
async function ownUpload(c: Ctx, appId: string): Promise<{ user: FasUser; row: UploadRow }> {
  const user = await requireVisibleUser(c, appId);
  const writeId = c.req.param('writeId')!;
  const row = WRITE_ID.test(writeId)
    ? await c.env.DB.prepare('SELECT * FROM storage_multipart_uploads WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3').bind(appId, user.id, writeId).first<UploadRow>()
    : null;
  if (!row) throw new HttpError('upload not found', 404);
  if (row.scope === 'public') await requireAppOwner(c, appId);
  return { user, row };
}

const isExpired = (row: UploadRow, now: number) => row.state === 'open' && row.expires_at <= now;

async function uploadedParts(db: D1Database, row: UploadRow) {
  const { results } = await db.prepare('SELECT part_number, size, etag FROM storage_multipart_parts WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3 ORDER BY part_number')
    .bind(row.app_id, row.user_id, row.write_id).all<{ part_number: number; size: number; etag: string }>();
  return results ?? [];
}

async function describe(c: Ctx, row: UploadRow, extra: Record<string, unknown> = {}) {
  const parts = await uploadedParts(c.env.DB, row);
  return c.json({
    writeId: row.write_id, state: row.state, key: row.returned_key, size: row.size, contentType: row.content_type,
    partSize: row.part_size, partCount: partCount(row.size), expiresAt: row.expires_at,
    parts: parts.map((p) => ({ partNumber: p.part_number, size: p.size })), ...extra,
  });
}

/** Initiate an upload, or resume the one this write id already started. */
storageMultipartRoutes.post('/apps/:appId/storage-uploads', wrap(async (c) => {
  const appId = c.req.param('appId')!;
  await requireUser(c); // before the body is read: an anonymous caller learns nothing about what is valid
  const body = await c.req.json<{ writeId?: unknown; path?: unknown; size?: unknown; contentType?: unknown }>().catch(() => null);
  if (!body || typeof body !== 'object') return c.text('JSON body required', 400);
  const { writeId, path, size } = body;
  if (typeof writeId !== 'string' || !WRITE_ID.test(writeId)) return c.text('writeId must be 8-64 characters of [A-Za-z0-9_-]', 400);
  if (typeof path !== 'string' || !path) return c.text('file path required', 400);
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1) return c.text('size must be a positive integer number of bytes', 400);
  if (size > MULTIPART_MAX_FILE_SIZE) return c.text(`file too large (max ${MULTIPART_MAX_FILE_SIZE} bytes)`, 413);
  const contentType = (typeof body.contentType === 'string' && body.contentType ? body.contentType : 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
  if (BLOCKED_TYPES.includes(contentType)) return c.text('content type not allowed for uploads', 400);
  if (path.startsWith('_review/') || path.startsWith('_protected/')) return c.text('multipart uploads support private, _userpub/ and _public/ paths only', 400);

  let user: FasUser, scope: Scope, storageKey: string, returnedKey: string, quotaPrefix: string | null = null;
  if (path.startsWith('_userpub/')) {
    user = await requireVisibleUser(c, appId);
    const rest = path.slice('_userpub/'.length);
    if (!rest) return c.text('file path required', 400);
    scope = 'userpub'; storageKey = `${appId}/_public/u/${user.id}/${rest}`; returnedKey = `u/${user.id}/${rest}`; quotaPrefix = `${appId}/_public/u/${user.id}/`;
  } else if (path.startsWith('_public/')) {
    user = await requireAppOwner(c, appId);
    scope = 'public'; storageKey = `${appId}/${path}`; returnedKey = path;
  } else {
    user = await requireVisibleUser(c, appId);
    scope = 'private'; storageKey = `${appId}/${user.id}/${path}`; returnedKey = path; quotaPrefix = `${appId}/${user.id}/`;
  }

  const now = Date.now();
  const existing = await c.env.DB.prepare('SELECT * FROM storage_multipart_uploads WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3').bind(appId, user.id, writeId).first<UploadRow>();
  if (existing) {
    if (existing.storage_key !== storageKey || existing.size !== size || existing.content_type !== contentType) return c.text('this write id was used for a different upload', 409);
    if (isExpired(existing, now)) return c.text('this upload expired; start again with a new write id', 410);
    if (existing.state === 'aborted') return c.text('this upload was aborted; start again with a new write id', 409);
    return describe(c, existing, { resumed: true });
  }

  // A replacement needs no new slot; a new file reserves one.
  const countsQuota = quotaPrefix && !(await c.env.STORAGE.head(storageKey)) ? 1 : 0;
  const r2Files = countsQuota ? (await c.env.STORAGE.list({ prefix: quotaPrefix!, limit: MAX_FILES_PER_NAMESPACE })).objects.length : 0;
  if (r2Files >= MAX_FILES_PER_NAMESPACE) return c.text(LIMIT_MESSAGE, 403);

  const upload = await c.env.STORAGE.createMultipartUpload(storageKey, {
    httpMetadata: { contentType },
    customMetadata: { uploadedBy: user.id, uploadedAt: String(now), writeId },
  });
  const cols = 'app_id, user_id, write_id, scope, storage_key, returned_key, quota_prefix, counts_quota, r2_upload_id, content_type, size, part_size, state, created_at, expires_at';
  const vals = [appId, user.id, writeId, scope, storageKey, returnedKey, quotaPrefix, countsQuota, upload.uploadId, contentType, size, MULTIPART_PART_SIZE, 'open', now, now + MULTIPART_TTL_MS];
  // Atomic: the slot is taken only if R2's files plus the open reservations leave room.
  const insert = countsQuota
    ? c.env.DB.prepare(
      `INSERT INTO storage_multipart_uploads (${cols}) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15
        WHERE ?16 + (SELECT COUNT(*) FROM storage_multipart_uploads WHERE quota_prefix = ?7 AND counts_quota = 1 AND state = 'open' AND expires_at > ?14) < ?17`,
    ).bind(...vals, r2Files, MAX_FILES_PER_NAMESPACE)
    : c.env.DB.prepare(`INSERT INTO storage_multipart_uploads (${cols}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`).bind(...vals);
  let inserted = false;
  try {
    inserted = ((await insert.run()).meta?.changes ?? 0) > 0;
  } catch (e) {
    // A retry racing its own first call: the row is there now, use it.
    const raced = await c.env.DB.prepare('SELECT * FROM storage_multipart_uploads WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3').bind(appId, user.id, writeId).first<UploadRow>();
    await upload.abort().catch(() => {});
    if (raced) return describe(c, raced, { resumed: true });
    throw e;
  }
  if (inserted && countsQuota) {
    // The R2 count above can be one completion behind; count again now the slot is held.
    const after = (await c.env.STORAGE.list({ prefix: quotaPrefix!, limit: MAX_FILES_PER_NAMESPACE })).objects.length;
    const open = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM storage_multipart_uploads WHERE quota_prefix = ?1 AND counts_quota = 1 AND state = 'open' AND expires_at > ?2").bind(quotaPrefix, now).first<{ n: number }>();
    if (after + (open?.n ?? 0) > MAX_FILES_PER_NAMESPACE) {
      await c.env.DB.prepare('DELETE FROM storage_multipart_uploads WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3').bind(appId, user.id, writeId).run();
      inserted = false;
    }
  }
  if (!inserted) {
    await upload.abort().catch(() => {});
    return c.text(LIMIT_MESSAGE, 403);
  }
  const row = (await c.env.DB.prepare('SELECT * FROM storage_multipart_uploads WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3').bind(appId, user.id, writeId).first<UploadRow>())!;
  return describe(c, row, { resumed: false });
}));

/** Which parts are in, so an interrupted upload can resume. */
storageMultipartRoutes.get('/apps/:appId/storage-uploads/:writeId', wrap(async (c) => {
  const { row } = await ownUpload(c, c.req.param('appId')!);
  return describe(c, row);
}));

/** Upload part `n` (1-based). Re-sending a part replaces it. A part must be exactly its declared size. */
storageMultipartRoutes.put('/apps/:appId/storage-uploads/:writeId/parts/:n', wrap(async (c) => {
  const appId = c.req.param('appId')!;
  const { row } = await ownUpload(c, appId);
  if (row.state !== 'open') return c.text(`upload is ${row.state}`, 409);
  if (isExpired(row, Date.now())) return c.text('this upload expired; start again with a new write id', 410);
  const n = Number(c.req.param('n'));
  if (!Number.isInteger(n) || n < 1 || n > partCount(row.size)) return c.text(`part number must be 1-${partCount(row.size)}`, 400);
  const want = partSizeOf(row.size, n);
  const declared = c.req.header('Content-Length');
  if (declared !== undefined && Number(declared) > MULTIPART_PART_SIZE) return c.text(`part too large (max ${MULTIPART_PART_SIZE} bytes)`, 413);
  const data = await c.req.arrayBuffer();
  if (data.byteLength !== want) return c.text(`part ${n} must be exactly ${want} bytes (got ${data.byteLength})`, data.byteLength > want ? 413 : 400);

  const uploaded = await c.env.STORAGE.resumeMultipartUpload(row.storage_key, row.r2_upload_id).uploadPart(n, data);
  await c.env.DB.prepare('INSERT OR REPLACE INTO storage_multipart_parts (app_id, user_id, write_id, part_number, etag, size) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
    .bind(appId, row.user_id, row.write_id, n, uploaded.etag, data.byteLength).run();
  return c.json({ partNumber: n, size: data.byteLength });
}));

/** Finish the upload. Repeating it with the same write id returns the same result and does nothing more. */
storageMultipartRoutes.post('/apps/:appId/storage-uploads/:writeId/complete', wrap(async (c) => {
  const appId = c.req.param('appId')!;
  const { user, row } = await ownUpload(c, appId);
  if (row.state === 'completed') return c.json(resultOf(appId, row));
  if (row.state === 'aborted') return c.text('upload was aborted', 409);
  if (isExpired(row, Date.now())) return c.text('this upload expired; start again with a new write id', 410);

  const parts = await uploadedParts(c.env.DB, row);
  const have = new Map(parts.map((p) => [p.part_number, p]));
  const missing: number[] = [];
  for (let n = 1; n <= partCount(row.size); n++) if (have.get(n)?.size !== partSizeOf(row.size, n)) missing.push(n);
  if (missing.length) return c.json({ error: 'parts missing', missing }, 409);

  // The object may already be there if a previous complete reached R2 but not D1.
  let landed = false;
  const existing = await c.env.STORAGE.head(row.storage_key);
  if (existing?.customMetadata?.writeId === row.write_id) landed = true;
  if (!landed) {
    if (row.counts_quota === 1 && !existing) {
      // A single-request upload may have taken the slot since initiate; the reservation does not cover that path.
      const listed = await c.env.STORAGE.list({ prefix: row.quota_prefix!, limit: MAX_FILES_PER_NAMESPACE });
      if (listed.objects.length >= MAX_FILES_PER_NAMESPACE) return c.text(LIMIT_MESSAGE, 403);
    }
    try {
      await c.env.STORAGE.resumeMultipartUpload(row.storage_key, row.r2_upload_id)
        .complete([...have.values()].sort((a, b) => a.part_number - b.part_number).map((p) => ({ partNumber: p.part_number, etag: p.etag })));
    } catch (e) {
      // A concurrent complete may have won: if the object is ours, that is success.
      const now = await c.env.STORAGE.head(row.storage_key);
      if (now?.customMetadata?.writeId !== row.write_id) throw e;
    }
  }
  const won = await c.env.DB.prepare("UPDATE storage_multipart_uploads SET state = 'completed', completed_at = ?4 WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3 AND state = 'open'")
    .bind(appId, user.id, row.write_id, Date.now()).run();
  if ((won.meta?.changes ?? 0) > 0) {
    const webhookPromise = dispatchWebhook(c.env.DB, appId, 'storage.uploaded', {
      appId, userId: user.id, key: row.returned_key, size: row.size, contentType: row.content_type,
    });
    try { c.executionCtx.waitUntil(webhookPromise); } catch { /* no executionCtx in tests */ }
  }
  return c.json(resultOf(appId, row));
}));

/** Abort an open upload and free its slot. Repeating it is fine; a completed upload cannot be aborted. */
storageMultipartRoutes.delete('/apps/:appId/storage-uploads/:writeId', wrap(async (c) => {
  const appId = c.req.param('appId')!;
  const { row } = await ownUpload(c, appId);
  if (row.state === 'completed') return c.text('upload already completed', 409);
  if (row.state === 'open') {
    await c.env.STORAGE.resumeMultipartUpload(row.storage_key, row.r2_upload_id).abort().catch(() => {});
    await c.env.DB.prepare("UPDATE storage_multipart_uploads SET state = 'aborted' WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3 AND state = 'open'").bind(appId, row.user_id, row.write_id).run();
  }
  return c.body(null, 204);
}));

/** Daily: abort uploads nobody finished, and forget finished or aborted rows after a week. */
export async function reapMultipartUploads(env: Pick<Env, 'DB' | 'STORAGE'>, now = Date.now()): Promise<{ aborted: number; forgotten: number }> {
  const { results } = await env.DB.prepare("SELECT * FROM storage_multipart_uploads WHERE state = 'open' AND expires_at <= ?1 LIMIT 200").bind(now).all<UploadRow>();
  let aborted = 0;
  for (const row of results ?? []) {
    await env.STORAGE.resumeMultipartUpload(row.storage_key, row.r2_upload_id).abort().catch(() => {});
    await env.DB.prepare("UPDATE storage_multipart_uploads SET state = 'aborted' WHERE app_id = ?1 AND user_id = ?2 AND write_id = ?3 AND state = 'open'").bind(row.app_id, row.user_id, row.write_id).run();
    aborted += 1;
  }
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  const keyOf = "SELECT app_id, user_id, write_id FROM storage_multipart_uploads WHERE state != 'open' AND created_at < ?1";
  await env.DB.prepare(`DELETE FROM storage_multipart_parts WHERE (app_id, user_id, write_id) IN (${keyOf})`).bind(cutoff).run();
  const gone = await env.DB.prepare("DELETE FROM storage_multipart_uploads WHERE state != 'open' AND created_at < ?1").bind(cutoff).run();
  return { aborted, forgotten: gone.meta?.changes ?? 0 };
}
