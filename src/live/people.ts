import type { Pool } from 'pg';
import { isUuid } from '../text.js';

/** Raise it when the rules on the page change: everybody is asked again. */
export const RULES_VERSION = 1;
const ALIVE = "disconnected_at IS NULL AND seen_at > now() - interval '1 minute'";

/** sub is for the server only: pages never show user ids of other people. */
export interface Met { id: string; sub: string; name: string; at: Date }

/**
 * What the gate knows about people and connections. All of it is in the database, nothing in memory: two copies of the app share one PairDrop,
 * and the person on the other side may be connected through the other copy.
 */
export class LivePeople {
  constructor(private readonly pool: Pool) {}

  // ---- rules
  async agreed(sub: string): Promise<boolean> {
    return !!(await this.pool.query('SELECT 1 FROM drops.live_rules WHERE user_sub = $1 AND version = $2', [sub, RULES_VERSION])).rowCount;
  }
  async agree(sub: string): Promise<void> {
    await this.pool.query('INSERT INTO drops.live_rules (user_sub, version) VALUES ($1, $2) ON CONFLICT DO NOTHING', [sub, RULES_VERSION]);
  }

  // ---- connections
  async connected(sub: string, name: string): Promise<{ id: string; devices: number }> {
    const { rows } = await this.pool.query<{ id: string }>('INSERT INTO drops.live_connections (user_sub, user_name) VALUES ($1, $2) RETURNING id', [sub, name]);
    const n = await this.pool.query<{ n: number }>(`SELECT count(*)::int n FROM drops.live_connections WHERE user_sub = $1 AND ${ALIVE}`, [sub]);
    return { id: rows[0]!.id, devices: n.rows[0]!.n };
  }
  async disconnected(id: string): Promise<void> { await this.pool.query('UPDATE drops.live_connections SET disconnected_at = now() WHERE id = $1', [id]); }
  async alive(ids: string[]): Promise<void> { await this.pool.query('UPDATE drops.live_connections SET seen_at = now() WHERE id = ANY($1)', [ids]); }
  async setPeer(id: string, peer: string): Promise<void> { await this.pool.query('UPDATE drops.live_connections SET peer_id = $2 WHERE id = $1', [id, peer]); }
  async byPeer(peer: unknown): Promise<{ id: string; sub: string; name: string } | null> {
    if (typeof peer !== 'string' || !isUuid(peer)) return null;
    return (await this.pool.query<{ id: string; sub: string; name: string }>('SELECT id, user_sub sub, user_name name FROM drops.live_connections WHERE peer_id = $1 ORDER BY created_at DESC LIMIT 1', [peer])).rows[0] ?? null;
  }

  // ---- codes
  /** false = too many codes in ten minutes. Counts for the person, not for the connection or the copy of the app. */
  async mayGuess(sub: string, max: number): Promise<boolean> {
    const { rows } = await this.pool.query<{ n: number }>(
      `INSERT INTO drops.live_guesses AS g (user_sub, n) VALUES ($1, 1) ON CONFLICT (user_sub) DO UPDATE
         SET n = CASE WHEN g.since < now() - interval '10 minutes' THEN 1 ELSE g.n + 1 END, since = CASE WHEN g.since < now() - interval '10 minutes' THEN now() ELSE g.since END RETURNING n`, [sub]);
    return rows[0]!.n <= max;
  }
  async inRoom(sub: string, room: string): Promise<void> {
    await this.pool.query('INSERT INTO drops.live_rooms (user_sub, room) VALUES ($1, $2) ON CONFLICT (user_sub, room) DO UPDATE SET seen_at = now()', [sub, room]);
  }
  async wasInRoom(sub: string, room: string): Promise<boolean> {
    return !!(await this.pool.query(`SELECT 1 FROM drops.live_rooms WHERE user_sub = $1 AND room = $2 AND seen_at > now() - interval '6 hours'`, [sub, room])).rowCount;
  }

  // ---- who met whom
  async met(a: string, b: string): Promise<void> {
    const [x, y] = [a, b].sort();
    await this.pool.query('INSERT INTO drops.live_meetings (conn_a, conn_b) VALUES ($1, $2) ON CONFLICT DO NOTHING', [x, y]);
  }
  /** The people this person was connected with, the latest first; id = the latest meeting. */
  async metBy(sub: string): Promise<Met[]> {
    return (await this.pool.query<Met>(
      `SELECT id, sub, name, at FROM (SELECT DISTINCT ON (o.user_sub) m.id, o.user_sub sub, o.user_name name, m.created_at at
         FROM drops.live_connections me JOIN drops.live_meetings m ON me.id IN (m.conn_a, m.conn_b) JOIN drops.live_connections o ON o.id IN (m.conn_a, m.conn_b) AND o.id <> me.id
        WHERE me.user_sub = $1 ORDER BY o.user_sub, m.created_at DESC) x ORDER BY at DESC LIMIT 50`, [sub])).rows;
  }
  /** The other person of a meeting, only for somebody who was part of it. */
  async other(meeting: string, sub: string): Promise<{ sub: string; name: string } | null> {
    if (!isUuid(meeting)) return null;
    return (await this.pool.query<{ sub: string; name: string }>(
      `SELECT o.user_sub sub, o.user_name name FROM drops.live_meetings m JOIN drops.live_connections me ON me.id IN (m.conn_a, m.conn_b) JOIN drops.live_connections o ON o.id IN (m.conn_a, m.conn_b) AND o.id <> me.id
        WHERE m.id = $1 AND me.user_sub = $2`, [meeting, sub])).rows[0] ?? null;
  }
  /** For moderators: one line per meeting of this person. */
  async history(sub: string): Promise<{ name: string; sub: string; from: Date; to: Date | null }[]> {
    return (await this.pool.query(
      `SELECT o.user_name name, o.user_sub sub, m.created_at "from", LEAST(me.disconnected_at, o.disconnected_at) "to"
         FROM drops.live_connections me JOIN drops.live_meetings m ON me.id IN (m.conn_a, m.conn_b) JOIN drops.live_connections o ON o.id IN (m.conn_a, m.conn_b) AND o.id <> me.id
        WHERE me.user_sub = $1 ORDER BY m.created_at DESC LIMIT 100`, [sub])).rows;
  }

  async forget(days: number): Promise<void> {
    await this.pool.query('DELETE FROM drops.live_connections WHERE created_at < now() - make_interval(days => $1)', [days]);
    await this.pool.query(`UPDATE drops.live_connections SET peer_id = NULL WHERE peer_id IS NOT NULL AND seen_at < now() - interval '1 day'`);
    await this.pool.query(`DELETE FROM drops.live_rooms WHERE seen_at < now() - interval '6 hours'`);
    await this.pool.query(`DELETE FROM drops.live_guesses WHERE since < now() - interval '1 hour'`);
  }
}
