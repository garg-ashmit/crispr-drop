import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Device, SERVICES, World, sleep, startPairDrop, until, type Person } from './helpers.js';

describe.skipIf(!SERVICES)('live drop: the gate in front of the real PairDrop', () => {
  let w: World, pd: Awaited<ReturnType<typeof startPairDrop>>, asha: Person, bilal: Person, mod: Person;
  const devices: Device[] = [];
  const join = async (p: Person, h?: Record<string, string>) => { const d = await Device.join(w, p, h); devices.push(d); return d; };
  beforeAll(async () => {
    pd = await startPairDrop();
    w = await World.start({ stored: false, live: { recheckMs: 100, joinsPer10Min: 5, pairCodeMinutes: 0.02 } });
    asha = await w.person('Asha Verma'); bilal = await w.person('Bilal'); mod = await w.moderator();
  });
  afterAll(async () => { for (const d of devices) d.close(); await w?.stop(); pd?.stop(); });

  const pair = async (a: Device, b: Device) => {
    a.send({ type: 'pair-device-initiate' });
    const { pairKey, roomSecret } = await a.wait('pair-device-initiated');
    b.send({ type: 'pair-device-join', pairKey });
    await b.wait('pair-device-joined');
    await b.wait('peers', (m) => m.roomType === 'secret');
    return { pairKey, roomSecret };
  };

  it('DESIGN PROBLEM 1: strangers behind the same address never see each other', async () => {
    // All connections of this test come from one address, exactly like the campus firewall. They also claim the same address in every header PairDrop believes.
    const same = { 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '203.0.113.7' };
    w.config.live.ownDevices = true; // the harder case: PairDrop does put people into address rooms
    const people = await Promise.all(Array.from({ length: 6 }, (_, i) => w.person(`Stranger ${i}`)));
    const ds = await Promise.all(people.map((p) => join(p, same)));
    await sleep(400);
    for (const d of ds) expect(d.seen).toEqual([]);
    // even when a stranger knows the id of the other device, no message arrives
    ds[0]!.send({ type: 'signal', to: ds[1]!.id, roomType: 'ip', roomId: 'account', sdp: { type: 'offer', sdp: 'v=0' } });
    ds[0]!.send({ type: 'signal', to: ds[1]!.id, roomType: 'public-id', roomId: 'abcde', sdp: { type: 'offer', sdp: 'v=0' } });
    await sleep(300);
    expect(ds[1]!.got.filter((m) => m.type === 'signal')).toEqual([]);
    for (const d of ds) d.close();
    w.config.live.ownDevices = false;
  });

  it('needs a code for every pairing, also between devices of one person', async () => {
    const p = await w.person('Same Person');
    const a = await join(p), b = await join(p);
    await sleep(300);
    expect([a.seen, b.seen]).toEqual([[], []]);
    await pair(a, b);
    expect(b.seen).toEqual([a.id]);
    for (const d of [a, b]) d.close();
  });

  it('with LIVE_OWN_DEVICES: shows a person their own devices without pairing, and says goodbye when one leaves', async () => {
    w.config.live.ownDevices = true;
    const p = await w.person('Two Devices');
    const laptop = await join(p), phone = await join(p);
    const m = await laptop.wait('peer-joined');
    expect(m.peer).toMatchObject({ id: phone.id, name: { displayName: 'Two Devices' } });
    expect(m.roomId).toBe('account'); // the real key stays in the gate
    expect(JSON.stringify([...laptop.got, ...phone.got])).not.toContain('account:');
    phone.send({ type: 'disconnect' }); // what the page does when it is closed
    await laptop.wait('peer-left', (x) => x.peerId === phone.id, 1000);
    laptop.close();
    w.config.live.ownDevices = false;
  });

  it('pairs two people with a code; both see the real name of the account; connection details pass, file data does not', async () => {
    const a = await join(asha), b = await join(bilal);
    const { pairKey, roomSecret } = await pair(a, b);
    expect((await a.wait('peer-joined')).peer.name.displayName).toBe('Bilal');
    expect((await b.wait('peers', (m) => m.roomType === 'secret')).peers[0].name.displayName).toBe('Asha Verma');
    b.send({ type: 'signal', to: a.id, roomType: 'secret', roomId: roomSecret, sdp: { type: 'offer', sdp: 'v=0 hello' } });
    expect(await a.wait('signal')).toMatchObject({ sdp: { sdp: 'v=0 hello' }, sender: { id: b.id } });
    for (const type of ['ws-chunk', 'text', 'request', 'display-name-changed']) b.send({ type, to: a.id, roomType: 'secret', roomId: roomSecret, chunk: 'AAAA', text: 'x', displayName: 'Director' });
    await sleep(300);
    expect(a.got.filter((m) => ['ws-chunk', 'text', 'request', 'display-name-changed'].includes(m.type))).toEqual([]);
    // the code works once
    const c = await join(await w.person('Late'));
    c.send({ type: 'pair-device-join', pairKey });
    await c.wait('pair-device-join-key-invalid');
    expect(c.seen).toEqual([]);
    for (const d of [a, b, c]) d.close();
  });

  it('opens rooms only with a code that the server made', async () => {
    const a = await join(await w.person('R1')), b = await join(await w.person('R2'));
    a.send({ type: 'create-public-room' });
    const { roomId } = await a.wait('public-room-created');
    b.send({ type: 'join-public-room', publicRoomId: 'hello', createIfInvalid: true });
    await b.wait('public-room-id-invalid');
    b.send({ type: 'join-public-room', publicRoomId: roomId });
    expect((await b.wait('peers', (m) => m.roomType === 'public-id')).peers[0].name.displayName).toBe('R1');
    for (const d of [a, b]) d.close();
  });

  it('stops guessing of codes per person, not per connection', async () => {
    const p = await w.person('Guesser');
    const ds = [await join(p), await join(p)];
    for (let i = 0; i < 8; i++) ds[i % 2]!.send({ type: 'pair-device-join', pairKey: String(100000 + i) });
    await until('limit', () => ds.flatMap((d) => d.got).filter((m) => m.type === 'join-key-rate-limit').length === 3);
    expect(ds.flatMap((d) => d.got).filter((m) => m.type === 'pair-device-join-key-invalid')).toHaveLength(5);
    for (const d of ds) d.close();
  });

  it('lets a pair code expire', async () => {
    const a = await join(await w.person('Forgetful'));
    a.send({ type: 'pair-device-initiate' });
    await a.wait('pair-device-canceled', undefined, 3000); // 1.2 s in this test
    a.close();
  });

  it('tells the browser to use no foreign server, and short-lived relay passwords when there is a relay', async () => {
    const a = await join(asha);
    expect((await a.wait('ws-config')).wsConfig).toEqual({ rtcConfig: { sdpSemantics: 'unified-plan', iceServers: [] }, wsFallback: false, stored: false });
    a.close();
    Object.assign(w.config.live, { stunUrls: ['stun:drop.test:3478'], turnUrls: ['turn:drop.test:3478'], turnSecret: 'relay-secret' });
    const b = await join(asha);
    const [stun, turn] = (await b.wait('ws-config')).wsConfig.rtcConfig.iceServers;
    expect(stun).toEqual({ urls: ['stun:drop.test:3478'] });
    expect(Number(turn.username.split(':')[0]) - Date.now() / 1000).toBeGreaterThan(3500);
    expect(turn.username).not.toContain(asha.sub);
    Object.assign(w.config.live, { stunUrls: [], turnUrls: [], turnSecret: undefined });
    b.close();
  });

  it('needs a sign-in and our own page', async () => {
    const no = async (d: Device) => { await until('closed', () => d.closed); return d.closed; };
    expect(await no(Device.open(w, null))).toEqual({ code: 4001, why: 'sign in' });
    expect(await no(Device.open(w, asha, { origin: 'https://evil.example' }))).toEqual({ code: 4001, why: 'forbidden' });
    const page = await w.call(null, 'GET', '/live/?pair_key=123456');
    expect([page.status, page.headers.get('location')]).toEqual([302, '/login?next=%2Flive%2F%3Fpair_key%3D123456']);
    expect((await w.call(null, 'GET', '/live/scripts/main.js')).status).toBe(401);
    const mine = await w.call(asha, 'GET', '/live/');
    expect(mine.status).toBe(200);
    expect(mine.headers.get('content-security-policy')).toMatch(/script-src 'self' 'wasm-unsafe-eval';/);
    expect(await mine.text()).toContain('Campus Drop');
    expect((await w.call(asha, 'GET', '/live/no/such/file')).status).toBe(404);
    expect((await w.call(asha, 'GET', '/live/../server/index.js')).status).toBe(404);
  });

  it('ends connections after sign-out, a stop by a moderator and the off switch', async () => {
    const why = async (d: Device) => { await until('closed', () => d.closed); return d.closed!.why; };
    const p = await w.person('Leaves');
    const d1 = await join(p);
    await w.form(p, '/logout', {});
    expect(await why(d1)).toBe('sign in');

    const q = await w.person('Stopped');
    const d2 = await join(q), friend = await join(await w.person('Friend'));
    await pair(friend, d2);
    await w.form(mod, '/mod/stop', { who: q.sub, scope: 'live', days: '1', reason: 'x' });
    expect(await why(d2)).toBe('stopped by a moderator');
    await friend.wait('peer-left', (m) => m.peerId === d2.id && m.disconnect, 1000); // the friend's page closes the direct connection
    friend.close();
    const again = Device.open(w, q);
    expect(await why(again)).toBe('stopped by a moderator');

    const d3 = await join(asha);
    await w.form(mod, '/mod/switch', { name: 'live', enabled: 'false' });
    expect(await why(d3)).toBe('switched off');
    expect((await w.call(asha, 'GET', '/live/')).status).toBe(503);
    await w.form(mod, '/mod/switch', { name: 'live', enabled: 'true' });
  });

  it('asks for the rules before the first use, on the page and on the socket', async () => {
    const p = await w.person('New Here', { rules: false });
    const page = await w.call(p, 'GET', '/live/?pair_key=123456');
    expect([page.status, page.headers.get('location')]).toEqual([302, '/live-rules?next=%2Flive%2F%3Fpair_key%3D123456']);
    const d = Device.open(w, p);
    await until('closed', () => d.closed);
    expect(d.closed).toEqual({ code: 4001, why: 'rules' });
    expect(await (await w.call(p, 'GET', '/live-rules?next=/live/')).text()).toMatch(/No pornography[\s\S]*I follow these rules/);
    expect((await w.form(p, '/live-rules', { next: '/live/' })).headers.get('location')).toBe('/live-rules?next=%2Flive%2F'); // no tick
    expect((await w.form(p, '/live-rules', { next: 'https://evil.example/', agree: 'yes' })).headers.get('location')).toBe('/live/');
    expect((await w.call(p, 'GET', '/live/')).status).toBe(200);
  });

  /** what two browsers do after pairing; the answer is the moment they know each other */
  const connect = async (a: Device, b: Device, roomId: string) => {
    b.send({ type: 'signal', to: a.id, roomType: 'secret', roomId, sdp: { type: 'offer', sdp: 'v=0' } });
    await a.wait('signal');
    a.send({ type: 'signal', to: b.id, roomType: 'secret', roomId, sdp: { type: 'answer', sdp: 'v=0' } });
    await b.wait('signal');
  };
  const met = (sub: string) => w.built.people.history(sub);

  it('writes down who was connected with whom, for both, and nobody can invent a meeting', async () => {
    const p = await w.person('Meets One'), q = await w.person('Meets Two'), liar = await w.person('Liar');
    const a = await join(p), b = await join(q), c = await join(liar);
    const { roomSecret } = await pair(a, b);
    c.send({ type: 'signal', to: a.id, roomType: 'secret', roomId: 'x'.repeat(256), sdp: { type: 'answer', sdp: 'v=0' } });
    await sleep(300);
    expect([await met(p.sub), await met(liar.sub)]).toEqual([[], []]);
    await connect(a, b, roomSecret);
    const [one] = await until('meeting', async () => { const m = await met(p.sub); return m.length ? m : null; });
    expect(one).toMatchObject({ name: 'Meets Two', sub: q.sub, to: null });
    expect(await met(q.sub)).toMatchObject([{ name: 'Meets One' }]);
    for (const d of [a, b, c]) d.close();
    await until('end', async () => (await met(p.sub))[0]!.to);
    expect(Object.keys((await w.admin.query('SELECT * FROM drops.live_meetings LIMIT 1')).rows[0]).sort()).toEqual(['conn_a', 'conn_b', 'created_at', 'id']);
    // 30 days later it is gone
    await w.admin.query(`UPDATE drops.live_connections SET created_at = now() - interval '31 days' WHERE user_sub = $1`, [p.sub]);
    await w.built.people.forget(30);
    expect([await met(p.sub), await met(q.sub)]).toEqual([[], []]);
  });

  it('lets a person report somebody they met, and a moderator block that person', async () => {
    const victim = await w.person('Victim'), bad = await w.person('Bad Sender'), stranger = await w.person('Not There');
    const a = await join(victim), b = await join(bad);
    await connect(a, b, (await pair(a, b)).roomSecret);
    await until('meeting', async () => (await met(victim.sub)).length);
    const form = await (await w.call(victim, 'GET', `/report?peer=${b.id}`)).text();
    const meeting = /name="meeting" value="([0-9a-f-]{36})" checked> <span>Bad Sender/.exec(form)![1]!;
    expect(form).not.toContain(bad.sub);
    expect((await w.form(stranger, '/report', { meeting, reason: 'harassment' })).status).toBe(404); // was not part of it
    expect(await (await w.call(stranger, 'GET', `/report?peer=${b.id}`)).text()).not.toContain('Bad Sender');
    expect((await w.form(victim, '/report', { meeting, reason: 'harassment', details: '<b>rude</b>' })).status).toBe(200);
    expect((await w.form(victim, '/report', { meeting, reason: 'harassment' })).status).toBe(200); // twice: still one report
    const page = await (await w.call(mod, 'GET', '/mod')).text();
    expect(page.split('Bad Sender').length - 1).toBe(1);
    expect(page).toContain('&lt;b&gt;rude');
    expect(page).not.toMatch(/New uploads|Give more space|SHA-256/);
    await w.form(mod, '/mod/stop', { who: bad.sub, scope: 'live', days: '', reason: 'harassment' });
    await until('blocked', () => b.closed);
    expect(await (await w.call(mod, 'GET', `/mod?q=${bad.sub}`)).text()).toMatch(/connected with[\s\S]*Victim/);
    // a moderator never decides about a report against themselves
    const own = (await w.admin.query(`UPDATE drops.reports SET target_sub = $1 WHERE target_sub = $2 RETURNING id`, [mod.sub, bad.sub])).rows[0].id;
    expect((await w.form(mod, '/mod/report', { report: own, status: 'dismissed' })).status).toBe(403);
    const mine = await (await w.call(mod, 'GET', '/mod')).text();
    expect(mine).toContain('This report is about you');
    expect(mine).not.toMatch(/Victim|rude/); // and does not learn who reported them
    a.close();
  });

  it('works with two copies of the app in front of one PairDrop', async () => {
    const second = await w.copy();
    try {
      const p = await w.person('On Copy One'), q = await w.person('On Copy Two');
      const a = await join(p), b = await Device.join(second, q);
      const { roomSecret } = await pair(a, b);
      expect((await a.wait('peer-joined')).peer.name.displayName).toBe('On Copy Two');
      expect((await b.wait('peers', (m) => m.roomType === 'secret')).peers[0].name.displayName).toBe('On Copy One');
      await connect(a, b, roomSecret);
      await until('meeting', async () => (await met(p.sub)).length);
      // the limits count for the person, not per copy
      const g = await w.person('Two Copy Guesser'), ds = [await join(g), await Device.join(second, g)];
      for (let i = 0; i < 8; i++) ds[i % 2]!.send({ type: 'pair-device-join', pairKey: String(200000 + i) });
      await until('limit', () => ds.flatMap((d) => d.got).filter((m) => m.type === 'join-key-rate-limit').length === 3);
      // a block given on one copy ends the connection on the other
      await w.form(mod, '/mod/stop', { who: q.sub, scope: 'live', days: '1', reason: 'x' });
      await until('closed', () => b.closed);
      expect(b.closed!.why).toBe('stopped by a moderator');
      for (const d of [a, ...ds]) d.close();
    } finally { await second.stopCopy(); }
  });

  it('has no trace of stored drops while they are off', async () => {
    for (const path of ['/send', '/received', '/sent', '/d/00000000-0000-4000-8000-000000000001', '/v1/me', '/v1/drops']) expect((await w.call(asha, 'GET', path)).status, path).toBe(404);
    expect((await w.call(asha, 'POST', '/v1/drops', w.request([{ name: 'a', size: 1 }]))).status).toBe(404);
    for (const path of ['/', '/rules', '/report', '/live-rules']) expect(await (await w.call(asha, 'GET', path)).text(), path).not.toMatch(/Send files<|\/send|Received|virus check|Stored drops/i);
    const ready = await w.call(null, 'GET', '/readyz');
    expect([ready.status, (await ready.json()).checks]).toEqual([200, { database: 'ok', pairdrop: 'ok' }]);
    expect((await w.call(null, 'GET', '/metrics')).status).toBe(200);
    expect((await w.call(null, 'GET', '/metrics', undefined, { 'x-forwarded-for': '10.0.0.9' })).status).toBe(404);
  });

  it('logs who and when, and nothing else', async () => {
    const p = await w.person('Logged');
    const d = await join(p);
    d.close();
    const row = await until('log', async () => (await w.admin.query('SELECT * FROM drops.live_connections WHERE user_sub = $1 AND disconnected_at IS NOT NULL', [p.sub])).rows[0]);
    expect(Object.keys(row).sort()).toEqual(['created_at', 'disconnected_at', 'id', 'peer_id', 'seen_at', 'updated_at', 'user_name', 'user_sub']);
  });

  it('does not close a connection that arrives during the regular check', async () => {
    const first = await join(await w.person('Already Here')), q = w.pool.query.bind(w.pool);
    let late: Device | undefined;
    const p = await w.person('Just Arriving');
    // the check asks the database about the sessions; before it gets the answer, somebody connects
    w.pool.query = (async (...a: unknown[]) => { const r = await (q as (...x: unknown[]) => Promise<unknown>)(...a); if (!late && String(a[0]).includes('SELECT s.id_hash')) { late = Device.open(w, p); await late.wait('display-name'); } return r; }) as typeof w.pool.query;
    await until('checked', () => late?.got.length);
    w.pool.query = q as typeof w.pool.query;
    await sleep(300);
    expect([first.closed, late!.closed]).toEqual([null, null]);
    first.close(); late!.close();
  });

  it('survives nonsense and floods', async () => {
    const d = await join(await w.person('Noisy'));
    for (const raw of ['{', 'null', '{"type":"__proto__"}', '{"type":"signal","to":"__proto__"}', '{"type":"room-secrets-deleted"}', '{"type":"join-public-room","publicRoomId":"__proto__","createIfInvalid":true}']) d.ws.send(raw);
    d.send({ type: 'create-public-room' });
    await d.wait('public-room-created'); // still works
    for (let i = 0; i < 600; i++) if (d.ws.readyState === WebSocket.OPEN) d.send({ type: 'pong' });
    await until('closed', () => d.closed);
    expect(d.closed!.code).toBe(1008);
    expect(pd.proc.exitCode).toBeNull();
  });

  it('limits the devices of one person', async () => {
    const p = await w.person('Many');
    const ds = await Promise.all(Array.from({ length: 8 }, () => join(p)));
    const ninth = Device.open(w, p);
    await until('closed', () => ninth.closed);
    expect(ninth.closed!.why).toBe('too many devices');
    for (const d of ds) d.close();
  });
});
