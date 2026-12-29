#!/usr/bin/env bash
# REPLACES the database "campus_drop" with a dump of backup.sh, migrates it to this version and starts the app.   ./restore.sh <dump> --yes      Works on an empty machine after up.sh.
# The dump goes into a new database first; only when all of it is in does it take the place of the old one, which stays as "campus_drop_before_restore" until the next restore.
set -euo pipefail
cd "$(dirname "$0")"; . ./lib.sh
dump="${1:?usage: restore.sh <dump> --yes}"
[ -s "$dump" ] || { echo "restore: no such dump" >&2; exit 2; }
[ "${2:-}" = --yes ] || { echo "restore: this replaces all data of campus-drop. Repeat with --yes" >&2; exit 2; }
sql() { psql_ -qAtc "$1" </dev/null; }
sql 'DROP DATABASE IF EXISTS campus_drop_new WITH (FORCE)'
dc exec -T db sh /docker-entrypoint-initdb.d/10-init.sh database campus_drop_new </dev/null >/dev/null
dc exec -T db pg_restore -U postgres --exit-on-error --single-transaction --no-owner --role=campus_drop_migrate -d campus_drop_new < "$dump" \
  || { sql 'DROP DATABASE IF EXISTS campus_drop_new WITH (FORCE)'; echo "restore: this dump cannot be read to its end. Nothing was changed" >&2; exit 1; }
dc stop app
if [ "$(sql "SELECT 1 FROM pg_database WHERE datname = 'campus_drop'")" = 1 ]; then
  sql 'DROP DATABASE IF EXISTS campus_drop_before_restore WITH (FORCE)'
  sql "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'campus_drop'" >/dev/null
  sql 'ALTER DATABASE campus_drop RENAME TO campus_drop_before_restore'
fi
sql 'ALTER DATABASE campus_drop_new RENAME TO campus_drop'
dc --profile job run --rm -T migrate </dev/null | tail -1
dc up -d --no-build app
wait_ready && { echo "restored and ready"; exit 0; }
echo "restore: the data is back, but the app is not ready: docker compose -p $P logs app" >&2; exit 1
