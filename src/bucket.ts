/** Token bucket: a burst, then a steady rate. In memory: it protects this process, account rules live in Postgres. */
export class Bucket {
  private tokens: number;
  private at = Date.now();
  constructor(private readonly burst: number, private readonly perSecond: number) { this.tokens = burst; }
  private fill() {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond);
    this.at = now;
  }
  take(): boolean {
    this.fill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
  get idle(): boolean { this.fill(); return this.tokens >= this.burst; }
}

export class Buckets {
  private readonly map = new Map<string, Bucket>();
  private readonly timer: NodeJS.Timeout;
  constructor(private readonly burst: number, private readonly perSecond: number) {
    this.timer = setInterval(() => { for (const [k, b] of this.map) if (b.idle) this.map.delete(k); }, 60_000);
    this.timer.unref();
  }
  take(key: string): boolean {
    let b = this.map.get(key);
    if (!b) this.map.set(key, b = new Bucket(this.burst, this.perSecond));
    return b.take();
  }
  stop() { clearInterval(this.timer); }
}

/** Counts things that are running at the same time per key (uploads and downloads of one person). */
export class Slots {
  private readonly map = new Map<string, number>();
  total = 0;
  constructor(private readonly perKey: number, private readonly max: number) {}
  /** a function that frees the slot, or null when there is none */
  take(key: string): (() => void) | null {
    const n = this.map.get(key) ?? 0;
    if (n >= this.perKey || this.total >= this.max) return null;
    this.map.set(key, n + 1);
    this.total++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.total--;
      const left = this.map.get(key)! - 1;
      if (left) this.map.set(key, left); else this.map.delete(key);
    };
  }
}
