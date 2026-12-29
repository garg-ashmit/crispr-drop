import type {} from '@fastify/websocket';
import { createHmac } from 'node:crypto';
import { request, type IncomingHttpHeaders } from 'node:http';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { WebSocket, type RawData } from 'ws';
import { loginRedirect, type Sessions, type User } from '../auth/session.js';
import type { Config } from '../config.js';
import type { Drops } from '../drops/service.js';
import { HttpProblem } from '../problem.js';
import type { Switches } from '../switches.js';
import { clean, cut } from '../text.js';
import { fromBrowser } from './filter.js';
import type { LivePeople } from './people.js';

/** PairDrop needs inline styles and blob: pictures and workers, but no inline script: names and texts of other people end up in its page. */
const csp = (publicUrl: string) => `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; `
  + `worker-src 'self' blob:; connect-src 'self' ${publicUrl.replace(/^http/, 'ws')} blob: data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

interface Conn { id: string; user: User; close(code: number, why: string): void }
type PeerInfo = { id?: string; name?: Record<string, unknown> };

export interface LiveMetrics { connections(n: number): void; message(result: 'passed' | 'refused'): void; join(result: 'tried' | 'limited'): void }

/**
 * The gate in front of PairDrop (which is not reachable from outside):
 *  - only signed-in people get the page and the socket; the name others see is the name of the account and cannot be changed;
 *  - PairDrop puts everybody with the same address into one room. The gate tells it a secret "address" per ACCOUNT instead of the real one, so nobody ever sees a
 *    stranger, however many people are behind one campus address. It also refuses that room altogether unless LIVE_OWN_DEVICES is on: every pairing needs a code;
 *  - it writes down who was connected with whom and when. Not addresses, not file names, not what was sent.
 * PairDrop keeps its rooms in memory, so there is exactly ONE PairDrop. The gate keeps nothing: any number of copies may stand in front of it.
 */
export class LiveGate {
  private readonly conns = new Set<Conn>();
  private readonly upstream: URL;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly o: { config: Config; pool: Pool; sessions: Sessions; drops: Drops; people: LivePeople; switches: Switches; log: FastifyBaseLogger; metrics: LiveMetrics; offPage: (u: User | null) => string }) {
    this.upstream = new URL(o.config.live.upstream);
  }

  get connections() { return this.conns.size; }

  async upstreamReady(): Promise<boolean> {
    return fetch(new URL('/config', this.upstream), { signal: AbortSignal.timeout(3000) }).then((r) => { void r.body?.cancel(); return r.ok; }, () => false);
  }

  /** The key of a person's own room. The colon keeps it apart from every id a client may send (filter.ts). */
  private room(u: User): string { return `account:${createHmac('sha256', this.o.config.sessionSecret).update(`live-room:${u.sub}`).digest('hex')}`; }

  private rtcConfig(u: User): object {
    const { stunUrls, turnUrls, turnSecret, turnTtlSeconds } = this.o.config.live;
    const iceServers: object[] = [];
    if (stunUrls.length) iceServers.push({ urls: stunUrls });
    if (turnUrls.length) {
      // coturn "use-auth-secret": the password is valid only until the time in the user name. The id lets the relay limit each person.
      const username = `${Math.floor(Date.now() / 1000) + turnTtlSeconds}:${this.room(u).slice(8, 40)}`;
      iceServers.push({ urls: turnUrls, username, credential: createHmac('sha1', turnSecret!).update(username).digest('base64') });
    }
    return { sdpSemantics: 'unified-plan', iceServers };
  }

  register(app: FastifyInstance): void {
    const { config, sessions, switches, people } = this.o;
    const policy = csp(config.publicUrl);
    app.get('/live', async (_req, reply) => reply.redirect('/live/'));
    app.route({
      method: 'GET', url: '/live/*',
      handler: async (req, reply) => {
        const page = /^\/live\/(?:index\.html)?(?:\?|$)/.test(req.url);
        const u = await sessions.fromRequest(req);
        if (!u) { if (page) return loginRedirect(reply, req.url); throw new HttpProblem(401, 'unauthenticated', 'Sign in required'); }
        if (page && !await switches.on('live')) return reply.status(503).type('text/html; charset=utf-8').send(this.o.offPage(u));
        if (page && !await people.agreed(u.sub)) return reply.redirect(`/live-rules?next=${encodeURIComponent(req.url)}`);
        const res = await this.fetchFile(req);
        reply.header('content-security-policy', policy).header('cache-control', 'private, no-cache').status(res.status);
        for (const h of ['content-type', 'content-length', 'etag', 'last-modified'] as const) if (res.headers[h]) reply.header(h, res.headers[h]);
        return reply.send(res.body);
      },
      wsHandler: (socket, req) => this.connect(socket, req),
    });
    this.timer = setInterval(() => void this.recheck().catch((err) => this.o.log.error({ err }, 'live recheck failed')), config.live.recheckMs);
    this.timer.unref();
    app.addHook('onClose', async () => this.stop());
  }

  /** Nothing of the person is passed on: no cookie, no address. */
  private fetchFile(req: FastifyRequest): Promise<{ status: number; headers: IncomingHttpHeaders; body: NodeJS.ReadableStream }> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = { accept: '*/*' };
      const etag = req.headers['if-none-match'];
      if (etag) headers['if-none-match'] = etag;
      const r = request({ host: this.upstream.hostname, port: this.upstream.port || 80, path: req.url.slice('/live'.length), headers, timeout: 10_000 }, (res) => {
        // PairDrop answers an unknown path with a redirect to "/", which would leave /live.
        if (res.statusCode! >= 300 && res.statusCode !== 304) { res.resume(); reject(new HttpProblem(404, 'not_found', 'Not found')); return; }
        resolve({ status: res.statusCode!, headers: res.headers, body: res });
      });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('error', (err) => reject(Object.assign(new HttpProblem(502, 'live_unavailable', 'Live Drop does not answer', 'Try again in a minute.'), { cause: err })));
      r.end();
    });
  }

  private async admit(req: FastifyRequest): Promise<User | string> {
    const { config, sessions, drops, switches, people } = this.o;
    // The cookie is sent by any page that opens a socket to us, so only our own page may.
    if (req.headers.origin !== new URL(config.publicUrl).origin) return 'forbidden';
    const u = await sessions.fromRequest(req);
    if (!u) return 'sign in';
    if (!await switches.on('live')) return 'switched off';
    if (await drops.stopped(u.sub, 'live')) return 'stopped by a moderator';
    if (!await people.agreed(u.sub)) return 'rules';
    if (this.conns.size >= config.live.maxConnections) return 'busy';
    return u;
  }

  private connect(browser: WebSocket, req: FastifyRequest): void {
    const { config, people, log, metrics } = this.o;
    const waiting: string[] = [];
    const flood = { left: 400 };
    const refill = setInterval(() => { flood.left = 400; }, 10_000);
    let server: WebSocket | undefined, conn: Conn | undefined, logId: string | undefined, codeTimer: NodeJS.Timeout | undefined, known = false, closed = false;

    const toBrowser = (o: object) => { if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify(o)); };
    // Nothing goes to PairDrop before the database knows whose peer id this is: the others are told about it at once and ask for the name.
    const toServer = (o: object) => { const s = JSON.stringify(o); if (known && server?.readyState === WebSocket.OPEN) server.send(s); else if (!known && waiting.length < 50) waiting.push(s); };

    const end = (code = 1000, why = '') => {
      if (closed) return;
      closed = true;
      clearInterval(refill);
      clearTimeout(codeTimer);
      if (conn) { this.conns.delete(conn); metrics.connections(this.conns.size); }
      if (logId) void people.disconnected(logId).catch((err) => log.error({ err }, 'live log failed'));
      if (browser.readyState <= WebSocket.OPEN) browser.close(code, why);
      // Lost connection: PairDrop waits five seconds before it tells the others, so that a short break does not end a running transfer.
      // Ended by us (signed out, stopped, switched off): the other devices are told at once and close their direct connection.
      if (code === 4001 && server?.readyState === WebSocket.OPEN) { server.send('{"type":"disconnect"}'); server.close(); } else server?.terminate();
    };

    // One message after the other, also when the database is asked in between.
    const inOrder = () => { let last = Promise.resolve(); return (f: () => Promise<void> | void) => { last = last.then(() => (closed ? undefined : f())).catch((err) => { log.error({ err }, 'live message failed'); end(1011, 'error'); }); }; };
    const personQueue = inOrder(), serverQueue = inOrder();

    const fromPerson = async (data: RawData, binary: boolean) => {
      const c = binary ? { ok: false as const } : fromBrowser(String(data));
      if (!c.ok || !conn) { metrics.message('refused'); return; }
      if (c.join) {
        const returning = c.join.kind === 'room' && await people.wasInRoom(conn.user.sub, c.join.id);
        if (c.join.kind === 'room' && !returning) c.msg.createIfInvalid = false; // new rooms get a random name from the server
        if (!returning && !await people.mayGuess(conn.user.sub, config.live.joinsPer10Min)) {
          metrics.join('limited');
          toBrowser({ type: 'join-key-rate-limit' });
          return;
        }
        metrics.join('tried');
      }
      if (c.msg.type === 'join-ip-room' && !config.live.ownDevices) return;
      if (c.msg.type === 'pair-device-initiate') {
        clearTimeout(codeTimer);
        codeTimer = setTimeout(() => toServer({ type: 'pair-device-cancel' }), config.live.pairCodeMinutes * 60_000);
      }
      metrics.message('passed');
      toServer(c.msg);
    };

    /** The names in PairDrop's messages are invented ("Blue Fox"). Replace them with the account they belong to. */
    const named = async (p: PeerInfo): Promise<PeerInfo> => {
      const who = await people.byPeer(p.id);
      const short = (v: unknown) => (typeof v === 'string' ? cut(clean(v).replace(/[<>&"']/g, ''), 60) : undefined);
      const n = p.name ?? {};
      return { ...p, name: { model: short(n.model), os: short(n.os), browser: short(n.browser), type: short(n.type), deviceName: short(n.deviceName) ?? 'Unknown device', displayName: who?.name ?? 'Unknown person' } };
    };
    const fromPairDrop = async (data: RawData) => {
      let m: Record<string, unknown>;
      try { m = JSON.parse(String(data)) as Record<string, unknown>; } catch { return; }
      const user = conn!.user;
      switch (m.type) {
        case 'ws-config': m.wsConfig = { rtcConfig: this.rtcConfig(user), wsFallback: false, stored: config.stored }; break;
        case 'display-name':
          await people.setPeer(logId!, String(m.peerId));
          known = true;
          for (const s of waiting.splice(0)) server!.send(s);
          m.displayName = user.name;
          break;
        case 'peers': m.peers = await Promise.all((m.peers as PeerInfo[]).map(named)); break;
        case 'peer-joined': m.peer = await named(m.peer as PeerInfo); break;
        case 'signal': {
          // The other side answered: from now on the two browsers know each other. Seen here, on the receiving side, because PairDrop sets the sender and delivers only to somebody in a room whose secret the sender knows.
          if ((m.sdp as { type?: unknown } | undefined)?.type !== 'answer') break;
          const other = await people.byPeer((m.sender as PeerInfo | undefined)?.id);
          if (other && other.sub !== user.sub) await people.met(logId!, other.id);
          break;
        }
        case 'pair-device-joined': case 'pair-device-canceled': clearTimeout(codeTimer); break;
        case 'public-room-created': await people.inRoom(user.sub, String(m.roomId)); break;
      }
      if (m.roomType === 'ip') m.roomId = 'account'; // the real key of the room stays here
      if (m.roomType === 'public-id' && m.type === 'peers') await people.inRoom(user.sub, String(m.roomId));
      toBrowser(m);
    };

    browser.on('error', () => end());
    browser.on('close', () => end());
    // Messages that arrive before the person is checked are handled afterwards, in order.
    const early: [RawData, boolean][] = [];
    const hold = (d: RawData, b: boolean) => { if (early.length < 20) early.push([d, b]); };
    const receive = (d: RawData, b: boolean) => { if (--flood.left < 0) end(1008, 'too many messages'); else personQueue(() => fromPerson(d, b)); };
    browser.on('message', hold);

    void (async () => {
      const u = await this.admit(req);
      if (closed) return;
      if (typeof u === 'string') { end(4001, u); return; }
      const entry = await people.connected(u.sub, u.name);
      logId = entry.id;
      if (closed) { await people.disconnected(logId); return; }
      if (entry.devices > config.live.connectionsPerUser) { end(4001, 'too many devices'); return; }
      conn = { id: logId, user: u, close: end };
      this.conns.add(conn);
      metrics.connections(this.conns.size);

      const q = new URL(req.url, 'http://x').searchParams;
      const url = new URL('/server', this.upstream);
      url.protocol = 'ws:';
      for (const k of ['webrtc_supported', 'peer_id', 'peer_id_hash']) { const v = q.get(k); if (v && v.length <= 200) url.searchParams.set(k, v); }
      // The person's own headers (X-Forwarded-For, CF-Connecting-IP) are never passed on: PairDrop would believe them.
      server = new WebSocket(url, { headers: { 'x-forwarded-for': this.room(u), 'user-agent': cut(req.headers['user-agent'] ?? '', 300) }, maxPayload: 256 * 1024, handshakeTimeout: 5000 });
      server.on('message', (d) => serverQueue(() => fromPairDrop(d)));
      server.on('error', (err) => { log.warn({ err: err.message }, 'PairDrop connection failed'); end(1013, 'try again'); });
      server.on('close', () => end(1012, 'restart'));
      browser.off('message', hold);
      browser.on('message', receive);
      for (const [d, b] of early.splice(0)) receive(d, b);
    })().catch((err) => { log.error({ err }, 'live connection failed'); end(1011, 'error'); });
  }

  /** Signed out, stopped or switched off: the connection ends. */
  async recheck(): Promise<void> {
    // Only the connections of this moment: one that comes while the database answers is not in the answer and must not be closed for it.
    const now = [...this.conns];
    if (!now.length) return;
    await this.o.people.alive(now.map((c) => c.id));
    const on = await this.o.switches.on('live');
    const { rows } = await this.o.pool.query<{ id_hash: string; stopped: boolean }>(
      `SELECT s.id_hash, EXISTS (SELECT 1 FROM drops.sanctions x WHERE x.user_sub = s.user_sub AND x.scope IN ('live', 'all') AND x.lifted_at IS NULL AND (x.until IS NULL OR x.until > now())) stopped
         FROM drops.sessions s WHERE s.id_hash = ANY($1) AND s.expires_at > now()`, [[...new Set(now.map((c) => c.user.sessionHash))]]);
    const state = new Map(rows.map((r) => [r.id_hash, r.stopped]));
    for (const c of now) {
      if (!on) c.close(4001, 'switched off');
      else if (state.get(c.user.sessionHash) !== false) c.close(4001, state.has(c.user.sessionHash) ? 'stopped by a moderator' : 'sign in');
    }
  }

  private stop() {
    clearInterval(this.timer);
    for (const c of [...this.conns]) c.close(1012, 'restart');
  }
}
