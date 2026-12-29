import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isModerator, requireUser, type Sessions, type User } from '../auth/session.js';
import { Slots } from '../bucket.js';
import type { Config } from '../config.js';
import type { Drops } from '../drops/service.js';
import { HttpProblem } from '../problem.js';
import { attachment } from '../text.js';

/** JSON API of our own pages (/v1). Every change needs the CSRF token in X-CSRF-Token. */
export function apiRoutes(app: FastifyInstance, { config, drops, sessions, wake }: { config: Config; drops: Drops; sessions: Sessions; wake: () => void }): void {
  const uploads = new Slots(6, 100), downloads = new Slots(6, 300);
  const writer = async (req: FastifyRequest): Promise<User> => {
    const u = await requireUser(sessions, req);
    sessions.checkCsrf(u, req.headers['x-csrf-token']);
    return u;
  };
  const busy = () => Object.assign(new HttpProblem(503, 'busy', 'Too many transfers at the same time', 'It continues by itself in a moment.'), { retryAfter: 2 });

  app.get('/me', async (req) => {
    const u = await requireUser(sessions, req);
    return { sub: u.sub, name: u.name, roles: u.roles, usage: await drops.usage(u.sub), unseen: await drops.unseen(u) };
  });

  app.post('/drops', async (req, reply) => {
    const u = await writer(req);
    const id = await drops.create(u, drops.parse(req.body));
    return reply.status(201).send(await drops.progress(id, u));
  });

  app.get<{ Params: { id: string } }>('/drops/:id', async (req) => {
    const { drop: d, files, mine } = await drops.view(req.params.id, await requireUser(sessions, req));
    return {
      id: d.id, status: d.status, mine, from: d.sender_name, created_at: d.created_at, expires_at: d.expires_at,
      files: mine || d.status === 'ready' ? files.map((f) => ({ id: f.id, name: f.name, size: f.size, sha256: f.sha256 })) : [],
    };
  });

  app.get<{ Params: { id: string } }>('/drops/:id/upload', async (req) => drops.progress(req.params.id, await requireUser(sessions, req)));

  app.put<{ Params: { id: string; file: string; n: string } }>('/drops/:id/files/:file/parts/:n', { bodyLimit: config.partSize + 1 }, async (req, reply) => {
    const body = req.body as Readable | undefined;
    try {
      const u = await writer(req);
      const free = uploads.take(u.sub);
      if (!free) throw busy();
      try {
        if (typeof body?.pipe !== 'function') throw new HttpProblem(415, 'invalid_request', 'Send the part as application/octet-stream');
        const length = Number(req.headers['content-length']);
        await drops.putPart(req.params.id, req.params.file, Number(req.params.n), u, body, Number.isSafeInteger(length) ? length : undefined);
      } finally { free(); }
    } catch (err) {
      req.raw.resume(); // read the rest away, so that the browser gets the answer and not a broken connection
      throw err;
    }
    return reply.status(204).send();
  });

  app.post<{ Params: { id: string; file: string } }>('/drops/:id/files/:file/complete', async (req) => {
    const u = await writer(req);
    const status = await drops.completeFile(req.params.id, req.params.file, u);
    wake();
    return { status };
  });

  app.delete<{ Params: { id: string } }>('/drops/:id', async (req, reply) => {
    await drops.deleteOwn(req.params.id, await writer(req));
    return reply.status(204).send();
  });

  /** Always a download with a neutral type: a file of another person must never run as a page of this site. */
  app.get<{ Params: { id: string; file: string } }>('/drops/:id/files/:file/content', async (req, reply) => {
    const u = await requireUser(sessions, req);
    const free = downloads.take(u.sub);
    if (!free) throw busy();
    try {
      const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(req.headers.range ?? '');
      const range = !m || (!m[1] && !m[2]) || req.headers['if-range'] ? null : m[1] ? { start: Number(m[1]), ...(m[2] ? { end: Number(m[2]) } : {}) } : { last: Number(m[2]) };
      const asModerator = isModerator(u) && (u.mfa || !config.modRequireMfa);
      const { body, file, part } = await drops.download(req.params.id, req.params.file, u, range, asModerator);
      body.once('close', free);
      if (part) reply.status(206).header('content-range', `bytes ${part.start}-${part.end}/${file.size}`);
      return reply
        .header('content-type', 'application/octet-stream').header('content-disposition', attachment(file.name)).header('content-length', part ? part.end - part.start + 1 : file.size)
        .header('accept-ranges', 'bytes').header('cache-control', 'private, no-store').header('content-security-policy', "default-src 'none'; sandbox")
        .header('cross-origin-resource-policy', 'same-origin').send(body);
    } catch (err) { free(); throw err; }
  });
}
