import { Hono, type Context } from 'hono';
import type { Env } from '../types.js';
import { HttpError } from '../lib/auth.js';
import { requireVisibleUser } from '../lib/visibility.js';
import { ROOM_ID, roomAccess, roomPublishAccess } from '../lib/room-access.js';

/**
 * Platform video (#712): a proxy to the Cloudflare Realtime SFU for signed-in
 * callers an app's room admits. The SFU app id and secret stay here.
 *
 *   POST   /apps/:appId/video/:roomId/sessions                        create an SFU session ({ role })
 *   POST   /apps/:appId/video/:roomId/sessions/:sessionId/tracks/new  publish or subscribe
 *   PUT    /apps/:appId/video/:roomId/sessions/:sessionId/renegotiate
 *   PUT    /apps/:appId/video/:roomId/sessions/:sessionId/tracks/close
 *   DELETE /apps/:appId/video/:roomId/sessions/:sessionId             leave
 *
 * Admission is the room's `authorize` action (lib/room-access.ts), the same
 * check as a room join; publishing needs the rule's `publish` action. A session
 * is bound to (app, room, user) in app_video_sessions, and every later call must
 * come from that user for that room. Remote tracks may only be pulled from
 * publisher sessions of the same app and room, so a session id from elsewhere
 * is worthless. The track directory (who publishes which track) travels over the
 * room's own broadcast (SDK); the platform keeps no list.
 */
export const videoRoutes = new Hono<{ Bindings: Env }>();

const SFU_BASE = 'https://rtc.live.cloudflare.com/v1';
/** Publisher sessions open at once in one room. */
export const MAX_PUBLISHERS_PER_ROOM = 4;
/** Ceiling for one published video track (the top simulcast layer), bits per second. The SDK applies it to the sender. */
export const MAX_VIDEO_BITRATE = 1_500_000;
const MAX_TRACKS_PER_REQUEST = 4;
/** A session older than this no longer counts as open (a crashed client never says leave). */
const SESSION_TTL_MS = 6 * 60 * 60_000;
const TURN_TTL_SECONDS = 6 * 60 * 60;
const STUN_ONLY = [{ urls: ['stun:stun.cloudflare.com:3478'] }];
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const RIDS = ['f', 'h', 'q'];

type VideoContext = Context<{ Bindings: Env }>;
type Json = Record<string, unknown>;

function sfuCredentials(env: Env): { appId: string; secret: string } {
  if (!env.CF_REALTIME_APP_ID || !env.CF_REALTIME_APP_SECRET) throw new HttpError('video not configured', 503);
  return { appId: env.CF_REALTIME_APP_ID, secret: env.CF_REALTIME_APP_SECRET };
}

/** One call to the SFU's HTTPS API. Its own HTTP failures are a 502: the caller did nothing wrong. */
async function sfu(env: Env, method: string, path: string, body?: Json): Promise<Json> {
  const { appId, secret } = sfuCredentials(env);
  const res = await fetch(`${SFU_BASE}/apps/${appId}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json<Json>().catch(() => null);
  if (!res.ok || !data) {
    console.warn(`[video] SFU ${method} ${path.replace(/\/sessions\/[^/]+/, '/sessions/:id')} answered ${res.status}`);
    throw new HttpError('video service unavailable', 502);
  }
  return data;
}

async function iceServers(env: Env): Promise<unknown[]> {
  if (!env.CF_REALTIME_TURN_KEY_ID || !env.CF_REALTIME_TURN_KEY_TOKEN) return STUN_ONLY;
  try {
    const res = await fetch(`${SFU_BASE}/turn/keys/${env.CF_REALTIME_TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CF_REALTIME_TURN_KEY_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
    });
    const data = res.ok ? await res.json<{ iceServers?: unknown[] }>() : null;
    if (Array.isArray(data?.iceServers)) return data.iceServers;
  } catch { /* fall through to STUN */ }
  console.warn('[video] TURN credentials unavailable; serving STUN only');
  return STUN_ONLY;
}

/** The signed-in caller of a configured video route, for a valid room id. */
async function caller(c: VideoContext) {
  sfuCredentials(c.env);
  const { appId, roomId } = c.req.param();
  if (!ROOM_ID.test(roomId!)) throw new HttpError('invalid room id', 400);
  return { appId: appId!, roomId: roomId!, user: await requireVisibleUser(c, appId!) };
}

/** The caller, once the room's `authorize` action admits them: asked when a session is created and when tracks are added. */
async function admit(c: VideoContext) {
  const a = await caller(c);
  if ((await roomAccess(c.env, a.appId, a.roomId, a.user)) === 'denied') throw new HttpError('room_forbidden', 403);
  return a;
}

async function boundSession(c: VideoContext, a: { appId: string; roomId: string; user: { id: string } }) {
  const sessionId = c.req.param('sessionId')!;
  if (!SESSION_ID.test(sessionId)) throw new HttpError('invalid session id', 400);
  const row = await c.env.DB.prepare(
    'SELECT role FROM app_video_sessions WHERE session_id = ? AND app_id = ? AND room_id = ? AND user_id = ? AND closed_at IS NULL AND created_at > ?',
  ).bind(sessionId, a.appId, a.roomId, a.user.id, Date.now() - SESSION_TTL_MS).first<{ role: string }>();
  if (!row) throw new HttpError('not your video session for this room', 403);
  return { sessionId, role: row.role };
}

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 128): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

function sessionDescription(v: unknown, type: string): Json | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v) || v.type !== type || !str(v.sdp, 100_000)) throw new HttpError(`sessionDescription must be an SDP ${type}`, 400);
  return { type, sdp: v.sdp };
}

videoRoutes.post('/apps/:appId/video/:roomId/sessions', async (c) => {
  const a = await admit(c);
  const body = await c.req.json<{ role?: unknown }>().catch(() => null);
  const role = body?.role;
  if (role !== 'publish' && role !== 'subscribe') throw new HttpError('role must be "publish" or "subscribe"', 400);
  if (role === 'publish' && (await roomPublishAccess(c.env, a.appId, a.roomId, a.user)) === 'denied') {
    throw new HttpError('publish_forbidden', 403);
  }
  const now = Date.now();
  // A reconnecting publisher gives up its old slot instead of taking a second one.
  if (role === 'publish') {
    await c.env.DB.prepare('UPDATE app_video_sessions SET closed_at = ? WHERE app_id = ? AND room_id = ? AND user_id = ? AND role = ? AND closed_at IS NULL')
      .bind(now, a.appId, a.roomId, a.user.id, 'publish').run();
  }
  const created = await sfu(c.env, 'POST', '/sessions/new');
  const sessionId = created.sessionId;
  if (!str(sessionId) || !SESSION_ID.test(sessionId)) throw new HttpError('video service unavailable', 502);
  // Publisher cap and insert in one statement, so concurrent joins cannot both take the last slot.
  const inserted = await c.env.DB.prepare(
    `INSERT INTO app_video_sessions (session_id, app_id, room_id, user_id, role, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6
     WHERE ?5 <> 'publish' OR (SELECT COUNT(*) FROM app_video_sessions WHERE app_id = ?2 AND room_id = ?3 AND role = 'publish' AND closed_at IS NULL AND created_at > ?7) < ?8`,
  ).bind(sessionId, a.appId, a.roomId, a.user.id, role, now, now - SESSION_TTL_MS, MAX_PUBLISHERS_PER_ROOM).run();
  if (!inserted.meta?.changes) throw new HttpError(`this room already has ${MAX_PUBLISHERS_PER_ROOM} publishers`, 409);
  return c.json({ sessionId, role, iceServers: await iceServers(c.env), limits: { maxPublishers: MAX_PUBLISHERS_PER_ROOM, maxBitrate: MAX_VIDEO_BITRATE } });
});

videoRoutes.post('/apps/:appId/video/:roomId/sessions/:sessionId/tracks/new', async (c) => {
  const a = await admit(c);
  const { sessionId, role } = await boundSession(c, a);
  const body = await c.req.json<Json>().catch(() => null);
  if (!isObject(body) || !Array.isArray(body.tracks) || body.tracks.length < 1 || body.tracks.length > MAX_TRACKS_PER_REQUEST) {
    throw new HttpError(`tracks must hold 1 to ${MAX_TRACKS_PER_REQUEST} entries`, 400);
  }
  const offer = sessionDescription(body.sessionDescription, 'offer');
  const tracks: Json[] = [];
  for (const t of body.tracks) {
    if (!isObject(t) || !str(t.trackName)) throw new HttpError('each track needs a trackName', 400);
    if (t.location === 'local') {
      if (!str(t.mid, 32)) throw new HttpError('a local track needs its mid', 400);
      tracks.push({ location: 'local', mid: t.mid, trackName: t.trackName });
    } else if (t.location === 'remote') {
      if (!str(t.sessionId) || !SESSION_ID.test(t.sessionId)) throw new HttpError('a remote track needs the publisher sessionId', 400);
      const preferred = isObject(t.simulcast) ? t.simulcast.preferredRid : undefined;
      if (preferred !== undefined && !RIDS.includes(preferred as string)) throw new HttpError(`simulcast.preferredRid must be one of ${RIDS.join(', ')}`, 400);
      tracks.push({
        location: 'remote', sessionId: t.sessionId, trackName: t.trackName,
        ...(preferred === undefined ? {} : { simulcast: { preferredRid: preferred, priorityOrdering: 'asciibetical', ridNotAvailable: 'asciibetical' } }),
      });
    } else throw new HttpError('track location must be "local" or "remote"', 400);
  }
  const locations = new Set(tracks.map((t) => t.location));
  if (locations.size !== 1) throw new HttpError('a request is all local or all remote tracks', 400);
  if (locations.has('local')) {
    if (!offer) throw new HttpError('publishing needs an SDP offer', 400);
    // Checked again here, not only at session creation: a revoked publisher stops at the next track.
    if (role !== 'publish' || (await roomPublishAccess(c.env, a.appId, a.roomId, a.user)) === 'denied') throw new HttpError('publish_forbidden', 403);
  } else {
    const publishers = [...new Set(tracks.map((t) => t.sessionId as string))];
    const { results } = await c.env.DB.prepare(
      `SELECT session_id FROM app_video_sessions WHERE app_id = ? AND room_id = ? AND role = 'publish' AND closed_at IS NULL AND created_at > ?
         AND session_id IN (${publishers.map(() => '?').join(', ')})`,
    ).bind(a.appId, a.roomId, Date.now() - SESSION_TTL_MS, ...publishers).all<{ session_id: string }>();
    if ((results ?? []).length !== publishers.length) throw new HttpError('a remote track is not published in this room', 403);
  }
  return c.json(await sfu(c.env, 'POST', `/sessions/${sessionId}/tracks/new`, { ...(offer ? { sessionDescription: offer } : {}), tracks }));
});

videoRoutes.put('/apps/:appId/video/:roomId/sessions/:sessionId/renegotiate', async (c) => {
  const a = await caller(c);
  const { sessionId } = await boundSession(c, a);
  const body = await c.req.json<Json>().catch(() => null);
  const answer = sessionDescription(isObject(body) ? body.sessionDescription : undefined, 'answer');
  if (!answer) throw new HttpError('sessionDescription is required', 400);
  return c.json(await sfu(c.env, 'PUT', `/sessions/${sessionId}/renegotiate`, { sessionDescription: answer }));
});

videoRoutes.put('/apps/:appId/video/:roomId/sessions/:sessionId/tracks/close', async (c) => {
  const a = await caller(c);
  const { sessionId } = await boundSession(c, a);
  const body = await c.req.json<Json>().catch(() => null);
  if (!isObject(body) || !Array.isArray(body.tracks) || body.tracks.length < 1 || body.tracks.length > MAX_TRACKS_PER_REQUEST
    || !body.tracks.every((t) => isObject(t) && str(t.mid, 32))) {
    throw new HttpError(`tracks must hold 1 to ${MAX_TRACKS_PER_REQUEST} entries with a mid`, 400);
  }
  const offer = sessionDescription(body.sessionDescription, 'offer');
  return c.json(await sfu(c.env, 'PUT', `/sessions/${sessionId}/tracks/close`, {
    tracks: body.tracks.map((t) => ({ mid: (t as Json).mid })), ...(offer ? { sessionDescription: offer } : {}), ...(body.force === true ? { force: true } : {}),
  }));
});

// Leaving needs no room admission: someone just removed from the room must still be able to free their slot.
videoRoutes.delete('/apps/:appId/video/:roomId/sessions/:sessionId', async (c) => {
  const { appId, roomId } = c.req.param();
  const user = await requireVisibleUser(c, appId!);
  const sessionId = c.req.param('sessionId')!;
  if (!SESSION_ID.test(sessionId)) throw new HttpError('invalid session id', 400);
  await c.env.DB.prepare('UPDATE app_video_sessions SET closed_at = ? WHERE session_id = ? AND app_id = ? AND room_id = ? AND user_id = ? AND closed_at IS NULL')
    .bind(Date.now(), sessionId, appId!, roomId!, user.id).run();
  return c.body(null, 204);
});
