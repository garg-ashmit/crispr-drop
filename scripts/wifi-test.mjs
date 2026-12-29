// Does this Wi-Fi let two devices connect directly?   node scripts/wifi-test.mjs            the steps: RUNBOOK.txt, WI-FI TEST
// Needs nothing else: no sign-in, no server, no internet, no Campus Drop. It opens ONE port on the Wi-Fi address of this laptop for at most 15 minutes. The address holds a
// random key, the page stores nothing and sends only random bytes. The two browsers connect exactly like in Live Drop (WebRTC, no helper server).
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { WebSocketServer } from 'ws';

const MB = 20, MINUTES = 15;
const all = Object.entries(networkInterfaces()).flatMap(([name, l]) => l.filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, ip: a.address })));
const lan = all.filter((a) => !/^(tail|wg|tun|docker|podman|br-|veth|virbr|lxc|vmnet|vbox)/.test(a.name)); // a VPN or a virtual network would give a false "DIRECT"
const mine = process.argv[2] === '127.0.0.1' ? { name: 'this laptop only', ip: '127.0.0.1' } : process.argv[2] ? all.find((a) => a.ip === process.argv[2]) : lan.find((a) => /^wl/.test(a.name)) ?? lan[0];
if (!mine) { console.error(`No Wi-Fi address found. Addresses here: ${all.map((a) => `${a.ip} (${a.name})`).join(', ') || 'none'}. Give one: node scripts/wifi-test.mjs <address>`); process.exit(1); }
const vpn = all.filter((a) => /^(tail|wg|tun)/.test(a.name));
const key = randomBytes(4).toString('hex');

const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Wi-Fi test</title>
<style>body{font:18px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#F6F8F8;color:#2B2B2B;max-width:640px}#r{font-size:26px;font-weight:700;padding:20px;border-radius:12px;background:#ECF2F1}#r.ok{background:#C8EDE6;color:#0A4339}#r.bad{background:#FBE3E0;color:#8A2318}</style>
<h1>Wi-Fi test</h1><p id="r">Waiting for the other device…</p><p id="d"></p>
<script>
const r = document.getElementById('r'), d = document.getElementById('d'), TOTAL = ${MB}e6;
const ws = new WebSocket(location.href.replace('http', 'ws')), say = (t, c = '') => { r.textContent = t; r.className = c; };
const send = (o) => ws.send(JSON.stringify(o));
let pc, timer, done, queue = Promise.resolve();
const finish = (t, c, more = '') => { if (done) return; done = true; clearTimeout(timer); say(t, c); d.textContent = more; send({ result: t + ' ' + more }); };
function begin(first) {
  done = false; say('Trying to connect directly…');
  pc?.close(); pc = new RTCPeerConnection({ iceServers: [] });
  timer = setTimeout(() => finish('BLOCKED', 'bad', 'The page opened, but the two browsers found no direct way within 25 seconds.'), 25000);
  pc.onicecandidate = (e) => { if (e.candidate) send({ ice: e.candidate }); };
  const use = (ch) => {
    ch.binaryType = 'arraybuffer'; ch.bufferedAmountLowThreshold = 1e6;
    let got = 0, t0;
    ch.onmessage = async (e) => {
      if (typeof e.data === 'string') { finish('DIRECT', 'ok', e.data); return; }
      t0 ??= performance.now(); got += e.data.byteLength;
      if (got >= TOTAL) { const s = (performance.now() - t0) / 1000, t = '${MB} MB in ' + s.toFixed(1) + ' s = ' + (TOTAL / 1e6 / s).toFixed(1) + ' MB per second'; ch.send(t); finish('DIRECT', 'ok', t); }
    };
    ch.onopen = async () => {
      clearTimeout(timer); say('Connected directly. Measuring…');
      timer = setTimeout(() => finish('DIRECT, but very slow', 'ok', 'connected, but ${MB} MB did not arrive within 60 seconds'), 60000);
      if (!first) return;
      const piece = new Uint8Array(16000);
      for (let n = 0; n < TOTAL; n += piece.length) { if (ch.bufferedAmount > 4e6) await new Promise((ok) => { ch.onbufferedamountlow = ok; }); ch.send(piece); }
    };
  };
  if (first) { use(pc.createDataChannel('test')); pc.createOffer().then((o) => pc.setLocalDescription(o)).then(() => send({ sdp: pc.localDescription })); } else pc.ondatachannel = (e) => use(e.channel);
}
ws.onmessage = (e) => { const m = JSON.parse(e.data); queue = queue.then(async () => {
  if (m.begin !== undefined) begin(m.begin);
  else if (m.sdp) { await pc.setRemoteDescription(m.sdp); if (m.sdp.type === 'offer') { await pc.setLocalDescription(await pc.createAnswer()); send({ sdp: pc.localDescription }); } }
  else if (m.ice) await pc.addIceCandidate(m.ice);
}).catch((x) => { d.textContent = String(x); }); };
ws.onclose = () => { if (!done) say('The connection to the laptop is gone. Reload the page.', 'bad'); };
</script>`;

const server = createServer((req, res) => {
  if (req.url !== `/${key}`) { res.writeHead(404).end(); return; }
  console.log(`opened by ${req.socket.remoteAddress === mine.ip ? 'this laptop' : 'ANOTHER DEVICE: the Wi-Fi lets it reach this laptop'}`);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page);
});
const wss = new WebSocketServer({ server, path: `/${key}`, maxPayload: 64 * 1024 });
let pair = [];
wss.on('connection', (ws) => {
  if (pair.length >= 2) { ws.close(); return; }
  pair.push(ws);
  ws.on('message', (m) => {
    const text = String(m);
    if (text.startsWith('{"result"')) console.log(`RESULT: ${JSON.parse(text).result.replace(/[^\x20-\x7e]/g, '')}`);
    else pair.find((x) => x !== ws)?.send(text);
  });
  ws.on('close', () => { pair = pair.filter((x) => x !== ws); });
  ws.on('error', () => undefined);
  if (pair.length === 2) pair.forEach((x, i) => x.send(JSON.stringify({ begin: i === 1 })));
});
server.on('error', (e) => { console.error(e.message); process.exit(1); });
server.listen(Number(process.env.PORT ?? 18699), mine.ip, () => {
  if (vpn.length) console.log(`WARNING: a VPN is on (${vpn.map((a) => a.name).join(', ')}). Switch it off on BOTH devices, otherwise the result is wrong.\n`);
  console.log(`Wi-Fi address of this laptop: ${mine.ip} (${mine.name})\n\n1. On this laptop open   http://${mine.ip}:${server.address().port}/${key}\n2. On the phone open      the same address (same Wi-Fi, mobile data off)\n\nStops by itself after ${MINUTES} minutes. Ctrl+C = stop now.\n`);
});
setTimeout(() => { console.log('Time is over.'); process.exit(0); }, MINUTES * 60_000);
