// Two people against a running copy, with REAL sign-in through the stand-in login (code flow + PKCE):   node scripts/two-person-smoke.mjs [base=http://localhost:18600]
// Both accept the rules, one makes a 6-digit code, the other enters it, the connection details pass, each appears in the other's report list. Exit code 0 = good.
// GATE=http://localhost:18599: everything goes through this proxy (a test with two copies of the app).
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const BASE = process.argv[2] ?? 'http://localhost:18600';
const GATE = process.env.GATE ?? BASE;
const fail = (m) => { console.error(`FAILED  ${m}`); process.exit(1); };
setTimeout(() => fail('timeout'), 60_000).unref();

async function signIn(name) {
  const c = {};
  const cookie = () => Object.entries(c).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  const take = (res) => { for (const h of res.headers.getSetCookie()) { const [kv] = h.split(';'), i = kv.indexOf('='); c[kv.slice(0, i)] = kv.slice(i + 1); } };
  let res = await fetch(`${GATE}/login?next=/`, { redirect: 'manual' });
  take(res);
  res = await fetch(res.headers.get('location'), {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: randomUUID(), claims: JSON.stringify({ name, email: `${name.toLowerCase()}@students.example`, email_verified: true, roles: ['student'] }) }),
  });
  const back = res.headers.get('location');
  if (!back?.includes('/auth/callback')) fail(`the login did not come back: ${res.status}`);
  res = await fetch(back.replace(BASE, GATE), { redirect: 'manual', headers: { cookie: cookie() } });
  take(res);
  if (res.status !== 302 || !c.cd_sid) fail(`callback: ${res.status} ${await res.text()}`);
  const get = async (path) => (await fetch(GATE + path, { headers: { cookie: cookie() }, redirect: 'manual' }));
  if (!(await get('/live/')).headers.get('location')?.startsWith('/live-rules')) fail('Live Drop does not ask for the rules');
  const csrf = /name="csrf" value="([^"]+)"/.exec(await (await get('/live-rules')).text())[1];
  await fetch(`${GATE}/live-rules`, { method: 'POST', redirect: 'manual', headers: { cookie: cookie(), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, agree: 'yes', next: '/live/' }) });
  if ((await get('/live/')).status !== 200) fail('the live page does not open');
  return { name, get, cookie };
}

function device(p) {
  const ws = new WebSocket(`${GATE.replace(/^http/, 'ws')}/live/server?webrtc_supported=true`, { headers: { cookie: p.cookie(), origin: new URL(BASE).origin, 'user-agent': 'smoke' } });
  const got = [];
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'ping') ws.send('{"type":"pong"}'); else got.push(m); });
  ws.on('close', (code, why) => { if (!d.done) fail(`${p.name}: closed ${code} ${why}`); });
  ws.on('error', (e) => fail(`${p.name}: ${e.message}`));
  const d = {
    done: false, send: (o) => ws.send(JSON.stringify(o)), close() { d.done = true; ws.close(); },
    async wait(type) { for (let i = 0; i < 400; i++) { const m = got.find((x) => x.type === type); if (m) return m; await new Promise((r) => setTimeout(r, 25)); } fail(`${p.name}: no ${type}`); },
  };
  return d;
}

const asha = await signIn('Asha'), bilal = await signIn('Bilal');
const a = device(asha), b = device(bilal);
const idA = (await a.wait('display-name')).peerId, idB = (await b.wait('display-name')).peerId;
a.send({ type: 'pair-device-initiate' });
const { pairKey, roomSecret } = await a.wait('pair-device-initiated');
b.send({ type: 'pair-device-join', pairKey });
if ((await a.wait('peer-joined')).peer.name.displayName !== 'Bilal' || (await b.wait('peers')).peers[0].name.displayName !== 'Asha') fail('wrong names');
b.send({ type: 'signal', to: idA, roomType: 'secret', roomId: roomSecret, sdp: { type: 'offer', sdp: 'v=0' } });
await a.wait('signal');
a.send({ type: 'signal', to: idB, roomType: 'secret', roomId: roomSecret, sdp: { type: 'answer', sdp: 'v=0' } });
await b.wait('signal');
for (let i = 0; ; i++) {
  if ((await (await bilal.get('/report')).text()).includes('Asha') && (await (await asha.get('/report')).text()).includes('Bilal')) break;
  if (i > 40) fail('the connection was not written down');
  await new Promise((r) => setTimeout(r, 100));
}
a.close(); b.close();
console.log('ok  two people signed in, paired by code, saw the real names, and can report each other');
process.exit(0);
