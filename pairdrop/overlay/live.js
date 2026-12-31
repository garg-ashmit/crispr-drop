// Campus Drop: tells the person why the connection ended, instead of trying again for ever. GPL-3.0 like the rest of this page.
(() => {
  const TEXT = {
    'sign in': ['You are signed out.', 'Sign in', '/login?next=/live/'],
    'switched off': ['The moderators switched Live Drop off for the moment.', 'Start page', '/'],
    'stopped by a moderator': ['A moderator blocked you from Live Drop.', 'Rules', '/rules'],
    rules: ['Please read the rules first.', 'Rules', '/live-rules?next=/live/'],
    busy: ['Live Drop is full at the moment. Try again in a few minutes.', 'Try again', '/live/'],
    'too many devices': ['You have Live Drop open on too many devices or tabs. Close some of them.', 'Try again', '/live/'],
    forbidden: ['Open Live Drop from its own address.', 'Start page', '/'],
  };
  const box = document.getElementById('crispr-stop');
  window.addEventListener('crispr-closed', (e) => {
    const t = TEXT[e.detail];
    if (!t) return;
    box.textContent = `${t[0]} `;
    const a = document.createElement('a');
    a.href = t[2];
    a.textContent = t[1];
    box.append(a);
    box.hidden = false;
  });

  // The bar of the other pages: initials of the signed-in person; Escape and the browser's own "back" close the phone menu.
  fetch('/go/me').then((r) => (r.ok ? r.json() : null)).then((me) => { if (!me) return;
    const m = document.getElementById('crispr-me');
    m.querySelector('summary').textContent = me.initials; m.querySelector('b').textContent = me.name; m.querySelector('span').textContent = me.role; m.querySelector('[name=csrf]').value = me.csrf; m.hidden = false;
    document.addEventListener('click', (e) => { if (!m.contains(e.target)) m.open = false; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') m.open = false; });
  }).catch(() => {});
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && location.hash === '#crispr-menu') location.hash = ''; });

  // The links to stored drops, only where they exist.
  window.addEventListener('ws-config', (e) => { for (const a of document.querySelectorAll('.crispr-stored')) a.hidden = !e.detail.stored; });

  // "Report this person" already knows the last person who sent something.
  for (const type of ['files-transfer-request', 'files-received', 'text-received', 'peer-connected']) {
    window.addEventListener(type, (e) => { if (/^[0-9a-f-]{36}$/.test(e.detail.peerId)) for (const a of document.querySelectorAll('.crispr-report')) a.href = `/report?peer=${e.detail.peerId}`; });
  }

  // Says whether the two devices found a direct way. The server introduces them, but some Wi-Fi networks do not let devices talk to each other.
  const net = document.getElementById('crispr-net'), waiting = new Map();
  const show = (kind, text) => { net.className = kind; net.textContent = text; net.hidden = false; };
  const connection = (id) => pairDrop.peers?.peers?.[id]?._conn;
  const introduced = (id) => {
    clearTimeout(waiting.get(id));
    waiting.set(id, setTimeout(() => {
      waiting.delete(id);
      const c = connection(id);
      if (c && c.connectionState !== 'connected') show('blocked', 'BLOCKED: the other device was found, but this network does not let the two devices connect directly. Try another Wi-Fi or a phone hotspot for both.');
    }, 20000));
  };
  window.addEventListener('peers', (e) => { for (const p of e.detail.peers) introduced(p.id); });
  window.addEventListener('peer-joined', (e) => introduced(e.detail.peer.id));
  window.addEventListener('peer-left', (e) => { clearTimeout(waiting.get(e.detail.peerId)); waiting.delete(e.detail.peerId); });
  window.addEventListener('peer-connected', async (e) => {
    clearTimeout(waiting.get(e.detail.peerId));
    waiting.delete(e.detail.peerId);
    const stats = [...(await connection(e.detail.peerId)?.getStats() ?? new Map()).values()];
    const chosen = stats.find((x) => x.type === 'transport')?.selectedCandidatePairId;
    const pair = stats.find((x) => x.type === 'candidate-pair' && (chosen ? x.id === chosen : x.selected || (x.nominated && x.state === 'succeeded')));
    const kind = stats.find((x) => x.id === pair?.localCandidateId)?.candidateType;
    show('direct', kind === 'relay' ? 'Connected through our relay.' : 'DIRECT: the devices are connected straight to each other.');
    setTimeout(() => { if (net.className === 'direct') net.hidden = true; }, 15000);
  });

  // ---- Speed. After two devices are connected, one of them sends up to 32 MB of nothing on a channel of its own and the other one counts. Then the real
  // transfers are watched. Nothing about it reaches the server. An older page on the other side has no such channel: then only transfers are shown.
  const panel = document.getElementById('crispr-speed'), [title, value, hint] = panel.children;
  const TEST_MS = 5000, TEST_BYTES = 32 * 1024 * 1024, MB = 1024 * 1024;
  const speed = (bytesPerSecond) => { const v = bytesPerSecond / MB; return `${v >= 10 ? Math.round(v) : v.toFixed(1)} MB/s`; };
  const gigabyte = (bytesPerSecond) => { const s = 1024 * MB / bytesPerSecond; return s < 90 ? `1 GB in about ${Math.max(1, Math.round(s))} seconds` : `1 GB in about ${Math.round(s / 60)} minutes`; };
  let expected = 0, quietUntil = 0;      // while testing, and a moment after it, the traffic says nothing about a transfer
  const quiet = (ms) => { quietUntil = Math.max(quietUntil, performance.now() + ms); };
  const showSpeed = (now) => {
    if (!now && !expected) { panel.hidden = true; return; }
    title.textContent = now ? 'Current speed' : 'Expected speed'; value.textContent = speed(now || expected); hint.textContent = gigabyte(now || expected); panel.hidden = false;
  };
  async function measure(id) {
    const c = connection(id), caller = pairDrop.peers?.peers?.[id]?._isCaller;
    if (!c?.createDataChannel || c.crisprSpeed) return;
    const ch = c.crisprSpeed = c.createDataChannel('crispr-speed', { negotiated: true, id: 1000 });
    ch.binaryType = 'arraybuffer';
    // A new connection often stands still for a second or two and then runs: the best quarter of a second counts, not the average.
    let from = 0, part = 0, bytes = 0, best = 0;
    ch.bufferedAmountLowThreshold = MB / 8;
    ch.onmessage = (e) => {
      if (typeof e.data === 'string') {
        if (e.data === 'end') { quiet(2500); if (best) { expected = best; ch.send(`result ${Math.round(expected)}`); showSpeed(); } return; }
        const m = /^result (\d{1,12})$/.exec(e.data);
        if (m) { expected = Number(m[1]); showSpeed(); }
        return;
      }
      const now = performance.now();
      if (!from) { from = now; quiet(TEST_MS + 3000); }
      part += e.data.byteLength; bytes += e.data.byteLength;
      if (now - from >= 250) { best = Math.max(best, part / ((now - from) / 1000)); from = now; part = 0; }
      if (bytes > TEST_BYTES * 2) ch.close();               // nobody can keep us busy with it
    };
    const run = async () => {
      if (!caller) return;
      quiet(TEST_MS + 3000);
      try {
        const block = new Uint8Array(64 * 1024), until = performance.now() + TEST_MS;
        for (let sent = 0; sent < TEST_BYTES && performance.now() < until && ch.readyState === 'open'; sent += block.length) {
          // an event, not a timer: browsers slow timers down in a tab that is not in front
          if (ch.bufferedAmount > Math.min(2 * MB, MB / 4 + sent / 4)) await new Promise((r) => { ch.onbufferedamountlow = r; ch.onclose = r; });
          ch.send(block);
        }
        if (ch.readyState === 'open') ch.send('end');
      } catch { /* closed meanwhile */ }
    };
    if (ch.readyState === 'open') run(); else ch.onopen = run;
  }
  window.addEventListener('peer-connected', (e) => setTimeout(() => measure(e.detail.peerId).catch(() => {}), 400));

  const seen = new Map();
  let idle = 0, busy = 0, top = 0;
  setInterval(async () => {
    let rate = 0;
    for (const [id, p] of Object.entries((typeof pairDrop === 'undefined' ? null : pairDrop)?.peers?.peers ?? {})) {
      const c = p?._conn;
      if (c?.connectionState !== 'connected') continue;
      const t = [...(await c.getStats()).values()].find((x) => x.type === 'transport');
      if (!t) continue;
      const bytes = t.bytesSent + t.bytesReceived, was = seen.get(id);
      seen.set(id, { bytes, at: t.timestamp });
      if (was && t.timestamp > was.at) rate = Math.max(rate, (bytes - was.bytes) / ((t.timestamp - was.at) / 1000));
    }
    if (performance.now() < quietUntil) { busy = 0; return; }
    // the first second of a transfer is only a part of it
    if (rate > 256 * 1024) { idle = 0; busy += 1; if (busy > 1) { showSpeed(rate); top = Math.max(top, rate); expected = top; } } else { busy = 0; top = 0; if (++idle === 2) showSpeed(); }
  }, 1000);
})();
