import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { WebSocket } from 'ws';
import { buildApp, type Built } from '../src/app.js';
import { createVerifier } from '../src/auth/oidc.js';
import { loadConfig, type Config, type Limits } from '../src/config.js';

/** The services of scripts/test-env.sh. The tests TRUNCATE their tables. */
export const SERVICES = !!process.env.TEST_SERVICES;
export const ORIGIN = 'http://drop.test';
export const PART = 64 * 1024;
/** Never write the test string in one piece: a scanner on the developer's machine would remove this file. */
export const EICAR = Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS', '-TEST-FILE!$H+H*'].join(''));

export const adminPool = () => new pg.Pool({ connectionString: 'postgres://campus_drop_migrate:test@127.0.0.1:18691/campus_drop', max: 3 });

export interface Person { sub: string; name: string; email?: string; cookie: string; csrf: string }
type Overrides = { limits?: Partial<Limits>; live?: Partial<Config['live']>; clamav?: Partial<Config['clamav']> } & Partial<Omit<Config, 'limits' | 'live' | 'clamav'>>;

export class World {
  private constructor(readonly built: Built, readonly pool: pg.Pool, readonly admin: pg.Pool, readonly base: string, readonly config: Config) {}

  static async start(o: Overrides = {}): Promise<World> {
    const c = loadConfig({
      DATABASE_URL: 'postgres://campus_drop_app:test@127.0.0.1:18691/campus_drop', SESSION_SECRET: 's'.repeat(40), OIDC_ISSUER: 'http://oidc.test/crisper', LOG_LEVEL: process.env.TEST_LOG ?? 'silent',
      PUBLIC_URL: ORIGIN, STORED_DROPS: 'true', S3_ENDPOINT: 'http://127.0.0.1:18692', S3_ACCESS_KEY: 'GK000000000000000000000001', S3_SECRET_KEY: '0'.repeat(63) + '1', CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: '18693', LIVE_UPSTREAM: 'http://127.0.0.1:18694',
    });
    const config: Config = {
      ...c, partSize: PART, pollMs: 50, rateLimit: { perSession: 1e6, perAddress: 1e6, partsPerSession: 1e6 }, ...o,
      limits: { ...c.limits, ...o.limits }, live: { ...c.live, ...o.live }, clamav: { ...c.clamav, ...o.clamav },
    };
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    const admin = adminPool();
    await admin.query('TRUNCATE drops.drops, drops.sessions, drops.sanctions, drops.quotas, drops.live_connections, drops.audit, drops.reports, drops.live_rules, drops.live_rooms, drops.live_guesses CASCADE; UPDATE drops.switches SET enabled = true');
    return World.build(config, pool, admin);
  }
  private static async build(config: Config, pool: pg.Pool, admin: pg.Pool): Promise<World> {
    const keys = async () => { throw new Error('not used'); };
    const built = await buildApp({ config, pool, keys, verifier: createVerifier({ issuer: config.oidcIssuer, keys }) });
    const base = await built.app.listen({ host: '127.0.0.1', port: 0 });
    return new World(built, pool, admin, base, config);
  }
  /** A second copy of the app on the same database and the same PairDrop, as behind the gate. Stop it with stopCopy(). */
  copy() { return World.build(this.config, this.pool, this.admin); }
  async stopCopy() { await this.built.stop(); await this.built.app.close(); }

  async stop() { await this.built.stop(); await this.built.app.close(); await this.pool.end(); await this.admin.end(); }

  async person(name: string, o: { email?: string; roles?: string[]; mfa?: boolean; sub?: string; rules?: false } = {}): Promise<Person> {
    const sub = o.sub ?? randomUUID();
    const cookie = await this.built.sessions.createSessionForTest({ sub, name, email: o.email, roles: o.roles, mfa: o.mfa });
    if (o.rules !== false) await this.built.people.agree(sub);
    const u = await this.built.sessions.fromRequest({ headers: { cookie } });
    return { sub, name, email: o.email, cookie, csrf: this.built.sessions.csrfToken(u!) };
  }
  moderator = (name = 'Meera') => this.person(name, { roles: ['moderator'], mfa: true });

  async call(p: Person | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const raw = body instanceof Uint8Array;
    return fetch(this.base + path, {
      method, redirect: 'manual', body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
      headers: { ...(p ? { cookie: p.cookie, 'x-csrf-token': p.csrf } : {}), ...(body === undefined ? {} : { 'content-type': raw ? 'application/octet-stream' : 'application/json' }), ...headers },
    });
  }
  async form(p: Person, path: string, fields: Record<string, string>): Promise<Response> {
    return fetch(this.base + path, { method: 'POST', redirect: 'manual', headers: { cookie: p.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: p.csrf, ...fields }) });
  }

  request(files: { name: string; data: Buffer }[] | { name: string; size: number }[], o: Record<string, unknown> = {}) {
    return { audience: 'link', terms: true, files: files.map((f) => ({ name: f.name, size: 'data' in f ? f.data.length : f.size })), ...o };
  }

  async create(p: Person, files: { name: string; data: Buffer }[], o: Record<string, unknown> = {}): Promise<any> {
    const res = await this.call(p, 'POST', '/v1/drops', this.request(files, o));
    const out = await res.json();
    if (res.status !== 201) throw Object.assign(new Error(`create: ${res.status} ${JSON.stringify(out)}`), { status: res.status, code: out.code });
    return out;
  }
  partOf = (data: Buffer, n: number) => data.subarray((n - 1) * PART, n * PART);
  async put(p: Person, state: any, i: number, data: Buffer, n: number): Promise<number> {
    const r = await this.call(p, 'PUT', `/v1/drops/${state.id}/files/${state.files[i].id}/parts/${n}`, new Uint8Array(this.partOf(data, n)));
    await r.arrayBuffer();
    return r.status;
  }
  /** Uploads everything; does not wait for the virus check. */
  async upload(p: Person, files: { name: string; data: Buffer }[], o: Record<string, unknown> = {}): Promise<any> {
    const s = await this.create(p, files, o);
    for (const [i, f] of files.entries()) {
      for (let n = 1; n <= s.files[i].parts; n++) if (await this.put(p, s, i, f.data, n) !== 204) throw new Error(`part ${n} failed`);
      const r = await this.call(p, 'POST', `/v1/drops/${s.id}/files/${s.files[i].id}/complete`);
      if (r.status !== 200) throw new Error(`complete: ${await r.text()}`);
    }
    return s;
  }
  /** Uploads and runs the virus check. */
  async ready(p: Person, files: { name: string; data: Buffer }[], o: Record<string, unknown> = {}): Promise<any> {
    const s = await this.upload(p, files, o);
    await this.built.scanner.run();
    return s;
  }
  async status(id: string): Promise<string> { return (await this.admin.query('SELECT status FROM drops.drops WHERE id = $1', [id])).rows[0]?.status; }
  content = (s: any, i = 0) => `/v1/drops/${s.id}/files/${s.files[i].id}/content`;
  async linkOf(p: Person, id: string): Promise<string> {
    const key = (await this.admin.query('SELECT link_key FROM drops.drops WHERE id = $1 AND sender_sub = $2', [id, p.sub])).rows[0].link_key;
    return `/d/${id}?k=${key}`;
  }
  /** What the storage really holds for this drop. */
  async stored(id: string): Promise<(number | null)[]> {
    const { rows } = await this.admin.query('SELECT s3_key FROM drops.files WHERE drop_id = $1 ORDER BY position', [id]);
    return Promise.all(rows.map((r) => this.built.store.size(r.s3_key)));
  }
  async log(action: string, id?: string) { return (await this.admin.query('SELECT * FROM drops.audit WHERE action = $1 AND ($2::uuid IS NULL OR drop_id = $2) ORDER BY id', [action, id ?? null])).rows; }
}

export const random = (n: number) => randomBytes(n);
export const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(what: string, f: () => T | Promise<T>, ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await f(); if (v) return v as NonNullable<T>; await sleep(20); }
  throw new Error(`timeout: ${what}`);
}

/** The real PairDrop with our changes, as the gate sees it in production. */
export async function startPairDrop(port = 18694): Promise<{ stop(): void; proc: ChildProcess }> {
  const cwd = fileURLToPath(new URL('../pairdrop/build/', import.meta.url));
  const proc = spawn('node', ['server/index.js'], { cwd, env: { PATH: process.env.PATH, PORT: String(port) }, stdio: 'ignore' });
  await until('PairDrop', () => fetch(`http://127.0.0.1:${port}/config`).then((r) => r.ok, () => false), 10_000);
  return { proc, stop: () => { proc.kill('SIGKILL'); } };
}

/** One browser tab on the live page, as far as the server can see it. */
export class Device {
  readonly got: any[] = [];
  closed: { code: number; why: string } | null = null;
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'ping') this.send({ type: 'pong' }); else this.got.push(m); });
    ws.on('close', (code, why) => { this.closed = { code, why: String(why) }; });
    ws.on('error', () => undefined);
  }
  static open(w: World, p: Person | null, headers: Record<string, string> = {}): Device {
    return new Device(new WebSocket(`${w.base.replace('http', 'ws')}/live/server?webrtc_supported=true`, { headers: { origin: ORIGIN, 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', ...(p ? { cookie: p.cookie } : {}), ...headers } }));
  }
  /** connects and does what the page does first: ask for its own room (only answered with LIVE_OWN_DEVICES) */
  static async join(w: World, p: Person, headers: Record<string, string> = {}): Promise<Device> {
    const d = Device.open(w, p, headers);
    await d.wait('display-name');
    d.send({ type: 'join-ip-room' });
    if (w.config.live.ownDevices) await d.wait('peers', (m) => m.roomType === 'ip');
    return d;
  }
  send(o: object) { this.ws.send(JSON.stringify(o)); }
  wait(type: string, pred: (m: any) => boolean = () => true, ms = 4000): Promise<any> { return until(`${type}; closed ${JSON.stringify(this.closed)}; got ${JSON.stringify(this.got).slice(0, 600)}`, () => this.got.find((m) => m.type === type && pred(m)), ms); }
  get id(): string { return this.got.find((m) => m.type === 'display-name').peerId; }
  /** everybody this device was ever told about */
  get seen(): string[] { return this.got.flatMap((m) => (m.type === 'peers' ? m.peers.map((p: any) => p.id) : m.type === 'peer-joined' ? [m.peer.id] : [])); }
  close() { this.ws.close(); }
}
