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

  // The links to stored drops, only where they exist.
  window.addEventListener('ws-config', (e) => { for (const a of document.querySelectorAll('.crispr-stored')) a.hidden = !e.detail.stored; });

  // "Report this person" already knows the last person who sent something.
  const report = document.getElementById('crispr-report');
  for (const type of ['files-transfer-request', 'files-received', 'text-received', 'peer-connected']) {
    window.addEventListener(type, (e) => { if (/^[0-9a-f-]{36}$/.test(e.detail.peerId)) report.href = `/report?peer=${e.detail.peerId}`; });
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
})();
