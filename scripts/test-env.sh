#!/usr/bin/env bash
# Throwaway services for the integration tests (podman):   scripts/test-env.sh up | down | run
#   run = up, migrate, all tests, down.   Containers cd-test-*, ports 127.0.0.1:186xx, no volumes: "down" deletes everything.
# clamd runs with ONE signature (the EICAR test file), so it needs little memory and no download.
set -euo pipefail
cd "$(dirname "$0")/.."
PG=postgres://campus_drop_migrate:test@127.0.0.1:18691/campus_drop
down() { podman rm -f -t 1 cd-test-pg cd-test-garage cd-test-clamav cd-test-rabbit >/dev/null 2>&1 || true; }
wait_for() { local n=$1; shift; for _ in $(seq 1 60); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done; echo "$n did not start" >&2; podman logs --tail 20 "$n" >&2; exit 1; }
up() {
  down
  podman run -d --name cd-test-pg --memory 512m -p 127.0.0.1:18691:5432 -e POSTGRES_PASSWORD=test -e MIGRATE_PASSWORD=test -e APP_PASSWORD=test -e RO_PASSWORD=test \
    -v ./deploy/db-init.sh:/docker-entrypoint-initdb.d/10-init.sh:ro,z docker.io/library/postgres:17.12-alpine >/dev/null
  podman run -d --name cd-test-garage --memory 256m -p 127.0.0.1:18692:3900 -e GARAGE_RPC_SECRET=$(openssl rand -hex 32) -e GARAGE_ADMIN_TOKEN=test \
    -v ./deploy/garage.toml:/etc/garage.toml:ro,z docker.io/dxflrs/garage:v1.0.1 >/dev/null
  podman run -d --name cd-test-clamav --memory 512m -p 127.0.0.1:18693:3310 --tmpfs /scan-tmp:mode=1777 --user clamav --entrypoint clamd \
    -v ./deploy/clamd.conf:/etc/clamav/clamd.conf:ro,z -v ./test/clamav:/sigs:ro,z docker.io/clamav/clamav:1.4 --foreground --config-file=/etc/clamav/clamd.conf --datadir=/sigs >/dev/null
  podman run -d --name cd-test-rabbit --memory 512m -p 127.0.0.1:18695:5672 docker.io/library/rabbitmq:4.4.2-alpine@sha256:8080b109cf21c965a4bc0015e93b1b64c07f435b1586a959990f7de742934b43 >/dev/null
  wait_for cd-test-pg podman exec cd-test-pg psql -h 127.0.0.1 -U postgres -d campus_drop -c 'SELECT 1'
  G() { podman exec cd-test-garage /garage "$@"; }
  wait_for cd-test-garage G status
  G layout assign -z dc1 -c 5G "$(G node id -q 2>/dev/null | cut -d@ -f1)" >/dev/null 2>&1 && G layout apply --version 1 >/dev/null
  G key import --yes -n campus-drop GK000000000000000000000001 0000000000000000000000000000000000000000000000000000000000000001 >/dev/null
  G bucket create drops >/dev/null && G bucket allow --read --write drops --key campus-drop >/dev/null
  wait_for cd-test-clamav bash -c 'printf "zPING\0" | timeout 2 nc 127.0.0.1 18693 | grep -a PONG'
  wait_for cd-test-rabbit podman exec cd-test-rabbit rabbitmq-diagnostics -q check_port_connectivity
  umask 077; STAND_IN=1 RETRY_MS=100 RUNTIME=podman BROKER_CONTAINER=cd-test-rabbit BROKER_ADDRESS=127.0.0.1:18695 deploy/test/broker-user.sh > .test-amqp # a user with exactly the rights this app gets on the server
  DATABASE_MIGRATE_URL=$PG npm run -s migrate -- up | tail -1
  node pairdrop/apply.mjs pairdrop/build >/dev/null
  [ -d pairdrop/build/node_modules ] || (cd pairdrop/build && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
  echo "test services are ready"
}
case "${1:-}" in
  up) up;; down) down;;
  run) trap down EXIT; up; TEST_SERVICES=1 npx vitest run "${@:2}"
       DATABASE_MIGRATE_URL=$PG npm run -s migrate -- down 2 | tail -1; DATABASE_MIGRATE_URL=$PG npm run -s migrate -- up | tail -1;; # every change can be taken back
  *) echo "usage: test-env.sh up | down | run" >&2; exit 2;;
esac
