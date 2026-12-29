import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { HttpProblem } from '../problem.js';

const PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url));
const TYPES: Record<string, string> = {
  png: 'image/png', svg: 'image/svg+xml', woff2: 'font/woff2', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', ts: 'text/plain; charset=utf-8',
};

/** Static files, loaded once at start. Browsers revalidate with an ETag, so a new release is picked up at once. */
export function assetRoutes(app: FastifyInstance): void {
  const files = new Map<string, { body: Buffer; type: string; etag: string }>();
  for (const dir of ['assets', 'static']) {
    for (const f of readdirSync(join(PUBLIC_DIR, dir), { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue;
      const full = join(f.parentPath, f.name);
      const body = readFileSync(full);
      files.set('/' + full.slice(PUBLIC_DIR.length), { body, type: TYPES[f.name.split('.').pop()!] ?? 'application/octet-stream', etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"` });
    }
  }
  const serve = async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split('?')[0]!;
    const f = files.get(path);
    if (!f) throw new HttpProblem(404, 'not_found', 'Not found');
    const fixed = path.startsWith('/assets/');
    reply.header('etag', f.etag).header('cache-control', fixed ? 'public, max-age=86400' : 'public, no-cache');
    if (req.headers['if-none-match'] === f.etag) return reply.status(304).send();
    return reply.type(f.type).send(f.body);
  };
  for (const dir of ['assets', 'static']) app.get(`/${dir}/*`, serve);
}
