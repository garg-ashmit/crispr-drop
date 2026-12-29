import type { Db } from './db.js';

export type Actor = { sub: string; name: string };
export const SYSTEM: Actor = { sub: 'system', name: 'Campus Drop' };

export type Action =
  | 'drop_created' | 'drop_ready' | 'drop_opened' | 'drop_deleted' | 'drop_cancelled' | 'drop_expired' | 'file_purged' | 'file_downloaded' | 'file_infected'
  | 'reported' | 'report_closed' | 'drop_blocked' | 'drop_unblocked' | 'files_removed' | 'sender_stopped' | 'sender_allowed' | 'quota_changed' | 'switch_changed'
  | 'moderator_download' | 'log_search';

export interface Entry {
  actor: Actor; action: Action; dropId?: string; target?: string;
  file?: { name: string; size: number; sha256?: string | null }; details?: Record<string, unknown>;
}

/** The log for complaints (kept 90 days). Write it in the same transaction as the change it describes. */
export async function audit(db: Db, e: Entry): Promise<void> {
  await db.query(
    `INSERT INTO drops.audit (actor_sub, actor_name, action, drop_id, target_sub, file_name, file_size, sha256, details) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [e.actor.sub, e.actor.name, e.action, e.dropId ?? null, e.target ?? null, e.file?.name ?? null, e.file?.size ?? null, e.file?.sha256 ?? null, JSON.stringify(e.details ?? {})]);
}
