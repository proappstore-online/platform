/**
 * Expiring playback URLs for protected app media (#715).
 *
 * A protected object lives at `{appId}/_protected/<key>`. No public or per-user
 * route can reach that prefix. The only way to read it is
 * `GET /v1/apps/:appId/media/<key>?exp=<unix seconds>&sig=<hex>`, a URL the platform signs
 * when the app's own worker asks for one (`PAS.storage.signUrl`), after the worker has
 * verified that the user may see the object. A `<video>` or `<track>` element cannot
 * send a session, so the URL itself is the capability, and it is short-lived.
 *
 * `sig` is HMAC-SHA256 over `['v1', appId, key, exp]`, with a key derived from
 * SESSION_SIGNING_KEY by HKDF (info `pas-playback-url`): no new secret to place, a
 * playback signature is never a session token or a caller grant, and it cannot be
 * replayed for another app, another object, or a later expiry. Nothing is stored.
 */
import type { Env } from '../types.js';
import { timingSafeEqual } from './bytes.js';

export const PLAYBACK_DEFAULT_TTL_SECONDS = 300;
export const PLAYBACK_MAX_TTL_SECONDS = 3600;
/** The object namespace under an app: nothing outside it can be signed or served. */
export const PROTECTED_PREFIX = '_protected/';

const KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,511}$/;
const encoder = new TextEncoder();

/**
 * Whether `key` (the path after `_protected/`) is a plain relative path: the characters a worker's
 * storage key allows, and no empty, `.` or `..` segment. Percent-encoding is refused outright
 * (`%` is not an allowed character), so an encoded traversal never reaches the bucket.
 */
export function isProtectedKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_RE.test(key) && !key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

/** The R2 object key of a protected object. */
export const protectedObjectKey = (appId: string, key: string) => `${appId}/${PROTECTED_PREFIX}${key}`;

async function playbackKey(sessionSigningKey: string): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', encoder.encode(sessionSigningKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode('pas-playback-url') },
    ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'],
  );
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s: string): Uint8Array | null => (/^(?:[0-9a-f]{2})+$/.test(s) ? Uint8Array.from(s.match(/../g)!.map((h) => parseInt(h, 16))) : null);

async function mac(env: Pick<Env, 'SESSION_SIGNING_KEY'>, appId: string, key: string, exp: number): Promise<Uint8Array> {
  if (!env.SESSION_SIGNING_KEY) throw new Error('SESSION_SIGNING_KEY is not configured');
  return new Uint8Array(await crypto.subtle.sign('HMAC', await playbackKey(env.SESSION_SIGNING_KEY), encoder.encode(JSON.stringify(['v1', appId, key, exp]))));
}

/**
 * A signed, relative URL (`/v1/apps/<app>/media/<key>?exp=…&sig=…`) for the protected object `key`,
 * valid for `ttlSeconds` (default 5 minutes, at most 1 hour). Throws RangeError for a TTL outside
 * 1..3600 or a non-integer, and TypeError for a key that is not a plain relative path.
 */
export async function signPlaybackUrl(
  env: Pick<Env, 'SESSION_SIGNING_KEY'>, appId: string, key: string,
  ttlSeconds: number = PLAYBACK_DEFAULT_TTL_SECONDS, nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ url: string; expires_at: number }> {
  if (!isProtectedKey(key)) throw new TypeError('key must be a relative path of [A-Za-z0-9_.-/] with no empty, . or .. segment');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > PLAYBACK_MAX_TTL_SECONDS) {
    throw new RangeError(`expiresIn must be a whole number of seconds from 1 to ${PLAYBACK_MAX_TTL_SECONDS}`);
  }
  const exp = nowSeconds + ttlSeconds;
  return { url: `/v1/apps/${appId}/media/${key}?exp=${exp}&sig=${hex(await mac(env, appId, key, exp))}`, expires_at: exp };
}

type PlaybackVerdict =
  /** No `exp`/`sig` at all: the request is not a signed one. */
  | { ok: false; reason: 'unsigned' }
  /** Malformed, not signed for this app and object, or a window longer than the platform ever signs. */
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'expired' }
  | { ok: true };

/**
 * Whether `exp` and `sig` are the platform's signature for exactly this app and object, and still
 * live. The MAC is checked before the clock, so an expired but forged link is `invalid`, not `expired`.
 */
export async function verifyPlaybackUrl(
  env: Pick<Env, 'SESSION_SIGNING_KEY'>, appId: string, key: string,
  exp: string | undefined | null, sig: string | undefined | null, nowSeconds = Math.floor(Date.now() / 1000),
): Promise<PlaybackVerdict> {
  if (!exp && !sig) return { ok: false, reason: 'unsigned' };
  if (!exp || !sig || !/^\d{1,12}$/.test(exp) || !isProtectedKey(key)) return { ok: false, reason: 'invalid' };
  const provided = unhex(sig);
  const expSeconds = Number(exp);
  if (!provided || provided.length !== 32) return { ok: false, reason: 'invalid' };
  if (!timingSafeEqual(provided, await mac(env, appId, key, expSeconds))) return { ok: false, reason: 'invalid' };
  if (expSeconds - nowSeconds > PLAYBACK_MAX_TTL_SECONDS) return { ok: false, reason: 'invalid' };
  if (expSeconds <= nowSeconds) return { ok: false, reason: 'expired' };
  return { ok: true };
}
