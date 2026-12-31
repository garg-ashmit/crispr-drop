import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SID, cookieName, parseCookies } from './auth/session.js';
import { Buckets } from './bucket.js';
import type { Config } from './config.js';
import { HttpProblem } from './problem.js';

/**
 * Request limits per instance. A browser is limited by its session; addresses get a much higher number, because the campus network
 * puts many students behind one address. File parts have their own limit, so a fast upload does not lock the person out of the pages.
 */
export function rateLimit(app: FastifyInstance, o: Config['rateLimit'], secureCookies: boolean): void {
  const perMinute = (n: number) => new Buckets(Math.max(10, n / 2), n / 60);
  const session = perMinute(o.perSession), parts = perMinute(o.partsPerSession), address = perMinute(o.perAddress), known = perMinute(o.perAddress * 4 + o.partsPerSession * 4);
  app.addHook('onClose', async () => { for (const b of [session, parts, address, known]) b.stop(); });
  app.addHook('onRequest', async (req, reply) => {
    // The files of the live page are many small requests at once; they are static and need a session anyway.
    if (/^\/(healthz|readyz|metrics|assets\/|static\/|live\/(?:images|styles|scripts|fonts|sounds|lang)\/)/.test(req.url)) return;
    const sid = parseCookies(req.headers.cookie)[cookieName(SID, secureCookies)];
    const key = sid && createHash('sha256').update(sid).digest('base64url');
    const isPart = req.method === 'PUT' && req.url.includes('/parts/');
    const ok = (key ? known : address).take(req.ip) && (!key || (isPart ? parts : session).take(key));
    if (!ok) {
      reply.header('retry-after', '5');
      throw new HttpProblem(429, 'rate_limited', 'Too many requests', 'Wait a few seconds and try again.');
    }
  });
}
