import type { Pool } from 'pg';
import { SYSTEM } from '../audit.js';
import { tx } from '../db.js';
import type { Drops } from '../drops/service.js';

export const ERASED_NAME = 'deleted user';

/**
 * user.deleted: the person's drops end now and their files are removed; their name and address disappear from everything other people can see.
 * NOT touched: the complaint log (90 days) and the live connection log (30 days). They exist to answer complaints and delete themselves. Safe to repeat.
 */
export async function eraseUser(pool: Pool, drops: Drops, sub: string): Promise<void> {
  await pool.query('DELETE FROM drops.sessions WHERE user_sub = $1', [sub]);
  const { rows } = await pool.query<{ id: string }>(`SELECT id FROM drops.drops WHERE sender_sub = $1 AND status IN ('uploading', 'scanning', 'ready', 'blocked')`, [sub]);
  for (const r of rows) await drops.end(r.id, 'deleted', SYSTEM, 'the account was closed');
  await tx(pool, async (c) => {
    await c.query(`UPDATE drops.drops SET sender_name = $2, sender_email = NULL, message = '' WHERE sender_sub = $1`, [sub, ERASED_NAME]);
    await c.query('DELETE FROM drops.access WHERE user_sub = $1', [sub]);
    await c.query('UPDATE drops.reports SET reporter_name = $2 WHERE reporter_sub = $1', [sub, ERASED_NAME]);
    for (const t of ['live_rules', 'live_rooms', 'live_guesses']) await c.query(`DELETE FROM drops.${t} WHERE user_sub = $1`, [sub]);
    await c.query('UPDATE drops.reports SET target_name = $2 WHERE target_sub = $1', [sub, ERASED_NAME]);
    await c.query('DELETE FROM drops.quotas WHERE user_sub = $1', [sub]);
    await c.query('DELETE FROM drops.sanctions WHERE user_sub = $1', [sub]);
  });
}
