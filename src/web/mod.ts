import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isModerator, loginRedirect, type Sessions, type User } from '../auth/session.js';
import type { Config } from '../config.js';
import { REASONS, type Moderation } from '../drops/moderation.js';
import type { DropStatus, Drops } from '../drops/service.js';
import { HttpProblem } from '../problem.js';
import { isSwitch, switchName, type Switches } from '../switches.js';
import { bytes } from '../text.js';
import { esc, when, type Layout } from '../ui/layout.js';
import { tag } from './pages.js';

const SCOPE: Record<string, string> = { stored: 'Sending files', live: 'Live Drop', all: 'Everything' };

/** Moderator pages. Role moderator or admin AND a second factor. There is no list of all drops: only reported ones and a search of the log. */
export function modRoutes(app: FastifyInstance, { config, drops, sessions, moderation: mod, switches, page }: { config: Config; drops: Drops; sessions: Sessions; moderation: Moderation; switches: Switches; page: Layout }): void {
  const check = (u: User): User => {
    if (!isModerator(u)) throw new HttpProblem(403, 'forbidden', 'Only for moderators');
    if (config.modRequireMfa && !u.mfa) throw new HttpProblem(403, 'mfa_required', 'Second factor needed', 'Sign out and sign in again with your authenticator app.');
    return u;
  };

  const scopes = Object.entries(SCOPE).filter(([k]) => config.stored || k === 'live');
  const field = (u: User) => `<input type="hidden" name="csrf" value="${sessions.csrfToken(u)}">`;
  const act = (u: User, action: string, label: string, cls = 'ghost', extra = '') => `<form method="post" action="/mod/${action}" class="inline">${field(u)}${extra}<button class="btn small ${cls}" type="submit">${label}</button></form>`;

  app.get<{ Querystring: { q?: string; done?: string } }>('/mod', async (req, reply) => {
    const found = await sessions.fromRequest(req);
    if (!found) return loginRedirect(reply, req.url);
    const u = check(found);
    const [reports, stopped, flags, total, search] = await Promise.all([mod.openReports().then((l) => l.filter((r) => config.stored || r.kind === 'live')), mod.stoppedPeople(), switches.all().then((l) => l.filter((f) => config.stored || f.name === 'live')), config.stored ? drops.totalStored() : 0, req.query.q ? mod.search(String(req.query.q), u) : null]);

    const reportCards = await Promise.all(reports.map(async (r) => {
      const files = r.drop_id ? await drops.files(r.drop_id) : [];
      const own = (r.sender_sub ?? r.target_sub) === u.sub;
      const active = ['uploading', 'scanning', 'ready'].includes(r.drop_status ?? '');
      return `<article class="card"><div class="between"><h3>${esc(REASONS[r.reason])}</h3>${r.drop_status ? tag(r.drop_status as DropStatus) : '<span class="tag live">Live Drop</span>'}</div>
        <p class="small muted">${own ? '' : `Reported by ${esc(r.reporter_name)} · `}${when(r.created_at)}</p>${r.details && !own ? `<blockquote>${esc(r.details)}</blockquote>` : ''}
        ${r.drop_id ? `<p>Sender: <strong>${esc(r.sender_name)}</strong> <a class="small" href="/mod?q=${encodeURIComponent(r.sender_sub!)}">log</a> · <a class="small" href="/mod?q=${r.drop_id}">log of this drop</a></p>
        <ul class="files">${files.map((f) => `<li><div class="grow"><strong>${esc(f.name)}</strong><br><span class="small muted">${bytes(f.size)}${f.sha256 ? ` · SHA-256 ${f.sha256.slice(0, 16)}…` : ''}</span></div>${f.status === 'clean' && !f.purged_at && !own && ['ready', 'blocked'].includes(r.drop_status!) ? `<a class="btn small ghost" href="/v1/drops/${r.drop_id}/files/${f.id}/content" download>Look at the file (logged)</a>` : ''}</li>`).join('')}</ul>` : ''}
        ${r.target_sub ? `<p>About: <strong>${esc(r.target_name)}</strong> <a class="small" href="/mod?q=${encodeURIComponent(r.target_sub)}">who was connected with whom</a></p>` : ''}
        ${own ? '<p class="warn-text">This report is about you. Another moderator must decide.</p>' : `<div class="row">
          ${active ? act(u, 'block', 'Block at once', 'danger', `<input type="hidden" name="drop" value="${r.drop_id}"><input name="reason" required maxlength="300" placeholder="Reason, shown to the sender" aria-label="Reason">`) : ''}
          ${r.drop_status === 'blocked' && files.some((f) => !f.purged_at) ? act(u, 'unblock', 'Unblock', 'ghost', `<input type="hidden" name="drop" value="${r.drop_id}">`) + act(u, 'remove', 'Remove the files now', 'danger', `<input type="hidden" name="drop" value="${r.drop_id}">`) : ''}
          ${r.target_sub ? act(u, 'stop', 'Block from Live Drop', 'danger', `<input type="hidden" name="who" value="${esc(r.target_sub)}"><input type="hidden" name="scope" value="live"><input name="days" type="number" min="1" max="3650" placeholder="Days (empty: until lifted)" aria-label="Days"><input name="reason" required maxlength="300" placeholder="Reason, shown to the person" aria-label="Reason">`) : ''}
          ${act(u, 'report', 'Close: handled', '', `<input type="hidden" name="report" value="${r.id}"><input type="hidden" name="status" value="handled">`)}${act(u, 'report', 'Dismiss', 'ghost', `<input type="hidden" name="report" value="${r.id}"><input type="hidden" name="status" value="dismissed">`)}</div>`}</article>`;
    }));

    // A complaint that came by mail or phone: the moderator finds the drop in the log and can block it here, without a report.
    const one = req.query.q ? await mod.drop(String(req.query.q).trim()) : null;
    const hidden = one ? `<input type="hidden" name="drop" value="${one.id}">` : '';
    const decide = !one || one.sender_sub === u.sub ? '' : `<div class="card soft"><div class="between"><strong>Drop of ${esc(one.sender_name)}</strong>${tag(one.status)}</div><div class="row">
      ${['uploading', 'scanning', 'ready'].includes(one.status) ? act(u, 'block', 'Block at once', 'danger', `${hidden}<input name="reason" required maxlength="300" placeholder="Reason, shown to the sender" aria-label="Reason">`) : ''}
      ${one.status === 'blocked' ? act(u, 'unblock', 'Unblock', 'ghost', hidden) + act(u, 'remove', 'Remove the files now', 'danger', hidden) : ''}</div></div>`;

    const results = !req.query.q ? '' : !search ? '' : `${decide}<p>${search.person ? `Person: <strong>${esc(search.person.name)}</strong> <code>${esc(search.person.sub)}</code>` : ''}</p>
      ${search.entries.length ? `<div class="scroll"><table><thead><tr><th>Time</th><th>Who</th><th>What</th><th>File</th><th>Drop</th></tr></thead><tbody>${search.entries.map((e) => `<tr><td class="nowrap">${when(e.created_at)}</td><td>${esc(e.actor_name)}</td><td>${esc(e.action.replace(/_/g, ' '))}${typeof e.details.reason === 'string' ? `<br><span class="small muted">${esc(e.details.reason)}</span>` : ''}</td><td>${e.file_name ? `${esc(e.file_name)}<br><span class="small muted">${bytes(Number(e.file_size))}${e.sha256 ? ` · <a href="/mod?q=${e.sha256}">${e.sha256.slice(0, 12)}…</a>` : ''}</span>` : ''}</td><td>${e.drop_id ? `<a href="/mod?q=${e.drop_id}">${e.drop_id.slice(0, 8)}</a>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">Nothing in the log of the last 90 days.</p>'}
      ${search.met.length ? `<h3>Live Drop: connected with</h3><div class="scroll"><table><thead><tr><th>From</th><th>To</th><th>Person</th></tr></thead><tbody>${search.met.map((m) => `<tr><td class="nowrap">${when(m.from)}</td><td class="nowrap">${m.to ? when(m.to) : 'still connected or unknown'}</td><td><a href="/mod?q=${encodeURIComponent(m.sub)}">${esc(m.name)}</a></td></tr>`).join('')}</tbody></table></div>` : ''}
      ${search.live.length ? `<details><summary>Live Drop connections (${search.live.length})</summary><ul>${search.live.map((l) => `<li>${when(l.created_at)} to ${l.disconnected_at ? when(l.disconnected_at) : 'unknown or still connected'}</li>`).join('')}</ul></details>` : ''}`;

    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(page({
      title: 'Moderation', user: u, csrf: sessions.csrfToken(u), active: 'mod', unseen: config.stored ? await drops.unseen(u) : 0, notice: req.query.done ? 'Done. It is written in the log.' : undefined,
      body: `<h1>Moderation</h1>
        <section class="card"><h2>Switches</h2><ul class="plain">${flags.map((f) => `<li><div class="grow"><strong>${switchName(f.name)}</strong> ${f.enabled ? '<span class="tag ok">On</span>' : `<span class="tag warn">Off since</span> ${when(f.updated_at)}`}</div>${act(u, 'switch', f.enabled ? 'Switch off now' : 'Switch on', f.enabled ? 'danger' : '', `<input type="hidden" name="name" value="${f.name}"><input type="hidden" name="enabled" value="${!f.enabled}">`)}</li>`).join('')}</ul>
          ${config.stored ? `<p class="small muted">Space used: ${bytes(total)} of ${bytes(config.limits.totalBytes)}. New uploads stop at ${Math.round(config.limits.stopAt * 100)}%.</p>` : ''}</section>
        <section class="block"><h2>Open reports (${reports.length})</h2>${reportCards.join('') || '<p class="empty">No open reports.</p>'}</section>
        <section class="card"><h2>Search the log</h2><form method="get" action="/mod" class="row nowrap"><input name="q" value="${esc(req.query.q ?? '')}" placeholder="${config.stored ? 'E-mail, user id, drop id or SHA-256' : 'E-mail or user id'}" aria-label="Search" required><button class="btn" type="submit">Search</button></form><p class="small muted">Your search is written in the log too.</p>${results}</section>
        <div class="two"><form class="card" method="post" action="/mod/stop">${field(u)}<h2>Stop a person</h2><label for="who">E-mail or user id</label><input id="who" name="who" required><label for="scope">What</label><select id="scope" name="scope">${scopes.map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select><label for="d">Days (empty: until lifted)</label><input id="d" name="days" type="number" min="1" max="3650"><label for="why">Reason, shown to the person</label><input id="why" name="reason" required maxlength="300"><div class="row"><button class="btn danger" type="submit">Stop</button></div></form>
        ${config.stored ? `<form class="card" method="post" action="/mod/quota">${field(u)}<h2>Give more space</h2><label for="qw">E-mail or user id</label><input id="qw" name="who" required><label for="gb">GB at the same time (at most ${config.limits.userMaxBytes / 1e9})</label><input id="gb" name="gb" type="number" min="0.1" step="0.1" max="${config.limits.userMaxBytes / 1e9}" required><div class="row"><button class="btn" type="submit">Save</button></div></form>` : ''}</div>
        <section class="card"><h2>Stopped people</h2>${stopped.length ? `<ul class="plain">${stopped.map((s) => `<li><div class="grow"><strong>${esc(s.user_name)}</strong> · ${SCOPE[s.scope]} · ${s.until ? `until ${when(s.until)}` : 'until lifted'}<br><span class="small muted">${esc(s.reason)}</span></div>${act(u, 'allow', 'Allow again', 'ghost', `<input type="hidden" name="id" value="${s.id}">`)}</li>`).join('')}</ul>` : '<p class="muted">Nobody.</p>'}</section>`,
    }));
  });

  type Form = Record<string, string | undefined>;
  const action = (name: string, run: (b: Form, u: User) => Promise<unknown>) => app.post(`/mod/${name}`, async (req: FastifyRequest, reply) => {
    const found = await sessions.fromRequest(req);
    if (!found) throw new HttpProblem(401, 'unauthenticated', 'Sign in required');
    const b = (req.body ?? {}) as Form;
    const u = check(found);
    sessions.checkCsrf(u, b.csrf);
    await run(b, u);
    return reply.redirect('/mod?done=1', 303);
  });
  if (config.stored) action('block', (b, u) => mod.block(b.drop ?? '', u, b.reason));
  if (config.stored) action('unblock', (b, u) => mod.unblock(b.drop ?? '', u));
  if (config.stored) action('remove', (b, u) => mod.removeFiles(b.drop ?? '', u));
  action('report', (b, u) => mod.closeReport(b.report ?? '', u, b.status === 'handled' ? 'handled' : 'dismissed'));
  action('stop', (b, u) => mod.stop(b.who, u, { scope: b.scope, days: b.days, reason: b.reason }));
  action('allow', (b, u) => mod.allow(b.id ?? '', u));
  if (config.stored) action('quota', (b, u) => mod.quota(b.who, u, b.gb));
  action('switch', async (b, u) => {
    if (!isSwitch(b.name) || !['true', 'false'].includes(b.enabled ?? '')) throw new HttpProblem(400, 'invalid_request', 'Unknown switch');
    await mod.flip(b.name, b.enabled === 'true', u);
  });
}
