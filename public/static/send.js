import { api, bytes, picker, send, showError } from './upload.js';

const $ = (id) => document.getElementById(id);
const limits = JSON.parse($('limits').textContent);
const form = $('send'), error = $('error');
let chosen = [];

function draw() {
  $('chosen').replaceChildren(...chosen.map((f, i) => {
    const li = document.createElement('li'), text = document.createElement('div'), name = document.createElement('strong'), size = document.createElement('span'), x = document.createElement('button');
    text.className = 'grow';
    name.textContent = f.name;
    size.className = 'small muted';
    size.textContent = ` ${bytes(f.size)}`;
    x.type = 'button';
    x.className = 'btn small ghost';
    x.textContent = 'Remove';
    x.setAttribute('aria-label', `Remove ${f.name}`);
    x.addEventListener('click', () => { chosen.splice(i, 1); draw(); });
    text.append(name, size);
    li.append(text, x);
    return li;
  }));
}

picker($('picker'), (files, folders) => {
  error.hidden = true;
  const problems = folders ? ['Folders cannot be sent. Make a ZIP file of the folder first.'] : [];
  for (const f of files) {
    if (chosen.some((c) => c.name === f.name && c.size === f.size && c.lastModified === f.lastModified)) continue;
    if (!f.size) problems.push(`"${f.name}" is empty.`);
    else if (f.size > limits.file) problems.push(`"${f.name}" has ${bytes(f.size)}. One file can have up to ${bytes(limits.file)}. Live Drop has no such limit.`);
    else if (chosen.length >= limits.files) { problems.push(`At most ${limits.files} files. Put more into a ZIP file.`); break; } else chosen.push(f);
  }
  draw();
  if (problems.length) showError(new Error(problems.join(' ')));
});

const audience = () => form.elements.audience.value;
const people = () => { $('people').hidden = audience() !== 'people'; };
form.addEventListener('change', people);
people();

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  error.hidden = true;
  const recipients = $('recipients').value.split(/[\s,;]+/).filter(Boolean);
  const wrong = !chosen.length ? 'Choose at least one file.' : audience() === 'people' && !recipients.length ? 'Add at least one e-mail address, or choose the link.' : !$('terms').checked ? 'Confirm that you may share these files.' : null;
  if (wrong) { showError(new Error(wrong)); return; }
  const button = form.querySelector('button[type=submit]');
  button.disabled = true;
  let state;
  try {
    const files = [...chosen];
    state = await api('POST', '/v1/drops', {
      audience: audience(), recipients: audience() === 'people' ? recipients : [], message: $('message').value, days: Number($('days').value), terms: true,
      files: files.map((f) => ({ name: f.name, size: f.size, modified_ms: f.lastModified })),
    });
    form.hidden = true;
    await send(state, new Map(state.files.map((f, i) => [f.id, files[i]])), $('progress'));
    location.href = `/d/${state.id}`;
  } catch (err) {
    button.disabled = false;
    if (!state) { showError(err); return; }
    // The drop exists: its own page explains the state and can continue the upload.
    const p = $('progress'), a = document.createElement('a'), box = document.createElement('div');
    box.className = 'alert err';
    box.textContent = err.message;
    a.className = 'btn';
    a.href = `/d/${state.id}`;
    a.textContent = 'Open this drop to continue or cancel';
    p.append(box, a);
    p.hidden = false;
  }
});
