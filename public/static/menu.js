// The phone menu and the account menu. Without this script the address #menu opens the phone menu.
const root = document.documentElement;
const menu = (open) => { root.classList.toggle('menu-open', open); if (open) document.querySelector('.drawer .close')?.focus(); else if (location.hash === '#menu') history.replaceState(null, '', location.pathname + location.search); };
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href]'), href = a?.getAttribute('href');
  if (href === '#menu') { e.preventDefault(); menu(true); } else if (a?.closest('.drawer')) { if (href === '#') e.preventDefault(); menu(false); }
  const me = document.querySelector('.me[open]');
  if (me && !me.contains(e.target)) me.open = false;
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { menu(false); const me = document.querySelector('.me[open]'); if (me) me.open = false; } });
