import type { Pool } from 'pg';
import { Counter, Gauge, Histogram, type Registry } from 'prom-client';
import type { Config } from './config.js';

export function createMetrics(registry: Registry, pool: Pool, cfg: Config) {
  const registers = [registry];
  const one = async (sql: string, args: unknown[] = []) => Number((await pool.query<{ n: string }>(sql, args).catch(() => undefined))?.rows[0]?.n ?? NaN);
  if (cfg.stored) {
    new Gauge({ name: 'drops_stored_bytes', help: 'Bytes that count against the limit of the service', registers, async collect() { this.set(await one('SELECT COALESCE(sum(size), 0) n FROM drops.files WHERE purged_at IS NULL')); } });
    new Gauge({ name: 'drops_limit_bytes', help: 'Hard limit of the service', registers }).set(cfg.limits.totalBytes);
    new Gauge({
      name: 'drops_by_status', help: 'Drops by status', labelNames: ['status'] as const, registers,
      async collect() { this.reset(); for (const r of (await pool.query<{ status: string; n: number }>('SELECT status, count(*)::int n FROM drops.drops GROUP BY 1').catch(() => undefined))?.rows ?? []) this.set({ status: r.status }, r.n); },
    });
    new Gauge({ name: 'drops_scan_waiting', help: 'Files waiting for the virus check', registers, async collect() { this.set(await one(`SELECT count(*) n FROM drops.files WHERE status = 'uploaded' AND purged_at IS NULL`)); } });
    new Gauge({
      name: 'drops_scan_oldest_age_seconds', help: 'Age of the oldest file without a verdict (high = the scanner is down)', registers,
      async collect() { this.set(await one(`SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(f.updated_at)), 0) n FROM drops.files f JOIN drops.drops d ON d.id = f.drop_id WHERE f.status = 'uploaded' AND d.status = 'scanning'`)); },
    });
    new Gauge({
      name: 'drops_purge_pending_files', help: 'Files of ended drops that are still in the storage (must return to 0)', registers,
      async collect() { this.set(await one(`SELECT count(*) n FROM drops.files f JOIN drops.drops d ON d.id = f.drop_id WHERE f.purged_at IS NULL AND d.status IN ('infected', 'deleted', 'expired', 'cancelled')`)); },
    });
  }
  new Gauge({ name: 'moderation_reports_open', help: 'Reports waiting for a moderator', registers, async collect() { this.set(await one(`SELECT count(*) n FROM drops.reports WHERE status = 'open'`)); } });
  return {
    scans: new Counter({ name: 'drops_scans_total', help: 'Virus checks by result', labelNames: ['result'] as const, registers }),
    scanTime: new Histogram({ name: 'drops_scan_seconds', help: 'Time of one virus check', registers, buckets: [0.1, 0.5, 1, 5, 15, 60, 180, 600, 1200] }),
    eventsConsumed: new Counter({ name: 'events_consumed_total', help: 'Broker events by result', labelNames: ['type', 'result'] as const, registers }),
    brokerConnected: new Gauge({ name: 'event_broker_connected', help: '1 = listening for closed accounts', registers }),
    liveConnections: new Gauge({ name: 'live_connections', help: 'Devices connected to Live Drop', registers }),
    liveMessages: new Counter({ name: 'live_messages_total', help: 'Messages from browsers to PairDrop', labelNames: ['result'] as const, registers }),
    liveJoins: new Counter({ name: 'live_joins_total', help: 'Pair codes and room codes entered', labelNames: ['result'] as const, registers }),
  };
}
