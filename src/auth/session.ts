import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Pool } from 'pg';
import type { Config } from '../config.js';
import { HttpProblem } from '../problem.js';
import { clean, cut, email as parseEmail } from '../text.js';
import { discover, MFA, tokenProblem, type Discovery, type Verifier } from './oidc.js';

/** The signed-in person as this app sees it. */
export interface User {
  sub: string;
  /** only when the issuer says it is verified: drops for named people are matched by it */
  email?: string;
  name: string;
  roles: string[];
  /** signed in with a second factor */
  mfa: boolean;
  /** hash of the session id, used for the CSRF token */
  sessionHash: string;
}

export const SID = 'cd_sid';
/** Over https the browser enforces the prefix: no other site below the same domain, such as a student's page, can set or replace these cookies. */
export const cookieName = (name: string, secure: boolean) => (secure ? `__Host-${name}` : name);
const FLOW = 'cd_oidc';
const WHO = 'cd_who';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore broken cookie */ }
  }
  return out;
}

function cookie(name: string, value: string, opts: { maxAge: number; secure: boolean }): string {
  return `${cookieName(name, opts.secure)}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${opts.maxAge}${opts.secure ? '; Secure' : ''}`;
}

const b64url = (b: Buffer) => b.toString('base64url');
const sameText = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function displayName(claims: { name?: unknown; preferred_username?: unknown; email?: unknown; sub: string }): string {
  const pick = [claims.name, claims.preferred_username, typeof claims.email === 'string' ? claims.email.split('@')[0] : undefined]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? `member-${claims.sub.slice(0, 6)}`;
  return cut(clean(pick).replace(/[<>]/g, '').trim(), 60) || `member-${claims.sub.slice(0, 6)}`;
}

/** Only same-site relative paths, never "//host" or schemes. */
export function safeNext(next: unknown): string {
  return typeof next === 'string' && /^\/(?![/\\])[\x21-\x7e]*$/.test(next) ? next : '/';
}

export class Sessions {
  private discovery?: Discovery;

  constructor(
    private readonly cfg: Config,
    private readonly pool: Pool,
    private readonly verifier: Verifier,
    private readonly keys: JWTVerifyGetKey,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private sign(data: string): string {
    return createHmac('sha256', this.cfg.sessionSecret).update(data).digest('base64url');
  }

  csrfToken(user: User): string {
    return this.sign(`csrf:${user.sessionHash}`);
  }

  checkCsrf(user: User, token: unknown): void {
    const want = Buffer.from(this.csrfToken(user));
    const got = Buffer.from(typeof token === 'string' ? token : '');
    if (want.length !== got.length || !timingSafeEqual(want, got)) {
      throw new HttpProblem(403, 'csrf', 'Form expired', 'Reload the page and try again.');
    }
  }

  private async getDiscovery(): Promise<Discovery> {
    if (this.discovery) return this.discovery;
    try {
      this.discovery = await discover({ issuer: this.cfg.oidcIssuer, identityUrl: this.cfg.identityUrl, fetch: this.fetchFn });
    } catch (err) {
      throw Object.assign(new HttpProblem(503, 'issuer_unavailable', 'Sign-in is not available right now', 'Try again in a minute.'), { cause: err });
    }
    return this.discovery;
  }

  private redirectUri(): string {
    return `${this.cfg.publicUrl}/auth/callback`;
  }

  /** Session from the cookie, or null. */
  async fromRequest(req: Pick<FastifyRequest | IncomingMessage, 'headers'>): Promise<User | null> {
    const sid = parseCookies(req.headers.cookie)[cookieName(SID, this.cfg.secureCookies)];
    if (!sid || sid.length > 100) return null;
    const hash = sha256(sid);
    const { rows } = await this.pool.query<{ user_sub: string; email: string | null; display_name: string; roles: string[]; mfa: boolean }>(
      'SELECT user_sub, email, display_name, roles, mfa FROM drops.sessions WHERE id_hash = $1 AND expires_at > now()', [hash],
    );
    const r = rows[0];
    if (!r) return null;
    return { sub: r.user_sub, email: r.email ?? undefined, name: r.display_name, roles: r.roles, mfa: r.mfa, sessionHash: hash };
  }

  register(app: FastifyInstance): void {
    app.get('/login', async (req, reply) => {
      const next = safeNext((req.query as { next?: unknown }).next);
      const d = await this.getDiscovery();
      const verifier = b64url(randomBytes(32));
      const state = b64url(randomBytes(16));
      const nonce = b64url(randomBytes(16));
      const flow = JSON.stringify({ state, nonce, verifier, next, exp: Date.now() + 600_000 });
      const payload = Buffer.from(flow).toString('base64url');
      reply.header('set-cookie', cookie(FLOW, `${payload}.${this.sign(payload)}`, { maxAge: 600, secure: this.cfg.secureCookies }));
      const u = new URL(d.authorization_endpoint);
      u.search = new URLSearchParams({
        client_id: this.cfg.oidcClientId, response_type: 'code', redirect_uri: this.redirectUri(),
        scope: 'openid profile email roles', state, nonce,
        code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
      }).toString();
      return reply.redirect(u.toString());
    });

    app.get('/auth/callback', async (req, reply) => {
      const q = req.query as { code?: string; state?: string; error?: string };
      const raw = parseCookies(req.headers.cookie)[cookieName(FLOW, this.cfg.secureCookies)] ?? '';
      const [payload, sig] = raw.split('.');
      if (!payload || !sig || !sameText(this.sign(payload), sig)) throw new HttpProblem(400, 'login_expired', 'Sign-in expired', 'Start again from the sign-in button.');
      const flow = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { state: string; nonce: string; verifier: string; next: string; exp: number };
      if (flow.exp < Date.now() || flow.state !== q.state) throw new HttpProblem(400, 'login_expired', 'Sign-in expired', 'Start again from the sign-in button.');
      if (q.error || !q.code) throw new HttpProblem(400, 'login_failed', 'Sign-in was cancelled or failed');

      const d = await this.getDiscovery();
      const res = await this.fetchFn(d.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: q.code, redirect_uri: this.redirectUri(),
          client_id: this.cfg.oidcClientId, code_verifier: flow.verifier,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new HttpProblem(502, 'login_failed', 'Sign-in failed', `token endpoint HTTP ${res.status}`);
      const tok = (await res.json()) as { access_token?: string; id_token?: string };
      if (!tok.access_token || !tok.id_token) throw new HttpProblem(502, 'login_failed', 'Sign-in failed', 'missing tokens');

      // ID token: who signed in (nonce binds it to this browser). Access token: validated like every API call would.
      const { payload: idc } = await jwtVerify(tok.id_token, this.keys, { issuer: this.cfg.oidcIssuer, audience: this.cfg.oidcClientId })
        .catch((err: unknown) => { throw tokenProblem(err); });
      if (idc.nonce !== flow.nonce) throw new HttpProblem(401, 'invalid_token', 'Sign-in failed', 'nonce mismatch');
      const p = await this.verifier.verify(`Bearer ${tok.access_token}`);
      if (p.sub !== idc.sub) throw new HttpProblem(401, 'invalid_token', 'Sign-in failed', 'subject mismatch');

      const sid = b64url(randomBytes(32));
      await this.pool.query(
        `INSERT INTO drops.sessions (id_hash, user_sub, email, display_name, roles, expires_at, mfa)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6), $7)`,
        [sha256(sid), p.sub, idc.email_verified === true && typeof idc.email === 'string' ? parseEmail(idc.email) : null, displayName({ ...idc, sub: p.sub }), p.roles, this.cfg.sessionHours, p.mfa || idc.acr === MFA],
      );
      req.log.info({ sub: p.sub }, 'signed in');
      // Paired devices are kept in the browser. When another person signs in on the same computer they must not inherit them.
      const who = this.sign(`who:${p.sub}`).slice(0, 22);
      const before = parseCookies(req.headers.cookie)[cookieName(WHO, this.cfg.secureCookies)];
      if (before && before !== who) reply.header('clear-site-data', '"storage"');
      reply.header('set-cookie', [
        cookie(WHO, who, { maxAge: 400 * 86_400, secure: this.cfg.secureCookies }),
        cookie(SID, sid, { maxAge: this.cfg.sessionHours * 3600, secure: this.cfg.secureCookies }),
        cookie(FLOW, '', { maxAge: 0, secure: this.cfg.secureCookies }),
      ]);
      return reply.redirect(flow.next);
    });

    app.post('/logout', async (req, reply) => {
      const user = await this.fromRequest(req);
      if (user) {
        this.checkCsrf(user, (req.body as { csrf?: unknown } | undefined)?.csrf);
        await this.pool.query('DELETE FROM drops.sessions WHERE id_hash = $1', [user.sessionHash]);
      }
      reply.header('set-cookie', cookie(SID, '', { maxAge: 0, secure: this.cfg.secureCookies }));
      return reply.redirect('/');
    });
  }

  /** For tests and tools: create a session directly, returns the cookie value. */
  async createSessionForTest(u: { sub: string; name: string; email?: string; roles?: string[]; mfa?: boolean }): Promise<string> {
    const sid = b64url(randomBytes(32));
    await this.pool.query(
      `INSERT INTO drops.sessions (id_hash, user_sub, display_name, roles, expires_at, mfa, email) VALUES ($1, $2, $3, $4, now() + interval '1 hour', $5, $6)`,
      [sha256(sid), u.sub, u.name, u.roles ?? ['student'], u.mfa ?? false, u.email ?? null],
    );
    return `${SID}=${sid}`;
  }
}

export async function requireUser(sessions: Sessions, req: FastifyRequest): Promise<User> {
  const u = await sessions.fromRequest(req);
  if (!u) throw new HttpProblem(401, 'unauthenticated', 'Sign in required');
  return u;
}

export function loginRedirect(reply: FastifyReply, url: string) {
  return reply.redirect(`/login?next=${encodeURIComponent(url)}`);
}

/** Moderator pages: role moderator or admin, and a second factor unless MOD_REQUIRE_MFA=false. */
export const isModerator = (u: User | null) => !!u && (u.roles.includes('moderator') || u.roles.includes('admin'));
