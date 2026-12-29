// Uploads the files of a drop in parts. After a lost connection it goes on by itself; after a closed page the person chooses the same files again.
const csrf = document.querySelector('meta[name=csrf]')?.content ?? '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function bytes(n) {
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1000; i++; } while (n >= 999.95 && i < units.length - 1);
  return `${n >= 100 ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

export class ApiError extends Error {
  constructor(status, body) { super(body?.detail || body?.title || `The server answered with error ${status}.`); this.status = status; this.code = body?.code; }
}

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, { method, headers: { accept: 'application/json', 'x-csrf-token': csrf, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  } catch { throw new ApiError(0, { detail: 'No connection to the server.' }); }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

/** Errors that go away by themselves. */
const passing = (e) => e.status === 0 || e.status === 429 || e.status >= 500;

async function again(run, onWait) {
  for (let n = 0; ; n++) {
    try { return await run(); } catch (e) {
      // Uploads that a moderator switched off do not come back in a few seconds.
      if (!(e instanceof ApiError) || !passing(e) || e.code === 'uploads_off') throw e;
      onWait?.(e);
      if (!navigator.onLine) await Promise.race([new Promise((r) => addEventListener('online', r, { once: true })), sleep(15000)]);
      await sleep(Math.min(20000, 1000 * 2 ** Math.min(n, 5)) * (0.7 + Math.random() * 0.6));
    }
  }
}

function putPart(url, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest(); // fetch cannot report how much was sent
    x.open('PUT', url);
    x.setRequestHeader('content-type', 'application/octet-stream');
    x.setRequestHeader('accept', 'application/json');
    x.setRequestHeader('x-csrf-token', csrf);
    x.upload.onprogress = (e) => onProgress(e.loaded);
    x.onload = () => {
      if (x.status === 204) { onProgress(blob.size); resolve(); return; }
      let body = null;
      try { body = JSON.parse(x.responseText); } catch { /* not JSON */ }
      onProgress(0);
      reject(new ApiError(x.status, body));
    };
    x.onerror = x.onabort = () => { onProgress(0); reject(new ApiError(0, { detail: 'No connection to the server.' })); };
    // A changed or removed file shows up here as a read error.
    blob.slice(0, 1).arrayBuffer().then(() => x.send(blob), () => reject(new Error('The file cannot be read any more. Was it changed or moved?')));
  });
}

/** Finds the chosen file for each file of the drop: same size and, when known, same date. */
export function match(state, chosen) {
  const left = [...chosen];
  const found = new Map(), missing = [];
  for (const f of state.files) {
    if (f.status !== 'uploading') continue;
    const i = left.findIndex((c) => c.size === f.size && (f.modified_ms === null || c.lastModified === f.modified_ms));
    if (i < 0) missing.push(f.name); else found.set(f.id, left.splice(i, 1)[0]);
  }
  return { found, missing };
}

/** Sends everything that is missing. files: Map from file id to File. */
export async function send(state, files, box) {
  const total = state.files.reduce((n, f) => n + f.size, 0);
  const partLength = (f, n) => Math.min(state.part_size, f.size - (n - 1) * state.part_size);
  let done = 0;
  const running = new Map();
  const jobs = [];
  for (const f of state.files) {
    if (f.status !== 'uploading') { done += f.size; continue; }
    const have = new Set(f.done);
    for (let n = 1; n <= f.parts; n++) if (have.has(n)) done += partLength(f, n); else jobs.push({ f, n });
  }

  box.replaceChildren();
  const title = document.createElement('h2'), bar = document.createElement('progress'), line = document.createElement('p');
  title.textContent = 'Uploading';
  bar.max = total;
  bar.setAttribute('aria-label', 'Upload');
  line.className = 'muted';
  line.style.marginTop = '10px';
  box.append(title, bar, line);
  box.hidden = false;
  const leave = (e) => e.preventDefault();
  addEventListener('beforeunload', leave);

  const samples = [];
  let note = '';
  const draw = () => {
    const now = done + [...running.values()].reduce((a, b) => a + b, 0);
    const t = performance.now();
    samples.push([t, now]);
    while (samples.length > 2 && t - samples[0][0] > 8000) samples.shift();
    const speed = (now - samples[0][1]) / Math.max(1, t - samples[0][0]) * 1000;
    const rest = speed > 0 ? (total - now) / speed : Infinity;
    bar.value = now;
    const time = rest < 60 ? 'less than a minute left' : rest < 5400 ? `about ${Math.round(rest / 60)} min left` : Number.isFinite(rest) ? `about ${Math.round(rest / 3600)} h left` : '';
    line.textContent = note || `${bytes(now)} of ${bytes(total)}${speed > 0 && now < total ? ` · ${bytes(Math.round(speed))}/s · ${time}` : ''}`;
  };
  const timer = setInterval(draw, 400);

  try {
    let failed = null;
    const worker = async () => {
      for (let job = jobs.shift(); job && !failed; job = jobs.shift()) {
        const { f, n } = job, key = `${f.id}/${n}`, start = (n - 1) * state.part_size;
        try {
          await again(() => putPart(`/v1/drops/${state.id}/files/${f.id}/parts/${n}`, files.get(f.id).slice(start, start + partLength(f, n)), (b) => running.set(key, b)),
            (e) => { note = e.status === 0 ? 'No connection. The upload goes on as soon as it is back. Leave this page open.' : `${e.message} Trying again…`; });
        } catch (e) { failed ??= e; }
        note = '';
        running.delete(key);
        if (!failed) done += partLength(f, n);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (failed) throw failed;
    for (const f of state.files) if (f.status === 'uploading') await again(() => api('POST', `/v1/drops/${state.id}/files/${f.id}/complete`));
    draw();
    title.textContent = 'Everything arrived';
  } finally {
    clearInterval(timer);
    removeEventListener('beforeunload', leave);
  }
}

export function showError(e, box = document.querySelector('#error')) {
  if (e?.status === 401) { location.href = `/login?next=${encodeURIComponent(location.pathname)}`; return; }
  if (!box) { alert(e.message); return; }
  box.textContent = e.message;
  box.hidden = false;
  box.scrollIntoView({ block: 'nearest' });
}

export function picker(label, onFiles) {
  const input = label.querySelector('input');
  input.addEventListener('change', () => { onFiles([...input.files]); input.value = ''; });
  for (const t of ['dragover', 'dragenter']) label.addEventListener(t, (e) => { e.preventDefault(); label.classList.add('over'); });
  for (const t of ['dragleave', 'drop']) label.addEventListener(t, () => label.classList.remove('over'));
  label.addEventListener('drop', (e) => {
    e.preventDefault();
    const items = [...e.dataTransfer.items ?? []].filter((i) => i.kind === 'file');
    const folders = items.some((i) => i.webkitGetAsEntry?.()?.isDirectory);
    onFiles(folders ? items.filter((i) => i.webkitGetAsEntry()?.isFile).map((i) => i.getAsFile()) : [...e.dataTransfer.files], folders);
  });
}
