import type { Env } from '../types.js';
import { timingSafeEqual } from './bytes.js';

export const GOOGLE_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/meetings.space.readonly',
  'openid', 'email',
];
export class GoogleCalendarError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); }
}
export const googleConfigured = (env: Env) => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.APP_SECRET_KEK && env.SESSION_SIGNING_KEY);
export function requireGoogleConfiguration(env: Env) {
  if (!googleConfigured(env)) throw new GoogleCalendarError('google_not_configured', 503);
}
export const callbackUrl = (env: Env) => `${(env.APP_BASE || 'https://api.proappstore.online').replace(/\/$/, '')}/v1/connectors/google-calendar/callback`;
/** Only this PAS-owned query-code receiver may get a consent sign-in context. */
export function googleConsentReturnTo(env: Env, url: URL): boolean {
  return url.origin === new URL(env.APP_BASE || 'https://api.proappstore.online').origin
    && url.pathname === '/v1/connectors/google-calendar/session' && !url.hash
    && url.searchParams.getAll('state').length === 1
    && /^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('state') ?? '');
}
const bytes = (s: string) => new TextEncoder().encode(s);
const encode = (v: Uint8Array) => btoa(String.fromCharCode(...v)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = (s: string) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
export const randomState = () => encode(crypto.getRandomValues(new Uint8Array(32)));
export const hashState = async (s: string) => encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(s))));
async function sign(env: Env, value: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', bytes(env.SESSION_SIGNING_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return encode(new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(value))));
}
export const pkceVerifier = (env: Env, state: string) => sign(env, `google-calendar-pkce:${state}`);

/** Resource receipts constrain Meet reads to conferences discovered through a granted Calendar event. */
export async function resourceReceipt(env: Env, grantId: string, resource: string, now = Date.now()): Promise<string> {
  const payload = encode(bytes(JSON.stringify({ grantId, resource, expires: now + 300_000 })));
  return `${payload}.${await sign(env, `google-calendar-resource:${payload}`)}`;
}
export async function verifyResourceReceipt(env: Env, receipt: unknown, grantId: string, resource: string, now = Date.now()): Promise<void> {
  try {
    if (typeof receipt !== 'string' || receipt.length > 4096) throw new Error();
    const [payload, signature, extra] = receipt.split('.');
    if (!payload || !signature || extra || !timingSafeEqual(bytes(signature), bytes(await sign(env, `google-calendar-resource:${payload}`)))) throw new Error();
    const claim = JSON.parse(new TextDecoder().decode(decode(payload)));
    if (claim.grantId !== grantId || claim.resource !== resource || claim.expires <= now || claim.expires > now + 300_000) throw new Error();
  } catch { throw new GoogleCalendarError('invalid_resource_receipt', 403); }
}

export function textInput(value: unknown, pattern: RegExp, code = 'invalid_input'): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new GoogleCalendarError(code);
  return value;
}
export const calendarId = (value: unknown) => {
  const id = textInput(value, /^[A-Za-z0-9._+\-#@]{3,254}$/);
  if (id === 'primary') throw new GoogleCalendarError('exact_calendar_required');
  return id;
};

/** Fixed Google URLs only; no redirect, response-body logging, or unbounded response. */
export async function googleJson(url: URL | string, init: RequestInit = {}): Promise<Record<string, any>> {
  let response: Response;
  // Workers accepts only manual/follow. Reject non-2xx below without following
  // redirects, so credentials never move to a provider-selected destination.
  try { response = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(10_000) }); }
  catch { throw new GoogleCalendarError('google_unavailable', 502); }
  if (!response.ok) throw new GoogleCalendarError(({ 400: 'google_auth', 401: 'google_auth', 403: 'google_forbidden', 404: 'google_not_found', 409: 'google_conflict', 410: 'google_gone', 412: 'google_precondition_failed', 429: 'google_rate_limited' } as Record<number, string>)[response.status] ?? 'google_unavailable', 502);
  return boundedJson(response);
}
async function boundedJson(response: Response): Promise<Record<string, any>> {
  const reader = response.body?.getReader();
  if (!reader) throw new GoogleCalendarError('google_invalid_response', 502);
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1_048_576) { await reader.cancel(); throw new Error(); }
      chunks.push(value);
    }
    const body = new Uint8Array(size); let offset = 0;
    for (const part of chunks) { body.set(part, offset); offset += part.length; }
    const result = JSON.parse(new TextDecoder().decode(body));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result;
  } catch { throw new GoogleCalendarError('google_invalid_response', 502); }
}

/**
 * True only when Google confirmed the grant is gone, including a refresh token it no longer recognises.
 * Never throws: the caller has already disconnected locally. The token travels only in the form body.
 */
export async function revokeGoogleToken(token: string): Promise<boolean> {
  try {
    const response = await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token }), redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    return response.ok || (response.status === 400 && (await boundedJson(response)).error === 'invalid_token');
  } catch { return false; }
}
