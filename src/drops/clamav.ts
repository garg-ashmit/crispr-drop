import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import type { Readable } from 'node:stream';

export interface Verdict { clean: boolean; signature?: string; sha256: string; bytes: number }

/**
 * Streams a file through clamd (INSTREAM) and computes its SHA-256 on the way.
 * Anything that is not a clear answer throws: the file then stays locked and is checked again later. There is no "scanner is down, let it pass".
 */
export async function scan(o: { host: string; port: number; timeoutMs: number }, body: Readable): Promise<Verdict> {
  const sock = connect({ host: o.host, port: o.port });
  const hash = createHash('sha256');
  let bytes = 0, answer = '';
  const answered = new Promise<string>((resolve, reject) => {
    sock.on('data', (d) => { answer += d.toString('utf8'); if (answer.includes('\0')) resolve(answer.split('\0')[0]!); });
    sock.on('error', reject);
    sock.on('close', () => reject(new Error('the scanner closed the connection')));
    sock.setTimeout(o.timeoutMs, () => sock.destroy(new Error('the scanner did not answer in time')));
  });
  answered.catch(() => undefined); // handled below, also when the body fails first
  try {
    await Promise.race([once(sock, 'connect'), answered]);
    sock.write('zINSTREAM\0');
    const send = async (b: Buffer) => { if (!sock.write(b)) await Promise.race([once(sock, 'drain'), answered]); };
    for await (const chunk of body as AsyncIterable<Buffer>) {
      hash.update(chunk);
      bytes += chunk.length;
      const head = Buffer.alloc(4);
      head.writeUInt32BE(chunk.length);
      sock.write(head);
      await send(chunk);
      if (answer) break; // clamd stops early when it refuses the stream
    }
    if (!answer) sock.write(Buffer.alloc(4));
    const text = (await answered).trim();
    const found = /^stream: (.+) FOUND$/.exec(text);
    if (found) return { clean: false, signature: found[1]!.slice(0, 200), sha256: hash.digest('hex'), bytes };
    if (text !== 'stream: OK') throw new Error(`unexpected scanner answer: ${text.slice(0, 200)}`);
    return { clean: true, sha256: hash.digest('hex'), bytes };
  } finally {
    body.destroy();
    sock.destroy();
  }
}

export async function ping(o: { host: string; port: number }): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: o.host, port: o.port });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(3000, () => done(false));
    sock.on('error', () => done(false));
    sock.on('connect', () => sock.write('zPING\0'));
    sock.on('data', (d) => done(d.toString().startsWith('PONG')));
  });
}
