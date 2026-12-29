import type { FastifyBaseLogger } from 'fastify';
import type { Pool } from 'pg';
import { SYSTEM, audit } from '../audit.js';
import type { Config } from '../config.js';
import { tx } from '../db.js';
import { scan, type Verdict } from './clamav.js';
import type { Drops } from './service.js';

interface Job { id: string; drop_id: string; name: string; size: string; s3_key: string; scan_tries: number }

/**
 * Checks every uploaded file. A file is claimed for two minutes at a time and the claim is renewed while the scan runs, so after a crash another
 * run (or instance) picks it up again. A drop becomes ready only when ALL its files are clean.
 */
export class Scanner {
  constructor(private readonly pool: Pool, private readonly drops: Drops, private readonly cfg: Config, private readonly log: FastifyBaseLogger, private readonly count: (result: string, seconds: number) => void) {}

  private async claim(): Promise<Job | undefined> {
    return (await this.pool.query<Job>(
      `UPDATE drops.files SET next_scan_at = now() + interval '2 minutes', scan_tries = scan_tries + 1 WHERE id = (
         SELECT f.id FROM drops.files f JOIN drops.drops d ON d.id = f.drop_id
          WHERE f.status = 'uploaded' AND f.next_scan_at <= now() AND f.purged_at IS NULL AND d.status IN ('uploading', 'scanning') ORDER BY f.next_scan_at LIMIT 1 FOR UPDATE OF f SKIP LOCKED)
       RETURNING id, drop_id, name, size, s3_key, scan_tries`)).rows[0];
  }

  /** Works until nothing is waiting. */
  async run(): Promise<void> {
    for (let job = await this.claim(); job; job = await this.claim()) await this.one(job);
  }

  private async one(job: Job): Promise<void> {
    const started = Date.now();
    const renew = setInterval(() => void this.pool.query(`UPDATE drops.files SET next_scan_at = now() + interval '2 minutes' WHERE id = $1 AND status = 'uploaded'`, [job.id]).catch(() => undefined), 30_000);
    let v: Verdict;
    try {
      v = await scan(this.cfg.clamav, await this.drops.store.read(job.s3_key));
      if (v.clean && v.bytes !== Number(job.size)) throw new Error(`read ${v.bytes} of ${job.size} bytes`);
    } catch (err) {
      // No verdict = no download. Try again: 5 s, 10 s, 20 s ... up to 10 minutes.
      const wait = Math.min(600, 5 * 2 ** Math.min(job.scan_tries - 1, 10));
      this.log.warn({ err: (err as Error).message, file_id: job.id, tries: job.scan_tries }, 'virus check failed, will try again');
      this.count('error', (Date.now() - started) / 1000);
      await this.pool.query(`UPDATE drops.files SET next_scan_at = now() + make_interval(secs => $2) WHERE id = $1`, [job.id, wait]);
      return;
    } finally { clearInterval(renew); }

    // Archives with a password cannot be looked into. They are allowed, and the page says so. A limit that was exceeded is not: that is how a virus hides.
    const locked = !v.clean && /^Heuristics\.Encrypted\./.test(v.signature!);
    const ok = v.clean || locked;
    this.count(ok ? 'clean' : 'infected', (Date.now() - started) / 1000);
    const file = { name: job.name, size: Number(job.size), sha256: v.sha256 };
    if (ok) {
      await tx(this.pool, async (c) => {
        const { rows } = await c.query('SELECT status, sender_sub FROM drops.drops WHERE id = $1 FOR UPDATE', [job.drop_id]);
        await c.query(`UPDATE drops.files SET status = 'clean', sha256 = $2, scan_note = $3 WHERE id = $1 AND status = 'uploaded'`, [job.id, v.sha256, locked ? 'locked' : null]);
        if (rows[0]?.status !== 'scanning') return;
        const r = await c.query(`UPDATE drops.drops SET status = 'ready', ready_at = now() WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM drops.files WHERE drop_id = $1 AND status <> 'clean')`, [job.drop_id]);
        if (r.rowCount) for (const f of await this.drops.files(job.drop_id, c)) await audit(c, { actor: SYSTEM, action: 'drop_ready', dropId: job.drop_id, target: rows[0].sender_sub, file: f });
      });
      return;
    }
    this.log.warn({ file_id: job.id, signature: v.signature }, 'infected file refused');
    await tx(this.pool, async (c) => {
      const { rows } = await c.query('SELECT sender_sub FROM drops.drops WHERE id = $1 FOR UPDATE', [job.drop_id]);
      await c.query(`UPDATE drops.files SET status = 'infected', sha256 = $2, scan_note = $3 WHERE id = $1`, [job.id, v.sha256, v.signature]);
      await audit(c, { actor: SYSTEM, action: 'file_infected', dropId: job.drop_id, target: rows[0]?.sender_sub, file, details: { signature: v.signature } });
    });
    await this.drops.end(job.drop_id, 'infected', SYSTEM, `${job.name}: ${v.signature}`);
  }
}
