import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { displayName, safeNext } from '../src/auth/session.js';
import { Slots } from '../src/bucket.js';
import { loadConfig } from '../src/config.js';
import { fromBrowser } from '../src/live/filter.js';
import { attachment, bytes, email, fileName } from '../src/text.js';

const uuid = '00000000-0000-4000-8000-000000000001';
const secret = 'aB3/@-'.repeat(43).slice(0, 256);

describe('file names', () => {
  it('cannot leave a folder, hide characters or pretend another type', () => {
    expect(fileName('../../etc/passwd')).toBe('__.._etc_passwd');
    expect(fileName('invoice‮fdp.exe')).toBe('invoicefdp.exe');
    expect(fileName('a\u0000b\r\nc.txt')).toBe('abc.txt');
    expect(fileName('   ')).toBe('file');
    expect(fileName('.htaccess')).toBe('_htaccess');
    expect(fileName('नोट्स.pdf')).toBe('नोट्स.pdf'.normalize('NFC'));
  });
  it('are cut but keep their ending', () => {
    const n = fileName(`${'x'.repeat(500)}.tar`);
    expect(n).toHaveLength(200);
    expect(n.endsWith('.tar')).toBe(true);
    expect(fileName('😀'.repeat(300)).length).toBeLessThanOrEqual(200);
  });
  it('cannot break out of the header', () => {
    const h = attachment('a"; filename=evil.html; x="é%.txt');
    expect(h).toMatch(/^attachment; filename="[^"\\%]*"; filename\*=UTF-8''[A-Za-z0-9%._~!-]+$/);
  });
});

describe('small helpers', () => {
  it('formats sizes', () => { expect([0, 999, 1000, 1_500_000, 2e9, 999_999].map(bytes)).toEqual(['0 B', '999 B', '1 KB', '1.5 MB', '2 GB', '1 MB']); });
  it('accepts only real addresses', () => {
    expect(email(' Asha@EXAMPLE.org ')).toBe('asha@example.org');
    for (const bad of ['', 'x', 'a@b', 'a b@c.example', 'a@b..example', '<a@b.example>', 'a@b.example,c@d.example']) expect(email(bad)).toBeNull();
  });
  it('redirects only inside the site', () => {
    expect(safeNext('/live/?pair_key=123456')).toBe('/live/?pair_key=123456');
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', undefined, '/a b']) expect(safeNext(bad)).toBe('/');
  });
  it('cleans account names', () => { expect(displayName({ sub: uuid, name: '<b>A‮</b>' })).toBe('bA/b'); });
  it('counts slots', () => {
    const s = new Slots(1, 2);
    const a = s.take('a')!;
    expect(s.take('a')).toBeNull();
    expect(s.take('b')).not.toBeNull();
    expect(s.take('c')).toBeNull();
    a(); a();
    expect(s.total).toBe(1);
  });
});

describe('settings', () => {
  const env = { DATABASE_URL: 'x', SESSION_SECRET: 'x'.repeat(32), OIDC_ISSUER: 'http://i', S3_ENDPOINT: 'http://s', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b', CLAMAV_HOST: 'c', STORED_DROPS: 'true' };
  it('has careful limits, and no foreign or relay server by default', () => {
    const c = loadConfig(env);
    expect(c.limits).toMatchObject({ totalBytes: 5e9, userBytes: 5e9, userMaxBytes: 20e9, fileBytes: 2e9, dayBytes: 10e9, defaultDays: 7, maxDays: 30 });
    expect([c.live.stunUrls, c.live.turnUrls]).toEqual([[], []]);
  });
  it('refuses settings that would be unsafe', () => {
    expect(() => loadConfig({ ...env, LIMIT_FILE_GB: '3' })).toThrow(/scanner/);
    expect(() => loadConfig({ ...env, SESSION_SECRET: 'short' })).toThrow();
    expect(() => loadConfig({ ...env, TURN_URLS: 'turn:x' })).toThrow(/TURN_SECRET/);
    expect(() => loadConfig({ ...env, LIMIT_USER_GB: 'five' })).toThrow();
  });
  it('needs no storage and no scanner while stored drops are off, which is the default', () => {
    const c = loadConfig({ DATABASE_URL: 'x', SESSION_SECRET: 'x'.repeat(32), OIDC_ISSUER: 'http://i' });
    expect([c.stored, c.live.ownDevices]).toEqual([false, false]);
    expect(() => loadConfig({ DATABASE_URL: 'x', SESSION_SECRET: 'x'.repeat(32), OIDC_ISSUER: 'http://i', STORED_DROPS: 'true' })).toThrow('S3_ENDPOINT');
  });
  const real = {
    ENV_NAME: 'prod', DATABASE_URL: 'x', SESSION_SECRET: 'ab'.repeat(16), PUBLIC_URL: 'https://drop.example', OIDC_ISSUER: 'https://one.example', IDENTITY_URL: 'http://10.0.0.1:18080',
    AMQP_URL: 'amqp://campus-drop:pw@crisper-broker:5672/',
  };
  it('accepts a real server, with no link to a laptop', () => {
    const c = loadConfig(real);
    expect([c.production, c.oidcAudience, c.links.inbox, c.links.content]).toEqual([true, 'urn:crisper:api', 'https://one.example/inbox', undefined]);
    expect(JSON.stringify(c.links)).not.toContain('localhost');
  });
  it('refuses stand-ins and weak settings at a real address', () => {
    const bad: Record<string, string>[] = [
      { OIDC_ISSUER: 'http://oidc.localhost:8181/crisper' }, { OIDC_ISSUER: 'https://mock-oidc.example' }, { PUBLIC_URL: 'http://drop.example' }, { PUBLIC_URL: 'http://localhost:18600' }, { MOD_REQUIRE_MFA: 'false' },
      { AMQP_URL: '' }, { AMQP_URL: 'amqp://guest:guest@x' }, { IDENTITY_URL: '' }, { IDENTITY_URL: 'http://mock-oidc:8080' }, { OIDC_AUDIENCE: 'x' }, { DEV_LOGIN: '1' }, { SESSION_SECRET: 'laptop-only-not-a-secret-0123456789abcdef' },
    ];
    for (const b of bad) expect(() => loadConfig({ ...real, ...b }), JSON.stringify(b)).toThrow('refusing to start');
    expect(() => loadConfig({ ...real, ENV_NAME: '', OIDC_ISSUER: 'http://oidc.localhost:8181/crisper' })).toThrow('refusing to start'); // a real address is enough, whatever ENV_NAME says
  });
});

describe('messages from a browser to PairDrop', () => {
  const pass = (m: object) => fromBrowser(JSON.stringify(m)).ok;
  it('lets the normal ones through, rebuilt from known fields only', () => {
    expect(fromBrowser(JSON.stringify({ type: 'pair-device-join', pairKey: '012345', extra: 1 }))).toEqual({ ok: true, msg: { type: 'pair-device-join', pairKey: '012345' }, join: { kind: 'pair', id: '012345' } });
    for (const type of ['pong', 'disconnect', 'join-ip-room', 'pair-device-initiate', 'pair-device-cancel', 'create-public-room', 'leave-public-room']) expect(pass({ type })).toBe(true);
    expect(pass({ type: 'signal', to: uuid, roomType: 'secret', roomId: secret, sdp: { type: 'offer', sdp: 'v=0' } })).toBe(true);
    expect(pass({ type: 'signal', to: uuid, roomType: 'ip', roomId: 'account', ice: { candidate: 'candidate:1' } })).toBe(true);
  });
  it('never lets file data through the server', () => {
    for (const type of ['ws-chunk', 'request', 'header', 'partition', 'text', 'progress', 'files-transfer-response', 'display-name-changed']) expect(pass({ type, to: uuid, roomType: 'ip', chunk: 'AAAA' })).toBe(false);
    expect(pass({ type: 'signal', to: uuid, roomType: 'ip', connected: true })).toBe(false);
  });
  it('refuses ids that would reach other rooms or break PairDrop', () => {
    for (const id of ['127.0.0.1', '__proto__', 'constructor', `account:${'a'.repeat(64)}`, 'ABCDE', 'abcdef', 5, null, ['abcde']]) expect(pass({ type: 'join-public-room', publicRoomId: id })).toBe(false);
    for (const key of ['constructor', '12345', '1234567', 123456, '__proto__']) expect(pass({ type: 'pair-device-join', pairKey: key })).toBe(false);
    expect(fromBrowser(JSON.stringify({ type: 'room-secrets', roomSecrets: [secret, 'short', `account:${'a'.repeat(64)}`, 5, null] }))).toMatchObject({ msg: { roomSecrets: [secret] } });
    expect(fromBrowser(JSON.stringify({ type: 'room-secrets-deleted' }))).toMatchObject({ msg: { roomSecrets: [] } });
    for (const raw of ['', 'null', '[]', '5', '{"type":5}', '{']) expect(fromBrowser(raw).ok).toBe(false);
  });
});

describe('the PairDrop edition', () => {
  const file = (p: string) => readFileSync(new URL(`../pairdrop/build/public/${p}`, import.meta.url), 'utf8');
  it('keeps the notices and offers the source', () => {
    const html = file('index.html');
    for (const t of ['schlagmichdoch', 'GNU GPL 3.0', 'source.tar.gz', 'Changed by CRISPR']) expect(html).toContain(t);
  });
  it('contacts no foreign server and does not show names of others as HTML', () => {
    expect(file('index.html')).not.toMatch(/buymeacoffee|x\.com\/intent/);
    expect(file('scripts/ui.js')).not.toContain('${roomSecretsEntry.display_name}');
    expect(file('service-worker.js')).not.toContain('addAll');
  });
});
