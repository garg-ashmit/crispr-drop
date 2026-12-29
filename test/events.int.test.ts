import amqp from 'amqplib';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Counter, Registry } from 'prom-client';
import { afterEach, describe, expect, it } from 'vitest';
import { QUEUE, RETRY_EXCHANGE, startConsumer } from '../src/events/consumer.js';
import { eraseUser } from '../src/events/erase.js';
import { SERVICES, World, random, sleep, until } from './helpers.js';

const ADMIN = 'amqp://stand-in:stand-in@127.0.0.1:18695';
/** the user with exactly the rights of the server (deploy/test/broker-user.sh) */
const OURS = SERVICES ? readFileSync(new URL('../.test-amqp', import.meta.url), 'utf8').trim() : '';

describe.skipIf(!SERVICES)('user.deleted, on a real broker with the rights of the server', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

  const setup = async (onDeleted?: (sub: string) => Promise<void>) => {
    const w = await World.start();
    cleanup.push(() => w.stop());
    const conn = await amqp.connect(ADMIN), ch = await conn.createChannel();
    cleanup.push(() => conn.close());
    for (const q of [QUEUE, `${QUEUE}.retry`, `${QUEUE}.dlq`]) await ch.purgeQueue(q);
    const consumed = new Counter({ name: 'x', help: 'x', labelNames: ['type', 'result'] as const, registers: [new Registry()] });
    let connected = false;
    const c = startConsumer({ url: OURS, reconnectMs: 100, log: w.built.app.log, consumed, onConnected: (yes) => { connected = yes; }, onDeleted: onDeleted ?? ((sub) => eraseUser(w.pool, w.built.drops, sub)) });
    cleanup.push(() => c.stop());
    await until('connected', () => connected, 10_000);
    const publish = (sub: string, producer = 'crisper-one') => ch.publish('crisper.events', 'user.deleted', Buffer.from(JSON.stringify({ id: randomUUID(), type: 'user.deleted', version: 1, occurred_at: new Date().toISOString(), producer, data: { user_id: sub } })));
    const waiting = async (q: string) => (await ch.checkQueue(q)).messageCount;
    return { w, ch, publish, waiting, isConnected: () => connected };
  };

  it('removes the drops and the name; others may not send it', async () => {
    const { w, publish, waiting } = await setup();
    const p = await w.person('Leaver');
    const s = await w.ready(p, [{ name: 'a', data: random(10) }]);
    publish(p.sub, 'game-lobbies');
    await until('dead letter', async () => (await waiting(`${QUEUE}.dlq`)) > 0);
    expect(await w.status(s.id)).toBe('ready');
    publish(p.sub); publish(p.sub); // delivery is at least once
    await until('erased', async () => (await w.status(s.id)) === 'deleted');
    expect(await w.stored(s.id)).toEqual([null]);
    await until('rules forgotten', async () => !(await w.built.people.agreed(p.sub)));
  });

  it('tries again through our own exchange, and gives up after five times', async () => {
    const seen: string[] = [];
    const flaky = randomUUID(), hopeless = randomUUID();
    const { publish, waiting } = await setup(async (sub) => { seen.push(sub); if (sub === hopeless || seen.filter((x) => x === flaky).length < 3) throw new Error('database away'); });
    publish(flaky);
    await until('third time', () => seen.length === 3);
    publish(hopeless);
    await until('dead letter', async () => (await waiting(`${QUEUE}.dlq`)) === 1);
    expect(seen.filter((x) => x === hopeless)).toHaveLength(5);
    expect([await waiting(QUEUE), await waiting(`${QUEUE}.retry`)]).toEqual([0, 0]);
  });

  it('creates nothing: waits until the queue is there, then works by itself', async () => {
    const seen: string[] = [];
    const { ch, publish, isConnected } = await setup(async (sub) => { seen.push(sub); });
    await ch.deleteQueue(QUEUE);
    try {
      await until('noticed', () => !isConnected());
      await sleep(1000); // several attempts
      expect(isConnected()).toBe(false);
    } finally { // as init-broker.sh makes it
      await ch.assertQueue(QUEUE, { durable: true, arguments: { 'x-dead-letter-exchange': 'crisper.dlx', 'x-dead-letter-routing-key': `${QUEUE}.dead` } });
      await ch.bindQueue(QUEUE, RETRY_EXCHANGE, QUEUE);
      await ch.bindQueue(QUEUE, 'crisper.events', 'user.deleted');
    }
    const sub = randomUUID();
    publish(sub);
    await until('connected again and heard', () => seen.includes(sub), 15_000);
  });

  it('loses nothing when the retry exchange leads nowhere', async () => {
    let calls = 0;
    const { ch, publish, waiting } = await setup(async () => { if (++calls < 3) throw new Error('database away'); });
    await ch.unbindQueue(`${QUEUE}.retry`, RETRY_EXCHANGE, `${QUEUE}.retry`);
    try {
      publish(randomUUID());
      await until('delivered again and again until it works', () => calls >= 3, 15_000);
    } finally { await ch.bindQueue(`${QUEUE}.retry`, RETRY_EXCHANGE, `${QUEUE}.retry`); }
    await sleep(200);
    expect([calls, await waiting(QUEUE), await waiting(`${QUEUE}.dlq`)]).toEqual([3, 0, 0]);
  });

  it('may use our own retry exchange and nothing else', async () => {
    const { waiting } = await setup();
    const refused = async (exchange: string, key: string) => {
      const conn = await amqp.connect(OURS), ch = await conn.createConfirmChannel();
      let error = '';
      ch.on('error', (e: Error) => { error = e.message; });
      ch.publish(exchange, key, Buffer.from('x'));
      await ch.waitForConfirms().catch(() => undefined);
      await sleep(100);
      await conn.close().catch(() => undefined);
      return /ACCESS_REFUSED/.test(error);
    };
    expect(await refused('', QUEUE)).toBe(true); // the default exchange
    expect(await refused('crisper.events', 'user.deleted')).toBe(true);
    const conn = await amqp.connect(OURS), ch = await conn.createChannel();
    ch.on('error', () => undefined);
    await expect(ch.assertQueue('campus-drop.mine')).rejects.toThrow(/ACCESS_REFUSED/); // not even under its own name
    await conn.close();
    expect(await refused(RETRY_EXCHANGE, `${QUEUE}.retry`)).toBe(false);
    await until('back through retry, then refused as nonsense', async () => (await waiting(`${QUEUE}.dlq`)) === 1);
  });
});
