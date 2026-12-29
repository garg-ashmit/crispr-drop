import { api, match, picker, send, showError } from './upload.js';

const $ = (id) => document.getElementById(id);
const { id, status } = $('drop').dataset;

if (status === 'scanning') {
  let wait = 1500;
  const look = async () => {
    try { if ((await api('GET', `/v1/drops/${id}`)).status !== 'scanning') { location.reload(); return; } } catch (e) { if (e.status === 404) { location.reload(); return; } }
    wait = Math.min(10000, wait * 1.3);
    setTimeout(look, wait);
  };
  setTimeout(look, wait);
}

$('copy')?.addEventListener('click', async (e) => {
  const input = $('link');
  input.select();
  try { await navigator.clipboard.writeText(input.value); } catch { document.execCommand('copy'); }
  e.target.textContent = 'Copied';
  setTimeout(() => { e.target.textContent = 'Copy'; }, 2000);
});

$('delete')?.addEventListener('click', async (e) => {
  if (!confirm(status === 'uploading' ? 'Cancel this upload? What has arrived is removed.' : 'Delete this drop now? Nobody can download the files any more.')) return;
  e.target.disabled = true;
  try { await api('DELETE', `/v1/drops/${id}`); location.href = '/sent'; } catch (err) { e.target.disabled = false; showError(err); }
});

if ($('picker')) {
  picker($('picker'), async (files) => {
    $('error').hidden = true;
    try {
      const state = await api('GET', `/v1/drops/${id}/upload`);
      const { found, missing } = match(state, files);
      if (missing.length) throw new Error(`Please choose the same, unchanged files again. Missing: ${missing.join(', ')}`);
      $('picker').hidden = true;
      await send(state, found, $('progress'));
      location.reload();
    } catch (err) { $('picker').hidden = false; showError(err); }
  });
}
