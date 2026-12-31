// Browser check with two real Chrome sessions:   node scripts/browser-check.mjs [base] [screenshot folder]      LIVE_MB=1000 for the big transfer
// Signs in through mock-oidc, accepts the rules, pairs two people, sends a file from browser to browser (real WebRTC), reports a person, blocks them.
// STORED=1 (when the copy has stored drops): also sends and receives stored drops, breaks and continues an upload. Fails on any page error, CSP violation or sideways scrolling.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, createReadStream, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const BASE = process.argv[2] ?? 'http://localhost:18600';
const OUT = process.argv[3] ?? join(tmpdir(), 'campus-drop-shots');
const STORED = process.env.STORED === '1';
const LIVE_MB = Number(process.env.LIVE_MB ?? 40);
mkdirSync(OUT, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'cd-chrome-'));
const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio', '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  let s = '';
  chrome.stderr.on('data', (d) => { s += d; const m = /ws:\/\/\S+/.exec(s); if (m) resolve(m[0]); });
  setTimeout(() => reject(new Error(`chrome did not start: ${s.slice(0, 500)}`)), 15000);
});
const cdp = new WebSocket(wsUrl, { perMessageDeflate: false });
await new Promise((r) => cdp.once('open', r));
let seq = 0;
const waiting = new Map(), listeners = new Map();
cdp.on('message', (d) => {
  const m = JSON.parse(String(d));
  if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); } else listeners.get(m.sessionId)?.(m);
});
const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); cdp.send(JSON.stringify({ id, method, params, sessionId })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const quiet = { on: false }; // while the check itself causes network errors

async function browser(name, width = 1280, height = 900) {
  const { browserContextId } = await call('Target.createBrowserContext');
  const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const c = (m, p) => call(m, p, sessionId);
  const frames = new Map(); // origin -> script context, to look into the frame of an external game
  listeners.set(sessionId, (m) => {
    if (m.method === 'Runtime.executionContextCreated') frames.set(m.params.context.origin, m.params.context.id);
    if (m.method === 'Runtime.exceptionThrown') problems.push(`${name}: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !quiet.on) problems.push(`${name}: ${m.params.entry.text} ${m.params.entry.url ?? ''}`);
    if (m.method === 'Page.javascriptDialogOpening') void c('Page.handleJavaScriptDialog', { accept: true });
  });
  await c('Runtime.enable'); await c('Log.enable'); await c('Page.enable'); await c('DOM.enable'); await c('Network.enable');
  const size = (w, h, mobile = false) => c('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
  await size(width, height);
  const b = {
    name, size,
    async eval(fn, ...args) {
      const r = await c('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`${name}: ${r.exceptionDetails.exception?.description}`);
      return r.result.value;
    },
    async inFrame(origin, fn) { const contextId = frames.get(origin); if (!contextId) return null; const r = await c('Runtime.evaluate', { contextId, expression: `(${fn})()`, returnByValue: true }).catch(() => null); return r?.result?.value; },
    async until(fn, args = [], ms = 10000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { const v = await b.eval(fn, ...args).catch(() => null); if (v) return v; await sleep(80); }
      await b.shot(`FAILED-${name}`);
      throw new Error(`${name}: timeout waiting for ${fn} ${JSON.stringify(args)} at ${await b.eval(() => location.href)}\n${await b.eval(() => document.querySelector('main')?.innerText.slice(0, 600))}`);
    },
    async go(path) { await c('Page.navigate', { url: path.startsWith('http') ? path : BASE + path }); await sleep(150); await b.until(() => document.readyState === 'complete'); },
    async shot(file, full = false) { const r = await c('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full }); writeFileSync(join(OUT, `${file}.png`), Buffer.from(r.data, 'base64')); },
    /** clicks the first enabled button or link with this text, like a person would */
    async click(text) { await b.until((t) => { const e = [...document.querySelectorAll('button,a,summary')].find((x) => x.textContent.trim() === t && !x.disabled && x.offsetParent); if (!e) return false; e.click(); return true; }, [text]); },
    async see(text, ms) { await b.until((t) => document.body.innerText.includes(t), [text], ms); },
    async key(code, key, down) { await c('Input.dispatchKeyEvent', { type: down ? 'keyDown' : 'keyUp', code, key }); },
    async fits(label) { const o = await b.eval(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); if (o > 1) problems.push(`${label}: page scrolls sideways by ${o}px`); },
    /** gives files to a file input, like the file dialog of the browser */
    async files(selector, paths) {
      const { root } = await c('DOM.getDocument', { depth: 0 });
      const { nodeId } = await c('DOM.querySelector', { nodeId: root.nodeId, selector });
      if (!nodeId) throw new Error(`${name}: no ${selector}`);
      await c('DOM.setFileInputFiles', { nodeId, files: paths });
    },
    offline: (yes) => c('Network.emulateNetworkConditions', { offline: yes, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
    slow: (bytesPerSecond) => c('Network.emulateNetworkConditions', { offline: false, latency: 5, downloadThroughput: -1, uploadThroughput: bytesPerSecond }),
    async signIn(sub, claims) {
      await b.go('/login?next=/');
      await b.until(() => document.querySelector('input[name=username]'));
      await b.eval((s, j) => { document.querySelector('input[name=username]').value = s; const t = document.querySelector('[name=claims]'); if (t) t.value = j; document.querySelector('form').submit(); }, sub, JSON.stringify(claims));
      await b.see('How it works').catch(() => b.see('Sent to you'));
    },
  };
  return b;
}
const step = (m) => console.log(`ok  ${m}`);
const work = mkdtempSync(join(process.env.WORK ?? tmpdir(), 'cd-files-'));
const make = (name, mb) => { const p = join(work, name), fd = openSync(p, 'w'); for (let i = 0; i < mb; i++) writeSync(fd, randomBytes(1e6)); closeSync(fd); return p; };
const sha = (path) => new Promise((resolve, reject) => { const h = createHash('sha256'); createReadStream(path).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject); });
const peers = () => [...document.querySelectorAll('x-peer .name')].map((n) => n.textContent);
let failed;

try {
  const run = Date.now().toString(16).slice(-8);
  const id = (n) => `${run}-0000-4000-8000-00000000000${n}`;
  const who = (name) => ({ name, email: `${name.split(' ')[0].toLowerCase()}.${run}@example.org`, email_verified: true, roles: ['student'] });
  const A = await browser('A'), B = await browser('B', 390, 844), C = await browser('C');
  await A.go('/'); await A.fits('home signed out'); await A.shot('1-signed-out', true);
  await A.signIn(id(1), who('Asha Verma')); await B.signIn(id(2), who('Bilal Khan')); await C.signIn(id(3), who('Chen'));
  step('three people signed in through mock-oidc');
  await A.shot('2-home', true); await B.shot('2-home-phone', true); await B.fits('home phone');

  // ---- live
  for (const b of [A, B, C]) {
    await b.go('/live/'); await b.see('Before you start'); await b.fits(`rules ${b.name}`);
    if (b === B) await B.shot('2-rules-phone', true);
    await b.eval(() => { document.querySelector('[name=agree]').checked = true; }); await b.click('Continue');
    await b.until(() => location.pathname === '/live/');
  }
  for (const b of [A, B, C]) await b.until(() => sessionStorage.getItem('peer_id'), [], 15000);
  await sleep(1500);
  for (const b of [A, B, C]) if ((await b.eval(peers)).length) throw new Error(`${b.name} sees somebody without pairing`);
  await A.shot('3-live'); await B.shot('3-live-phone'); await B.fits('live phone');
  step('live: three people on one address do not see each other');
  await A.eval(() => document.getElementById('pair-device').click());
  const code = await A.until(() => { const t = document.querySelector('#pair-device-dialog .key').textContent.replace(/\D/g, ''); return t.length === 6 && t !== '000000' ? t : null; });
  await sleep(400); await A.shot('4-pair');
  await B.go(`/live/?pair_key=${code}`); // what the QR code opens
  await A.until(() => document.querySelector('x-peer .name')?.textContent === 'Bilal Khan', [], 15000);
  await B.until(() => document.querySelector('x-peer .name')?.textContent === 'Asha Verma', [], 15000);
  if ((await C.eval(peers)).length) throw new Error('C sees the paired people');
  step('live: paired with the code; both see the name of the account; the third person sees nobody');
  await A.see('DIRECT:', 10000);
  const speed = await A.until(() => { const p = document.getElementById('crispr-speed'); return !p.hidden && p.innerText.replace(/\n/g, ' '); }, [], 10000);
  await B.until(() => !document.getElementById('crispr-speed').hidden, [], 10000);
  if (Number(/([\d.]+) MB/.exec(speed)[1]) < 8) throw new Error(`the measured speed is far below what one computer can do: ${speed}`);
  step(`live: the speed is measured and shown on both sides: ${speed}`);
  await sleep(1500); await A.shot('5-paired'); await B.shot('5-paired-phone');

  // an old setting of PairDrop must not accept anything by itself
  await B.eval(async () => { for (const e of await PersistentStorage.getAllRoomSecretEntries()) await PersistentStorage.updateRoomSecretAutoAccept(e.secret, true); for (const p of Object.values(pairDrop.peers.peers)) p._evaluateAutoAccept(); });
  const live = make('live.bin', LIVE_MB), want = await sha(live), started = Date.now();
  await A.files('x-peer input[type=file]', [live]);
  const asked = await B.until(() => { const d = document.querySelector('#receive-request-dialog'); return d.hasAttribute('show') && d.innerText; }, [], 30000);
  if (!asked.includes('Asha Verma') || !asked.includes('live.bin') || !/\d+ MB/.test(asked)) throw new Error(`the question does not say who, what and how much: ${asked}`);
  await sleep(700); await B.shot('6-question-phone');
  step('live: the receiver is asked, with name, file name and size, and nothing is accepted by itself');
  await B.until(() => { const b = document.querySelector('#accept-request'); return b && !b.disabled && b.closest('x-dialog').hasAttribute('show') && (b.click(), true); }, [], 30000);
  await B.eval(() => { window.received = null; Events.on('files-received', (e) => { window.received = e.detail.files; }); });
  const got = await B.until(() => window.received && { n: window.received.length, name: window.received[0].name, size: window.received[0].size }, [], 600000);
  if (got.size !== LIVE_MB * 1e6 || got.name !== 'live.bin') throw new Error(`received ${JSON.stringify(got)}`);
  const seconds = (Date.now() - started) / 1000;
  const tab = await A.eval(() => `${document.title} ${document.querySelector('link[rel=icon]').getAttribute('href')}`);
  if (/PairDrop|images\/fav/.test(tab)) throw new Error(`the tab shows another name or icon: ${tab}`);
  step(`live: during the transfer: ${await A.eval(() => document.getElementById('crispr-speed').innerText.replace(/\n/g, ' '))}`);
  if (LIVE_MB <= 200) {
    const have = await B.eval(async () => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await window.received[0].arrayBuffer()))].map((x) => x.toString(16).padStart(2, '0')).join(''));
    if (have !== want) throw new Error('the received file is different');
  }
  step(`live: ${LIVE_MB} MB from browser to browser in ${seconds.toFixed(1)} s${LIVE_MB <= 200 ? ', checksum equal' : ', size equal'}`);
  const direct = await A.eval(async () => { const p = Object.values(pairDrop.peers.peers)[0]; const r = [...(await p._conn.getStats()).values()]; const c = r.find((x) => x.type === 'candidate-pair' && x.state === 'succeeded'); return r.find((x) => x.id === c.localCandidateId).candidateType; }).catch(() => 'unknown');
  step(`live: connection type "${direct}" (host = direct, relay = through a server)`);
  await sleep(500); await B.shot('6-received-phone');

  // ---- report and block
  const page = await B.eval(() => document.getElementById('crispr-report').href);
  await C.go(page); if (await C.eval(() => document.body.innerText.includes('Asha'))) throw new Error('a stranger sees whom others met');
  const M = await browser('M');
  await M.signIn(id(4), { name: 'Meera Rao', roles: ['moderator'], acr: 'urn:crisper:mfa' });
  const R = await browser('R', 390, 844); await R.signIn(id(2), who('Bilal Khan')); // the report opens in another tab
  await R.go(page); await R.see('Asha Verma'); if (!await R.eval(() => document.querySelector('[name=meeting]:checked').parentElement.innerText.includes('Asha Verma'))) throw new Error('the person is not chosen');
  await R.eval(() => { document.getElementById('reason').value = 'harassment'; }); await R.fits('report phone'); await R.shot('14-report-phone', true); await R.click('Send report'); await R.see('Thank you');
  await M.go('/mod'); await M.see('Block from Live Drop'); await M.shot('15-moderation', true); await M.fits('moderation');
  await M.eval(() => { const f = [...document.querySelectorAll('article form[action="/mod/stop"]')].findLast((x) => x.closest('article').innerText.includes('Asha Verma')); f.querySelector('[name=reason]').value = 'Checked'; f.querySelector('button').click(); });
  await M.see('Done.');
  await A.see('A moderator blocked you from Live Drop', 30000); await A.shot('16-blocked');
  await B.until(() => !document.querySelector('x-peer'), [], 15000);
  await M.size(390, 844, true); await M.go('/mod'); await M.fits('moderation phone'); await M.size(1280, 900);
  await M.eval(() => document.querySelector('form[action="/mod/allow"] button').click()); await M.see('Done.');
  step('report from the live page, a moderator blocks the person, the connection ends');

  if (STORED) {
  // ---- stored: through the form, to a named person
  const report = make('Lab report.pdf', 21), notes = make('notes.txt', 1);
  await A.go('/send'); await A.fits('send'); await A.shot('7-send', true); await B.go('/send'); await B.shot('7-send-phone', true); await B.fits('send phone');
  await A.files('#files', [report, notes]);
  await A.eval((to) => { document.getElementById('recipients').value = to; document.getElementById('message').value = 'For tomorrow'; }, who('Bilal Khan').email);
  await A.click('Upload and send'); await A.see('Confirm that you may share');
  await A.eval(() => document.getElementById('terms').click());
  await A.click('Upload and send');
  await A.see('Ready', 30000); await A.see('Lab report.pdf');
  await A.shot('8-sent', true); await A.fits('sent drop');
  await B.go('/received'); await B.see('New'); await B.shot('9-inbox-phone', true); await B.fits('inbox phone');
  await B.eval(() => document.querySelector('.list a').click());
  await B.see('From Asha Verma'); await B.shot('10-open-phone', true); await B.fits('drop phone');
  const have = await B.eval(async () => { const r = await fetch(document.querySelector('.files a[download]').href); return [...new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer()))].map((x) => x.toString(16).padStart(2, '0')).join(''); });
  if (have !== await sha(report)) throw new Error('the stored file is different');
  step('stored: sent with the form, received on the phone, checksum equal');

  // ---- lost connection, then a closed page
  const big = make('big.bin', 60);
  await A.go('/send');
  await A.files('#files', [big]);
  await A.eval(() => { document.querySelector('[value=link]').click(); document.getElementById('terms').click(); });
  await A.slow(12e6);
  await A.click('Upload and send');
  await A.until(() => document.querySelector('#progress progress')?.value > 10e6, [], 30000);
  quiet.on = true;
  await A.offline(true); await A.see('No connection', 20000); await A.shot('11-offline');
  await A.slow(12e6);
  await A.until(() => document.querySelector('#progress progress')?.value > 34e6, [], 60000);
  step('stored: the upload goes on by itself after a lost connection');
  await A.go('/sent'); // leaves the page in the middle
  await A.slow(-1); quiet.on = false;
  await A.eval(() => document.querySelector('.list a').click());
  await A.see('Upload not finished'); await A.shot('12-continue', true);
  const before = await A.eval(async () => (await (await fetch(`/v1/drops/${document.getElementById('drop').dataset.id}/upload`)).json()).files[0].done.length);
  if (before < 2) throw new Error('nothing was kept');
  await A.files('#files', [report]); await A.see('Please choose the same');
  await A.files('#files', [big]);
  await A.see('Ready', 40000);
  const link = await A.eval(() => document.getElementById('link').value);
  step(`stored: continued after the page was closed (${before} of 8 parts were kept)`);
  await C.go(link);
  await C.see('big.bin');
  const again = await C.eval(async () => { const r = await fetch(document.querySelector('.files a[download]').href); return [...new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer()))].map((x) => x.toString(16).padStart(2, '0')).join(''); });
  if (again !== await sha(big)) throw new Error('the continued file is different');
  step('stored: another person opened the link, checksum equal');

  // ---- virus, report, moderation
  const bad = join(work, 'free-game.com');
  writeFileSync(bad, ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS', '-TEST-FILE!$H+H*'].join(''));
  await A.go('/send'); await A.files('#files', [bad]);
  await A.eval(() => { document.querySelector('[value=link]').click(); document.getElementById('terms').click(); });
  await A.click('Upload and send');
  await A.see('Refused: virus found', 30000); await A.shot('13-virus', true);
  step('stored: the test virus is refused');
  await C.click('Report this drop'); await C.see('What happened?');
  await C.eval(() => { document.getElementById('reason').value = 'copyright'; document.getElementById('details').value = 'My own work, not theirs'; });
  await C.shot('14-report', true); await C.click('Send report'); await C.see('Thank you');
  await M.go('/mod'); await M.see('My own work'); await M.shot('15-moderation', true); await M.fits('moderation');
  await M.eval((file) => { const card = [...document.querySelectorAll('article')].find((a) => a.innerText.includes(file) && a.querySelector('[name=reason]')); card.querySelector('[name=reason]').value = 'Checked, not theirs'; card.querySelector('form[action="/mod/block"] button').click(); }, 'big.bin');
  await M.see('Done.');
  await C.go(new URL(link).pathname); await C.see('A moderator blocked this drop');
  await M.size(390, 844, true); await M.go('/mod'); await M.fits('moderation phone');
  step('moderation: report arrives, the block works at once');
  await B.go('/sent'); await B.fits('/sent');
  }
  for (const p of ['/rules', '/report', '/']) { await B.go(p); await B.fits(p); }
  await B.go('/rules'); await B.shot('17-rules-phone', true);
} catch (err) { failed = err; } finally {
  await call('Browser.close').catch(() => undefined);
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  rmSync(work, { recursive: true, force: true });
}
for (const p of problems) console.log(`PROBLEM  ${p}`);
if (failed) console.log(`FAILED  ${failed.message}`);
console.log(failed || problems.length ? 'browser check FAILED' : `browser check passed, pictures in ${OUT}`);
process.exit(failed || problems.length ? 1 : 0);
