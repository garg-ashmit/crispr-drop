import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Pool, PoolClient } from 'pg';
import { SYSTEM, audit, type Actor } from '../audit.js';
import type { User } from '../auth/session.js';
import type { Config } from '../config.js';
import { tx, type Db } from '../db.js';
import { HttpProblem } from '../problem.js';
import type { Switches } from '../switches.js';
import { bytes, clean, cut, email as parseEmail, fileName, isUuid } from '../text.js';
import type { Store } from './store.js';

export type DropStatus = 'uploading' | 'scanning' | 'ready' | 'infected' | 'blocked' | 'deleted' | 'expired' | 'cancelled';

export interface DropRow {
  id: string; sender_sub: string; sender_name: string; sender_email: string | null; message: string; audience: 'people' | 'link'; link_key: string | null;
  status: DropStatus; status_reason: string | null; blocked_from: DropStatus | null; expires_at: Date; ready_at: Date | null; ended_at: Date | null; created_at: Date;
}
export interface FileRow {
  id: string; drop_id: string; position: number; name: string; size: number; modified_ms: number | null; s3_key: string; upload_id: string | null;
  status: 'uploading' | 'uploaded' | 'clean' | 'infected'; sha256: string | null; scan_note: string | null; scan_tries: number; purged_at: Date | null;
}
export interface AccessRow { via: 'named' | 'link'; email: string | null; user_sub: string | null; user_name: string | null; first_opened_at: Date | null; downloads: number }

export interface NewDrop { message: string; audience: 'people' | 'link'; recipients: string[]; days: number; files: { name: string; size: number; modified_ms: number | null }[] }

/** Statuses in which the files must disappear from the storage. */
const GONE: DropStatus[] = ['infected', 'deleted', 'expired', 'cancelled'];
const DAY = 86_400_000;
const LOCK_SPACE = 7301; // advisory locks of this app: (LOCK_SPACE, 1) = the storage budget

const notFound = () => new HttpProblem(404, 'not_found', 'Drop not found', 'It does not exist, it is over, or it was not sent to you.');
const conflict = (code: string, title: string, detail?: string) => new HttpProblem(409, code, title, detail);
const invalid = (detail: string) => new HttpProblem(400, 'invalid_request', 'Please check the form', detail);

const file = (r: Record<string, unknown>): FileRow => ({ ...(r as unknown as FileRow), size: Number(r.size), modified_ms: r.modified_ms === null ? null : Number(r.modified_ms) });

export class Drops {
  /** Downloads that are running on this instance, so that a block stops them in the middle. */
  private readonly streams = new Map<string, Set<Readable>>();

  constructor(private readonly pool: Pool, readonly store: Store, private readonly cfg: Config, private readonly switches: Switches) {}

  // ---------------------------------------------------------------- limits

  partSize(size: number, n: number): number {
    const p = this.cfg.partSize;
    return n * p <= size ? p : size - (n - 1) * p;
  }
  partCount(size: number): number { return Math.ceil(size / this.cfg.partSize); }

  async usage(sub: string, db: Db = this.pool): Promise<{ stored: number; limit: number; today: number; dayLimit: number }> {
    const { rows } = await db.query<{ stored: string; today: string; quota: string | null }>(
      `SELECT COALESCE(sum(f.size) FILTER (WHERE f.purged_at IS NULL), 0) stored,
              COALESCE(sum(f.day_bytes) FILTER (WHERE f.created_at > now() - interval '24 hours'), 0) today,
              (SELECT bytes FROM drops.quotas WHERE user_sub = $1) quota
         FROM drops.files f JOIN drops.drops d ON d.id = f.drop_id WHERE d.sender_sub = $1`, [sub]);
    const r = rows[0]!;
    return { stored: Number(r.stored), limit: r.quota === null ? this.cfg.limits.userBytes : Number(r.quota), today: Number(r.today), dayLimit: this.cfg.limits.dayBytes };
  }

  async totalStored(db: Db = this.pool): Promise<number> {
    return Number((await db.query('SELECT COALESCE(sum(size), 0) n FROM drops.files WHERE purged_at IS NULL')).rows[0].n);
  }

  async stopped(sub: string, scope: 'stored' | 'live', db: Db = this.pool): Promise<{ reason: string; until: Date | null } | null> {
    const { rows } = await db.query<{ reason: string; until: Date | null }>(
      `SELECT reason, until FROM drops.sanctions WHERE user_sub = $1 AND scope IN ($2, 'all') AND lifted_at IS NULL AND (until IS NULL OR until > now())
        ORDER BY until DESC NULLS FIRST LIMIT 1`, [sub, scope]);
    return rows[0] ?? null;
  }

  private async maySend(sub: string, db: Db = this.pool): Promise<void> {
    if (!await this.switches.on('uploads')) throw new HttpProblem(503, 'uploads_off', 'Uploads are switched off', 'The moderators switched uploads off for the moment.');
    const s = await this.stopped(sub, 'stored', db);
    if (s) throw new HttpProblem(403, 'sending_stopped', 'You cannot send files', `A moderator stopped this${s.until ? ` until ${s.until.toISOString().slice(0, 10)}` : ''}: ${s.reason}`);
  }

  // ---------------------------------------------------------------- create and upload

  /** Checks the request of the form. Everything here comes from the browser. */
  parse(raw: unknown): NewDrop {
    const b = (raw ?? {}) as Record<string, unknown>;
    const L = this.cfg.limits;
    if (b.terms !== true) throw invalid('Confirm that you may share these files.');
    const audience = b.audience === 'people' || b.audience === 'link' ? b.audience : null;
    if (!audience) throw invalid('Choose who can open the drop.');
    const days = b.days === undefined ? L.defaultDays : Number(b.days);
    if (!Number.isInteger(days) || days < 1 || days > L.maxDays) throw invalid(`A drop lasts 1 to ${L.maxDays} days.`);
    const message = typeof b.message === 'string' ? cut(b.message.split('\n').map((l) => clean(l)).join('\n').trim(), 500) : '';

    const recipients = new Set<string>();
    if (audience === 'people') {
      if (!Array.isArray(b.recipients)) throw invalid('Add at least one e-mail address.');
      for (const r of b.recipients.slice(0, 200)) {
        const e = typeof r === 'string' ? parseEmail(r) : null;
        if (!e) throw invalid(`"${cut(clean(String(r)), 60)}" is not an e-mail address.`);
        if (this.cfg.emailDomains.length && !this.cfg.emailDomains.includes(e.split('@')[1]!)) throw invalid(`${e} is not a college address (${this.cfg.emailDomains.join(', ')}).`);
        recipients.add(e);
      }
      if (!recipients.size) throw invalid('Add at least one e-mail address.');
      if (recipients.size > L.recipientsPerDrop) throw invalid(`At most ${L.recipientsPerDrop} people. Make a link for a larger group.`);
    }

    if (!Array.isArray(b.files) || !b.files.length) throw invalid('Choose at least one file.');
    if (b.files.length > L.filesPerDrop) throw invalid(`At most ${L.filesPerDrop} files in one drop. Put more files into a ZIP file.`);
    const files = b.files.map((f: unknown) => {
      const { name, size, modified_ms: m } = (f ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !name || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw invalid('The list of files is not valid.');
      const safe = fileName(name);
      if (size === 0) throw invalid(`"${safe}" is empty.`);
      if (size > L.fileBytes) throw new HttpProblem(413, 'file_too_large', 'File too large', `"${safe}" has ${bytes(size)}. One file can have up to ${bytes(L.fileBytes)}.`);
      return { name: safe, size, modified_ms: typeof m === 'number' && Number.isSafeInteger(m) ? m : null };
    });
    return { message, audience, recipients: [...recipients], days, files };
  }

  /** Reserves the space first (one at a time, so parallel requests cannot pass a limit together), then opens the uploads in the storage. */
  async create(u: User, d: NewDrop): Promise<string> {
    const L = this.cfg.limits;
    const size = d.files.reduce((n, f) => n + f.size, 0);
    const id = randomUUID();
    const files = d.files.map((f, position) => ({ ...f, position, id: randomUUID(), key: `${this.cfg.production ? 'prod' : 'dev'}/campus-drop/${new Date().getUTCFullYear()}/${randomUUID()}` }));
    await this.maySend(u.sub);
    await tx(this.pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1, 1)', [LOCK_SPACE]);
      const open = await c.query(`SELECT count(*)::int n FROM drops.drops WHERE sender_sub = $1 AND status = 'uploading'`, [u.sub]);
      if (open.rows[0].n >= L.unfinishedPerUser) throw conflict('too_many_unfinished', 'Finish your other uploads first', `You have ${open.rows[0].n} unfinished uploads. Continue or cancel them on the page "Sent".`);
      const use = await this.usage(u.sub, c);
      if (use.stored + size > use.limit) throw new HttpProblem(413, 'user_limit', 'Not enough space', `You can store ${bytes(use.limit)} at the same time and ${bytes(use.stored)} are in use. Delete an old drop first.`);
      if (use.today + size > use.dayLimit) throw new HttpProblem(413, 'day_limit', 'Daily limit reached', `You can upload ${bytes(use.dayLimit)} in 24 hours and ${bytes(use.today)} are used.`);
      if (await this.totalStored(c) + size > L.totalBytes * L.stopAt) throw new HttpProblem(507, 'service_full', 'Campus Drop is full', 'There is no space for new files at the moment. Try again later or use Live Drop.');
      await c.query(
        `INSERT INTO drops.drops (id, sender_sub, sender_name, sender_email, message, audience, link_key, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, u.sub, u.name, u.email ?? null, d.message, d.audience, d.audience === 'link' ? randomBytes(24).toString('base64url') : null, new Date(Date.now() + d.days * DAY)]);
      for (const f of files) {
        await c.query(`INSERT INTO drops.files (id, drop_id, position, name, size, modified_ms, day_bytes, s3_key) VALUES ($1, $2, $3, $4, $5, $6, $5, $7)`,
          [f.id, id, f.position, f.name, f.size, f.modified_ms, f.key]);
      }
      if (d.recipients.length) await c.query(`INSERT INTO drops.access (drop_id, via, email) SELECT $1, 'named', unnest($2::text[])`, [id, d.recipients]);
      await audit(c, { actor: u, action: 'drop_created', dropId: id, details: { audience: d.audience, recipients: d.recipients, days: d.days, files: files.map((f) => ({ name: f.name, size: f.size })) } });
    });
    try {
      await Promise.all(files.map(async (f) => {
        const uploadId = await this.store.begin(f.key);
        await this.pool.query('UPDATE drops.files SET upload_id = $2 WHERE id = $1', [f.id, uploadId]);
      }));
    } catch (err) {
      await this.end(id, 'cancelled', SYSTEM, 'storage unavailable').catch(() => undefined);
      throw Object.assign(new HttpProblem(503, 'storage_unavailable', 'The storage does not answer', 'Try again in a minute.'), { cause: err });
    }
    return id;
  }

  private async own(id: string, u: Pick<User, 'sub'>, db: Db = this.pool, lock = false): Promise<DropRow> {
    if (!isUuid(id)) throw notFound();
    const { rows } = await db.query<DropRow>(`SELECT * FROM drops.drops WHERE id = $1 AND sender_sub = $2${lock ? ' FOR UPDATE' : ''}`, [id, u.sub]);
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  async files(dropId: string, db: Db = this.pool): Promise<FileRow[]> {
    return (await db.query('SELECT * FROM drops.files WHERE drop_id = $1 ORDER BY position', [dropId])).rows.map(file);
  }

  /** What is still missing: the storage is asked, so an interrupted upload continues exactly where it stopped. */
  async progress(id: string, u: User) {
    const d = await this.own(id, u);
    const files = await this.files(id);
    return {
      id, status: d.status, part_size: this.cfg.partSize,
      files: await Promise.all(files.map(async (f) => ({
        id: f.id, name: f.name, size: f.size, modified_ms: f.modified_ms, parts: this.partCount(f.size), status: f.status,
        done: d.status === 'uploading' && f.status === 'uploading' && f.upload_id
          ? (await this.store.parts(f.s3_key, f.upload_id)).filter((p) => p.size === this.partSize(f.size, p.n)).map((p) => p.n) : [],
      }))),
    };
  }

  async putPart(id: string, fileId: string, n: number, u: User, body: Readable, length: number | undefined): Promise<void> {
    if (!isUuid(id) || !isUuid(fileId)) throw notFound();
    const { rows } = await this.pool.query(
      `SELECT f.*, d.status drop_status, d.last_upload_at < now() - interval '1 minute' touch FROM drops.files f JOIN drops.drops d ON d.id = f.drop_id
        WHERE f.id = $1 AND d.id = $2 AND d.sender_sub = $3`, [fileId, id, u.sub]);
    if (!rows[0]) throw notFound();
    const f = file(rows[0]);
    if (rows[0].drop_status !== 'uploading' || f.status !== 'uploading' || !f.upload_id) throw conflict('not_uploading', 'This upload is over');
    if (!Number.isInteger(n) || n < 1 || n > this.partCount(f.size)) throw invalid('There is no such part.');
    const want = this.partSize(f.size, n);
    if (length !== want) throw invalid(`Part ${n} must have exactly ${want} bytes.`);
    await this.maySend(u.sub);
    const stop = new AbortController();
    const cut = () => { if (!body.readableEnded) stop.abort(); }; // the browser went away in the middle of the part
    body.once('error', cut).once('close', cut);
    try {
      await this.store.putPart(f.s3_key, f.upload_id, n, body, want, stop.signal);
    } catch (err) {
      if ((err as Error).name === 'NoSuchUpload') throw conflict('not_uploading', 'This upload is over');
      throw Object.assign(new HttpProblem(503, 'storage_unavailable', 'The part was not stored', 'Send it again.'), { cause: err });
    } finally { body.off('error', cut).off('close', cut); }
    if (rows[0].touch) await this.pool.query('UPDATE drops.drops SET last_upload_at = now() WHERE id = $1', [id]);
  }

  /** Closes one file. When it was the last one, the drop goes to the virus scanner. Safe to repeat. */
  async completeFile(id: string, fileId: string, u: User): Promise<DropStatus> {
    if (!isUuid(fileId)) throw notFound();
    return tx(this.pool, async (c) => {
      const d = await this.own(id, u, c, true);
      const f = (await this.files(id, c)).find((x) => x.id === fileId);
      if (!f) throw notFound();
      if (d.status !== 'uploading') { if (f.status !== 'uploading') return d.status; throw conflict('not_uploading', 'This upload is over'); }
      if (f.status === 'uploading') {
        // The answer to an earlier "complete" may have been lost after the storage had already finished.
        if (await this.store.size(f.s3_key) !== f.size) {
          const parts = (await this.store.parts(f.s3_key, f.upload_id!)).sort((a, b) => a.n - b.n);
          const missing: number[] = [];
          for (let n = 1; n <= this.partCount(f.size); n++) if (!parts.some((p) => p.n === n && p.size === this.partSize(f.size, n))) missing.push(n);
          if (missing.length) throw conflict('parts_missing', 'Parts are missing', `Parts ${missing.slice(0, 20).join(', ')} did not arrive.`);
          await this.store.complete(f.s3_key, f.upload_id!, parts);
        }
        await c.query(`UPDATE drops.files SET status = 'uploaded', next_scan_at = now() WHERE id = $1`, [f.id]);
      }
      const { rows } = await c.query(`UPDATE drops.drops SET status = 'scanning' WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM drops.files WHERE drop_id = $1 AND status = 'uploading') RETURNING status`, [id]);
      return rows[0] ? 'scanning' : 'uploading';
    });
  }

  // ---------------------------------------------------------------- open and download

  /** Connects drops that were sent to this person's verified address with their account. */
  private async bind(u: User): Promise<void> {
    if (!u.email) return;
    // A drop whose link the person already opened keeps that row.
    await this.pool.query(
      `UPDATE drops.access a SET user_sub = $1, user_name = $2 WHERE a.email = $3 AND a.user_sub IS NULL
          AND NOT EXISTS (SELECT 1 FROM drops.access b WHERE b.drop_id = a.drop_id AND b.user_sub = $1)`, [u.sub, u.name, u.email]);
  }

  /** The link of a drop. Needs a signed-in person; from then on the drop is in their list. A wrong key looks like a missing drop. */
  async openLink(id: string, key: string, u: User): Promise<void> {
    if (!isUuid(id)) throw notFound();
    const { rows } = await this.pool.query<DropRow>(`SELECT * FROM drops.drops WHERE id = $1 AND audience = 'link' AND status IN ('uploading', 'scanning', 'ready') AND expires_at > now()`, [id]);
    const d = rows[0];
    const a = Buffer.from(d?.link_key ?? ''), b = Buffer.from(key);
    if (!d || a.length !== b.length || !timingSafeEqual(a, b)) throw notFound();
    if (d.sender_sub === u.sub) return;
    await this.pool.query(`INSERT INTO drops.access (drop_id, via, user_sub, user_name) VALUES ($1, 'link', $2, $3) ON CONFLICT DO NOTHING`, [id, u.sub, u.name]);
  }

  /** The drop as this person may see it, or 404: whether a drop exists is never told to anybody else. */
  async view(id: string, u: User): Promise<{ drop: DropRow; files: FileRow[]; mine: boolean; access: AccessRow[] }> {
    if (!isUuid(id)) throw notFound();
    await this.bind(u);
    const { rows } = await this.pool.query<DropRow & { member: boolean }>(
      `SELECT d.*, EXISTS (SELECT 1 FROM drops.access a WHERE a.drop_id = d.id AND a.user_sub = $2) member FROM drops.drops d WHERE d.id = $1`, [id, u.sub]);
    const d = rows[0];
    const mine = d?.sender_sub === u.sub;
    if (!d || !(mine || d.member)) throw notFound();
    // Recipients see nothing of an upload that was never finished.
    if (!mine && (d.status === 'uploading' || d.status === 'cancelled')) throw notFound();
    if (d.status === 'ready' && d.expires_at <= new Date()) d.status = 'expired'; // the clean-up loop follows within seconds
    if (!mine && d.status === 'ready') {
      const first = await this.pool.query('UPDATE drops.access SET first_opened_at = now() WHERE drop_id = $1 AND user_sub = $2 AND first_opened_at IS NULL', [id, u.sub]);
      if (first.rowCount) await audit(this.pool, { actor: u, action: 'drop_opened', dropId: id });
    }
    const access = mine ? (await this.pool.query<AccessRow>('SELECT via, email, user_sub, user_name, first_opened_at, downloads FROM drops.access WHERE drop_id = $1 ORDER BY created_at, email', [id])).rows : [];
    return { drop: d, files: await this.files(id), mine, access };
  }

  async sent(u: User) {
    return (await this.pool.query<DropRow & { files: number; size: string; first: string; people: string[] | null; downloads: number }>(
      `SELECT d.*, count(f.*)::int files, sum(f.size) size, min(f.name) FILTER (WHERE f.position = 0) AS first,
              (SELECT array_agg(COALESCE(a.user_name, a.email) ORDER BY a.created_at, a.email) FROM drops.access a WHERE a.drop_id = d.id) people,
              (SELECT COALESCE(sum(a.downloads), 0)::int FROM drops.access a WHERE a.drop_id = d.id) downloads
         FROM drops.drops d JOIN drops.files f ON f.drop_id = d.id WHERE d.sender_sub = $1 AND d.created_at > now() - interval '60 days' GROUP BY d.id ORDER BY d.created_at DESC LIMIT 200`, [u.sub])).rows;
  }

  async received(u: User) {
    await this.bind(u);
    return (await this.pool.query<DropRow & { files: number; size: string; first: string; seen: boolean }>(
      `SELECT d.*, count(f.*)::int files, sum(f.size) size, min(f.name) FILTER (WHERE f.position = 0) AS first, a.first_opened_at IS NOT NULL seen
         FROM drops.access a JOIN drops.drops d ON d.id = a.drop_id JOIN drops.files f ON f.drop_id = d.id
        WHERE a.user_sub = $1 AND d.status = 'ready' AND d.expires_at > now() GROUP BY d.id, a.id ORDER BY d.ready_at DESC LIMIT 200`, [u.sub])).rows;
  }

  /** Number for the tab: drops this person has not opened yet. */
  async unseen(u: User): Promise<number> {
    return (await this.pool.query(
      `SELECT count(*)::int n FROM drops.access a JOIN drops.drops d ON d.id = a.drop_id
        WHERE (a.user_sub = $1 OR (a.user_sub IS NULL AND a.email = $2)) AND a.first_opened_at IS NULL AND d.status = 'ready' AND d.expires_at > now() AND d.sender_sub <> $1`, [u.sub, u.email ?? null])).rows[0].n;
  }

  /**
   * The one place that decides whether a file may leave the storage: scanned, the drop is ready and not over, and the person is its sender, was
   * named, or opened the link. A moderator may look at a file only while a report about its drop is open, and that is logged.
   */
  async download(id: string, fileId: string, u: User, range: { start: number; end?: number } | { last: number } | null, asModerator: boolean) {
    if (!isUuid(id) || !isUuid(fileId)) throw notFound();
    if (!await this.switches.on('downloads')) throw new HttpProblem(503, 'downloads_off', 'Downloads are switched off', 'The moderators switched downloads off for the moment.');
    const { rows } = await this.pool.query(
      `SELECT f.*, d.sender_sub, d.status drop_status, d.expires_at <= now() AS over,
              EXISTS (SELECT 1 FROM drops.access a WHERE a.drop_id = d.id AND a.user_sub = $3) member,
              EXISTS (SELECT 1 FROM drops.reports r WHERE r.drop_id = d.id AND r.status = 'open') reported
         FROM drops.files f JOIN drops.drops d ON d.id = f.drop_id WHERE f.id = $1 AND d.id = $2`, [fileId, id, u.sub]);
    const r = rows[0];
    const reviewing = asModerator && r?.reported && ['ready', 'blocked'].includes(r.drop_status);
    const member = r && (r.sender_sub === u.sub || r.member) && r.drop_status === 'ready' && !r.over;
    if (!r || !(member || reviewing) || r.status !== 'clean' || r.purged_at) throw notFound();
    const f = file(r);

    let part: { start: number; end: number } | undefined;
    if (range) {
      const start = 'last' in range ? Math.max(0, f.size - range.last) : range.start;
      const end = 'last' in range ? f.size - 1 : Math.min(range.end ?? f.size - 1, f.size - 1);
      if (start > end || ('last' in range && range.last === 0)) throw Object.assign(new HttpProblem(416, 'bad_range', 'Range not satisfiable'), { size: f.size });
      part = { start, end };
    }
    const stop = new AbortController();
    const body = await this.store.read(f.s3_key, part, stop.signal);
    // Logged once per download: a continued or split download asks for later ranges.
    if (!part || part.start === 0) {
      await tx(this.pool, async (c) => {
        if (member) await c.query('UPDATE drops.access SET downloads = downloads + 1 WHERE drop_id = $1 AND user_sub = $2', [id, u.sub]);
        await audit(c, { actor: u, action: member ? 'file_downloaded' : 'moderator_download', dropId: id, target: r.sender_sub, file: f });
      });
    }
    let set = this.streams.get(id);
    if (!set) this.streams.set(id, set = new Set());
    set.add(body);
    body.once('close', () => { set.delete(body); if (!set.size && this.streams.get(id) === set) this.streams.delete(id); stop.abort(); });
    // A block that came in after the check above.
    const { rows: again } = await this.pool.query<{ status: string }>('SELECT status FROM drops.drops WHERE id = $1', [id]);
    if (again[0]?.status !== r.drop_status) { body.destroy(); throw notFound(); }
    return { body, file: f, part };
  }

  cutDownloads(id: string): void {
    for (const s of this.streams.get(id) ?? []) s.destroy(new Error('the drop was closed'));
  }

  // ---------------------------------------------------------------- the end of a drop

  /** Ends a drop and removes its files. The status changes first: from that moment nobody can open it, even when the storage is slow. */
  async end(id: string, status: 'deleted' | 'cancelled' | 'expired' | 'infected', actor: Actor, reason?: string, only?: DropStatus[]): Promise<boolean> {
    const changed = await tx(this.pool, async (c) => {
      const { rows } = await c.query<DropRow>('SELECT * FROM drops.drops WHERE id = $1 FOR UPDATE', [id]);
      const d = rows[0];
      if (!d || GONE.includes(d.status) || (only && !only.includes(d.status))) return false;
      if (status === 'cancelled') await this.refundDay(c, id);
      await c.query(`UPDATE drops.drops SET status = $2, status_reason = $3, ended_at = now() WHERE id = $1`, [id, status, reason ?? null]);
      if (status !== 'infected') await audit(c, { actor, action: status === 'deleted' ? 'drop_deleted' : status === 'cancelled' ? 'drop_cancelled' : 'drop_expired', dropId: id, target: d.sender_sub, details: reason ? { reason } : {} });
      return true;
    });
    this.cutDownloads(id);
    if (changed) await this.purge(id).catch(() => undefined); // the clean-up loop tries again
    return changed;
  }

  /** A cancelled upload counts against the daily limit only with what really arrived. */
  private async refundDay(c: PoolClient, id: string): Promise<void> {
    for (const f of await this.files(id, c)) {
      if (f.status !== 'uploading') continue;
      const parts = f.upload_id ? await this.store.parts(f.s3_key, f.upload_id).catch(() => null) : [];
      if (parts) await c.query('UPDATE drops.files SET day_bytes = $2 WHERE id = $1', [f.id, Math.min(f.size, parts.reduce((n, p) => n + p.size, 0))]);
    }
  }

  async deleteOwn(id: string, u: User): Promise<void> {
    const d = await this.own(id, u);
    if (d.status === 'blocked') throw conflict('blocked', 'A moderator blocked this drop', 'It is removed by the moderators.');
    await this.end(id, d.status === 'uploading' ? 'cancelled' : 'deleted', u);
  }

  /** Really removes the files of an ended drop. purged_at is set only after the storage confirmed that the object is gone. */
  async purge(id: string): Promise<number> {
    let n = 0;
    for (const f of (await this.files(id)).filter((x) => !x.purged_at)) {
      await this.store.remove(f.s3_key);
      await tx(this.pool, async (c) => {
        const r = await c.query('UPDATE drops.files SET purged_at = now() WHERE id = $1 AND purged_at IS NULL', [f.id]);
        if (r.rowCount) { n++; await audit(c, { actor: SYSTEM, action: 'file_purged', dropId: id, file: f }); }
      });
    }
    return n;
  }

  /** One round of the clean-up: over, abandoned and blocked drops, and files whose removal failed before. */
  async cleanUp(): Promise<{ failed: number }> {
    const L = this.cfg.limits;
    const over = await this.pool.query<{ id: string }>(`SELECT id FROM drops.drops WHERE status IN ('uploading', 'scanning', 'ready') AND expires_at <= now() LIMIT 100`);
    for (const r of over.rows) await this.end(r.id, 'expired', SYSTEM);
    const stale = await this.pool.query<{ id: string }>(`SELECT id FROM drops.drops WHERE status = 'uploading' AND last_upload_at <= now() - make_interval(secs => $1) LIMIT 100`, [L.staleUploadHours * 3600]);
    for (const r of stale.rows) await this.end(r.id, 'cancelled', SYSTEM, 'the upload was not continued', ['uploading']);
    let failed = 0;
    const left = await this.pool.query<{ id: string }>(
      `SELECT DISTINCT d.id FROM drops.drops d JOIN drops.files f ON f.drop_id = d.id AND f.purged_at IS NULL
        WHERE d.status = ANY($1) OR (d.status = 'blocked' AND d.ended_at <= now() - make_interval(secs => $2)) LIMIT 200`, [GONE, L.blockedKeepHours * 3600]);
    for (const r of left.rows) await this.purge(r.id).catch(() => { failed++; });
    return { failed };
  }

  /** Old rows. The log entries keep what is needed for a complaint for 90 days, the rest goes at the same time. */
  async forget(): Promise<void> {
    await this.pool.query('DELETE FROM drops.sessions WHERE expires_at < now()');
    await this.pool.query(`DELETE FROM drops.reports WHERE status <> 'open' AND handled_at < now() - interval '90 days'`);
    await this.pool.query(`DELETE FROM drops.drops d WHERE d.ended_at < now() - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM drops.files f WHERE f.drop_id = d.id AND f.purged_at IS NULL) AND NOT EXISTS (SELECT 1 FROM drops.reports r WHERE r.drop_id = d.id AND r.status = 'open')`);
    await this.pool.query('SELECT ops.purge_audit()');
  }
}
