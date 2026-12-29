import pg from 'pg';
import { buildApp } from './app.js';
import { createVerifier, discoveredKeys } from './auth/oidc.js';
import { loadConfig } from './config.js';
import { startConsumer } from './events/consumer.js';
import { eraseUser } from './events/erase.js';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 15 });
pool.on('error', (err) => console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', service: config.service, msg: `idle database connection failed: ${err.message}` })));
const keys = discoveredKeys(config.oidcIssuer, config.identityUrl);
const { app, drops, metrics, start, stop } = await buildApp({ config, pool, keys, verifier: createVerifier({ issuer: config.oidcIssuer, audience: config.oidcAudience, keys }) });

const consumer = config.amqp.url ? startConsumer({
  url: config.amqp.url, log: app.log, consumed: metrics.eventsConsumed, onConnected: (yes) => metrics.brokerConnected.set(yes ? 1 : 0),
  async onDeleted(sub) { await eraseUser(pool, drops, sub); app.log.info('a closed account was erased'); },
}) : undefined;

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    app.log.info(`${sig} received, shutting down`);
    setTimeout(() => process.exit(0), 12_000).unref(); // long downloads do not hold the shutdown; browsers continue them with a range request
    Promise.all([app.close(), consumer?.stop()]).then(stop).then(() => pool.end()).then(() => process.exit(0), () => process.exit(1));
  });
}

start();
await app.listen({ host: '0.0.0.0', port: config.port });
