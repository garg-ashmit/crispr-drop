export interface Limits {
  /** whole service: a hard limit; new uploads stop at stopAt of it */
  totalBytes: number;
  stopAt: number;
  userBytes: number;
  /** the most a moderator may grant one person */
  userMaxBytes: number;
  fileBytes: number;
  dayBytes: number;
  filesPerDrop: number;
  recipientsPerDrop: number;
  unfinishedPerUser: number;
  defaultDays: number;
  maxDays: number;
  /** an upload without any progress for this long is thrown away */
  staleUploadHours: number;
  /** files of a blocked drop are kept this long, so that a wrong block can be undone */
  blockedKeepHours: number;
}

export interface Config {
  service: string;
  /** a real address: stand-ins and weak settings are refused */
  production: boolean;
  port: number;
  logLevel: string;
  databaseUrl: string;
  /** Public base URL as the browser sees it (redirect URI, links, WebSocket origin check). */
  publicUrl: string;
  oidcIssuer: string;
  /** where this server reaches Crispr One; oidcIssuer is the address people's browsers use */
  identityUrl: string | undefined;
  oidcClientId: string;
  oidcAudience: string | undefined;
  sessionSecret: string;
  sessionHours: number;
  secureCookies: boolean;
  modRequireMfa: boolean;
  /** which proxies may set X-Forwarded-For */
  trustProxy: string | boolean;
  rateLimit: { perSession: number; perAddress: number; partsPerSession: number };
  /** Stored drops: upload now, download later. Off = no page, no API, no storage and no scanner needed. */
  stored: boolean;
  s3: { endpoint: string; region: string; accessKey: string; secretKey: string; bucket: string };
  partSize: number;
  clamav: { host: string; port: number; timeoutMs: number };
  scanConcurrency: number;
  /** interval of the background loops */
  pollMs: number;
  limits: Limits;
  /** only addresses of these domains can be named as recipients; empty = any */
  emailDomains: string[];
  live: {
    upstream: string;
    /** true = a person's own signed-in devices see each other without a code */
    ownDevices: boolean;
    /** WebRTC helpers. Empty = none: only direct connections. A foreign server here would see the network address of everybody who uses Live Drop. */
    stunUrls: string[];
    turnUrls: string[];
    turnSecret: string | undefined;
    turnTtlSeconds: number;
    connectionsPerUser: number;
    maxConnections: number;
    /** wrong or right codes a person may enter in ten minutes */
    joinsPer10Min: number;
    pairCodeMinutes: number;
    recheckMs: number;
    logDays: number;
  };
  amqp: { url: string | undefined };
  links: { one: string; inbox: string; staff?: string; content?: string; git?: string; rentals?: string; games?: string };
  contact: string;
  /** one sentence above every page, for example during a trial */
  notice: string | undefined;
}

const GB = 1e9;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

function num(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min) throw new Error(`${name} must be a number of at least ${min}`);
  return v;
}

const LOCAL = ['localhost', '127.0.0.1', 'drop.test'];

/** What must never be true outside a developer's machine. */
function productionProblems(c: Config, env: NodeJS.ProcessEnv): string[] {
  const bad: string[] = [];
  const need = (ok: unknown, text: string) => { if (!ok) bad.push(text); };
  const issuer = new URL(c.oidcIssuer);
  need(c.publicUrl.startsWith('https://') && !LOCAL.includes(new URL(c.publicUrl).hostname), 'PUBLIC_URL must be the real https address');
  need(issuer.protocol === 'https:' && !/(^|\.)localhost$|mock|\.test$/.test(issuer.hostname), 'OIDC_ISSUER must be the real https address of Crispr One, not a stand-in');
  need(c.identityUrl, 'IDENTITY_URL is required (where this server reaches Crispr One)');
  need(!c.identityUrl || !/localhost|mock/.test(new URL(c.identityUrl).hostname), 'IDENTITY_URL must not be a stand-in');
  need(c.oidcAudience === 'urn:crisper:api', 'OIDC_AUDIENCE must be urn:crisper:api');
  need(c.modRequireMfa, 'MOD_REQUIRE_MFA=false is only for a laptop');
  need(c.amqp.url, 'AMQP_URL is required (closed accounts are erased through it)');
  need(!/guest:guest@/.test(c.amqp.url ?? ''), 'AMQP_URL must not use the guest user');
  need(!/laptop|not-a-secret|^(.)\1+$/.test(c.sessionSecret), 'SESSION_SECRET is a development value');
  need(!env.DEV_LOGIN, 'DEV_LOGIN must not be set');
  return bad;
}

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = (env.PUBLIC_URL || 'http://localhost:18600').replace(/\/$/, '');
  const sessionSecret = required(env, 'SESSION_SECRET');
  if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  const production = (env.ENV_NAME || 'dev') !== 'dev' || !LOCAL.includes(new URL(publicUrl).hostname);
  const stored = env.STORED_DROPS === 'true';
  const storedOnly = (name: string) => (stored ? required(env, name) : env[name] || 'http://off.invalid');
  const oidcIssuer = required(env, 'OIDC_ISSUER').replace(/\/$/, '');
  const link = (name: string, port: number) => env[name] || (production ? undefined : `http://localhost:${port}/`);
  const turnUrls = list(env.TURN_URLS);
  if (turnUrls.length && !env.TURN_SECRET) throw new Error('TURN_URLS needs TURN_SECRET');
  const limits: Limits = {
    totalBytes: num(env, 'LIMIT_TOTAL_GB', 5, 0.001) * GB, // small on purpose: raise it only when the disk has the room
    stopAt: 0.9,
    userBytes: num(env, 'LIMIT_USER_GB', 5, 0.001) * GB,
    userMaxBytes: num(env, 'LIMIT_USER_MAX_GB', 20, 0.001) * GB,
    fileBytes: num(env, 'LIMIT_FILE_GB', 2, 0.001) * GB,
    dayBytes: num(env, 'LIMIT_DAY_GB', 10, 0.001) * GB,
    filesPerDrop: num(env, 'LIMIT_FILES_PER_DROP', 20, 1),
    recipientsPerDrop: num(env, 'LIMIT_RECIPIENTS', 20, 1),
    unfinishedPerUser: num(env, 'LIMIT_UNFINISHED', 5, 1),
    defaultDays: num(env, 'DEFAULT_DAYS', 7, 1),
    maxDays: num(env, 'MAX_DAYS', 30, 1),
    staleUploadHours: num(env, 'STALE_UPLOAD_HOURS', 24, 0),
    blockedKeepHours: num(env, 'BLOCKED_KEEP_HOURS', 72, 0),
  };
  // clamd cannot scan a file of 2 GiB or more (deploy/clamd.conf is set just below that): a larger file would never get a verdict.
  if (stored && limits.fileBytes > 2.14e9) throw new Error('LIMIT_FILE_GB above 2.14 is not possible: the virus scanner cannot check larger files');
  const config: Config = {
    service: env.SERVICE_NAME || 'campus-drop',
    production,
    port: num(env, 'PORT', 3000),
    logLevel: env.LOG_LEVEL || 'info',
    databaseUrl: required(env, 'DATABASE_URL'),
    publicUrl,
    oidcIssuer,
    identityUrl: env.IDENTITY_URL?.replace(/\/$/, '') || undefined,
    oidcClientId: env.OIDC_CLIENT_ID || 'campus-drop',
    oidcAudience: env.OIDC_AUDIENCE || (production ? 'urn:crisper:api' : undefined),
    sessionSecret,
    sessionHours: num(env, 'SESSION_HOURS', 12, 1),
    secureCookies: publicUrl.startsWith('https://'),
    modRequireMfa: env.MOD_REQUIRE_MFA !== 'false',
    trustProxy: env.TRUST_PROXY === 'false' ? false : (env.TRUST_PROXY || 'loopback,linklocal,uniquelocal'),
    rateLimit: { perSession: num(env, 'RATE_PER_SESSION', 240, 1), perAddress: num(env, 'RATE_PER_ADDRESS', 1200, 1), partsPerSession: num(env, 'RATE_PARTS_PER_SESSION', 3000, 1) },
    stored,
    s3: {
      endpoint: storedOnly('S3_ENDPOINT'), region: env.S3_REGION || 'garage', bucket: env.S3_BUCKET || 'drops',
      accessKey: storedOnly('S3_ACCESS_KEY'), secretKey: storedOnly('S3_SECRET_KEY'),
    },
    partSize: 8 * 1024 * 1024,
    clamav: { host: storedOnly('CLAMAV_HOST'), port: num(env, 'CLAMAV_PORT', 3310), timeoutMs: num(env, 'CLAMAV_TIMEOUT_MS', 20 * 60_000) },
    scanConcurrency: num(env, 'SCAN_CONCURRENCY', 2, 1),
    pollMs: num(env, 'POLL_MS', 2000, 10),
    limits,
    emailDomains: list(env.EMAIL_DOMAINS).map((d) => d.toLowerCase()),
    live: {
      upstream: (env.LIVE_UPSTREAM || 'http://pairdrop:3000').replace(/\/$/, ''), ownDevices: env.LIVE_OWN_DEVICES === 'true',
      stunUrls: list(env.STUN_URLS), turnUrls, turnSecret: env.TURN_SECRET || undefined, turnTtlSeconds: num(env, 'TURN_TTL_SECONDS', 3600, 60),
      connectionsPerUser: num(env, 'LIVE_CONNECTIONS_PER_USER', 8, 1), maxConnections: num(env, 'LIVE_MAX_CONNECTIONS', 1000, 1),
      joinsPer10Min: num(env, 'LIVE_JOINS_PER_10_MIN', 20, 1), pairCodeMinutes: num(env, 'LIVE_PAIR_CODE_MINUTES', 10, 0.001),
      recheckMs: num(env, 'LIVE_RECHECK_MS', 15_000, 10), logDays: num(env, 'LIVE_LOG_DAYS', 30, 1),
    },
    amqp: { url: env.AMQP_URL || undefined },
    links: {
      staff: env.LINK_STAFF || undefined,
      one: env.LINK_CRISPER_ONE || (production ? `${oidcIssuer}/` : 'http://localhost:18080/'), inbox: production ? `${oidcIssuer}/inbox` : 'http://localhost:18080/inbox',
      content: link('LINK_CONTENT', 18100), git: link('LINK_GIT', 18300), rentals: link('LINK_RENTALS', 18400), games: link('LINK_GAMES', 18500),
    },
    contact: env.CONTACT || 'the CRISPR moderators', notice: env.NOTICE || undefined,
  };
  const bad = production ? productionProblems(config, env) : [];
  if (bad.length) throw new Error(`refusing to start outside development:\n  - ${bad.join('\n  - ')}`);
  return config;
}
