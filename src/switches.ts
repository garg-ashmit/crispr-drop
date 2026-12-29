import type { Pool } from 'pg';

export type Switch = 'live' | 'uploads' | 'downloads';
const DESCRIPTION: Record<Switch, string> = { live: 'Live Drop', uploads: 'New uploads', downloads: 'Downloads' };
export const switchName = (s: Switch) => DESCRIPTION[s];
export const isSwitch = (v: unknown): v is Switch => typeof v === 'string' && Object.hasOwn(DESCRIPTION, v);

/** The off switches. Read from Postgres every time: "off" must work at once and on every instance. */
export class Switches {
  constructor(private readonly pool: Pool) {}
  async on(name: Switch): Promise<boolean> {
    const { rows } = await this.pool.query<{ enabled: boolean }>('SELECT enabled FROM drops.switches WHERE name = $1', [name]);
    return rows[0]?.enabled ?? false;
  }
  async all(): Promise<{ name: Switch; enabled: boolean; updated_at: Date }[]> {
    return (await this.pool.query('SELECT name, enabled, updated_at FROM drops.switches ORDER BY name')).rows;
  }
}
