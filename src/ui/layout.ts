import type { User } from '../auth/session.js';
import type { Config } from '../config.js';

export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** The script time.js turns this into the reader's own time zone; without it the page shows the time zone TIME_ZONE. */
const clock = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: process.env.TIME_ZONE || 'UTC' });
export function when(d: Date): string {
  return `<time datetime="${d.toISOString()}">${clock.format(d)}</time>`;
}

/** JSON inside a <script type="application/json"> block. */
export const jsonBlock = (id: string, data: unknown) => `<script id="${id}" type="application/json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]!.toUpperCase()).join('') || '?';

export const REPO = 'https://github.com/garg-ashmit/crispr-drop';

export type Section = 'home' | 'send' | 'received' | 'sent' | 'live' | 'report' | 'docs' | 'mod';
export interface PageOptions { title: string; user: User | null; csrf?: string; active?: Section; unseen?: number; body: string; scripts?: string[]; notice?: string }

const icon = (d: string) => `<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;

/** The frame of Crispr One: the same bar, the same menu on a phone. Moderation pages carry the name of the moderator portal and none of these menus. */
export function createLayout(cfg: Pick<Config, 'links' | 'stored' | 'notice'>) {
  const one = (path: string) => new URL(path, cfg.links.one).toString();
  return function page(o: PageOptions): string {
    const { user } = o;
    const staff = o.active === 'mod';
    const name = staff ? 'Moderator portal' : 'Campus Drop';
    const role = user ? (['admin', 'moderator', 'teacher', 'club', 'student'].find((r) => user.roles.includes(r)) ?? 'member') : '';
    const out = user ? `<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(o.csrf ?? '')}"><button type="submit">Sign out</button></form>` : '';
    const at = (id: Section) => (o.active === id ? ' class="on" aria-current="page"' : '');
    const places: [Section, string, string, string][] = [['home', '/', 'Overview', '<path d="M4 11l8-7 8 7v9H4zM10 20v-6h4v6"/>'], ['live', '/live/', 'Live Drop', '<path d="M4 12h13M12 6l6 6-6 6M4 5v14"/>'],
      ...(cfg.stored ? [['send', '/send', 'Send files', '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>'], ['received', '/received', 'Received', '<path d="M12 4v12M7 11l5 5 5-5M4 20h16"/>'], ['sent', '/sent', 'Sent', '<path d="M5 6h14M5 12h14M5 18h9"/>']] as [Section, string, string, string][] : []),
      ['report', '/report', 'Report', '<path d="M6 21V4h11l-2 4 2 4H6"/>'], ['docs', '/docs', 'Docs', '<path d="M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6"/>']];
    const count = (id: Section) => (id === 'received' && o.unseen ? ` <span class="count">${o.unseen}</span>` : '');
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(o.title)} · ${name}</title><link rel="icon" href="/assets/logo-on-light.png"><link rel="stylesheet" href="/static/app.css">${o.csrf ? `<meta name="csrf" content="${esc(o.csrf)}">` : ''}</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top"><div>
  ${staff ? '' : `<a class="mbtn" href="#menu" aria-label="Open the menu">${icon('<path d="M4 7h16M4 12h16M4 17h16"/>')}</a>`}
  <a class="brand" href="${staff ? esc(cfg.links.staff ?? '/mod') : '/'}"><img src="/assets/logo-on-light.png" alt="" width="17" height="36"><span>${name}</span></a>
  <nav class="nav" aria-label="Main">${staff ? '<a class="on" href="/mod" aria-current="page">Campus Drop</a><a class="out" href="/">Open Campus Drop</a>' : `<a class="out" href="${esc(cfg.links.one)}">Crispr One</a><a href="/docs"${at('docs')}>Docs</a><a href="${esc(one('/help'))}">Help</a>`}</nav>
  ${user ? `<details class="me"><summary aria-label="Account menu"><span class="avatar">${esc(initials(user.name))}</span></summary><div><p><strong>${esc(user.name)}</strong><br>${esc(role)}</p><a href="${esc(one('/account'))}">Account</a>${out}</div></details>` : '<a class="btn small" href="/login">Sign in</a>'}
</div></header>
${staff ? '' : `<nav class="tabs" aria-label="Campus Drop"><div>${places.filter(([id]) => id !== 'docs').map(([id, href, label]) => `<a href="${href}"${at(id)}>${label}${count(id)}</a>`).join('')}</div></nav>
<div class="drawer" id="menu" role="dialog" aria-label="Menu"><a class="ov" href="#" aria-label="Close the menu" tabindex="-1"></a><div class="sheet"><a class="close" href="#" aria-label="Close the menu">${icon('<path d="M6 6l12 12M18 6L6 18"/>')}</a><h3>Campus Drop</h3><a href="/rules">Rules and privacy</a><a href="/docs">Documentation</a><h3>More</h3><a class="out" href="${esc(cfg.links.one)}">Crispr One</a><a href="${esc(one('/help'))}">Help</a><a href="${REPO}" rel="noopener">★ Star the repository</a>${out}</div></div>
<nav class="bb" aria-label="Places">${places.filter(([id]) => id !== 'sent').map(([id, href, label, d]) => `<a href="${href}"${at(id)}>${icon(d)}${label}</a>`).join('')}</nav>`}
<main id="main">${cfg.notice ? `<div class="alert" role="note">${esc(cfg.notice)}</div>` : ''}${o.notice ? `<div class="alert" role="status">${esc(o.notice)}</div>` : ''}${o.body}</main>
<footer class="footer"><div class="in">
  <div class="col about"><div class="brand"><img src="/assets/logo-on-dark.png" alt="" width="17" height="36"><span>${name}</span></div><p>Transfer files directly between devices on campus. Nothing is stored on a server.</p><span>Created by Ashmit Garg</span></div>
  <div class="cols2"><div class="col"><h4>Campus Drop</h4><a href="/live/">Live Drop</a><a href="/rules">Rules and privacy</a><a href="/report">Report a person</a></div><div class="col"><h4>Support</h4><a href="/docs">Documentation</a><a href="${esc(one('/help'))}">Get help</a><a href="${esc(cfg.links.one)}">Crispr One</a><a href="${REPO}" rel="noopener">★ Star the repository</a></div></div>
</div><div class="base"><div><span>CRISPR · Central Research Initiative and Student Public Relations</span><span>Sign-in is checked on our servers, never in your browser.</span></div></div></footer>
<script type="module" src="/static/time.js"></script><script type="module" src="/static/menu.js"></script>${(o.scripts ?? []).map((s) => `<script type="module" src="/static/${s}"></script>`).join('')}
</body></html>`;
  };
}
export type Layout = ReturnType<typeof createLayout>;
