import { isModerator, type User } from '../auth/session.js';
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

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]!.toUpperCase()).join('') || '?';

export type Section = 'home' | 'send' | 'received' | 'sent' | 'live' | 'mod';
export interface PageOptions { title: string; user: User | null; csrf?: string; active?: Section; unseen?: number; body: string; scripts?: string[]; notice?: string }

export function createLayout(cfg: Pick<Config, 'links' | 'stored' | 'notice'>) {
  const platform = ([['Crispr One', cfg.links.one], ['Content', cfg.links.content], ['Git', cfg.links.git], ['Rentals', cfg.links.rentals], ['Games', cfg.links.games], ['Drop', '/'], ['Inbox', cfg.links.inbox]] as [string, string | undefined][]).filter((l): l is [string, string] => !!l[1]);

  return function page(o: PageOptions): string {
    const { user } = o;
    const role = user ? (['admin', 'moderator', 'teacher', 'student'].find((r) => user.roles.includes(r)) ?? 'member') : '';
    const who = user
      ? `<div class="who"><span class="avatar" title="${esc(user.name)}">${esc(initials(user.name))}</span><span class="pill">${esc(role)}</span>
         <form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(o.csrf ?? '')}"><button class="linkbtn" type="submit">Sign out</button></form></div>`
      : `<a class="btn small" href="/login">Sign in</a>`;
    const tab = (id: Section, href: string, label: string) => `<a href="${href}"${o.active === id ? ' class="on" aria-current="page"' : ''}>${label}</a>`;
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title)} · Campus Drop</title><link rel="icon" href="/assets/logo-on-light.png"><link rel="stylesheet" href="/static/app.css">${o.csrf ? `<meta name="csrf" content="${esc(o.csrf)}">` : ''}</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <a class="brand" href="/"><img src="/assets/logo-on-light.png" alt="" width="17" height="36"><span>Campus Drop</span></a>
  <nav class="nav" aria-label="Crispr services">${platform.map(([n, h]) => `<a href="${esc(h)}"${n === 'Drop' ? ' class="on"' : ''}>${n}</a>`).join('')}</nav>
  ${who}
</header>
${user ? `<nav class="tabs" aria-label="Campus Drop"><div>
  ${tab('home', '/', 'Start')}${tab('live', '/live/', 'Live Drop')}${cfg.stored ? `${tab('send', '/send', 'Send files')}${tab('received', '/received', `Received${o.unseen ? ` <span class="count">${o.unseen}</span>` : ''}`)}${tab('sent', '/sent', 'Sent')}` : ''}${isModerator(user) ? tab('mod', '/mod', 'Moderation') : ''}
</div></nav>` : ''}
<main id="main">${cfg.notice ? `<div class="alert" role="note">${esc(cfg.notice)}</div>` : ''}${o.notice ? `<div class="alert" role="status">${esc(o.notice)}</div>` : ''}${o.body}</main>
<footer class="footer"><div class="in">
  <div class="brand"><img src="/assets/logo-on-dark.png" alt="" width="17" height="36"><span>Campus Drop</span></div>
  <span>CRISPR · Central Research Initiative and Student Public Relations</span>
  <span><a href="${esc(cfg.links.one)}">Crispr One</a> · <a href="/rules">Rules and privacy</a> · <a href="/report">Report a problem</a></span>
</div></footer>
<script type="module" src="/static/time.js"></script>${(o.scripts ?? []).map((s) => `<script type="module" src="/static/${s}"></script>`).join('')}
</body></html>`;
  };
}
export type Layout = ReturnType<typeof createLayout>;
