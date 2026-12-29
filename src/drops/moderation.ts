import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit.js';
import type { User } from '../auth/session.js';
import type { Config } from '../config.js';
import { tx } from '../db.js';
import { HttpProblem } from '../problem.js';
import type { Switch } from '../switches.js';
import { clean, cut, email as parseEmail, isUuid } from '../text.js';
import type { LivePeople } from '../live/people.js';
import type { DropRow, Drops } from './service.js';

export const REASONS = { illegal: 'Illegal content', copyright: 'Copyright: the sender may not share this', harassment: 'Harassment or a threat', malware: 'Virus or scam', other: 'Something else' } as const;
export type Reason = keyof typeof REASONS;
export const isReason = (v: unknown): v is Reason => typeof v === 'string' && Object.hasOwn(REASONS, v);
const text = (v: unknown, max: number) => (typeof v === 'string' ? cut(v.split('\n').map((l) => clean(l)).join('\n').trim(), max) : '');

export interface ReportRow {
  id: string; kind: 'stored' | 'live'; drop_id: string | null; reporter_sub: string; reporter_name: string; reason: Reason; details: string; created_at: Date;
  /** the person of a live drop the report is about */
  target_sub: string | null; target_name: string | null;
  sender_sub: string | null; sender_name: string | null; drop_status: string | null;
}

export class Moderation {
  constructor(private readonly pool: Pool, private readonly drops: Drops, private readonly people: LivePeople, private readonly cfg: Config) {}

  // ---- anybody

  async report(u: User, r: { dropId?: string; meeting?: string; reason: unknown; details: unknown }): Promise<void> {
    if (!isReason(r.reason)) throw new HttpProblem(400, 'invalid_request', 'Choose a reason');
    const details = text(r.details, 1000);
    const target = r.meeting ? await this.people.other(r.meeting, u.sub) : null;
    if (r.meeting && !target) throw new HttpProblem(404, 'not_found', 'Person not found', 'You can report people you were connected with in the last 30 days.');
    if (!r.dropId && !target && details.length < 10) throw new HttpProblem(400, 'invalid_request', 'Describe what happened', 'Nothing of a live drop is stored, so tell us who sent what and when.');
    if (r.dropId) {
      const v = await this.drops.view(r.dropId, u);
      if (v.mine) throw new HttpProblem(400, 'own_drop', 'This is your own drop', 'You can delete it.');
    }
    const recent = await this.pool.query(`SELECT count(*)::int n FROM drops.reports WHERE reporter_sub = $1 AND created_at > now() - interval '1 day'`, [u.sub]);
    if (recent.rows[0].n >= 20) throw new HttpProblem(429, 'too_many_reports', 'You sent many reports today', 'Please contact the moderators directly.');
    await tx(this.pool, async (c) => {
      const ins = await c.query(
        `INSERT INTO drops.reports (kind, drop_id, reporter_sub, reporter_name, reason, details, target_sub, target_name) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING id`,
        [r.dropId ? 'stored' : 'live', r.dropId ?? null, u.sub, u.name, r.reason, details, target?.sub ?? null, target?.name ?? null]);
      if (ins.rowCount) await audit(c, { actor: u, action: 'reported', dropId: r.dropId, target: target?.sub, details: { reason: r.reason } });
    });
  }

  // ---- moderators

  async openReports(): Promise<ReportRow[]> {
    return (await this.pool.query<ReportRow>(
      `SELECT r.*, d.sender_sub, d.sender_name, d.status drop_status FROM drops.reports r LEFT JOIN drops.drops d ON d.id = r.drop_id WHERE r.status = 'open' ORDER BY r.created_at LIMIT 100`)).rows;
  }

  async drop(id: string): Promise<DropRow | null> {
    return isUuid(id) ? (await this.pool.query<DropRow>('SELECT * FROM drops.drops WHERE id = $1', [id])).rows[0] ?? null : null;
  }

  /** Nobody decides about their own drop. */
  private async other(c: PoolClient, id: string, m: User): Promise<DropRow> {
    const { rows } = isUuid(id) ? await c.query<DropRow>('SELECT * FROM drops.drops WHERE id = $1 FOR UPDATE', [id]) : { rows: [] };
    if (!rows[0]) throw new HttpProblem(404, 'not_found', 'Drop not found');
    if (rows[0].sender_sub === m.sub) throw new HttpProblem(403, 'own_drop', 'This is your own drop', 'Another moderator must decide.');
    return rows[0];
  }

  /** From this moment nobody can open it, and running downloads stop. The files are kept for a while in case the block was a mistake. */
  async block(id: string, m: User, reason: unknown): Promise<void> {
    const why = text(reason, 300);
    if (!why) throw new HttpProblem(400, 'invalid_request', 'Give a reason');
    await tx(this.pool, async (c) => {
      const d = await this.other(c, id, m);
      if (!['uploading', 'scanning', 'ready'].includes(d.status)) throw new HttpProblem(409, 'not_active', `The drop is already ${d.status}`);
      await c.query(`UPDATE drops.drops SET status = 'blocked', status_reason = $2, blocked_from = $3, ended_at = now() WHERE id = $1`, [id, why, d.status]);
      await audit(c, { actor: m, action: 'drop_blocked', dropId: id, target: d.sender_sub, details: { reason: why } });
    });
    this.drops.cutDownloads(id);
  }

  async unblock(id: string, m: User): Promise<void> {
    await tx(this.pool, async (c) => {
      const d = await this.other(c, id, m);
      if (d.status !== 'blocked') throw new HttpProblem(409, 'not_blocked', 'The drop is not blocked');
      if ((await this.drops.files(id, c)).some((f) => f.purged_at)) throw new HttpProblem(409, 'purged', 'The files are already removed');
      await c.query(`UPDATE drops.drops SET status = $2, status_reason = NULL, blocked_from = NULL, ended_at = NULL, last_upload_at = now() WHERE id = $1`, [id, d.blocked_from ?? 'scanning']);
      await audit(c, { actor: m, action: 'drop_unblocked', dropId: id, target: d.sender_sub });
    });
  }

  /** Removes the files of a drop from the storage now. Cannot be undone. */
  async removeFiles(id: string, m: User): Promise<void> {
    await tx(this.pool, async (c) => {
      const d = await this.other(c, id, m);
      if (d.status !== 'blocked') throw new HttpProblem(409, 'not_blocked', 'Block the drop first');
      await audit(c, { actor: m, action: 'files_removed', dropId: id, target: d.sender_sub });
    });
    await this.drops.end(id, 'deleted', m, 'removed by a moderator');
  }

  async closeReport(id: string, m: User, status: 'handled' | 'dismissed'): Promise<void> {
    if (!isUuid(id)) throw new HttpProblem(404, 'not_found', 'Report not found');
    await tx(this.pool, async (c) => {
      const { rows } = await c.query('SELECT r.*, d.sender_sub FROM drops.reports r LEFT JOIN drops.drops d ON d.id = r.drop_id WHERE r.id = $1 AND r.status = $2 FOR UPDATE OF r', [id, 'open']);
      if (!rows[0]) throw new HttpProblem(404, 'not_found', 'Report not found', 'Another moderator may have closed it.');
      if ((rows[0].sender_sub ?? rows[0].target_sub) === m.sub) throw new HttpProblem(403, 'own_drop', 'This report is about you', 'Another moderator must decide.');
      await c.query('UPDATE drops.reports SET status = $2, handled_by = $3, handled_at = now() WHERE id = $1', [id, status, m.sub]);
      await audit(c, { actor: m, action: 'report_closed', dropId: rows[0].drop_id ?? undefined, details: { report: id, status } });
    });
  }

  /** Accepts a user id, or a verified address of somebody who is known here. */
  async person(raw: unknown): Promise<{ sub: string; name: string } | null> {
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (!v || v.length > 200) return null;
    const e = parseEmail(v);
    const { rows } = await this.pool.query<{ sub: string; name: string }>(
      `SELECT sub, name FROM (
         SELECT user_sub sub, display_name name, created_at FROM drops.sessions WHERE user_sub = $1 OR email = $2
         UNION ALL SELECT sender_sub, sender_name, created_at FROM drops.drops WHERE sender_sub = $1 OR sender_email = $2
         UNION ALL SELECT user_sub, COALESCE(user_name, user_sub), created_at FROM drops.access WHERE user_sub IS NOT NULL AND (user_sub = $1 OR email = $2)
         UNION ALL SELECT user_sub, user_name, created_at FROM drops.live_connections WHERE user_sub = $1) x ORDER BY created_at DESC LIMIT 1`, [v, e]);
    return rows[0] ?? null;
  }

  private async mustFind(raw: unknown, m: User): Promise<{ sub: string; name: string }> {
    const p = await this.person(raw);
    if (!p) throw new HttpProblem(404, 'unknown_person', 'Person not found', 'Use the user id or the college e-mail address of somebody who has used Campus Drop.');
    if (p.sub === m.sub) throw new HttpProblem(403, 'yourself', 'You cannot do this for yourself', 'Another moderator must decide.');
    return p;
  }

  async stop(raw: unknown, m: User, o: { scope: unknown; days: unknown; reason: unknown }): Promise<string> {
    const p = await this.mustFind(raw, m);
    const scope = o.scope === 'stored' || o.scope === 'live' || o.scope === 'all' ? o.scope : null;
    const days = o.days === '' || o.days === undefined ? null : Number(o.days);
    const reason = text(o.reason, 300);
    if (!scope || !reason || (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650))) throw new HttpProblem(400, 'invalid_request', 'Give a scope, a reason and a number of days (or none)');
    await tx(this.pool, async (c) => {
      await c.query(`INSERT INTO drops.sanctions (user_sub, user_name, scope, reason, until, created_by) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6)`, [p.sub, p.name, scope, reason, days, m.sub]);
      await audit(c, { actor: m, action: 'sender_stopped', target: p.sub, details: { name: p.name, scope, days, reason } });
    });
    return p.name;
  }

  async allow(id: string, m: User): Promise<void> {
    if (!isUuid(id)) throw new HttpProblem(404, 'not_found', 'Not found');
    await tx(this.pool, async (c) => {
      const { rows } = await c.query('SELECT user_sub FROM drops.sanctions WHERE id = $1 AND lifted_at IS NULL FOR UPDATE', [id]);
      if (!rows[0]) throw new HttpProblem(404, 'not_found', 'Not found');
      if (rows[0].user_sub === m.sub) throw new HttpProblem(403, 'yourself', 'You cannot do this for yourself');
      await c.query('UPDATE drops.sanctions SET lifted_at = now(), lifted_by = $2 WHERE id = $1', [id, m.sub]);
      await audit(c, { actor: m, action: 'sender_allowed', target: rows[0].user_sub });
    });
  }

  async stoppedPeople() {
    return (await this.pool.query<{ id: string; user_sub: string; user_name: string; scope: string; reason: string; until: Date | null; created_at: Date }>(
      `SELECT * FROM drops.sanctions WHERE lifted_at IS NULL AND (until IS NULL OR until > now()) ORDER BY created_at DESC LIMIT 200`)).rows;
  }

  async quota(raw: unknown, m: User, gb: unknown): Promise<string> {
    const p = await this.mustFind(raw, m);
    const n = Math.round(Number(gb) * 1e9);
    if (!Number.isSafeInteger(n) || n <= 0 || n > this.cfg.limits.userMaxBytes) throw new HttpProblem(400, 'invalid_request', `The limit must be between 0 and ${this.cfg.limits.userMaxBytes / 1e9} GB`);
    await tx(this.pool, async (c) => {
      await c.query('INSERT INTO drops.quotas (user_sub, bytes, granted_by) VALUES ($1, $2, $3) ON CONFLICT (user_sub) DO UPDATE SET bytes = $2, granted_by = $3', [p.sub, n, m.sub]);
      await audit(c, { actor: m, action: 'quota_changed', target: p.sub, details: { name: p.name, bytes: n } });
    });
    return p.name;
  }

  async flip(name: Switch, enabled: boolean, m: User): Promise<void> {
    await tx(this.pool, async (c) => {
      const r = await c.query('UPDATE drops.switches SET enabled = $2, updated_by = $3 WHERE name = $1 AND enabled <> $2', [name, enabled, m.sub]);
      if (r.rowCount) await audit(c, { actor: m, action: 'switch_changed', details: { name, enabled } });
    });
  }

  /** The log for a complaint: by drop, checksum or person. The search itself is logged too. */
  async search(q: string, m: User) {
    const v = q.trim().slice(0, 200);
    if (!v) return null;
    const p = isUuid(v) || /^[0-9a-f]{64}$/.test(v) ? null : await this.person(v);
    await audit(this.pool, { actor: m, action: 'log_search', target: p?.sub, details: { query: v } });
    const { rows } = await this.pool.query<{ actor_name: string; actor_sub: string; action: string; drop_id: string | null; target_sub: string | null; file_name: string | null; file_size: string | null; sha256: string | null; details: Record<string, unknown>; created_at: Date }>(
      `SELECT * FROM drops.audit WHERE action <> 'log_search' AND (drop_id = $1 OR drop_id IN (SELECT drop_id FROM drops.audit WHERE sha256 = $2) OR actor_sub = $3 OR target_sub = $3) ORDER BY id DESC LIMIT 300`,
      [isUuid(v) ? v : null, v, p?.sub ?? v]);
    const live = (await this.pool.query<{ created_at: Date; disconnected_at: Date | null }>('SELECT created_at, disconnected_at FROM drops.live_connections WHERE user_sub = $1 ORDER BY created_at DESC LIMIT 50', [p?.sub ?? v])).rows;
    return { person: p, entries: rows, live, met: p ? await this.people.history(p.sub) : [] };
  }
}
