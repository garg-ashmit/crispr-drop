// Campus Drop edition of PairDrop's service worker. GPL-3.0, based on public/service-worker.js of PairDrop (schlagmichdoch and contributors).
// Changed by CRISPR, 2026-12: nothing is cached any more (the sign-in and the off switch must always work); only "share to" of the phone is left.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((names) => Promise.all(names.map((n) => caches.delete(n)))).then(() => clients.claim())));

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'POST' || new URL(e.request.url).origin !== location.origin || !new URL(e.request.url).pathname.endsWith('/live/')) return; // the browser does the rest
  e.respondWith(shared(e.request).then((url) => Response.redirect(url, 302)));
});

async function shared(request) {
  const page = new URL('./', location.href);
  const form = await request.formData();
  const files = form.getAll('allfiles').filter((f) => f instanceof File);
  if (!files.length) {
    page.searchParams.set('share_target', 'text');
    for (const k of ['title', 'text', 'url']) if (form.get(k)) page.searchParams.set(k, form.get(k));
    return page.href;
  }
  const items = await Promise.all(files.map(async (f) => ({ name: f.name, buffer: await f.arrayBuffer() })));
  await new Promise((resolve) => {
    const open = indexedDB.open('campus_drop_live');
    open.onerror = resolve;
    open.onsuccess = () => {
      const t = open.result.transaction('share_target_files', 'readwrite');
      for (const i of items) t.objectStore('share_target_files').add(i);
      t.oncomplete = t.onerror = t.onabort = resolve;
    };
  });
  page.searchParams.set('share_target', 'files');
  return page.href;
}
