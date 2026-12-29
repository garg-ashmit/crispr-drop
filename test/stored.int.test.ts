import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eraseUser } from '../src/events/erase.js';
import { EICAR, PART, SERVICES, World, random, sha, sleep, until, type Person } from './helpers.js';

const MB = 1_000_000;

describe.skipIf(!SERVICES)('stored drops', () => {
  let w: World, asha: Person, bilal: Person, chen: Person, mod: Person;
  beforeAll(async () => {
    w = await World.start();
    asha = await w.person('Asha Verma', { email: 'asha@example.org' });
    bilal = await w.person('Bilal', { email: 'bilal@example.org' });
    chen = await w.person('Chen', { email: 'chen@example.org' });
    mod = await w.moderator();
  });
  afterAll(async () => w?.stop());
  const get = (p: Person | null, path: string, h?: Record<string, string>) => w.call(p, 'GET', path, undefined, h);

  it('carries a file from the sender to a named person, unchanged', async () => {
    const data = random(PART * 3 + 123), second = random(10);
    const s = await w.ready(asha, [{ name: 'lab report é.pdf', data }, { name: 'b.txt', data: second }], { audience: 'people', recipients: ['Bilal@example.org'], message: 'Hello <b>' });
    expect(await w.status(s.id)).toBe('ready');
    const list = await (await get(bilal, '/received')).text();
    expect(list).toContain('lab report é.pdf');
    expect(list).toContain('New');
    const html = await (await get(bilal, `/d/${s.id}`)).text();
    expect(html).toContain('From Asha Verma');
    expect(html).toContain('Hello &lt;b&gt;');
    const r = await get(bilal, w.content(s));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
    expect(r.headers.get('content-disposition')).toMatch(/^attachment; .*filename\*=UTF-8''lab%20report%20%C3%A9\.pdf$/);
    expect(r.headers.get('content-security-policy')).toContain('sandbox');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(sha(new Uint8Array(await r.arrayBuffer()))).toBe(sha(data));
    const [log] = await w.log('file_downloaded', s.id);
    expect(log).toMatchObject({ actor_sub: bilal.sub, target_sub: asha.sub, file_name: 'lab report é.pdf', file_size: String(data.length), sha256: sha(data) });
    expect(await (await get(asha, `/d/${s.id}`)).text()).toContain('1 download');
  });

  it('hides a drop completely from everybody else', async () => {
    const s = await w.ready(asha, [{ name: 'secret.txt', data: random(100) }], { audience: 'people', recipients: ['bilal@example.org'] });
    for (const path of [`/d/${s.id}`, `/v1/drops/${s.id}`, `/v1/drops/${s.id}/upload`, w.content(s)]) {
      const r = await get(chen, path);
      const missing = await get(chen, path.replace(s.id, '00000000-0000-4000-8000-000000000000'));
      expect([path, r.status]).toEqual([path, 404]);
      const strip = (t: string) => t.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '');
      expect(strip(await r.text())).toBe(strip(await missing.text())); // not even "it exists"
    }
    expect((await get(null, w.content(s))).status).toBe(401);
    expect((await get(null, `/d/${s.id}`)).headers.get('location')).toBe(`/login?next=${encodeURIComponent(`/d/${s.id}`)}`);
    expect((await w.call(chen, 'DELETE', `/v1/drops/${s.id}`)).status).toBe(404);
    expect((await w.call(bilal, 'DELETE', `/v1/drops/${s.id}`)).status).toBe(404); // only the sender may delete
    expect((await get(mod, w.content(s))).status).toBe(404); // moderators neither, without a report
    expect(await (await get(chen, '/received')).text()).not.toContain('secret.txt');
  });

  it('does not connect an unconfirmed address with an account', async () => {
    const s = await w.ready(asha, [{ name: 'x.txt', data: random(9) }], { audience: 'people', recipients: ['dora@example.org'] });
    const nobody = await w.person('Pretends to be Dora'); // the issuer did not say email_verified
    expect((await get(nobody, `/d/${s.id}`)).status).toBe(404);
    const dora = await w.person('Dora', { email: 'dora@example.org' });
    expect((await get(dora, `/d/${s.id}`)).status).toBe(200);
  });

  it('opens a link only with the right key and after sign-in', async () => {
    const s = await w.ready(asha, [{ name: 'l.txt', data: random(9) }]);
    const link = await w.linkOf(asha, s.id);
    expect((await get(chen, `/d/${s.id}`)).status).toBe(404);
    expect((await get(chen, `/d/${s.id}?k=wrong`)).status).toBe(404);
    expect((await get(chen, `${link}x`)).status).toBe(404);
    expect((await get(null, link)).headers.get('location')).toMatch(/^\/login\?next=/);
    const r = await get(chen, link);
    expect([r.status, r.headers.get('location')]).toEqual([302, `/d/${s.id}`]);
    expect((await get(chen, w.content(s))).status).toBe(200);
    expect(await (await get(chen, `/d/${s.id}`)).text()).not.toContain('?k=');
    expect(await (await get(asha, `/d/${s.id}`)).text()).toContain('Chen'); // the sender sees who opened it
  });

  it('never gives out an infected file, and removes it', async () => {
    const s = await w.upload(asha, [{ name: 'fine.txt', data: random(50) }, { name: 'bad.com', data: EICAR }]);
    const link = await w.linkOf(asha, s.id);
    await get(bilal, link);
    for (const i of [0, 1]) for (const p of [asha, bilal]) expect((await get(p, w.content(s, i))).status).toBe(404); // before the verdict
    await w.built.scanner.run();
    expect(await w.status(s.id)).toBe('infected');
    for (const i of [0, 1]) for (const p of [asha, bilal, mod]) expect((await get(p, w.content(s, i))).status).toBe(404);
    expect(await w.stored(s.id)).toEqual([null, null]);
    expect((await w.log('file_infected', s.id))[0]).toMatchObject({ file_name: 'bad.com', sha256: sha(EICAR) });
    expect(await (await get(asha, `/d/${s.id}`)).text()).toContain('Test.EICAR');
  });

  it('finds the virus at the end of a large file and across parts', async () => {
    const data = Buffer.concat([random(PART * 5 - 30), EICAR, random(5)]);
    const s = await w.ready(asha, [{ name: 'big.bin', data }]);
    expect(await w.status(s.id)).toBe('infected');
  });

  it('keeps files locked while the scanner is down, and goes on when it is back', async () => {
    const good = w.config.clamav.port;
    const s = await w.upload(asha, [{ name: 'wait.txt', data: random(500) }]);
    w.config.clamav.port = 1;
    await w.built.scanner.run();
    expect(await w.status(s.id)).toBe('scanning');
    expect((await get(asha, w.content(s))).status).toBe(404);
    // a scanner that answers nonsense is not a "clean"
    const fake = createServer((c) => { c.on('error', () => undefined); c.once('data', () => c.end('stream: maybe\0')); });
    await new Promise<void>((r) => { fake.listen(0, '127.0.0.1', r); });
    w.config.clamav.port = (fake.address() as { port: number }).port;
    await w.admin.query('UPDATE drops.files SET next_scan_at = now() WHERE drop_id = $1', [s.id]);
    await w.built.scanner.run();
    expect(await w.status(s.id)).toBe('scanning');
    fake.close();
    w.config.clamav.port = good;
    await w.admin.query('UPDATE drops.files SET next_scan_at = now() WHERE drop_id = $1', [s.id]);
    await w.built.scanner.run();
    expect(await w.status(s.id)).toBe('ready');
  });

  it('continues an interrupted upload with only the missing parts', async () => {
    const data = random(PART * 3 + 1);
    const s = await w.create(asha, [{ name: 'r.bin', data }]);
    expect(await w.put(asha, s, 0, data, 1)).toBe(204);
    expect(await w.put(asha, s, 0, data, 3)).toBe(204);
    const c = await w.call(asha, 'POST', `/v1/drops/${s.id}/files/${s.files[0].id}/complete`);
    expect([c.status, (await c.json()).code]).toEqual([409, 'parts_missing']);
    expect((await (await get(asha, `/v1/drops/${s.id}/upload`)).json()).files[0].done).toEqual([1, 3]);
    expect(await w.put(asha, s, 0, data, 1)).toBe(204); // sending a part twice is harmless
    for (const n of [2, 4]) expect(await w.put(asha, s, 0, data, n)).toBe(204);
    for (let i = 0; i < 2; i++) expect((await w.call(asha, 'POST', `/v1/drops/${s.id}/files/${s.files[0].id}/complete`)).status).toBe(200);
    await w.built.scanner.run();
    expect(sha(new Uint8Array(await (await get(asha, w.content(s))).arrayBuffer()))).toBe(sha(data));
  });

  it('survives a connection that breaks in the middle of a part', async () => {
    const data = random(PART);
    const s = await w.create(asha, [{ name: 'cut.bin', data }]);
    const stop = new AbortController();
    const slow = new ReadableStream({ async start(c) { c.enqueue(new Uint8Array(data.subarray(0, 1000))); await sleep(100); stop.abort(); } });
    await fetch(`${w.base}/v1/drops/${s.id}/files/${s.files[0].id}/parts/1`, { method: 'PUT', body: slow, duplex: 'half', signal: stop.signal, headers: { cookie: asha.cookie, 'x-csrf-token': asha.csrf, 'content-type': 'application/octet-stream' } } as RequestInit).catch(() => undefined);
    expect((await (await get(asha, `/v1/drops/${s.id}/upload`)).json()).files[0].done).toEqual([]);
    expect(await w.put(asha, s, 0, data, 1)).toBe(204);
    await w.call(asha, 'DELETE', `/v1/drops/${s.id}`);
  });

  it('accepts no more bytes than announced and nothing from others', async () => {
    const data = random(PART + 10);
    const s = await w.create(asha, [{ name: 's.bin', data }]);
    const part = (p: Person, n: number | string, b: Buffer, h = {}) => w.call(p, 'PUT', `/v1/drops/${s.id}/files/${s.files[0].id}/parts/${n}`, new Uint8Array(b), h).then((r) => r.status);
    expect(await part(asha, 2, random(11))).toBe(400);
    expect(await part(asha, 2, random(9))).toBe(400);
    expect(await part(asha, 3, random(10))).toBe(400);
    expect(await part(asha, 0, random(10))).toBe(400);
    expect(await part(asha, 'x', random(10))).toBe(400);
    expect(await part(bilal, 1, data.subarray(0, PART))).toBe(404);
    expect(await part(asha, 1, data.subarray(0, PART), { 'x-csrf-token': 'wrong' })).toBe(403);
    await w.call(asha, 'DELETE', `/v1/drops/${s.id}`);
    expect(await part(asha, 1, data.subarray(0, PART))).toBe(409);
  });

  it('answers range requests, also strange ones', async () => {
    const data = random(1000);
    const s = await w.ready(asha, [{ name: 'r', data }]);
    const range = async (r: string) => { const x = await get(asha, w.content(s), { range: r }); return [x.status, x.headers.get('content-range'), Buffer.from(await x.arrayBuffer())] as const; };
    expect(await range('bytes=100-199')).toEqual([206, 'bytes 100-199/1000', data.subarray(100, 200)]);
    expect(await range('bytes=900-')).toEqual([206, 'bytes 900-999/1000', data.subarray(900)]);
    expect(await range('bytes=-10')).toEqual([206, 'bytes 990-999/1000', data.subarray(990)]);
    expect((await range('bytes=0-99999'))[1]).toBe('bytes 0-999/1000');
    expect((await range('bytes=1000-'))[0]).toBe(416);
    expect((await range('bytes=5-2'))[0]).toBe(416);
    expect((await range('bytes=0-1,5-6'))[0]).toBe(200);
    expect((await w.log('file_downloaded', s.id)).length).toBe(2); // the two that started at the first byte
  });

  it('removes the files for real when the sender deletes', async () => {
    const s = await w.ready(asha, [{ name: 'd', data: random(PART + 1) }]);
    expect(await w.stored(s.id)).toEqual([PART + 1]);
    expect((await w.call(asha, 'DELETE', `/v1/drops/${s.id}`)).status).toBe(204);
    expect(await w.stored(s.id)).toEqual([null]);
    expect((await get(asha, w.content(s))).status).toBe(404);
    expect((await w.log('file_purged', s.id)).length).toBe(1);
  });

  it('removes expired and abandoned drops', async () => {
    const s = await w.ready(asha, [{ name: 'e', data: random(10) }]);
    const link = await w.linkOf(asha, s.id);
    await get(bilal, link);
    const half = await w.create(asha, [{ name: 'half', data: random(PART * 2) }]);
    await w.put(asha, half, 0, random(PART * 2), 1);
    await w.admin.query(`UPDATE drops.drops SET expires_at = now() - interval '1 second' WHERE id = $1`, [s.id]);
    await w.admin.query(`UPDATE drops.drops SET last_upload_at = now() - interval '25 hours' WHERE id = $1`, [half.id]);
    expect((await get(bilal, w.content(s))).status).toBe(404); // at once, before the clean-up runs
    expect((await get(chen, link)).status).toBe(404);
    await w.built.drops.cleanUp();
    expect([await w.status(s.id), await w.status(half.id)]).toEqual(['expired', 'cancelled']);
    expect(await w.stored(s.id)).toEqual([null]);
    expect(await (await get(bilal, `/d/${s.id}`)).text()).toContain('time of this drop is over');
  });

  it('tries again when the storage could not remove a file', async () => {
    const s = await w.ready(asha, [{ name: 'p', data: random(10) }]);
    const real = w.built.store.remove;
    w.built.store.remove = async () => { throw new Error('storage down'); };
    expect((await w.call(asha, 'DELETE', `/v1/drops/${s.id}`)).status).toBe(204);
    expect((await get(asha, w.content(s))).status).toBe(404); // closed although the file is still there
    expect((await w.built.drops.usage(asha.sub)).stored).toBeGreaterThan(0); // and it still counts
    expect((await w.built.drops.cleanUp()).failed).toBe(1);
    w.built.store.remove = real;
    expect((await w.built.drops.cleanUp()).failed).toBe(0);
    expect(await w.stored(s.id)).toEqual([null]);
  });

  it('checks the form', async () => {
    const bad = async (o: Record<string, unknown>, files: unknown = [{ name: 'a', size: 1 }]) => { const r = await w.call(asha, 'POST', '/v1/drops', { audience: 'link', terms: true, files, ...o }); await r.arrayBuffer(); return r.status; };
    expect(await bad({ terms: false })).toBe(400);
    expect(await bad({ audience: 'everybody' })).toBe(400);
    expect(await bad({ audience: 'people', recipients: [] })).toBe(400);
    expect(await bad({ audience: 'people', recipients: ['nonsense'] })).toBe(400);
    expect(await bad({ audience: 'people', recipients: Array.from({ length: 21 }, (_, i) => `a${i}@b.cd`) })).toBe(400);
    expect(await bad({ days: 31 })).toBe(400);
    expect(await bad({ days: 0 })).toBe(400);
    for (const f of [[], [{ name: 'a', size: 0 }], [{ name: 'a', size: -5 }], [{ name: 'a', size: 1.5 }], [{ name: 'a', size: '9' }], [{ size: 9 }], 'x', Array(21).fill({ name: 'a', size: 1 })]) expect(await bad({}, f)).toBe(400);
    expect(await bad({}, [{ name: 'a', size: 2e9 + 1 }])).toBe(413);
    expect((await w.call(asha, 'POST', '/v1/drops', undefined, { 'x-csrf-token': '' })).status).toBe(403);
    expect((await w.call(null, 'POST', '/v1/drops', {})).status).toBe(401);
  });

  describe('reports and moderation', () => {
    it('blocks at once, also in the middle of a download', async () => {
      const s = await w.ready(asha, [{ name: 'movie.bin', data: random(30 * MB) }]);
      await get(bilal, await w.linkOf(asha, s.id));
      const r = await get(bilal, w.content(s));
      const reader = r.body!.getReader();
      await reader.read();
      const b = await w.form(mod, '/mod/block', { drop: s.id, reason: 'Pirated film' });
      expect(b.status).toBe(303);
      await expect((async () => { for (;;) if ((await reader.read()).done) return 'complete'; })()).rejects.toThrow();
      for (const p of [asha, bilal, mod]) expect((await get(p, w.content(s))).status).toBe(404);
      expect(await (await get(asha, `/d/${s.id}`)).text()).toContain('Pirated film');
      expect(await (await get(bilal, `/d/${s.id}`)).text()).not.toContain('Pirated film');
      expect((await w.call(asha, 'DELETE', `/v1/drops/${s.id}`)).status).toBe(409); // the evidence stays
      // a mistake can be undone ...
      expect((await w.form(mod, '/mod/unblock', { drop: s.id })).status).toBe(303);
      expect((await get(bilal, w.content(s), { range: 'bytes=0-9' })).status).toBe(206);
      // ... until the files are removed
      await w.form(mod, '/mod/block', { drop: s.id, reason: 'Again' });
      await w.built.drops.cleanUp();
      expect(await w.stored(s.id)).toEqual([30 * MB]);
      await w.admin.query(`UPDATE drops.drops SET ended_at = now() - interval '73 hours' WHERE id = $1`, [s.id]);
      await w.built.drops.cleanUp();
      expect(await w.stored(s.id)).toEqual([null]);
      expect((await w.form(mod, '/mod/unblock', { drop: s.id })).status).toBe(409);
    });

    it('lets a moderator look at a reported file only, and logs it', async () => {
      const s = await w.ready(asha, [{ name: 'rude.txt', data: random(10) }]);
      await get(bilal, await w.linkOf(asha, s.id));
      expect((await w.form(chen, '/report', { drop: s.id, reason: 'illegal' })).status).toBe(404);
      expect((await w.form(asha, '/report', { drop: s.id, reason: 'illegal' })).status).toBe(400);
      expect((await w.form(bilal, '/report', { drop: s.id, reason: 'harassment', details: 'look <script>' })).status).toBe(200);
      const page = await (await get(mod, '/mod')).text();
      expect(page).toContain('rude.txt');
      expect(page).toContain('look &lt;script&gt;');
      expect((await get(mod, w.content(s))).status).toBe(200);
      const weak = await w.person('No second factor', { roles: ['moderator'] });
      expect((await get(weak, w.content(s))).status).toBe(404);
      expect((await get(chen, w.content(s))).status).toBe(404);
      expect((await w.log('moderator_download', s.id))[0]).toMatchObject({ actor_sub: mod.sub });
      const { rows } = await w.admin.query('SELECT id FROM drops.reports WHERE drop_id = $1', [s.id]);
      expect((await w.form(mod, '/mod/report', { report: rows[0].id, status: 'dismissed' })).status).toBe(303);
      expect((await get(mod, w.content(s))).status).toBe(404);
    });

    it('needs the role, the second factor and the form token', async () => {
      const weak = await w.person('Weak', { roles: ['moderator'] });
      for (const p of [asha, weak]) {
        expect((await get(p, '/mod')).status).toBe(403);
        for (const a of ['block', 'unblock', 'remove', 'report', 'stop', 'allow', 'quota', 'switch']) expect([a, (await w.form(p, `/mod/${a}`, { name: 'live', enabled: 'false' })).status]).toEqual([a, 403]);
      }
      expect((await w.form({ ...mod, csrf: 'x' }, '/mod/switch', { name: 'live', enabled: 'false' })).status).toBe(403);
      expect(await w.built.switches.on('live')).toBe(true);
    });

    it('does not let a moderator decide about their own drop', async () => {
      const s = await w.ready(mod, [{ name: 'mine', data: random(5) }]);
      expect((await w.form(mod, '/mod/block', { drop: s.id, reason: 'x' })).status).toBe(403);
      const other = await w.moderator('Omar');
      expect((await w.form(other, '/mod/block', { drop: s.id, reason: 'x' })).status).toBe(303);
      expect((await w.form(mod, '/mod/unblock', { drop: s.id })).status).toBe(403);
      expect((await w.form(mod, '/mod/quota', { who: mod.sub, gb: '20' })).status).toBe(403);
    });

    it('stops a person from sending, also in a running upload, and allows it again', async () => {
      const eve = await w.person('Eve', { email: 'eve@example.org' });
      const data = random(PART * 2);
      const s = await w.create(eve, [{ name: 'a', data }]);
      expect((await w.form(mod, '/mod/stop', { who: 'eve@example.org', scope: 'stored', days: '7', reason: 'Spam' })).status).toBe(303);
      expect(await w.put(eve, s, 0, data, 1)).toBe(403);
      await expect(w.create(eve, [{ name: 'b', data }])).rejects.toMatchObject({ status: 403, code: 'sending_stopped' });
      expect(await (await get(eve, '/send')).text()).toContain('Spam');
      const { rows } = await w.admin.query('SELECT id FROM drops.sanctions WHERE user_sub = $1', [eve.sub]);
      expect((await w.form(mod, '/mod/allow', { id: rows[0].id })).status).toBe(303);
      expect(await w.put(eve, s, 0, data, 1)).toBe(204);
    });

    it('switches uploads and downloads off at once', async () => {
      const s = await w.ready(asha, [{ name: 'o', data: random(5) }]);
      await w.form(mod, '/mod/switch', { name: 'uploads', enabled: 'false' });
      await w.form(mod, '/mod/switch', { name: 'downloads', enabled: 'false' });
      await expect(w.create(asha, [{ name: 'b', data: random(5) }])).rejects.toMatchObject({ status: 503, code: 'uploads_off' });
      expect((await get(asha, w.content(s))).status).toBe(503);
      for (const name of ['uploads', 'downloads']) await w.form(mod, '/mod/switch', { name, enabled: 'true' });
      expect((await get(asha, w.content(s))).status).toBe(200);
    });

    it('answers a complaint from the log, also after the drop is gone', async () => {
      const data = random(77);
      const s = await w.ready(asha, [{ name: 'complaint.pdf', data }]);
      await w.call(asha, 'DELETE', `/v1/drops/${s.id}`);
      const page = await (await get(mod, `/mod?q=${sha(data)}`)).text();
      expect(page).toContain('complaint.pdf');
      expect(page).toContain('Asha Verma');
      expect((await w.log('log_search')).length).toBeGreaterThan(0);
      // the app itself can neither change nor delete the log
      await expect(w.pool.query('DELETE FROM drops.audit')).rejects.toThrow(/permission denied/);
      await expect(w.pool.query(`UPDATE drops.audit SET actor_name = 'x'`)).rejects.toThrow(/permission denied/);
      await expect(w.admin.query('DELETE FROM drops.audit')).rejects.toThrow(/append-only/);
    });
  });

  it('forgets old things after their time and nothing else', async () => {
    const s = await w.ready(asha, [{ name: 'old', data: random(5) }]);
    await w.call(asha, 'DELETE', `/v1/drops/${s.id}`);
    const young = await w.ready(asha, [{ name: 'young', data: random(5) }]);
    await w.admin.query(`UPDATE drops.drops SET ended_at = now() - interval '91 days' WHERE id = $1`, [s.id]);
    await w.admin.query(`INSERT INTO drops.audit (actor_sub, actor_name, action, created_at) VALUES ('old', 'old', 'reported', now() - interval '91 days'), ('old', 'old', 'reported', now() - interval '88 days')`);
    await w.admin.query(`INSERT INTO drops.live_connections (user_sub, user_name, created_at) VALUES ('old', 'old', now() - interval '31 days'), ('old', 'old', now() - interval '29 days')`);
    await w.built.drops.forget(); await w.built.people.forget(30);
    expect([await w.status(s.id), await w.status(young.id)]).toEqual([undefined, 'ready']);
    for (const t of ['audit WHERE actor_sub', 'live_connections WHERE user_sub']) expect((await w.admin.query(`SELECT count(*)::int n FROM drops.${t} = 'old'`)).rows[0].n).toBe(1);
  });

  it('erases a closed account', async () => {
    const zoe = await w.person('Zoe', { email: 'zoe@example.org' });
    const s = await w.ready(zoe, [{ name: 'z', data: random(5) }], { audience: 'people', recipients: ['bilal@example.org'], message: 'private' });
    await get(bilal, `/d/${s.id}`);
    for (let i = 0; i < 2; i++) await eraseUser(w.pool, w.built.drops, zoe.sub);
    expect(await w.stored(s.id)).toEqual([null]);
    expect((await get(zoe, '/v1/me')).status).toBe(401);
    const page = await (await get(bilal, `/d/${s.id}`)).text();
    expect(page).toContain('deleted user');
    expect(page).not.toMatch(/Zoe|zoe@|private/);
  });

  it('is healthy and has metrics', async () => {
    expect((await get(null, '/healthz')).status).toBe(200);
    const r = await (await get(null, '/readyz')).json();
    expect(r).toMatchObject({ status: 'ready', checks: { database: 'ok', storage: 'ok', scanner: 'ok' } });
    const m = await (await get(null, '/metrics')).text();
    for (const name of ['drops_stored_bytes', 'drops_scan_oldest_age_seconds', 'drops_purge_pending_files 0', 'live_connections']) expect(m).toContain(name);
  });
});

describe.skipIf(!SERVICES)('limits, with parallel uploads', () => {
  let w: World;
  // person 1 MB, day 2 MB, service 3 MB (stops at 2.7)
  beforeAll(async () => { w = await World.start({ limits: { userBytes: 1 * MB, dayBytes: 2 * MB, totalBytes: 3 * MB, unfinishedPerUser: 50 } }); });
  afterAll(async () => w?.stop());
  const tryMany = async (p: Person, n: number, size: number) => {
    const res = await Promise.all(Array.from({ length: n }, () => w.call(p, 'POST', '/v1/drops', w.request([{ name: 'x', size }]))));
    return Promise.all(res.map(async (r) => ({ ...(await r.json()), status: r.status })));
  };

  it('holds the personal, daily and total limit', async () => {
    const a = await w.person('A'), b = await w.person('B'), c = await w.person('C'), m = await w.moderator();
    const first = await tryMany(a, 12, 300_000);
    const won = first.filter((r) => r.status === 201);
    expect(won).toHaveLength(3); // 900 KB of 1 MB
    expect(first.filter((r) => r.code === 'user_limit')).toHaveLength(9);

    // finished drops count as well; deleting gives the space back, but not the daily allowance
    const data = random(300_000);
    for (const s of won) {
      for (let n = 1; n <= s.files[0].parts; n++) await w.put(a, s, 0, data, n);
      await w.call(a, 'POST', `/v1/drops/${s.id}/files/${s.files[0].id}/complete`);
    }
    await w.built.scanner.run();
    await expect(w.create(a, [{ name: 'x', data }])).rejects.toMatchObject({ code: 'user_limit' });
    for (const s of won) await w.call(a, 'DELETE', `/v1/drops/${s.id}`);
    expect((await w.built.drops.usage(a.sub)).stored).toBe(0);
    const second = await tryMany(a, 8, 300_000);
    expect(second.filter((r) => r.status === 201)).toHaveLength(3); // 900 + 900 KB today
    for (const s of second) if (s.status === 201) await w.call(a, 'DELETE', `/v1/drops/${s.id}`);
    expect((await w.built.drops.usage(a.sub)).today).toBe(900_000); // cancelled uploads count only with what arrived
    const x = await w.upload(a, [{ name: 'y', data: random(900_000) }]);
    await w.call(a, 'DELETE', `/v1/drops/${x.id}`);
    await expect(w.create(a, [{ name: 'x', data }])).rejects.toMatchObject({ status: 413, code: 'day_limit' });

    // whole service: 2.7 MB
    const all = (await Promise.all([b, c, m].map((p) => tryMany(p, 5, 450_000)))).flat();
    expect(all.filter((r) => r.status === 201)).toHaveLength(6);
    const d = await w.person('D');
    await expect(w.create(d, [{ name: 'x', data: random(10) }])).rejects.toMatchObject({ status: 507, code: 'service_full' });
    expect(await w.built.drops.totalStored()).toBeLessThanOrEqual(2.7 * MB);
  });

  it('lets a moderator give more space', async () => {
    await w.admin.query('TRUNCATE drops.drops CASCADE');
    const p = await w.person('P'), m = await w.moderator();
    await expect(w.create(p, [{ name: 'x', data: random(1.5 * MB) }])).rejects.toMatchObject({ code: 'user_limit' });
    expect((await w.form(m, '/mod/quota', { who: p.sub, gb: '21' })).status).toBe(400);
    expect((await w.form(m, '/mod/quota', { who: p.sub, gb: '0.002' })).status).toBe(303);
    await w.create(p, [{ name: 'x', data: random(1.5 * MB) }]);
  });
});

describe.skipIf(!SERVICES)('background loops', () => {
  it('check and clean up by themselves', async () => {
    const w = await World.start();
    try {
      w.built.start();
      const p = await w.person('P');
      const s = await w.upload(p, [{ name: 'a', data: random(10) }]);
      await until('ready', async () => (await w.status(s.id)) === 'ready');
      await w.admin.query('UPDATE drops.drops SET expires_at = now() WHERE id = $1', [s.id]);
      await until('gone', async () => (await w.stored(s.id))[0] === null);
    } finally { await w.stop(); }
  });
});
