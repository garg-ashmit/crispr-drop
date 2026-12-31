import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { Verifier } from '../auth/oidc.js';
import { HttpProblem } from '../problem.js';

/**
 * Campus Drop's part of "Download my data" in Crispr One (infra/contracts/DATA_EXPORT.txt, D1). Only for Crispr One's own service token. The other side of a
 * connection is somebody else's data: it is counted, never named. Reports ABOUT this person are not in it, they would tell who wrote them.
 */
export function exportRoute(app: FastifyInstance, d: { pool: Pool; verifier: Verifier }): void {
  app.get<{ Params: { sub: string } }>('/internal/v1/export/:sub', async (req, reply) => {
    const caller = await d.verifier.verify(req.headers.authorization);
    if ((caller.clientId ?? caller.sub) !== 'crisper-one' || !caller.scopes?.includes('export:read')) throw new HttpProblem(403, 'forbidden', 'Not allowed');
    const { sub } = req.params;
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sub)) throw new HttpProblem(400, 'invalid_request', 'The account id is not valid');
    const q = async (text: string) => (await d.pool.query(text, [sub])).rows as Record<string, unknown>[];
    const [connections, rules, reports, blocks] = await Promise.all([
      q(`SELECT c.created_at AS from, c.disconnected_at AS until, (SELECT count(*)::int FROM drops.live_meetings m WHERE c.id IN (m.conn_a, m.conn_b)) AS devices_met FROM drops.live_connections c WHERE c.user_sub = $1 ORDER BY c.created_at DESC LIMIT 5000`),
      q('SELECT version, accepted_at FROM drops.live_rules WHERE user_sub = $1'),
      q('SELECT reason, details, status, created_at FROM drops.reports WHERE reporter_sub = $1 ORDER BY created_at DESC LIMIT 1000'),
      q('SELECT scope, reason, until, lifted_at, created_at FROM drops.sanctions WHERE user_sub = $1 ORDER BY created_at DESC LIMIT 1000'),
    ]);
    req.log.info({ sub }, 'data exported for Crispr One');
    return reply.header('cache-control', 'no-store').send({ app: 'campus-drop', made_at: new Date().toISOString(), schema: 1, data: { live_connections: connections, rules_accepted: rules, reports_sent: reports, blocks }, files: [] });
  });
}
