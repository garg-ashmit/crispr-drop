// Shows times in the reader's own time zone.
const f = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
for (const t of document.querySelectorAll('time[datetime]')) t.textContent = f.format(new Date(t.dateTime));
