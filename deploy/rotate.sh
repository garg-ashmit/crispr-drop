#!/usr/bin/env bash
# New random passwords for the three database roles and a new session secret, in the database and in .env, then a restart. Prints none of them. Open forms must be loaded again.
# The broker password is changed at the broker, by whoever runs it; then ./set-env.sh --broker <file> and ./up.sh.
set -euo pipefail
cd "$(dirname "$0")"; . ./lib.sh
umask 077; tmp="$(mktemp ./.env.XXXXXX)"; trap 'rm -f "$tmp"' EXIT
cp .env "$tmp"; sql=""
put() { grep -v "^$1=" "$tmp" > "$tmp.2" || true; printf '%s=%s\n' "$1" "$2" >> "$tmp.2"; mv "$tmp.2" "$tmp"; }
while read -r role key; do
  pw=$(openssl rand -hex 32); sql+="ALTER ROLE $role PASSWORD '$pw';"; put "$key" "$pw"
done <<'L'
postgres POSTGRES_PASSWORD
campus_drop_migrate MIGRATE_PASSWORD
campus_drop_app APP_PASSWORD
L
put SESSION_SECRET "$(openssl rand -hex 32)"
printf 'BEGIN;%sCOMMIT;' "$sql" | psql_ -q          # through standard input: never on a command line
mv "$tmp" .env; trap - EXIT
dc up -d --no-build app
wait_ready && { echo "new secrets in use"; exit 0; }
echo "the app is not ready: docker compose -p $P logs app" >&2; exit 1
