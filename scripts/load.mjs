// Load test. Only against a throwaway copy: it writes test people into the database.
//   node scripts/load.mjs sql 900 | docker compose -p campus-drop exec -T db psql -q -U postgres -d campus_drop       the people, already signed in
//   node scripts/load.mjs run 900 [seconds=30]            all connect; every two pair with a code, exchange connection details, and stay
import { createHash } from 'node:crypto';
import WebSocket from 'ws';

const [mode, count = '900', seconds = '30'] = process.argv.slice(2), N = Number(count), BASE = process.env.BASE ?? 'http://localhost:18600', ORIGIN = process.env.ORIGIN ?? 'http://localhost:18600';
const sid = (i) => `load-test-session-${i}`;
if (mode === 'sql') {
  const sub = (i) => `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`;
  for (let i = 0; i < N; i++) console.log(`INSERT INTO drops.sessions (id_hash, user_sub, display_name, roles, expires_at) VALUES ('${createHash('sha256').update(sid(i)).digest('hex')}', '${sub(i)}', 'Load ${i}', '{student}', now() + interval '1 hour') ON CONFLICT DO NOTHING; INSERT INTO drops.live_rules VALUES ('${sub(i)}', 1) ON CONFLICT DO NOTHING;`);
} else {
let closed = 0;
const open = (i) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/live/server?webrtc_supported=true`, { headers: { cookie: `cd_sid=${sid(i)}`, origin: ORIGIN, 'user-agent': 'load' } });
  const got = [], want = [];
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'ping') { ws.send('{"type":"pong"}'); return; } got.push(m); for (const w of [...want]) if (w.type === m.type) { want.splice(want.indexOf(w), 1); w.ok(m); } });
  const dev = { ws, send: (o) => ws.send(JSON.stringify(o)), wait: (type) => new Promise((ok, no) => { const m = got.find((x) => x.type === type); if (m) ok(m); else { want.push({ type, ok }); setTimeout(() => no(new Error(`no ${type}`)), 30_000).unref(); } }) };
  ws.on('close', (code, why) => { closed++; reject(new Error(`closed ${code} ${why}`)); });
  ws.on('error', reject);
  dev.wait('display-name').then((m) => { dev.id = m.peerId; resolve(dev); }, reject);
});
const batches = async (list, size, f) => { const out = []; for (let i = 0; i < list.length; i += size) out.push(...await Promise.all(list.slice(i, i + size).map(f))); return out; };
const t0 = Date.now();
const people = await batches([...Array(N).keys()], 25, open);
const t1 = Date.now();
const times = await batches([...Array(Math.floor(N / 2)).keys()], 20, async (k) => {
  const a = people[2 * k], b = people[2 * k + 1], start = Date.now();
  a.send({ type: 'pair-device-initiate' });
  const { pairKey, roomSecret } = await a.wait('pair-device-initiated');
  b.send({ type: 'pair-device-join', pairKey });
  await b.wait('peers');
  b.send({ type: 'signal', to: a.id, roomType: 'secret', roomId: roomSecret, sdp: { type: 'offer', sdp: 'v=0'.padEnd(2000, 'x') } });
  await a.wait('signal');
  a.send({ type: 'signal', to: b.id, roomType: 'secret', roomId: roomSecret, sdp: { type: 'answer', sdp: 'v=0'.padEnd(2000, 'x') } });
  await b.wait('signal');
  return Date.now() - start;
});
times.sort((x, y) => x - y);
console.log(`${N} people connected in ${((t1 - t0) / 1000).toFixed(1)} s; ${times.length} pairs, from code to connection details: median ${times[times.length >> 1]} ms, slowest ${times.at(-1)} ms`);
await new Promise((r) => setTimeout(r, Number(seconds) * 1000));
console.log(`after ${seconds} s: ${closed} of ${N} connections lost`);
process.exit(closed ? 1 : 0);
}
