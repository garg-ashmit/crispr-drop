import { randomUUID } from 'node:crypto';
import amqp from 'amqplib';
import type { FastifyBaseLogger } from 'fastify';
import type { Counter } from 'prom-client';

/**
 * Consumes user.deleted. This app creates NOTHING on the broker: whoever runs the broker makes the queues, the retry exchange and the bindings
 * (deploy/test/broker-user.sh shows exactly which). We only look whether they are there, and wait with growing pauses when they are not. Not even looking at
 * crisper.events and crisper.dlx is allowed to an app that sends nothing.
 *   campus-drop.events        bound to crisper.events, dead-letters to crisper.dlx
 *   campus-drop.events.retry  waits, then goes back into the main queue. Both ways through our own exchange campus-drop.retry, never through the
 *                              default exchange, through which an app could write into every queue of every app
 *   campus-drop.events.dlq    malformed messages at once, others after 5 attempts
 */
export const QUEUE = 'campus-drop.events';
export const RETRY_EXCHANGE = 'campus-drop.retry';
const MAX_ATTEMPTS = 5;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** A message that can never succeed. */
export class Poison extends Error {}

/** The user id of a valid user.deleted event. Only Crispr One may delete people: every app can publish to the exchange. */
export function parseUserDeleted(body: Buffer): string {
  let e: { id?: unknown; type?: unknown; producer?: unknown; data?: { user_id?: unknown } } | null;
  try { e = JSON.parse(body.toString('utf8')); } catch { throw new Poison('not JSON'); }
  if (e?.type !== 'user.deleted') throw new Poison('unexpected type');
  if (e.producer !== 'crisper-one') throw new Poison('unexpected producer');
  const id = e.data?.user_id;
  if (typeof e.id !== 'string' || typeof id !== 'string' || !UUID.test(id)) throw new Poison('does not match the schema');
  return id;
}

export function startConsumer(o: {
  url: string; reconnectMs?: number; log: FastifyBaseLogger; consumed: Counter<'type' | 'result'>;
  onDeleted: (sub: string) => Promise<void>;
  onConnected?: (yes: boolean) => void;
}): { stop(): Promise<void> } {
  const { log } = o;
  let stopped = false, conn: amqp.ChannelModel | undefined, timer: NodeJS.Timeout | undefined, inflight = 0;
  // One attempt at a time, with growing pauses: a broker that refuses us must not collect our connections.
  let failures = 0;
  const again = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = undefined; void connect(); }, Math.min(60_000, (o.reconnectMs ?? 5000) * 2 ** Math.min(failures++, 6)));
  };

  async function handle(ch: amqp.ConfirmChannel, msg: amqp.ConsumeMessage, returned: Set<string>) {
    const count = (result: string) => o.consumed.inc({ type: 'user.deleted', result });
    try {
      await o.onDeleted(parseUserDeleted(msg.content));
      count('ok');
      ch.ack(msg);
    } catch (err) {
      const attempts = Number(msg.properties.headers?.['x-attempts'] ?? 0) + 1;
      if (err instanceof Poison || attempts >= MAX_ATTEMPTS) {
        log.error({ reason: (err as Error).message, attempts }, 'event dead-lettered');
        count('dead_lettered');
        ch.nack(msg, false, false);
        return;
      }
      log.warn({ err, attempts }, 'event failed, will retry');
      count('retry');
      const copy = randomUUID();
      ch.publish(RETRY_EXCHANGE, `${QUEUE}.retry`, msg.content, { ...msg.properties, persistent: true, mandatory: true, headers: { ...msg.properties.headers, 'x-attempts': attempts, 'x-copy': copy } });
      await ch.waitForConfirms();
      // Confirmed, but no queue took it (a binding is missing): the original must not be thrown away.
      if (returned.delete(copy)) throw new Error('the retry exchange leads nowhere', { cause: err });
      ch.ack(msg);
    }
  }

  async function connect(): Promise<void> {
    try {
      const c = conn = await amqp.connect(o.url, { timeout: 10_000 });
      c.on('error', (err) => log.warn({ err: (err as Error).message }, 'amqp connection error'));
      c.on('close', () => { o.onConnected?.(false); if (conn === c) { conn = undefined; again(); } });
      const ch = await c.createConfirmChannel();
      ch.on('error', (err) => { log.warn({ err: (err as Error).message }, 'amqp channel error'); void c.close().catch(() => undefined); });
      const returned = new Set<string>();
      ch.on('return', (m: amqp.Message) => returned.add(String(m.properties.headers?.['x-copy'])));
      for (const q of [QUEUE, `${QUEUE}.retry`, `${QUEUE}.dlq`]) await ch.checkQueue(q);
      await ch.checkExchange(RETRY_EXCHANGE);
      await ch.prefetch(5);
      await ch.consume(QUEUE, (msg) => {
        if (!msg) { void c.close().catch(() => undefined); return; } // the queue was deleted: start again and wait for it
        inflight++;
        // If even the retry fails we start again; the broker delivers the message again.
        void handle(ch, msg, returned).catch((err) => {
          log.error({ err }, 'event could not be settled');
          setTimeout(() => void c.close().catch(() => undefined), o.reconnectMs ?? 5000); // the broker then gives it to us again
        }).finally(() => { inflight--; });
      });
      log.info({ queue: QUEUE }, 'event consumer connected');
      failures = 0;
      o.onConnected?.(true);
      if (stopped) await c.close();
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'event consumer cannot connect, trying again');
      const c = conn;
      conn = undefined;
      await c?.close().catch(() => undefined);
      again();
    }
  }
  void connect();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      for (let i = 0; i < 30 && inflight; i++) await new Promise((r) => setTimeout(r, 100));
      await conn?.close().catch(() => undefined);
    },
  };
}
