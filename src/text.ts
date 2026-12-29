/** Characters that can hide or reorder text (control, zero-width, bidi). They make "invoice\u202Efdp.exe" look like a PDF. */
const HIDDEN = /[\p{Cc}\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu;

export const clean = (v: string) => v.normalize('NFC').replace(HIDDEN, '');

/** Cuts without splitting an emoji in half. */
export const cut = (v: string, max: number) => { let out = ''; for (const c of v) { if (out.length + c.length > max) break; out += c; } return out; };

/** A safe file name for display and for Content-Disposition: no path, no hidden characters, at most 200 characters, extension kept. */
export function fileName(raw: string): string {
  const n = clean(raw).replace(/[/\\:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '_').replace(/[. ]+$/, '');
  if (!n) return 'file';
  if (n.length <= 200) return n;
  const dot = n.lastIndexOf('.');
  const ext = dot > 0 && n.length - dot <= 16 ? n.slice(dot) : '';
  return cut(n, 200 - ext.length) + ext;
}

/** RFC 6266: a plain fallback plus the real name in UTF-8. Always a download, never shown in the page. */
export function attachment(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%]/g, '_');
  const full = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${full}`;
}

export function email(raw: string): string | null {
  const e = raw.trim().toLowerCase();
  return e.length <= 200 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(e) ? e : null;
}

export function bytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n, i = -1;
  do { v /= 1000; i++; } while (v >= 999.95 && i < units.length - 1);
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

export const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
