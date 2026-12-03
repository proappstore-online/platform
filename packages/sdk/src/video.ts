import type { Auth } from './auth.js';
import type { Unsubscribe } from './base-types.js';
import type { Rooms, Room, RoomPeer } from './rooms.js';

/**
 * Live audio and video through the platform's Cloudflare Realtime SFU (#712).
 *
 * `join(roomId)` admits the signed-in user through the same `mcp.json` `rooms`
 * rule as `app.rooms.join(roomId)` (its `authorize` action), so use the same room
 * id. Publishing needs the rule's `publish` action; without one nobody publishes.
 * Cloudflare credentials stay on the server: the SDK only talks to this API
 * (through the platform cookie where the app uses it), and a session id is bound
 * to (app, room, user) there.
 *
 * Who publishes which track is announced over the platform room itself (no extra
 * store): a publisher sends its SFU session id and track names to the room, and
 * re-sends them when someone joins or asks. Viewers subscribe to what they hear.
 * Video is published with three simulcast layers; `quality` picks the layer a
 * viewer pulls. The bitrate ceiling is applied to the sender here; the server
 * returns it and caps publishers per room.
 */
export type VideoQuality = 'high' | 'medium' | 'low';

export interface VideoJoinOptions {
  /** Camera/microphone stream to publish. Needs the room's `publish` permission, else `join` rejects. */
  publish?: MediaStream;
  /** Layer to receive from publishers. Default `high`. */
  quality?: VideoQuality;
}

/** One remote publisher: their tracks as a single stream. */
export interface RemoteVideo {
  uid: string;
  login: string;
  stream: MediaStream;
}

interface Limits { maxPublishers: number; maxBitrate: number }
interface SessionInfo { sessionId: string; iceServers: RTCIceServer[]; limits: Limits }
interface TrackAnswer { mid?: string; trackName?: string; errorCode?: string; errorDescription?: string }
interface SfuAnswer { sessionDescription?: RTCSessionDescriptionInit; tracks?: TrackAnswer[]; requiresImmediateRenegotiation?: boolean }
interface Announce { pasVideo: 'announce'; sessionId: string; tracks: string[] }
interface Hello { pasVideo: 'hello' }

const RID: Record<VideoQuality, string> = { high: 'f', medium: 'h', low: 'q' };

export class Video {
  constructor(
    private readonly appId: string,
    private readonly apiBase: string,
    private readonly auth: Auth,
    private readonly rooms: Rooms,
  ) {}

  /** Join the room's video. Resolves once the viewer session is open (and publishing, when asked); rejects if the room refuses the user. */
  async join(roomId: string, opts: VideoJoinOptions = {}): Promise<VideoRoom> {
    const base = `/v1/apps/${encodeURIComponent(this.appId)}/video/${encodeURIComponent(roomId)}/sessions`;
    const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const res = await this.auth.authenticatedFetch(new URL(base + path, this.apiBase), {
        method,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        ...(method === 'DELETE' ? { keepalive: true } : {}),
      });
      if (res.status === 401) { this.auth.handleUnauthorized(); throw new Error('Not signed in.'); }
      if (!res.ok) throw new Error(`video ${method} ${path || '/'} failed: ${res.status}`);
      return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
    };
    const room = new VideoRoom(this.rooms.join(roomId), call, this.auth.user?.id ?? '', opts.quality ?? 'high');
    try {
      await room.start();
      if (opts.publish) await room.publish(opts.publish);
    } catch (e) {
      room.leave();
      throw e;
    }
    return room;
  }
}

type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export class VideoRoom {
  private readonly peers = new Map<string, RemoteVideo>();
  private readonly addedListeners = new Set<(remote: RemoteVideo) => void>();
  private readonly removedListeners = new Set<(uid: string) => void>();
  private sub: { pc: RTCPeerConnection; sessionId: string } | null = null;
  private pub: { pc: RTCPeerConnection; sessionId: string; tracks: string[] } | null = null;
  /** SFU session id each remote publisher is currently subscribed under. */
  private readonly subscribed = new Map<string, string>();
  private readonly midOwner = new Map<string, string>();
  private queue: Promise<unknown> = Promise.resolve();
  private left = false;
  private unsubscribers: Unsubscribe[] = [];

  /** @internal use `app.video.join()`. */
  constructor(private readonly room: Room, private readonly call: Call, private readonly selfId: string, private readonly quality: VideoQuality) {}

  /** The stream being published, or null. */
  localStream: MediaStream | null = null;

  /** Remote publishers right now. */
  get remotes(): RemoteVideo[] { return [...this.peers.values()]; }

  /** A remote publisher's stream is available (also when it is replaced). */
  onRemoteAdded(listener: (remote: RemoteVideo) => void): Unsubscribe {
    this.addedListeners.add(listener);
    return () => this.addedListeners.delete(listener);
  }

  /** A remote publisher stopped or left. */
  onRemoteRemoved(listener: (uid: string) => void): Unsubscribe {
    this.removedListeners.add(listener);
    return () => this.removedListeners.delete(listener);
  }

  /** @internal */
  async start(): Promise<void> {
    const info = await this.call<SessionInfo>('POST', '', { role: 'subscribe' });
    const pc = new RTCPeerConnection({ iceServers: info.iceServers, bundlePolicy: 'max-bundle' });
    pc.ontrack = (e) => this.onTrack(e);
    this.sub = { pc, sessionId: info.sessionId };
    this.unsubscribers.push(
      this.room.onMessage<Announce | Hello>((m) => {
        if (m.from.uid === this.selfId) return;
        const d = m.data;
        if (d?.pasVideo === 'announce' && typeof d.sessionId === 'string' && Array.isArray(d.tracks)) this.enqueue(() => this.subscribe(m.from, d));
        else if (d?.pasVideo === 'hello') this.announce();
      }),
      this.room.onPeers((peers) => {
        for (const uid of [...this.peers.keys()]) if (!peers.some((p) => p.uid === uid)) this.drop(uid);
        this.announce();
      }),
    );
    this.room.send<Hello>({ pasVideo: 'hello' });
  }

  /** Start publishing `stream`'s first video track (with simulcast) and first audio track. Rejects when the user may not publish or the room has too many publishers. */
  async publish(stream: MediaStream): Promise<void> {
    await this.unpublish();
    const info = await this.call<SessionInfo>('POST', '', { role: 'publish' });
    const pc = new RTCPeerConnection({ iceServers: info.iceServers, bundlePolicy: 'max-bundle' });
    const top = info.limits.maxBitrate;
    const tracks = [stream.getVideoTracks()[0], stream.getAudioTracks()[0]].filter((t): t is MediaStreamTrack => !!t);
    const transceivers = tracks.map((track) => pc.addTransceiver(track, {
      direction: 'sendonly',
      ...(track.kind === 'video' ? { sendEncodings: [
        { rid: 'f', maxBitrate: top },
        { rid: 'h', maxBitrate: Math.round(top / 3), scaleResolutionDownBy: 2 },
        { rid: 'q', maxBitrate: Math.round(top / 10), scaleResolutionDownBy: 4 },
      ] } : { sendEncodings: [{ maxBitrate: 64_000 }] }),
    }));
    this.pub = { pc, sessionId: info.sessionId, tracks: [] };
    try {
      await pc.setLocalDescription(await pc.createOffer());
      const answer = await this.call<SfuAnswer>('POST', `/${info.sessionId}/tracks/new`, {
        sessionDescription: { type: 'offer', sdp: pc.localDescription!.sdp },
        tracks: transceivers.map((t, i) => ({ location: 'local', mid: t.mid, trackName: tracks[i]!.kind })),
      });
      const failed = answer.tracks?.find((t) => t.errorCode);
      if (failed || !answer.sessionDescription) throw new Error(`video publish failed: ${failed?.errorDescription ?? 'no answer'}`);
      await pc.setRemoteDescription(answer.sessionDescription);
    } catch (e) {
      await this.unpublish();
      throw e;
    }
    this.localStream = stream;
    this.pub.tracks = tracks.map((t) => t.kind);
    this.announce();
  }

  /** Stop publishing. The stream's own tracks are left running; stop them yourself. */
  async unpublish(): Promise<void> {
    const pub = this.pub;
    this.pub = null;
    this.localStream = null;
    if (!pub) return;
    pub.pc.close();
    await this.call('DELETE', `/${pub.sessionId}`).catch(() => undefined);
  }

  /** Leave the room: close both sessions and the room connection. */
  leave(): void {
    if (this.left) return;
    this.left = true;
    for (const off of this.unsubscribers) off();
    const sub = this.sub;
    this.sub = null;
    sub?.pc.close();
    if (sub) void this.call('DELETE', `/${sub.sessionId}`).catch(() => undefined);
    void this.unpublish();
    this.room.close();
    for (const uid of [...this.peers.keys()]) this.drop(uid);
    this.addedListeners.clear();
    this.removedListeners.clear();
  }

  private announce(): void {
    if (this.pub?.tracks.length) this.room.send<Announce>({ pasVideo: 'announce', sessionId: this.pub.sessionId, tracks: this.pub.tracks });
  }

  /** Renegotiations on one connection must not overlap. */
  private enqueue(job: () => Promise<void>): void {
    this.queue = this.queue.then(job).catch(() => undefined);
  }

  private async subscribe(from: RoomPeer, a: Announce): Promise<void> {
    const sub = this.sub;
    if (!sub || this.left || this.subscribed.get(from.uid) === a.sessionId) return;
    const names = a.tracks.filter((t) => t === 'video' || t === 'audio');
    if (!names.length) return;
    this.drop(from.uid);
    this.subscribed.set(from.uid, a.sessionId);
    const offer = await this.call<SfuAnswer>('POST', `/${sub.sessionId}/tracks/new`, {
      tracks: names.map((trackName) => ({ location: 'remote', sessionId: a.sessionId, trackName, ...(trackName === 'video' ? { simulcast: { preferredRid: RID[this.quality] } } : {}) })),
    }).catch((e) => { this.subscribed.delete(from.uid); throw e; });
    if (!offer.sessionDescription) { this.subscribed.delete(from.uid); return; }
    this.peers.set(from.uid, { uid: from.uid, login: from.login, stream: new MediaStream() });
    for (const t of offer.tracks ?? []) if (t.mid && !t.errorCode) this.midOwner.set(t.mid, from.uid);
    await sub.pc.setRemoteDescription(offer.sessionDescription);
    await sub.pc.setLocalDescription(await sub.pc.createAnswer());
    await this.call('PUT', `/${sub.sessionId}/renegotiate`, { sessionDescription: { type: 'answer', sdp: sub.pc.localDescription!.sdp } });
  }

  private onTrack(e: RTCTrackEvent): void {
    const remote = this.peers.get(this.midOwner.get(e.transceiver.mid ?? '') ?? '');
    if (!remote) return;
    remote.stream.addTrack(e.track);
    for (const l of this.addedListeners) l(remote);
  }

  private drop(uid: string): void {
    this.subscribed.delete(uid);
    for (const [mid, owner] of this.midOwner) if (owner === uid) this.midOwner.delete(mid);
    if (this.peers.delete(uid)) for (const l of this.removedListeners) l(uid);
  }
}
