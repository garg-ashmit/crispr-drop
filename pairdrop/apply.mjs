// Makes the Campus Drop edition of PairDrop:   node pairdrop/apply.mjs <output folder>
// upstream/ is an unchanged copy of the release (see NOTICE.txt); every change we make is in this file and in overlay/.
// Each replacement must match exactly the expected number of times. After an update of upstream a changed line therefore stops the build
// instead of silently losing a protection.
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2];
if (!out) { console.error('usage: node apply.mjs <output folder>'); process.exit(2); }
if (existsSync(out)) rmSync(out, { recursive: true });
cpSync(join(here, 'upstream'), out, { recursive: true });
const pub = (p) => join(out, 'public', p);

function edit(path, changes) {
  let s = readFileSync(join(out, path), 'utf8');
  for (const [from, to, times = 1] of changes) {
    const n = from instanceof RegExp ? (s.match(new RegExp(from.source, `${from.flags.replace('g', '')}g`)) ?? []).length : s.split(from).length - 1;
    if (n !== times) throw new Error(`${path}: expected ${times} match(es), found ${n}, for: ${String(from).slice(0, 120)}`);
    s = from instanceof RegExp ? s.replace(new RegExp(from.source, `${from.flags.replace('g', '')}g`), to) : s.split(from).join(to);
  }
  writeFileSync(join(out, path), s);
}

const version = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8')).version;
const mark = `Changed by CRISPR (a student club), 2026-12: Campus Drop edition of PairDrop v${version}. GPL-3.0, see LICENSE. All changes: apply.mjs and overlay/ in source.tar.gz`;

// ---- page: name, colours, our bar, and an honest "about"
edit('public/index.html', [
  ['<!DOCTYPE html>', `<!DOCTYPE html>\n<!-- ${mark} -->`],
  [/<title>.*<\/title>/, '<title>Live Drop · Campus Drop</title>'],
  [/ {4}<!-- Descriptions -->[\s\S]*?(?= {4}<!-- Icons -->)/, '    <meta name="description" content="Send files straight from one device to another on campus.">\n'],
  [/ {4}<meta name="twitter:image".*\n {4}<meta property="og:image".*\n/, ''],
  ['<meta name="theme-color" content="#3367d6">', '<meta name="theme-color" content="#0D1B1D">'],
  ['content="PairDrop">', 'content="Campus Drop">', 2],
  ['<link rel="preload" href="fonts/OpenSans/static/OpenSans-Medium.ttf" as="font" type="font/ttf" crossorigin>', '<link rel="preload" href="crispr/montserrat.woff2" as="font" type="font/woff2" crossorigin>'],
  ['<link rel="stylesheet" type="text/css" href="styles/styles-main.css">', '<link rel="stylesheet" type="text/css" href="styles/styles-main.css">\n    <link rel="stylesheet" type="text/css" href="crispr/theme.css">'],
  ['<link rel="icon" sizes="96x96" href="images/favicon-96x96.png">', '<link rel="icon" href="/assets/logo-on-light.png">'],
  ['<link rel="shortcut icon" href="images/favicon-96x96.png">', '<link rel="shortcut icon" href="/assets/logo-on-light.png">'],
  ['<body translate="no">', `<body translate="no">
    <nav class="crispr-bar" aria-label="Main"><span class="crispr-in">
        <a class="crispr-mbtn" href="#crispr-menu" aria-label="Open the menu"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg></a>
        <a class="crispr-brand" href="/"><img src="/assets/logo-on-light.png" alt="" width="17" height="36"><span>Campus Drop</span></a>
        <span class="crispr-links"><a class="crispr-out" href="/go/one">Crispr One</a><a href="/docs">Docs</a><a href="/go/help">Help</a></span>
        <details id="crispr-me" hidden><summary aria-label="Account menu"></summary><div><p><b></b><br><span></span></p><a href="/go/account">Account</a><form method="post" action="/logout"><input type="hidden" name="csrf"><button type="submit">Sign out</button></form></div></details>
    </span></nav>
    <nav class="crispr-tabs" aria-label="Campus Drop"><span><a href="/">Overview</a><a class="on" href="/live/" aria-current="page">Live Drop</a><a class="crispr-stored" href="/send" hidden>Send files</a><a class="crispr-stored" href="/received" hidden>Received</a><a class="crispr-report" href="/report">Report</a></span></nav>
    <div class="crispr-drawer" id="crispr-menu" role="dialog" aria-label="Menu"><a class="crispr-ov" href="#" aria-label="Close the menu" tabindex="-1"></a><div class="crispr-sheet"><a class="crispr-close" href="#" aria-label="Close the menu"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg></a><h3>Campus Drop</h3><a href="/rules">Rules and privacy</a><a href="/docs">Documentation</a><h3>More</h3><a class="crispr-out" href="/go/one">Crispr One</a><a href="/go/help">Help</a><a href="https://github.com/garg-ashmit/crispr-drop" rel="noopener">★ Star the repository</a></div></div>
    <div id="crispr-stop" role="alert" hidden></div>
    <div id="crispr-net" role="status" hidden></div>
    <aside id="crispr-speed" aria-live="polite" hidden><small>Expected speed</small><b></b><span></span></aside>`],
  // every transfer is accepted by hand: no automatic accepting, not even for paired devices
  [/ {20}<div class="row center p-2">\n {24}<div class="font-subheading">\n {28}<span data-i18n-key="dialogs\.auto-accept-instructions-1"[\s\S]*?<\/div>\n {20}<\/div>\n/, ''],
  // names come from the account and cannot be edited
  [' spellcheck="false" contenteditable></div>\n                <svg class="icon edit-pen">\n                    <use xlink:href="#edit-pen-icon"></use>\n                </svg>', ' spellcheck="false"></div>'],
  ['data-i18n-key="footer.display-name" data-i18n-attrs="data-placeholder title"', 'data-i18n-key="footer.display-name" data-i18n-attrs="data-placeholder"'],
  ['<h1>PairDrop</h1>', '<h1>Live Drop</h1>'],
  [`<div class="font-subheading">v${version}</div>`, `<div class="font-subheading">PairDrop v${version}, CRISPR edition</div>`],
  ['<div class="font-subheading" data-i18n-key="about.claim" data-i18n-attrs="text"></div>', `<div class="font-subheading" data-i18n-key="about.claim" data-i18n-attrs="text"></div>
            <p class="crispr-about">Live Drop is <a href="https://github.com/schlagmichdoch/PairDrop" target="_blank" rel="noreferrer">PairDrop</a> by schlagmichdoch and contributors, changed by CRISPR in December 2026. It is free software under the <a href="LICENSE.txt" target="_blank">GNU GPL 3.0</a>, without any warranty. <a href="source.tar.gz">Source code of this version</a>.</p>`],
  [/ {16}<a class="icon-button" id="donation-btn"[\s\S]*?<\/a>\n/, ''],
  [/ {16}<a class="icon-button" id="x-twitter-btn"[\s\S]*?<\/a>\n/, ''],
  ['<h3>PairDrop works only with JavaScript</h3>', '<h3>Live Drop works only with JavaScript</h3>'],
  ['</body>', `<nav class="crispr-low" aria-label="Places"><a href="/"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11l8-7 8 7v9H4zM10 20v-6h4v6"/></svg>Overview</a><a class="on" href="/live/" aria-current="page"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h13M12 6l6 6-6 6M4 5v14"/></svg>Live Drop</a><a class="crispr-report" href="/report"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 21V4h11l-2 4 2 4H6"/></svg>Report</a><a href="/docs"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6"/></svg>Docs</a></nav>
<script src="crispr/live.js"></script>\n</body>`],
]);

// ---- security and names
edit('public/scripts/network.js', [
  ['class ServerConnection {', `// ${mark}\nclass ServerConnection {`],
  // The sender could call itself anything. The name of the account, set by our server, is the one that counts.
  ["                this._onDisplayNameChanged(messageJSON);\n", '                // ignored: names come from the account (Campus Drop)\n'],
  // The receiver decides about every transfer, whatever an older version saved in this browser.
  [/_setAutoAccept\(autoAccept\) \{[\s\S]*?\n {4}\}/, '_setAutoAccept(_) {\n        this._autoAccept = false; // Campus Drop\n    }'],
  // No picture before the receiver has accepted: neither made here nor shown there.
  ["        if (files[0].type.split('/')[0] === 'image') {\n            try {", '        if (false) { // Campus Drop: no preview picture\n            try {'],
  ['        ws.onclose = _ => this._onDisconnect();', "        ws.onclose = e => { Events.fire('crispr-closed', e.code === 4001 ? e.reason : ''); if (e.code !== 4001) this._onDisconnect(); };"],
]);
edit('public/scripts/ui-main.js', [
  ['        const displayNameSaved = await this._getSavedDisplayName()\n', '        const displayNameSaved = ""; // names come from the account (Campus Drop)\n'],
]);
// the icon and the title in the tab stay those of Campus Drop; PairDrop sets its own again after every window. A waiting file is still told by the title.
edit('public/scripts/util.js', [['function changeFavicon(src) {', `// ${mark}\nfunction changeFavicon(src) {\n    src = '/assets/logo-on-light.png';`]]);
edit('public/scripts/ui.js', [
  ["document.title = 'PairDrop | Transfer Files Cross-Platform. No Setup, No Signup.';", "document.title = 'Live Drop · Campus Drop';"],
  [' - PairDrop`', ' · Campus Drop`', 5],
  // Upstream puts these texts, which come from the OTHER device, into the page as HTML.
  ['${roomSecretsEntry.display_name}', '${Localization.escapeHTML(roomSecretsEntry.display_name ?? "")}'],
  ['${roomSecretsEntry.device_name}', '${Localization.escapeHTML(roomSecretsEntry.device_name ?? "")}'],
  [/ {24}<div class="center grow">\n {28}<span class="center wrap">\n {32}\$\{autoAcceptString\}[\s\S]*?<\/label>\n {24}<\/div>\n/, ''],
  [/ {16}\$pairedDevice\n {20}\.querySelector\('input\[type="checkbox"\]'\)[\s\S]*?\n {20}\}\);\n/, ''],
  // Before accepting: every file name with its size, and no picture sent by the other side.
  [/ {8}if \(request\.thumbnailDataUrl && [\s\S]*?\n {8}\}\n/, `        const names = document.createElement('ul'); // Campus Drop
        names.className = 'crispr-names';
        for (const f of request.header) {
            const li = document.createElement('li');
            li.textContent = String(f.name) + ' (' + this._formatFileSize(Number(f.size)) + ')';
            names.appendChild(li);
        }
        this.$previewBox.appendChild(names);
`],
]);
// heic2any needs eval(), which our Content-Security-Policy forbids. Upstream only loads it; the one call is commented out (util.js).
edit('public/scripts/main.js', [['            "scripts/libs/heic2any.min.js",\n', '']]);
rmSync(pub('scripts/libs/heic2any.min.js'), { force: true }); // not in upstream/ either (NOTICE.txt)
edit('public/scripts/persistent-storage.js', [['pairdrop_store', 'campus_drop_live', readFileSync(pub('scripts/persistent-storage.js'), 'utf8').split('pairdrop_store').length - 1]]);

// ---- PairDrop v1.11.5 does not start with the ua-parser-js 2.x in its lock file (that version has no default export). 2.x is also AGPL. The last 1.x is MIT and fits.
const UA = { version: '1.0.42', resolved: 'https://registry.npmjs.org/ua-parser-js/-/ua-parser-js-1.0.42.tgz', integrity: 'sha512-aJEnHmvqbgJ9BB5LNNApWxdALWqKVLqCJI5hYeDTO63gGhcHbS9dPcn77WoaFE6vkXTX/5P21yuM/G39p3r4Pg==', license: 'MIT', bin: { 'ua-parser-js': 'script/cli.js' }, engines: { node: '*' } };
edit('server/peer.js', [['import parser from "ua-parser-js";', 'import parser from "ua-parser-js"; // 1.x (Campus Drop)']]);
for (const f of ['package.json', 'package-lock.json']) {
  const j = JSON.parse(readFileSync(join(out, f), 'utf8'));
  const root = j.packages?.[''] ?? j;
  if (!root.dependencies['ua-parser-js'].startsWith('^2.')) throw new Error(`${f}: ua-parser-js changed upstream, look at this step again`);
  root.dependencies['ua-parser-js'] = UA.version;
  if (j.packages) {
    j.packages['node_modules/ua-parser-js'] = UA;
    for (const d of ['detect-europe-js', 'is-standalone-pwa', 'ua-is-frozen']) delete j.packages[`node_modules/${d}`];
  }
  writeFileSync(join(out, f), JSON.stringify(j, null, 2));
}

// ---- installed app: only "share to" stays in the service worker. The page itself is never cached: sign-in and the off switch must work.
cpSync(join(here, 'overlay/service-worker.js'), pub('service-worker.js'));
const manifest = JSON.parse(readFileSync(pub('manifest.json'), 'utf8'));
Object.assign(manifest, { name: 'Campus Drop: Live', short_name: 'Live Drop', background_color: '#F6F8F8', theme_color: '#0D1B1D', id: './' });
delete manifest.screenshots;
manifest.share_target.action = './';
writeFileSync(pub('manifest.json'), JSON.stringify(manifest, null, 2));

// ---- texts. A changed text is removed from the other languages: the page then shows the English one instead of a wrong translation.
const texts = {
  instructions: {
    'no-peers-title': 'Open Live Drop on the other device',
    'no-peers-subtitle': 'Select "Pair a device" on one device. Enter the 6-digit code or scan the QR code on the other one.',
    'webrtc-requirement': 'Live Drop needs WebRTC. Switch it on in this browser, or use another one.',
  },
  header: { 'join-public-room_title': 'Open or join a room with a code', 'pair-device_title': 'Pair with another device: 6-digit code or QR code' },
  footer: { 'on-this-network': 'only with a code', 'on-this-network_title': 'Nobody sees you before you pair with a code or QR code.', discovery: 'You can be seen:', 'known-as': 'Others see you as:' },
  about: { claim: 'Send files straight from one device to another' },
  dialogs: { 'temporary-public-room-title': 'Room with a code' },
  notifications: { 'ios-memory-limit': 'Sending files to iOS is only possible up to 200 MB at once.' },
};
for (const f of readdirSync(pub('lang'))) {
  const d = JSON.parse(readFileSync(pub(`lang/${f}`), 'utf8'));
  for (const [section, entries] of Object.entries(texts)) {
    for (const [key, text] of Object.entries(entries)) {
      if (f !== 'en.json') delete d[section]?.[key];
      else if (d[section]?.[key] === undefined) throw new Error(`lang/en.json: ${section}.${key} is gone`);
      else d[section][key] = text;
    }
  }
  for (const [section, entries] of Object.entries(d)) {
    for (const [key, text] of Object.entries(entries ?? {})) if (typeof text === 'string' && key !== 'github_title') d[section][key] = text.replaceAll('PairDrop', 'Live Drop');
  }
  writeFileSync(pub(`lang/${f}`), JSON.stringify(d, null, 4));
}

for (const f of ['theme.css', 'live.js', 'montserrat.woff2', 'montserrat-OFL.txt']) cpSync(join(here, 'overlay', f), pub(`crispr/${f}`));
cpSync(join(out, 'LICENSE'), pub('LICENSE.txt'));
console.log(`Campus Drop edition of PairDrop v${version} written to ${out}`);
