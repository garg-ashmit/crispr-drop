#!/usr/bin/env bash
# Runs Campus Drop on a laptop with Docker or podman:   scripts/laptop.sh [stop | wipe]     -> http://localhost:18600
#   again = rebuild and update; stop = data is kept; wipe = data is deleted.
#   STORED=1 scripts/laptop.sh       with stored drops (storage and virus scanner). Default: Live Drop only, as on the server.
#   Stored drops need podman.
#   STORED=1 REAL_SCAN=1 ...         real virus signatures (needs about 2 GB of memory). Default: ONE signature, the EICAR test file, enough for testing only.
# Own containers cd-dev-*, own volumes, development passwords, everything on 127.0.0.1.
set -euo pipefail
cd "$(dirname "$0")/.."
if command -v podman >/dev/null; then FORMAT=(--format docker); else FORMAT=(); podman() { docker "$@"; }; fi
LOGIN_PORT="${LOGIN_PORT:-8181}"      # the stand-in login; it has the same address for the browser and for the app
ALL=(cd-dev-app cd-dev-login cd-dev-live cd-dev-clamav cd-dev-garage cd-dev-db)
podman rm -f -t 5 "${ALL[@]}" >/dev/null 2>&1 || true
case "${1:-}" in
  stop) echo "stopped, data kept"; exit 0;;
  wipe) podman volume rm -f cd-dev-db cd-dev-garage-meta cd-dev-garage-data cd-dev-clamav >/dev/null; podman network rm -f cd-dev >/dev/null 2>&1 || true; echo "stopped, data deleted"; exit 0;;
esac
podman build "${FORMAT[@]}" -q -t campus-drop:dev . >/dev/null
podman build "${FORMAT[@]}" -q -t campus-drop-live:dev pairdrop >/dev/null
podman network inspect cd-dev >/dev/null 2>&1 || podman network create --subnet 10.90.210.0/24 cd-dev >/dev/null
podman run -d --name cd-dev-login --network cd-dev --network-alias oidc.localhost --memory 384m -p "127.0.0.1:$LOGIN_PORT:$LOGIN_PORT" -e SERVER_PORT="$LOGIN_PORT" -e JSON_CONFIG='{"interactiveLogin":true}' \
  ghcr.io/navikt/mock-oauth2-server:2.1.10 >/dev/null
SAFE=(--cap-drop ALL --security-opt no-new-privileges)
podman run -d --name cd-dev-db --network cd-dev --memory 512m -v cd-dev-db:/var/lib/postgresql/data -e POSTGRES_PASSWORD=dev -e MIGRATE_PASSWORD=dev -e APP_PASSWORD=dev -e RO_PASSWORD=dev \
  -v ./deploy/db-init.sh:/docker-entrypoint-initdb.d/10-init.sh:ro,z docker.io/library/postgres:17.12-alpine >/dev/null
podman run -d --name cd-dev-live --network cd-dev --memory 192m "${SAFE[@]}" --read-only campus-drop-live:dev >/dev/null
wait_for() { local n=$1; shift; for _ in $(seq 1 60); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done; echo "$n did not start" >&2; podman logs --tail 30 "$n" >&2; exit 1; }
wait_for cd-dev-db podman exec cd-dev-db psql -h 127.0.0.1 -U postgres -d campus_drop -c 'SELECT 1'
EXTRA=()
if [ "${STORED:-}" = 1 ]; then
podman run -d --name cd-dev-garage --network cd-dev --memory 512m "${SAFE[@]}" -v cd-dev-garage-meta:/var/lib/garage/meta -v cd-dev-garage-data:/var/lib/garage/data -v ./deploy/garage.toml:/etc/garage.toml:ro,z \
  -e GARAGE_RPC_SECRET="$(printf 'd%.0s' $(seq 64))" -e GARAGE_ADMIN_TOKEN=dev docker.io/dxflrs/garage:v1.0.1 >/dev/null
if [ "${REAL_SCAN:-}" = 1 ]; then
  podman run -d --name cd-dev-clamav --network cd-dev --memory 3g "${SAFE[@]}" --user clamav --entrypoint /init-unprivileged --tmpfs /tmp -v cd-dev-clamav:/var/lib/clamav --mount type=volume,dst=/scan-tmp,chown=true \
    -v ./deploy/clamd.conf:/etc/clamav/clamd.conf:ro,z docker.io/clamav/clamav:1.4 >/dev/null
else
  podman run -d --name cd-dev-clamav --network cd-dev --memory 512m "${SAFE[@]}" --user clamav --entrypoint clamd --tmpfs /tmp --mount type=volume,dst=/scan-tmp,chown=true \
    -v ./deploy/clamd.conf:/etc/clamav/clamd.conf:ro,z -v ./test/clamav:/sigs:ro,z docker.io/clamav/clamav:1.4 --foreground --config-file=/etc/clamav/clamd.conf --datadir=/sigs >/dev/null
fi
G() { podman exec cd-dev-garage /garage "$@" 2>/dev/null; }
wait_for cd-dev-garage G status
if G status | grep -q 'NO ROLE ASSIGNED'; then G layout assign -z dc1 -c 10G "$(G node id -q | cut -d@ -f1)" >/dev/null; G layout apply --version 1 >/dev/null; fi
SECRET=$(printf 'de%.0s' $(seq 32))
KEY="GK$(printf 'de%.0s' $(seq 12))"
G key info campus-drop >/dev/null || G key import --yes -n campus-drop "$KEY" "$SECRET" >/dev/null
G bucket info drops >/dev/null || G bucket create drops >/dev/null
G bucket allow --read --write drops --key campus-drop >/dev/null
EXTRA=(-e STORED_DROPS=true -e S3_ENDPOINT=http://cd-dev-garage:3900 -e S3_ACCESS_KEY="$KEY" -e S3_SECRET_KEY="$SECRET" -e CLAMAV_HOST=cd-dev-clamav -e LIMIT_TOTAL_GB="${LIMIT_TOTAL_GB:-5}")
fi
podman run --rm --network cd-dev -e DATABASE_MIGRATE_URL=postgres://campus_drop_migrate:dev@cd-dev-db/campus_drop campus-drop:dev \
  node node_modules/node-pg-migrate/bin/node-pg-migrate.js -m migrations --migration-file-language sql --database-url-var DATABASE_MIGRATE_URL up | tail -1
podman run -d --name cd-dev-app --network cd-dev --memory 512m "${SAFE[@]}" --read-only --tmpfs /tmp -p 127.0.0.1:18600:3000 \
  -e DATABASE_URL=postgres://campus_drop_app:dev@cd-dev-db/campus_drop -e SESSION_SECRET=laptop-only-not-a-secret-0123456789abcdef -e OIDC_ISSUER="http://oidc.localhost:$LOGIN_PORT/crisper" \
  "${EXTRA[@]}" -e LIVE_UPSTREAM=http://cd-dev-live:3000 -e PUBLIC_URL="${PUBLIC_URL:-http://localhost:18600}" \
  campus-drop:dev >/dev/null
wait_for cd-dev-app curl -fsS http://127.0.0.1:18600/readyz
curl -fsS http://127.0.0.1:18600/readyz; echo
[ "${STORED:-}" != 1 ] || [ "${REAL_SCAN:-}" = 1 ] || echo "note: the virus check knows only the EICAR test file (REAL_SCAN=1 for the real one)"
echo "ready: http://localhost:18600   (how to sign in: README.md)"
