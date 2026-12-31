import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { HttpProblem } from '../problem.js';

export interface Identity {
  sub: string;
  email?: string;
  roles: string[];
  /** true when the token proves a second factor (needed for moderation routes) */
  mfa: boolean;
  /** service tokens: which app, and what it may do */
  clientId?: string;
  scopes?: string[];
}

export interface Verifier {
  verify(authorizationHeader: string | undefined): Promise<Identity>;
}

export interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }

export const MFA = 'urn:crisper:mfa';
const rebase = (url: string, origin: string) => { const u = new URL(url); return new URL(u.pathname + u.search, origin).toString(); };

/**
 * The issuer's discovery document. Browsers and tokens always use the issuer's public address; this server may reach the same Crispr One at
 * another one (IDENTITY_URL, it runs on another machine), so the addresses are sorted: the sign-in page public, tokens and keys internal.
 */
export async function discover(o: { issuer: string; identityUrl?: string; fetch?: typeof fetch }): Promise<Discovery> {
  const doc = `${o.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const res = await (o.fetch ?? fetch)(o.identityUrl ? rebase(doc, o.identityUrl) : doc, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`discovery failed: HTTP ${res.status}`);
  const d = (await res.json()) as Discovery;
  if (d.issuer !== o.issuer || !d.jwks_uri) throw new Error('discovery document does not match the configured issuer');
  if (!o.identityUrl) return d;
  return { ...d, authorization_endpoint: rebase(d.authorization_endpoint, o.issuer), token_endpoint: rebase(d.token_endpoint, o.identityUrl), jwks_uri: rebase(d.jwks_uri, o.identityUrl) };
}

/** Signing keys through the discovery document, so it works with Crispr One (ES256) and the mock server (RS256). Looked up on first use, retried after a failure. */
export function discoveredKeys(issuer: string, identityUrl?: string): JWTVerifyGetKey {
  let jwks: JWTVerifyGetKey | undefined;
  return async (header, token) => {
    jwks ??= createRemoteJWKSet(new URL((await discover({ issuer, identityUrl })).jwks_uri));
    return jwks(header, token);
  };
}

/** The sign-in service being away is not the caller's fault: 503, not "bad token". */
export function tokenProblem(err: unknown): HttpProblem {
  if (!(err instanceof errors.JOSEError) || err instanceof errors.JWKSTimeout || err.code === 'ERR_JOSE_GENERIC') {
    return new HttpProblem(503, 'identity_unavailable', 'The token cannot be checked right now');
  }
  return new HttpProblem(401, 'invalid_token', 'Invalid or expired token');
}

export function createVerifier(opts: { issuer: string; audience?: string; keys: JWTVerifyGetKey }): Verifier {
  return {
    async verify(header) {
      const m = /^Bearer (.+)$/.exec(header ?? '');
      if (!m) throw new HttpProblem(401, 'unauthenticated', 'Authentication required');
      let payload;
      try {
        ({ payload } = await jwtVerify(m[1]!, opts.keys, { issuer: opts.issuer, audience: opts.audience, requiredClaims: ['sub', 'exp'] }));
      } catch (err) {
        throw tokenProblem(err);
      }
      return {
        sub: String(payload.sub),
        email: typeof payload.email === 'string' ? payload.email : undefined,
        roles: Array.isArray(payload.roles) ? payload.roles.filter((r): r is string => typeof r === 'string') : [],
        mfa: payload.acr === MFA,
        ...(typeof payload.client_id === 'string' ? { clientId: payload.client_id } : {}),
        ...(typeof payload.scope === 'string' ? { scopes: payload.scope.split(' ') } : {}),
      };
    },
  };
}
