import { afterEach, describe, expect, it, vi } from 'vitest';
import { Video } from './video.js';
import type { Rooms } from './rooms.js';
import type { Auth } from './auth.js';

// #712: the SDK's side of app.video — the calls it makes to the platform API, the track directory it speaks
// over the room, and subscribing to what a publisher announces. WebRTC and the room are small fakes.
class FakePC {
  static all: FakePC[] = [];
  ontrack: ((e: unknown) => void) | null = null;
  localDescription: { type: string; sdp: string } | null = null;
  closed = false;
  transceivers: Array<{ mid: string; sender: { track: { kind: string } }; init: { sendEncodings?: Array<{ rid?: string; maxBitrate?: number }> } }> = [];
  constructor(public config: unknown) { FakePC.all.push(this); }
  addTransceiver(track: { kind: string }, init: never) {
    const t = { mid: String(this.transceivers.length), sender: { track }, init };
    this.transceivers.push(t);
    return t;
  }
  createOffer = async () => ({ type: 'offer', sdp: 'local-offer' });
  createAnswer = async () => ({ type: 'answer', sdp: 'local-answer' });
  setLocalDescription = async (d: { type: string; sdp: string }) => { this.localDescription = d; };
  setRemoteDescription = vi.fn(async () => undefined);
  close() { this.closed = true; }
}
class FakeStream {
  constructor(private tracks: Array<{ kind: string }> = []) {}
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
  addTrack(t: { kind: string }) { this.tracks.push(t); }
}

function fakeRoom() {
  const handlers: { message?: (m: unknown) => void; peers?: (p: unknown[]) => void } = {};
  const room = {
    send: vi.fn(),
    close: vi.fn(),
    onMessage: (h: (m: unknown) => void) => { handlers.message = h; return () => undefined; },
    onPeers: (h: (p: unknown[]) => void) => { handlers.peers = h; h([]); return () => undefined; },
  };
  return { room, handlers };
}

interface Call { method: string; path: string; body: unknown }
function setup(respond: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const { room, handlers } = fakeRoom();
  const authenticatedFetch = vi.fn(async (url: URL, init: RequestInit = {}) => {
    const c = { method: init.method ?? 'GET', path: url.pathname.replace('/v1/apps/singles/video/show%3Aa/sessions', ''), body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(c);
    return respond(c);
  });
  const auth = { user: { id: 'gh:me' }, authenticatedFetch, handleUnauthorized: vi.fn() } as unknown as Auth;
  const rooms = { join: vi.fn(() => room) } as unknown as Rooms;
  return { video: new Video('singles', 'https://api.proappstore.online', auth, rooms), calls, room, handlers, authenticatedFetch, rooms };
}

const session = (id: string) => Response.json({ sessionId: id, iceServers: [{ urls: ['stun:x'] }], limits: { maxPublishers: 4, maxBitrate: 1_500_000 } });

afterEach(() => { vi.unstubAllGlobals(); FakePC.all = []; });
function stubWebRtc() {
  vi.stubGlobal('RTCPeerConnection', FakePC);
  vi.stubGlobal('MediaStream', FakeStream);
}

describe('app.video', () => {
  it('joins the platform room and opens a viewer session, asking who is publishing', async () => {
    stubWebRtc();
    const { video, calls, room, rooms, authenticatedFetch } = setup(() => session('sub-1'));
    const v = await video.join('show:a');
    expect(rooms.join).toHaveBeenCalledWith('show:a');
    expect(calls).toEqual([{ method: 'POST', path: '', body: { role: 'subscribe' } }]);
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
    expect(room.send).toHaveBeenCalledWith({ pasVideo: 'hello' });
    expect(v.remotes).toEqual([]);
  });

  it('subscribes to an announced publisher, answers the SFU offer and exposes the stream', async () => {
    stubWebRtc();
    const { video, calls, handlers } = setup((c) => {
      if (c.path === '') return session('sub-1');
      if (c.path.endsWith('/tracks/new')) return Response.json({ sessionDescription: { type: 'offer', sdp: 'sfu-offer' }, tracks: [{ mid: '0', trackName: 'video' }, { mid: '1', trackName: 'audio' }] });
      return Response.json({});
    });
    const v = await video.join('show:a', { quality: 'low' });
    const added = vi.fn();
    v.onRemoteAdded(added);
    handlers.message!({ from: { uid: 'gh:host', login: 'host' }, data: { pasVideo: 'announce', sessionId: 'pub-9', tracks: ['video', 'audio'] }, at: 1 });
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith('/renegotiate'))).toBe(true));
    expect(calls[1]).toEqual({
      method: 'POST', path: '/sub-1/tracks/new',
      body: { tracks: [
        { location: 'remote', sessionId: 'pub-9', trackName: 'video', simulcast: { preferredRid: 'q' } },
        { location: 'remote', sessionId: 'pub-9', trackName: 'audio' },
      ] },
    });
    expect(calls[2]).toEqual({ method: 'PUT', path: '/sub-1/renegotiate', body: { sessionDescription: { type: 'answer', sdp: 'local-answer' } } });
    // The SFU's media arrives: tracks are grouped into one stream per publisher by mid.
    const pc = FakePC.all[0]!;
    pc.ontrack!({ transceiver: { mid: '0' }, track: { kind: 'video' } });
    pc.ontrack!({ transceiver: { mid: '1' }, track: { kind: 'audio' } });
    expect(v.remotes).toHaveLength(1);
    expect(v.remotes[0]).toMatchObject({ uid: 'gh:host', login: 'host' });
    expect(v.remotes[0]!.stream.getTracks().map((t) => t.kind)).toEqual(['video', 'audio']);
    expect(added).toHaveBeenCalledTimes(2);
    // A publisher leaving the room removes its stream; an announce from yourself is ignored.
    const removed = vi.fn();
    v.onRemoteRemoved(removed);
    handlers.peers!([]);
    expect(removed).toHaveBeenCalledWith('gh:host');
    expect(v.remotes).toEqual([]);
    handlers.message!({ from: { uid: 'gh:me', login: 'me' }, data: { pasVideo: 'announce', sessionId: 'mine', tracks: ['video'] }, at: 2 });
    await Promise.resolve();
    expect(calls.filter((c) => c.path.endsWith('/tracks/new'))).toHaveLength(1);
  });

  it('publishes with simulcast under the bitrate ceiling, announces, and re-announces on hello', async () => {
    stubWebRtc();
    const { video, calls, room, handlers } = setup((c) => {
      if (c.path === '') return session(calls.length === 1 ? 'sub-1' : 'pub-1');
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'sfu-answer' }, tracks: [{ mid: '0' }, { mid: '1' }] });
    });
    const stream = new FakeStream([{ kind: 'video' }, { kind: 'audio' }]) as unknown as MediaStream;
    const v = await video.join('show:a', { publish: stream });
    expect(calls[1]).toEqual({ method: 'POST', path: '', body: { role: 'publish' } });
    expect(calls[2]).toMatchObject({ path: '/pub-1/tracks/new', body: {
      sessionDescription: { type: 'offer', sdp: 'local-offer' },
      tracks: [{ location: 'local', mid: '0', trackName: 'video' }, { location: 'local', mid: '1', trackName: 'audio' }],
    } });
    const rids = FakePC.all[1]!.transceivers[0]!.init.sendEncodings!;
    expect(rids.map((e) => e.rid)).toEqual(['f', 'h', 'q']);
    expect(rids[0]!.maxBitrate).toBe(1_500_000);
    expect(v.localStream).toBe(stream);
    expect(room.send).toHaveBeenLastCalledWith({ pasVideo: 'announce', sessionId: 'pub-1', tracks: ['video', 'audio'] });
    room.send.mockClear();
    handlers.message!({ from: { uid: 'gh:viewer', login: 'v' }, data: { pasVideo: 'hello' }, at: 3 });
    expect(room.send).toHaveBeenCalledWith({ pasVideo: 'announce', sessionId: 'pub-1', tracks: ['video', 'audio'] });
  });

  it('rejects join when the server refuses publishing, and leaves cleanly', async () => {
    stubWebRtc();
    const { video, room, calls } = setup((c) => (c.body && (c.body as { role?: string }).role === 'publish' ? new Response('no', { status: 403 }) : session('sub-1')));
    const stream = new FakeStream([{ kind: 'video' }]) as unknown as MediaStream;
    await expect(video.join('show:a', { publish: stream })).rejects.toThrow('403');
    expect(room.close).toHaveBeenCalled();
    expect(FakePC.all[0]!.closed).toBe(true);
    await vi.waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/sub-1')).toBe(true));
  });

  it('rejects join when the room refuses the viewer, and treats 401 as signed out', async () => {
    stubWebRtc();
    const refused = setup(() => new Response('no', { status: 403 }));
    await expect(refused.video.join('show:a')).rejects.toThrow('403');
    const out = setup(() => new Response('no', { status: 401 }));
    await expect(out.video.join('show:a')).rejects.toThrow('Not signed in.');
  });
});
