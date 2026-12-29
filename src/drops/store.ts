import type { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand,
  HeadObjectCommand, ListMultipartUploadsCommand, ListPartsCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3';
import type { Config } from '../config.js';

export interface StoredPart { n: number; size: number; etag: string }

/** The few S3 operations this app needs, on its one private bucket. Browsers never talk to the storage: everything goes through the app. */
export class Store {
  private readonly client: S3Client;
  private readonly Bucket: string;

  constructor(s3: Config['s3']) {
    this.Bucket = s3.bucket;
    this.client = new S3Client({
      endpoint: s3.endpoint, region: s3.region, forcePathStyle: true,
      credentials: { accessKeyId: s3.accessKey, secretAccessKey: s3.secretKey },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      // The default of 50 sockets would let 50 slow downloads block everybody.
      requestHandler: { connectionTimeout: 5000, httpAgent: { keepAlive: true, maxSockets: 600 } },
    });
  }

  async ready(): Promise<boolean> {
    return this.client.send(new HeadBucketCommand({ Bucket: this.Bucket }), { abortSignal: AbortSignal.timeout(4000) }).then(() => true, () => false);
  }

  async begin(Key: string): Promise<string> {
    const r = await this.client.send(new CreateMultipartUploadCommand({ Bucket: this.Bucket, Key, ContentType: 'application/octet-stream' }));
    if (!r.UploadId) throw new Error('storage returned no upload id');
    return r.UploadId;
  }

  async putPart(Key: string, UploadId: string, PartNumber: number, Body: Readable, ContentLength: number, abortSignal: AbortSignal): Promise<void> {
    await this.client.send(new UploadPartCommand({ Bucket: this.Bucket, Key, UploadId, PartNumber, Body, ContentLength }), { abortSignal });
  }

  async parts(Key: string, UploadId: string): Promise<StoredPart[]> {
    const out: StoredPart[] = [];
    let marker: string | undefined;
    for (;;) {
      const r = await this.client.send(new ListPartsCommand({ Bucket: this.Bucket, Key, UploadId, PartNumberMarker: marker }));
      for (const p of r.Parts ?? []) out.push({ n: p.PartNumber!, size: Number(p.Size ?? 0), etag: p.ETag! });
      if (!r.IsTruncated || !r.NextPartNumberMarker) return out;
      marker = r.NextPartNumberMarker;
    }
  }

  async complete(Key: string, UploadId: string, parts: StoredPart[]): Promise<void> {
    await this.client.send(new CompleteMultipartUploadCommand({
      Bucket: this.Bucket, Key, UploadId, MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.n, ETag: p.etag })) },
    }));
  }

  async size(Key: string): Promise<number | null> {
    try {
      return Number((await this.client.send(new HeadObjectCommand({ Bucket: this.Bucket, Key }))).ContentLength ?? 0);
    } catch (err) {
      if (['NotFound', 'NoSuchKey'].includes((err as Error).name)) return null;
      throw err;
    }
  }

  async read(Key: string, range?: { start: number; end: number }, abortSignal?: AbortSignal): Promise<Readable> {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.Bucket, Key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }), { abortSignal });
    return r.Body as Readable;
  }

  /** Removes the object and every unfinished upload of this key, and returns only when the storage says that nothing is left. */
  async remove(Key: string): Promise<void> {
    const r = await this.client.send(new ListMultipartUploadsCommand({ Bucket: this.Bucket, Prefix: Key }));
    for (const u of r.Uploads ?? []) {
      if (u.Key !== Key) continue;
      await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.Bucket, Key, UploadId: u.UploadId })).catch((err: Error) => { if (err.name !== 'NoSuchUpload') throw err; });
    }
    await this.client.send(new DeleteObjectCommand({ Bucket: this.Bucket, Key }));
    if (await this.size(Key) !== null) throw new Error('the object is still in the storage');
  }

  close() { this.client.destroy(); }
}
