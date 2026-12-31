import { randomUUID } from 'node:crypto';
import websocket from '@fastify/websocket';
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { JWTVerifyGetKey } from 'jose';
import type { Pool } from 'pg';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Verifier } from './auth/oidc.js';
import { Sessions } from './auth/session.js';
import type { Config } from './config.js';
import { ping } from './drops/clamav.js';
import { Moderation } from './drops/moderation.js';
import { Scanner } from './drops/scanner.js';
import { Drops } from './drops/service.js';
import { Store } from './drops/store.js';
import { LiveGate } from './live/gate.js';
import { LivePeople } from './live/people.js';
import { loop } from './loop.js';
import { createMetrics } from './metrics.js';
import { HttpProblem, problemBody } from './problem.js';
import { rateLimit } from './ratelimit.js';
import { Switches } from './switches.js';
import { createLayout, esc } from './ui/layout.js';
import { apiRoutes } from './web/api.js';
import { assetRoutes } from './web/assets.js';
import { createVerifier } from './auth/oidc.js';
import { exportRoute } from './web/export.js';
import { modRoutes } from './web/mod.js';
import { pageRoutes } from './web/pages.js';

export interface Deps { config: Config; pool: Pool; verifier: Verifier; keys: JWTVerifyGetKey; fetchFn?: typeof fetch }

export async function buildApp({ config, pool, verifier, keys, fetchFn }: Deps) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const requests = new Counter({ name: 'http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'] as const, registers: [registry] });
  const latency = new Histogram({ name: 'http_request_duration_seconds', help: 'HTTP latency', labelNames: ['method', 'route'] as const, registers: [registry] });
  const metrics = createMetrics(registry, pool, config);
  const page = createLayout(config);

  const app: FastifyInstance = Fastify({
    logger: {
      level: config.logLevel, messageKey: 'msg', base: { service: config.service }, timestamp: () => `,"ts":"${new Date().toISOString()}"`, formatters: { level: (label) => ({ level: label }) },
    },
    genReqId: (req) => { const h = req.headers['x-request-id']; return typeof h === 'string' && /^[\w.:-]{1,128}$/.test(h) ? h : randomUUID(); },
    logController: new LogController({ requestIdLogLabel: 'request_id', disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
    requestTimeout: 300_000, // for receiving one request (a part of 8 MiB), not for downloads
    trustProxy: config.trustProxy,
  });

  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = (body as string).trim();
    if (text === '') return done(null, {});
    try { done(null, JSON.parse(text)); } catch { done(new HttpProblem(400, 'bad_request', 'Invalid JSON body'), undefined); }
  });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));
  // File parts are streamed to the storage, never collected in memory.
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  const csp = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${new URL(config.oidcIssuer).origin}`;
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id).header('x-content-type-options', 'nosniff').header('referrer-policy', 'same-origin').header('x-frame-options', 'DENY').header('content-security-policy', csp);
    if (config.secureCookies) reply.header('strict-transport-security', 'max-age=31536000');
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    requests.inc({ method: req.method, route, status: String(reply.statusCode) });
    latency.observe({ method: req.method, route }, reply.elapsedTime / 1000);
    if (route !== '/healthz' && route !== '/metrics' && route !== '/live/*') req.log.info({ status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, `${req.method} ${route}`);
  });

  const fail = (req: FastifyRequest, reply: FastifyReply, p: HttpProblem) => {
    reply.status(p.status);
    const { retryAfter, size } = p as { retryAfter?: number; size?: number };
    if (retryAfter) reply.header('retry-after', String(retryAfter));
    if (size !== undefined) reply.header('content-range', `bytes */${size}`);
    if (req.headers.accept?.includes('text/html')) {
      return reply.type('text/html; charset=utf-8').send(page({ title: p.title, user: null, body: `<div class="card narrow"><h1>${esc(p.title)}</h1>${p.detail ? `<p class="muted">${esc(p.detail)}</p>` : ''}<a class="btn ghost" href="/">Back to the start</a></div>` }));
    }
    return reply.type('application/problem+json').send(problemBody(p, req.url.split('?')[0]!, req.id));
  };
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    let p: HttpProblem;
    if (err instanceof HttpProblem) { p = err; if (err.cause) req.log.warn({ err: (err.cause as Error).message, code: err.code }, 'request failed'); }
    else if (err.statusCode !== undefined && err.statusCode < 500) p = new HttpProblem(err.statusCode, 'bad_request', 'Bad request', err.message);
    else { req.log.error({ err }, 'unhandled error'); p = new HttpProblem(500, 'internal', 'Internal error'); }
    fail(req, reply, p);
  });
  app.setNotFoundHandler((req, reply) => fail(req, reply, new HttpProblem(404, 'not_found', 'Page not found')));

  rateLimit(app, config.rateLimit, config.secureCookies);
  const store = new Store(config.s3);
  const switches = new Switches(pool);
  const drops = new Drops(pool, store, config, switches);
  const sessions = new Sessions(config, pool, verifier, keys, fetchFn);
  const people = new LivePeople(pool);
  const moderation = new Moderation(pool, drops, people, config);
  const scanner = new Scanner(pool, drops, config, app.log, (result, seconds) => { metrics.scans.inc({ result }); metrics.scanTime.observe(seconds); });
  const live = new LiveGate({
    config, pool, sessions, drops, people, switches, log: app.log,
    metrics: { connections: (n) => metrics.liveConnections.set(n), message: (result) => metrics.liveMessages.inc({ result }), join: (result) => metrics.liveJoins.inc({ result }) },
    offPage: (u) => page({ title: 'Live Drop is switched off', user: u, csrf: u ? sessions.csrfToken(u) : undefined, active: 'live', body: `<div class="card narrow"><h1>Live Drop is switched off</h1><p>The moderators switched it off for the moment.</p>${config.stored ? '<a class="btn" href="/send">Send files instead</a>' : ''}</div>` }),
  });

  app.get('/healthz', async () => ({ status: 'ok' }));
  // With stored drops the app can do useful work without the scanner (files wait) and without PairDrop: those two are shown but do not make it "not ready".
  // With Live Drop alone, PairDrop is what counts.
  app.get('/readyz', async (_req, reply) => {
    const word = (ok: boolean) => (ok ? 'ok' : 'down');
    const [db, pairdrop, storage, scan] = await Promise.all([pool.query('SELECT 1').then(() => true, () => false), live.upstreamReady(), ...(config.stored ? [store.ready(), ping(config.clamav)] : [])]);
    const ok = db && (config.stored ? storage! : pairdrop);
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ready' : 'not_ready', checks: { database: word(db), pairdrop: word(pairdrop), ...(config.stored ? { storage: word(storage!), scanner: word(scan!) } : {}) } });
  });
  // For the monitoring inside the server only. The gate also refuses it; whoever comes through a proxy gets nothing here.
  app.get('/metrics', async (req, reply) => { if (req.headers['x-forwarded-for']) throw new HttpProblem(404, 'not_found', 'Page not found'); return reply.type(registry.contentType).send(await registry.metrics()); });

  const loops: ReturnType<typeof loop>[] = [];
  const wake = () => { for (const l of loops) l.wake(); };
  assetRoutes(app);
  sessions.register(app);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  await app.register(async (scope) => live.register(scope));
  pageRoutes(app, { config, drops, people, sessions, moderation, switches, page });
  exportRoute(app, { pool, verifier: createVerifier({ issuer: config.oidcIssuer, audience: 'urn:crisper:export', keys }) });
  modRoutes(app, { config, drops, sessions, moderation, switches, page });
  if (config.stored) await app.register(async (v1) => apiRoutes(v1, { config, drops, sessions, wake }), { prefix: '/v1' });

  let forgotten = 0;
  const failed = (what: string) => (err: unknown) => app.log.error({ err }, `${what} failed`);
  /** Background work: virus checks and clean-up. Several instances may do it at the same time (row locks). */
  const start = () => {
    for (let i = 0; config.stored && i < config.scanConcurrency; i++) loops.push(loop(config.pollMs, () => scanner.run(), failed('virus check loop')));
    loops.push(loop(config.pollMs * 5, async () => {
      const r = config.stored ? await drops.cleanUp() : { failed: 0 };
      if (r.failed) app.log.warn({ drops: r.failed }, 'files could not be removed, will try again');
      if (Date.now() - forgotten > 3600_000) { await drops.forget(); await people.forget(config.live.logDays); forgotten = Date.now(); }
    }, failed('clean-up')));
  };
  const stop = async () => { await Promise.all(loops.splice(0).map((l) => l.stop())); store.close(); };

  return { app, drops, people, sessions, moderation, scanner, live, switches, store, metrics, start, stop };
}
export type Built = Awaited<ReturnType<typeof buildApp>>;
