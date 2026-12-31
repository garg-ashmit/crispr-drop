import { docsPage } from './docs.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { loginRedirect, type Sessions, type User } from '../auth/session.js';
import type { Config } from '../config.js';
import { REASONS, type Moderation } from '../drops/moderation.js';
import type { AccessRow, DropRow, DropStatus, Drops, FileRow } from '../drops/service.js';
import type { LivePeople } from '../live/people.js';
import { safeNext } from '../auth/session.js';
import type { Switches } from '../switches.js';
import { bytes } from '../text.js';
import { esc, initials, jsonBlock, plural, when, type Layout, type PageOptions } from '../ui/layout.js';

export const STATUS: Record<DropStatus, [label: string, tone: string]> = {
  uploading: ['Upload not finished', 'warn'], scanning: ['Virus check', 'info'], ready: ['Ready', 'ok'], infected: ['Refused: virus found', 'warn'],
  blocked: ['Blocked by a moderator', 'warn'], deleted: ['Deleted', ''], expired: ['Expired', ''], cancelled: ['Cancelled', ''],
};
export const tag = (s: DropStatus) => `<span class="tag ${STATUS[s][1]}">${STATUS[s][0]}</span>`;

const meter = (used: number, limit: number, label: string) => {
  const pct = Math.min(100, Math.round((used / limit) * 100));
  return `<div class="meter"><div class="between"><span>${label}</span><span class="muted">${bytes(used)} of ${bytes(limit)}</span></div><progress max="100" value="${pct}" aria-label="${label}">${pct}%</progress></div>`;
};

export const reasonField = `<label for="reason">Reason</label><select id="reason" name="reason" required><option value="">Choose…</option>${Object.entries(REASONS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>`;

export interface PageDeps { config: Config; drops: Drops; people: LivePeople; sessions: Sessions; moderation: Moderation; switches: Switches; page: Layout }

export function pageRoutes(app: FastifyInstance, { config, drops, people, sessions, moderation, switches, page }: PageDeps): void {
  const L = config.limits;
  const show = async (reply: FastifyReply, u: User, o: Omit<PageOptions, 'user' | 'csrf' | 'unseen'>) =>
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(page({ ...o, user: u, csrf: sessions.csrfToken(u), unseen: config.stored ? await drops.unseen(u) : 0 }));
  const signedIn = async (req: FastifyRequest, reply: FastifyReply): Promise<User | null> => {
    const u = await sessions.fromRequest(req);
    if (!u) await loginRedirect(reply, req.url);
    return u;
  };

  const received = (rows: Awaited<ReturnType<Drops['received']>>) => rows.length
    ? `<ul class="list">${rows.map((d) => `<li><a class="grow" href="/d/${d.id}"><strong>${esc(d.first)}</strong>${d.files > 1 ? ` <span class="muted">and ${plural(d.files - 1, 'more file')}</span>` : ''}<br>
        <span class="small muted">from ${esc(d.sender_name)} · ${bytes(Number(d.size))} · until ${when(d.expires_at)}</span></a>${d.seen ? '' : '<span class="tag ok">New</span>'}</li>`).join('')}</ul>`
    : `<p class="empty">Nothing here. Files that other people send to you appear on this page.</p>`;

  const liveCard = `<a class="way" href="/live/"><span class="tag live">Both devices online</span><h2>Live Drop</h2><p>The file goes straight from device to device. Open this page on both, enter the 6-digit code and send. Nothing is stored on our server.</p><span class="btn">Open Live Drop</span></a>`;
  const content = config.links.content ? `<a href="${esc(config.links.content)}">Library</a>` : 'the Library';
  app.get('/', async (req, reply) => {
    const u = await sessions.fromRequest(req);
    const ways = config.stored ? `<div class="ways">${liveCard}
      <a class="way" href="/send"><span class="tag info">Any time</span><h2>Send files</h2><p>Upload now, the other person downloads later. For named people or with a link. Gone after ${L.defaultDays} days, or when you delete it.</p><span class="btn">Send files</span></a>
    </div>` : `<div class="ways">${liveCard}
      <section class="way"><h2>How it works</h2><ol><li>Open Live Drop on both devices and sign in.</li><li>One person shows the 6-digit code or the QR code, the other one enters or scans it.</li><li>Both see the other person's real name. Choose files.</li><li>The other person sees your name, the file names and the size, and accepts.</li></ol></section>
    </div>`;
    if (!u) {
      return reply.type('text/html; charset=utf-8').send(page({
        title: 'Send files on campus', user: null,
        body: `<section class="intro"><h1>Transfer files directly between devices</h1><p class="lead">From phone to laptop, or to a fellow student. No cable, no additional app and no foreign service. Sign in with your Crispr One account.</p></section>${ways}
          <p class="muted">Study material for everybody belongs in ${content}, where it is reviewed.</p>`,
      }));
    }
    if (!config.stored) return show(reply, u, { title: 'Overview', active: 'home', body: `<h1>Transfer a file</h1><p class="lead">Send files directly from this device to another one on campus.</p>${ways}<p class="muted">Files never reach our server. Transfers are encrypted and work best up to about 1 GB. <a href="/docs#why">Details</a></p><p class="muted">We record who was connected with whom and when, for ${config.live.logDays} days. Files and file names are never recorded. <a href="/rules">Rules and privacy</a></p>` });
    const [inbox, use] = await Promise.all([drops.received(u), drops.usage(u.sub)]);
    return show(reply, u, {
      title: 'Start', active: 'home',
      body: `<h1>Send a file</h1>${ways}<div class="cols"><section><h2>Sent to you</h2>${received(inbox.slice(0, 5))}${inbox.length > 5 ? `<p><a href="/received">All ${inbox.length}</a></p>` : ''}</section>
        <section class="card"><h2>Your space</h2>${meter(use.stored, use.limit, 'Stored now')}${meter(use.today, use.dayLimit, 'Uploaded in the last 24 hours')}<p class="small muted">Deleting a drop gives its space back at once.</p></section></div>`,
    });
  });

  // ---------------------------------------------------------------- report, rules

  app.get<{ Querystring: { drop?: string; peer?: string } }>('/report', async (req, reply) => {
    const u = await signedIn(req, reply);
    if (!u) return reply;
    const id = config.stored ? req.query.drop : undefined;
    const about = id ? (await drops.view(id, u)).drop : null;
    // From the button in Live Drop: the person of that device is already chosen, if this person really met them.
    const met = about ? [] : await people.metBy(u.sub);
    const peer = req.query.peer ? await people.byPeer(req.query.peer) : null;
    const chosen = peer && met.find((m) => m.sub === peer.sub)?.id;
    const who = met.length ? `<fieldset><legend>Who?</legend>${met.map((m) => `<label class="check"><input type="radio" name="meeting" value="${m.id}"${m.id === chosen ? ' checked' : ''}> <span>${esc(m.name)} <span class="small muted">${when(m.at)}</span></span></label>`).join('')}
        <label class="check"><input type="radio" name="meeting" value=""${chosen ? '' : ' checked'}> <span>Somebody else, or a problem with this page</span></label></fieldset>` : '';
    return show(reply, u, {
      title: 'Report', active: 'report', body: `<form class="card narrow" method="post" action="/report"><h1>Report ${about ? `the drop from ${esc(about.sender_name)}` : 'a person'}</h1>
        ${about ? '<p>A moderator can look at the files, block the drop and stop the sender. The sender is not told who reported it.</p>' : `<p>Files of a Live Drop never reach our server, so nobody can look at them there. Please write what happened. A moderator can block the person from Live Drop. The person is not told who reported it.</p>${config.stored ? '<p>To report a stored drop, open it and use its report button.</p>' : ''}`}
        <input type="hidden" name="csrf" value="${sessions.csrfToken(u)}">${about ? `<input type="hidden" name="drop" value="${about.id}">` : who}
        ${reasonField}<label for="details">What happened?${about ? ' (optional)' : ''}</label><textarea id="details" name="details" rows="4" maxlength="1000"></textarea>
        <div class="row"><button class="btn" type="submit">Send report</button><a class="btn ghost" href="${about ? `/d/${about.id}` : '/'}">Cancel</a></div></form>`,
    });
  });
  app.post<{ Body: { csrf?: string; drop?: string; meeting?: string; reason?: string; details?: string } }>('/report', async (req, reply) => {
    const u = await signedIn(req, reply);
    if (!u) return reply;
    const b = req.body ?? {};
    sessions.checkCsrf(u, b.csrf);
    await moderation.report(u, { dropId: (config.stored && b.drop) || undefined, meeting: b.meeting || undefined, reason: b.reason, details: b.details });
    return show(reply, u, { title: 'Report sent', active: 'report', body: '<div class="card narrow"><h1>Thank you</h1><p>A moderator will look at it.</p><a class="btn" href="/">Back to the start</a></div>' });
  });

  const rules = `<ul><li>Only files you may share. Films, books, paid software and other people's work are not allowed without permission.</li><li>No pornography, nothing illegal, no malware.</li><li>No harassment: nothing that threatens or humiliates a person, no private pictures of others without their consent.</li><li>Study material for everybody belongs in ${content}.</li></ul>`;

  // Before the first Live Drop, once per person and version of the rules. The gate checks it again for the socket.
  app.get<{ Querystring: { next?: string } }>('/live-rules', async (req, reply) => {
    const u = await signedIn(req, reply);
    if (!u) return reply;
    const next = safeNext(req.query.next);
    return show(reply, u, {
      title: 'Before you start', active: 'live',
      body: `<form class="card narrow" method="post" action="/live-rules"><h1>Before you start</h1>${rules}
        <p>The other person sees your name, <strong>${esc(u.name)}</strong>. We write down who was connected with whom and when, for ${config.live.logDays} days. We never see files or file names. Whoever breaks the rules can be reported and blocked. <a href="/rules" target="_blank">All rules and privacy</a></p>
        <input type="hidden" name="csrf" value="${sessions.csrfToken(u)}"><input type="hidden" name="next" value="${esc(next)}">
        <label class="check"><input type="checkbox" name="agree" value="yes" required> <span>I follow these rules.</span></label>
        <div class="row"><button class="btn big" type="submit">Continue</button></div></form>`,
    });
  });
  app.post<{ Body: { csrf?: string; next?: string; agree?: string } }>('/live-rules', async (req, reply) => {
    const u = await signedIn(req, reply);
    if (!u) return reply;
    const b = req.body ?? {};
    sessions.checkCsrf(u, b.csrf);
    const next = safeNext(b.next);
    if (b.agree !== 'yes') return reply.redirect(`/live-rules?next=${encodeURIComponent(next)}`, 303);
    await people.agree(u.sub);
    return reply.redirect(next.startsWith('/live/') ? next : '/live/', 303);
  });

  app.get('/docs', async (req, reply) => {
    const u = await sessions.fromRequest(req), body = docsPage({ logDays: config.live.logDays, helpUrl: new URL('/help', config.links.one).toString() });
    return u ? show(reply, u, { title: 'Documentation', active: 'docs', body }) : reply.type('text/html; charset=utf-8').send(page({ title: 'Documentation', user: null, active: 'docs', body }));
  });

  // For Live Drop: its page is made by PairDrop and does not know the addresses of Crispr One or the person.
  app.get<{ Params: { to: string } }>('/go/:to', async (req, reply) => {
    const { to } = req.params, target = { one: '/', help: '/help', account: '/account' }[to];
    if (target) return reply.redirect(new URL(target, config.links.one).toString(), 302);
    const user = to === 'me' ? await sessions.fromRequest(req) : null;
    return user ? reply.header('cache-control', 'no-store').send({ initials: initials(user.name), name: user.name, role: ['admin', 'moderator', 'teacher', 'club', 'student'].find((r) => user.roles.includes(r)) ?? 'member', csrf: sessions.csrfToken(user) }) : reply.code(404).send({});
  });
  app.get('/rules', async (req, reply) => {
    const u = await sessions.fromRequest(req);
    const body = `<article class="doc"><h1>Rules and privacy</h1>
      <h2>What you may send</h2>${rules}
      <h2>Live Drop</h2><ul><li>Files go straight from one device to the other, encrypted. They are not stored on our server, and we cannot see them, their names or their number. Nobody checks them for viruses: accept only what you expect.</li><li>You connect only by a code or QR code. Nobody can see who is nearby.</li><li>Both people see the name of the other's account. While you are connected, your two devices learn each other's network address.</li><li>Nothing arrives until you accept it. You see the sender's name, the file names and the size first.</li><li>We write down who was connected with whom and when, and keep that for ${config.live.logDays} days. Only moderators can read it, to follow up a report, and every search is logged.</li></ul>
      ${config.stored ? `<h2>Stored drops ("Send files")</h2><ul><li>The files are on the CRISPR server until they expire (at most ${L.maxDays} days) or until you delete them. Then they are really removed.</li><li>The people you choose see your name and e-mail address. You see who opened and downloaded your drop.</li><li>Every file is checked for viruses. The check cannot find everything.</li>
        <li>We keep a log for 90 days, also after a drop is gone: name, size and checksum of each file, who sent it, who downloaded it, reports and what moderators did. It is used only to answer complaints.</li><li>Moderators cannot browse drops. They may open the files of a drop only while a report about it is open, and that is logged.</li><li>The files are not encrypted for the recipient alone: the administrators of the server could technically read them. Do not send passwords or identity papers.</li></ul>` : ''}
      <h2>When something is wrong</h2><p>Use <a href="/report">Report a person</a>. A moderator can block a person${config.stored ? ' and a stored drop' : ''} at once. Reports and what moderators did about them are kept for 90 days. Questions: ${esc(config.contact)}.</p>
      <h2>When your account is closed</h2><p>Your name and address disappear here at once. The two logs above are kept until their time is over, because they answer complaints.</p>
      <h2>Open source</h2><p>Live Drop is <a href="https://github.com/schlagmichdoch/PairDrop" rel="noreferrer">PairDrop</a> by schlagmichdoch and contributors (GPL-3.0), changed by CRISPR. The <a href="/live/source.tar.gz">source code of our version</a> is available to everybody who uses it.</p></article>`;
    return u ? show(reply, u, { title: 'Rules and privacy', body }) : reply.type('text/html; charset=utf-8').send(page({ title: 'Rules and privacy', user: null, body }));
  });

  if (!config.stored) return;
  // ---------------------------------------------------------------- stored drops

  app.get('/received', async (req, reply) => {
    const u = await signedIn(req, reply);
    if (!u) return reply;
    return show(reply, u, {
      title: 'Received', active: 'received',
      body: `<h1>Sent to you</h1>${u.email ? `<p class="muted">People can send you files at ${esc(u.email)}.</p>` : '<div class="alert">Your account has no confirmed e-mail address, so people can only send you links.</div>'}${received(await drops.received(u))}`,
    });
  });

  app.get('/sent', async (req, reply) => {
    const u = await signedIn(req, reply);
    if (!u) return reply;
    const [rows, use] = await Promise.all([drops.sent(u), drops.usage(u.sub)]);
    return show(reply, u, {
      title: 'Sent', active: 'sent',
      body: `<div class="between"><h1>Your drops</h1><a class="btn" href="/send">Send files</a></div>${meter(use.stored, use.limit, 'Stored now')}
        ${rows.length ? `<ul class="list">${rows.map((d) => `<li><a class="grow" href="/d/${d.id}"><strong>${esc(d.first)}</strong>${d.files > 1 ? ` <span class="muted">and ${plural(d.files - 1, 'more file')}</span>` : ''}<br>
          <span class="small muted">${d.audience === 'link' ? 'Link' : `To ${esc((d.people ?? []).slice(0, 3).join(', '))}${(d.people?.length ?? 0) > 3 ? ` and ${d.people!.length - 3} more` : ''}`} · ${bytes(Number(d.size))} · ${d.status === 'ready' ? `until ${when(d.expires_at)}` : when(d.created_at)}${d.downloads ? ` · ${plural(d.downloads, 'download')}` : ''}</span></a>${tag(d.status)}</li>`).join('')}</ul>`
          : '<p class="empty">You have not sent anything yet.</p>'}`,
    });
  });

  app.get('/send', async (req, reply) => {
    const u = await signedIn(req, reply);
    if (!u) return reply;
    const [stop, on, use] = await Promise.all([drops.stopped(u.sub, 'stored'), switches.on('uploads'), drops.usage(u.sub)]);
    if (stop || !on) {
      return show(reply, u, {
        title: 'Send files', active: 'send',
        body: `<div class="card narrow"><h1>${stop ? 'You cannot send files' : 'Uploads are switched off'}</h1><p>${stop ? `A moderator stopped this${stop.until ? ` until ${when(stop.until)}` : ''}. Reason: ${esc(stop.reason)}` : 'The moderators switched uploads off for the moment. Drops that are already here can still be opened.'}</p><p class="muted">Questions? Contact ${esc(config.contact)}.</p></div>`,
      });
    }
    return show(reply, u, {
      title: 'Send files', active: 'send', scripts: ['send.js'],
      body: `<h1>Send files</h1>
        <form id="send" class="send" novalidate>
          <section class="card">
            <label class="picker" id="picker"><input type="file" id="files" multiple><span><strong>Choose files</strong> or drop them here</span><span class="small muted">Up to ${bytes(L.fileBytes)} per file, ${L.filesPerDrop} files, ${bytes(Math.max(0, Math.min(use.limit - use.stored, use.dayLimit - use.today)))} left for you today</span></label>
            <ul id="chosen" class="files"></ul>
          </section>
          <section class="card">
            <fieldset><legend>Who can open it?</legend>
              <label class="check"><input type="radio" name="audience" value="people" checked> Only these people</label>
              <label class="check"><input type="radio" name="audience" value="link"> Anybody with the link who signs in to Crispr One</label></fieldset>
            <div id="people"><label for="recipients">Their college e-mail addresses</label><textarea id="recipients" rows="2" placeholder="asha@example.org, bilal@example.org" autocomplete="off" spellcheck="false"></textarea><p class="small muted">Separate several with commas. They find the files under "Received" when they sign in. We do not send an e-mail, so tell them.</p></div>
            <label for="message">Message (optional)</label><textarea id="message" rows="2" maxlength="500"></textarea>
            <label for="days">Delete after</label><select id="days">${[1, 3, 7, 14, 30].filter((d) => d <= L.maxDays).map((d) => `<option value="${d}"${d === L.defaultDays ? ' selected' : ''}>${plural(d, 'day')}</option>`).join('')}</select>
          </section>
          <section class="card soft">
            <label class="check"><input type="checkbox" id="terms"> <span>I may share these files, and they follow the <a href="/rules" target="_blank">rules</a>.</span></label>
            <p class="small">The other person sees your name, <strong>${esc(u.name)}</strong>. Every file is checked for viruses. We keep a log for 90 days: file names, sizes, checksums, who sent and who downloaded.</p>
            <div id="error" class="alert err" role="alert" hidden></div>
            <button class="btn big" type="submit">Upload and send</button>
          </section>
        </form>
        <section id="progress" class="card" hidden></section>
        ${jsonBlock('limits', { file: L.fileBytes, files: L.filesPerDrop })}`,
    });
  });

  // ---------------------------------------------------------------- one drop

  const fileList = (d: DropRow, files: FileRow[]) => `<ul class="files">${files.map((f) => `<li><div class="grow"><strong>${esc(f.name)}</strong><br><span class="small muted">${bytes(f.size)}${f.status === 'infected' ? ` · virus found: ${esc(f.scan_note)}` : ''}</span>
      ${f.scan_note === 'locked' && f.status === 'clean' ? '<br><span class="small warn-text">This archive has a password, so the virus check could not look inside. Open it only if you trust the sender.</span>' : ''}
      ${f.sha256 && d.status === 'ready' ? `<details class="small"><summary>Checksum</summary><code class="sum">SHA-256 ${f.sha256}</code></details>` : ''}</div>
      ${d.status === 'ready' ? `<a class="btn small" href="/v1/drops/${d.id}/files/${f.id}/content" download>Download</a>` : ''}</li>`).join('')}</ul>`;

  const openedBy = (d: DropRow, access: AccessRow[]) => `<section class="card"><h2>${d.audience === 'link' ? 'People who opened the link' : 'People'}</h2>${access.length
    ? `<ul class="plain">${access.map((a) => `<li><div class="grow">${esc(a.user_name ?? a.email)}${a.user_name && a.email ? ` <span class="small muted">${esc(a.email)}</span>` : ''}</div><span class="small muted">${a.downloads ? plural(a.downloads, 'download') : a.first_opened_at ? 'opened' : 'not opened yet'}</span></li>`).join('')}</ul>`
    : '<p class="muted">Nobody yet.</p>'}</section>`;

  app.get<{ Params: { id: string }; Querystring: { k?: string } }>('/d/:id', async (req, reply) => {
    const u = await signedIn(req, reply);
    if (!u) return reply;
    if (typeof req.query.k === 'string') {
      await drops.openLink(req.params.id, req.query.k, u);
      return reply.redirect(`/d/${req.params.id}`); // the key does not stay in the address bar
    }
    const { drop: d, files, mine, access } = await drops.view(req.params.id, u);
    const link = d.audience === 'link' && ['uploading', 'scanning', 'ready'].includes(d.status) && mine ? `${config.publicUrl}/d/${d.id}?k=${d.link_key}` : null;
    const state: Partial<Record<DropStatus, string>> = {
      uploading: `<p>The upload stopped before everything arrived. Choose the same files again: it continues where it stopped.</p>
        <label class="picker" id="picker"><input type="file" id="files" multiple><span><strong>Choose the same files</strong> to continue</span></label><div id="error" class="alert err" role="alert" hidden></div>`,
      scanning: '<p role="status"><span class="spin" aria-hidden="true"></span> Every file is checked for viruses before it can be opened. This page continues by itself; you can also close it.</p>',
      infected: `<p>The virus check refused this drop${mine && d.status_reason ? `: ${esc(d.status_reason)}` : ''}. All its files were removed and nobody could download them.</p>${mine ? '<p>Check the device the file came from. If you think this is a mistake, contact the moderators.</p>' : ''}`,
      blocked: `<p>A moderator blocked this drop.${mine && d.status_reason ? ` Reason: ${esc(d.status_reason)}` : ''} Nobody can open its files.</p>`,
      deleted: '<p>The sender deleted this drop. The files were removed from our server.</p>', expired: '<p>The time of this drop is over. The files were removed from our server.</p>', cancelled: '<p>This upload was cancelled. What had arrived was removed.</p>',
    };
    const live = ['uploading', 'scanning', 'ready'].includes(d.status);
    return show(reply, u, {
      title: files[0]?.name ?? 'Drop', active: mine ? 'sent' : 'received', scripts: ['drop.js'],
      body: `<div class="drop" id="drop" data-id="${d.id}" data-status="${d.status}">
        <div class="between"><h1>${mine ? 'Your drop' : `From ${esc(d.sender_name)}`}</h1>${tag(d.status)}</div>
        <p class="muted">${mine ? `Sent ${when(d.created_at)}` : `${d.sender_email ? `${esc(d.sender_email)} · ` : ''}${when(d.created_at)}`}${live ? ` · deleted ${when(d.expires_at)}` : ''}</p>
        ${d.message && (mine || d.status === 'ready') ? `<blockquote>${esc(d.message)}</blockquote>` : ''}
        <section class="card">${state[d.status] ?? ''}${mine || d.status === 'ready' ? fileList(d, files) : ''}</section>
        <section id="progress" class="card" hidden></section>
        ${link ? `<section class="card"><h2>Link</h2><div class="row nowrap"><input id="link" readonly value="${esc(link)}" aria-label="Link to this drop"><button class="btn" type="button" id="copy">Copy</button></div><p class="small muted">It works only for people who sign in to Crispr One. Anybody who has it can pass it on.</p></section>` : ''}
        ${mine && live ? openedBy(d, access) : ''}
        <div class="row">${mine && live ? `<button class="btn ghost danger" type="button" id="delete">${d.status === 'uploading' ? 'Cancel upload' : 'Delete now'}</button>` : ''}
        ${!mine && (d.status === 'ready') ? `<a class="btn ghost" href="/report?drop=${d.id}">Report this drop</a>` : ''}</div></div>`,
    });
  });
}
