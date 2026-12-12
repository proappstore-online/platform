import { googleContext } from './google-calendar-context.js';
import type { Env } from '../types.js';
import { accountToken } from './google-calendar-credentials.js';
import { activeGrant, type Grant } from './google-calendar-data.js';
import { GoogleCalendarError, googleJson, hashState, textInput } from './google-calendar-common.js';

const FIELDS = 'id,status,etag,htmlLink,summary,location,start,end,attendees(email,responseStatus),hangoutLink,conferenceData,extendedProperties(private),visibility,guestsCanSeeOtherGuests,guestsCanInviteOthers,guestsCanModify';
const fail = (code: string, status = 400): never => { throw new GoogleCalendarError(code, status); };
const text = (value: unknown, max: number) => typeof value === 'string' && value.trim().length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : fail('invalid_event');
const emails = (value: unknown) => {
  if (!Array.isArray(value) || value.length > 20) return fail('invalid_attendees');
  const result = value.map(v => text(v, 254).toLowerCase());
  if (result.some(v => !/^[^\s@<>(),;]+@[^\s@<>(),;]+\.[^\s@<>(),;]+$/.test(v)) || new Set(result).size !== result.length) return fail('invalid_attendees');
  return result.sort();
};
const time = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 8_640_000_000_000_000 ? Number(value) : fail('invalid_event_time');
function desired(input: Record<string, unknown>) {
  const summary = text(input.summary, 200); if (!summary) fail('invalid_event');
  const starts = time(input.starts_at), ends = time(input.ends_at);
  if (ends <= starts || ends - starts > 86_400_000) fail('invalid_event_time');
  let zone = 'UTC';
  if (input.time_zone !== undefined) { zone = text(input.time_zone, 100); try { new Intl.DateTimeFormat('en', { timeZone: zone }).format(); } catch { fail('invalid_time_zone'); } }
  if (!['all', 'none'].includes(String(input.send_updates)) || input.create_meet !== undefined && typeof input.create_meet !== 'boolean') fail('invalid_event');
  return { summary, starts, ends, zone, location: input.location === undefined ? '' : text(input.location, 2000), attendees: emails(input.attendees ?? []), send: String(input.send_updates), meet: input.create_meet === true };
}
const own = async (grant: Grant, id: string) => hashState(JSON.stringify(['pas-calendar-event-v1', grant.app_id, grant.calendar_id, id]));
const result = (event: Record<string, any>) => ({ event_id: event.id, status: event.status, etag: event.etag ?? null,
  html_link: typeof event.htmlLink === 'string' && /^https:\/\/(?:www\.google\.com|calendar\.google\.com)\/calendar\//.test(event.htmlLink) ? event.htmlLink : null,
  meet_link: typeof event.hangoutLink === 'string' && /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(event.hangoutLink) ? event.hangoutLink : null,
  conference_status: event.conferenceData?.createRequest?.status?.statusCode ?? null,
  starts_at: Number.isFinite(Date.parse(event.start?.dateTime)) ? Date.parse(event.start.dateTime) : null,
  ends_at: Number.isFinite(Date.parse(event.end?.dateTime)) ? Date.parse(event.end.dateTime) : null,
  attendees: Array.isArray(event.attendees) ? event.attendees.map((a: any) => ({ email: a.email, response_status: a.responseStatus ?? 'needsAction' })) : [],
});
const matches = (event: Record<string, any>, d: ReturnType<typeof desired>, fingerprint: string) =>
  event.status !== 'cancelled' && event.extendedProperties?.private?.pas_payload === fingerprint
  && event.summary === d.summary && (event.location ?? '') === d.location
  && Date.parse(event.start?.dateTime) === d.starts && Date.parse(event.end?.dateTime) === d.ends
  && JSON.stringify((event.attendees ?? []).map((a: any) => String(a.email).toLowerCase()).sort()) === JSON.stringify(d.attendees)
  && event.visibility === 'private' && event.guestsCanSeeOtherGuests === false && event.guestsCanInviteOthers === false
  // Google can omit its false default. The other guest flags default true and
  // must therefore remain explicitly false before an event is considered equal.
  && (event.guestsCanModify === undefined || event.guestsCanModify === false);

/** A prior app payload proves unchanged content without trusting a fresh ETag alone. */
async function unchangedSinceExpected(event: Record<string, any>, input: Record<string, unknown>): Promise<boolean> {
  if (!input.expected_event || typeof input.expected_event !== 'object' || Array.isArray(input.expected_event)) return false;
  try {
    const previous = desired(input.expected_event as Record<string, unknown>);
    return matches(event, previous, await hashState(JSON.stringify(previous)));
  } catch { return false; }
}

/** Only app-owned events on a current explicitly writable calendar grant can be changed. */
export async function writeCalendarEvent(env: Env, appId: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = textInput(input.event_id, /^[a-f0-9]{32,128}$/, 'invalid_event_id');
  const grant = await activeGrant(env, appId, input.grant_id, 'calendar.write', input.expected_context);
  const token = await accountToken(env, grant.user_id, grant.account_version, 0, googleContext(appId,grant.context_key));
  const marker = await own(grant, id);
  const prefix = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(grant.calendar_id)}/events`;
  const read = async () => {
    await activeGrant(env, appId, grant.id, 'calendar.write', input.expected_context);
    try { return await googleJson(`${prefix}/${id}?fields=${encodeURIComponent(FIELDS)}`, { headers: { Authorization: `Bearer ${token}` } }); }
    catch (error) { if (error instanceof GoogleCalendarError && ['google_not_found', 'google_gone'].includes(error.code)) return null; throw error; }
  };
  const checkOwn = (event: Record<string, any>) => { if (event.extendedProperties?.private?.pas_owner !== marker) fail('event_not_owned', 403); };
  const finish = async (event: Record<string, any>) => { await activeGrant(env, appId, grant.id, 'calendar.write', input.expected_context); return result(event); };
  let current = await read();
  if (current?.status === 'cancelled') {
    // Google may retain only id/status on a cancellation tombstone. It is safe
    // to confirm that state without returning unrelated event fields or writing.
    if (input.operation === 'event_upsert') fail('event_cancelled', 409);
    return finish({ id, status: 'cancelled' });
  }
  if (input.operation === 'event_status') {
    if (!current) fail('google_not_found', 404);
    checkOwn(current!); return finish(current!);
  }
  const operationId = textInput(input.operation_id, /^[A-Za-z0-9_-]{1,128}$/, 'invalid_operation_id');
  if (!['all', 'none'].includes(String(input.send_updates))) fail('invalid_event');
  if (current) checkOwn(current);
  if (input.operation === 'event_cancel' && !current) return finish({ id, status: 'cancelled' });
  const d = input.operation === 'event_upsert' ? desired(input) : null;
  const fingerprint = d ? await hashState(JSON.stringify(d)) : '';
  if (current && d && current.extendedProperties?.private?.pas_operation === operationId && current.extendedProperties?.private?.pas_payload !== fingerprint) fail('operation_conflict', 409);
  if (current && d && matches(current, d, fingerprint)) return finish(current);
  if (current && (typeof input.expected_etag !== 'string' || !input.expected_etag)) fail('event_changed', 409);
  // Meet completion and guest RSVPs can advance Google's version after a write.
  // Rebase only when its app-owned fingerprint and every controlled field still
  // match the last successful payload supplied by the app. PATCH keeps If-Match
  // on this observed version, so an edit after this read still cannot be lost.
  if (current && (input.expected_event !== undefined || input.expected_etag !== current.etag) && !await unchangedSinceExpected(current, input)) fail('event_changed', 409);
  // A permission loss on a shared calendar must be noticed before submitting any write.
  const calendar = await googleJson(`https://www.googleapis.com/calendar/v3/users/me/calendarList/${encodeURIComponent(grant.calendar_id)}?fields=id,accessRole`, { headers: { Authorization: `Bearer ${token}` } });
  if (calendar.id !== grant.calendar_id || !['writer', 'owner'].includes(calendar.accessRole)) fail('calendar_not_writable', 403);
  await activeGrant(env, appId, grant.id, 'calendar.write', input.expected_context);
  const properties = { ...(current?.extendedProperties?.private ?? {}), pas_owner: marker, pas_operation: operationId, pas_payload: fingerprint };
  const body = d ? {
    ...(!current ? { id } : {}), summary: d.summary, start: { dateTime: new Date(d.starts).toISOString(), timeZone: d.zone }, end: { dateTime: new Date(d.ends).toISOString(), timeZone: d.zone }, location: d.location,
    attendees: d.attendees.map(email => ({ email, ...((current?.attendees ?? []).find((a: any) => String(a.email).toLowerCase() === email)?.responseStatus ? { responseStatus: current!.attendees.find((a: any) => String(a.email).toLowerCase() === email).responseStatus } : {}) })),
    visibility: 'private', guestsCanSeeOtherGuests: false, guestsCanInviteOthers: false, guestsCanModify: false,
    extendedProperties: { private: properties },
    ...(d.meet && !current?.conferenceData ? { conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: 'hangoutsMeet' } } } } : {}),
  } : { status: 'cancelled', extendedProperties: { private: properties } };
  try {
    const event = await googleJson(`${prefix}${current ? '/' + id : ''}?sendUpdates=${String(input.send_updates)}&conferenceDataVersion=1&fields=${encodeURIComponent(FIELDS)}`, {
      method: current ? 'PATCH' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(current ? { 'If-Match': current.etag } : {}) }, body: JSON.stringify(body),
    });
    checkOwn(event); return await finish(event);
  } catch (error) {
    // Timeouts and duplicate creates may have succeeded. Read the same stable id; never blindly resend.
    const reconciled = await read();
    if (reconciled) {
      if (!d && reconciled.status === 'cancelled') return finish({ id, status: 'cancelled' });
      checkOwn(reconciled);
      if (d && matches(reconciled, d, fingerprint)) return finish(reconciled);
    }
    throw error;
  }
}
