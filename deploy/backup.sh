#!/usr/bin/env bash
# Dump of the database "campus_drop" into BACKUP_DIR (default ../backups), mode 600, read back before it counts. Keeps KEEP_DAYS (7).
# The database is everything this app keeps. Sign-in sessions and the short lists of rooms and guesses are left out. The dump holds names and user ids:
# the log of who was connected with whom lives 30 days, so copies of it must not live longer than KEEP_DAYS after that.
#   every night: systemd/campus-drop-backup.timer (02:30)
set -euo pipefail
cd "$(dirname "$0")"; . ./lib.sh
DIR="${BACKUP_DIR:-../backups}"; umask 077; mkdir -p "$DIR"
f="$DIR/campus_drop-$(date +%Y%m%d-%H%M%S).pgdump"
trap 'rm -f "$f.part"' EXIT
dc exec -T db pg_dump -U postgres -Fc --exclude-table-data=drops.sessions --exclude-table-data=drops.live_rooms --exclude-table-data=drops.live_guesses campus_drop </dev/null > "$f.part"
have=$(dc exec -T db pg_restore -l < "$f.part" | grep -c ' TABLE DATA ' || true)
want=$(psql_ -d campus_drop -Atc "SELECT count(*) - 3 FROM pg_tables WHERE schemaname IN ('drops', 'ops', 'public')" </dev/null)
[ "$have" -ge 10 ] && [ "$have" = "$want" ] || { echo "backup: $have of $want tables in the dump, not kept" >&2; exit 1; }
mv "$f.part" "$f"
find "$DIR" -maxdepth 1 -type f -name 'campus_drop-*.pgdump' -mtime +"${KEEP_DAYS:-7}" -delete
echo "backup ok: $f ($(du -h "$f" | cut -f1), $have tables)"
