/**
 * How an R2 object is served to a browser, shared by the public download route (#714) and the signed
 * playback route (#715) so the two cannot drift: the same headers, the same single-byte-range rules.
 */
import { parseRange } from './range.js';

/**
 * Content types a browser renders as an active document when opened directly:
 * served from the API origin they could run script there (#216). Uploads refuse
 * most of these, but objects stored before a rule (or by another path) are
 * neutralised at read time instead.
 */
const ACTIVE_DOCUMENT_TYPES = new Set(['image/svg+xml', 'text/html', 'application/xhtml+xml', 'application/xml', 'text/xml']);

/**
 * The response headers every served object carries: the stored metadata, its etag, the caller's cache policy,
 * `nosniff` (a user-uploaded blob is never sniffed into an executable type on the API origin, #216) and, for an
 * active-document type or a `.svg` path, a sandbox with no script, no plugins and an opaque origin.
 */
export function objectHeaders(object: R2Object, path: string, cacheControl: string): Headers {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('cache-control', cacheControl);
  headers.set('x-content-type-options', 'nosniff');
  const type = (headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (ACTIVE_DOCUMENT_TYPES.has(type) || /\.svg$/i.test(path)) {
    headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  }
  return headers;
}

/**
 * 200, 206 or 416 for `object` (#714): a single byte range, so a browser can seek within media. `headers` is
 * what {@link objectHeaders} built (plus anything the caller adds) and applies to all three. `object` was read
 * whole; a satisfiable range reads just its slice, so the unused full stream is cancelled first.
 */
export async function respondWithObject(
  bucket: R2Bucket, key: string, object: R2ObjectBody, headers: Headers,
  request: { range: string | null; ifRange: string | undefined },
): Promise<Response> {
  headers.set('accept-ranges', 'bytes');
  headers.set('access-control-expose-headers', 'Content-Range, Accept-Ranges');
  // If-Range: honor the range only while the caller's copy is this exact (strong) version; otherwise the whole object.
  const range = request.ifRange !== undefined && request.ifRange.trim() !== object.httpEtag
    ? { kind: 'none' as const }
    : parseRange(request.range, object.size);

  if (range.kind === 'unsatisfiable') {
    await object.body?.cancel().catch(() => {});
    headers.set('content-range', `bytes */${object.size}`);
    // The answer depends on the Range request header and carries no Vary: no cache may keep it for a plain GET.
    headers.set('cache-control', 'no-store');
    return new Response(null, { status: 416, headers });
  }
  if (range.kind === 'satisfiable') {
    const length = range.end - range.start + 1;
    await object.body?.cancel().catch(() => {});
    const part = await bucket.get(key, { range: { offset: range.start, length } });
    if (!part) return new Response('not found', { status: 404 });
    headers.set('content-range', `bytes ${range.start}-${range.end}/${object.size}`);
    headers.set('content-length', String(length));
    return new Response(part.body, { status: 206, headers });
  }
  return new Response(object.body, { headers });
}
