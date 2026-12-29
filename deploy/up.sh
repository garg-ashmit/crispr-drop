#!/usr/bin/env bash
# Build and start the project "campus-drop" on THIS machine from the files in this folder. Safe to run again.
#   ./up.sh        makes deploy/.env (mode 600) with new secrets; ends with 3 and the list of missing settings until set-env.sh gave them all
# Setup stage only: later releases come through release.sh. For the laptop (podman) use scripts/laptop.sh.
# It checks the settings before it changes anything, and stops the app again if it never becomes healthy.
set -euo pipefail
cd "$(dirname "$0")"; . ./lib.sh
docker network inspect crisper-shared >/dev/null 2>&1 || { echo "$P: network crisper-shared is missing: start the message system first" >&2; exit 1; }
umask 077; touch .env; chmod 600 .env; chmod 755 db-init.sh
add() { grep -q "^$1=" .env || echo "$1=$2" >> .env; }
add ENV_NAME prod
for k in POSTGRES_PASSWORD MIGRATE_PASSWORD APP_PASSWORD SESSION_SECRET; do add $k "$(openssl rand -hex 32)"; done
case "$(val BIND_ADDR)" in 0.0.0.0|::|\*) echo "$P: BIND_ADDR must be one internal address, never all of them" >&2; exit 3;; esac
if [ "$(val STORED_DROPS)" = true ]; then
  for k in GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN S3_SECRET_KEY; do add $k "$(openssl rand -hex 32)"; done; add S3_ACCESS_KEY "GK$(openssl rand -hex 12)"
fi
[ -n "$(val OIDC_ISSUER)" ] || { echo "$P: .env is made. Still missing: PUBLIC_URL OIDC_ISSUER IDENTITY_URL AMQP_URL BIND_ADDR (./set-env.sh NAME), then run this again" >&2; exit 3; }

if [ -z "$(val IMAGE_REPO)" ]; then
  BUILD=(nice -n 19); command -v ionice >/dev/null && BUILD+=(ionice -c3)
  "${BUILD[@]}" docker compose -p "$P" --profile job build migrate pairdrop
fi
dc run --rm --no-deps -T app node dist/check-config.js </dev/null || { echo "$P: nothing was changed. Correct it with ./set-env.sh NAME and run this again" >&2; exit 3; }
dc up -d --wait db
dc --profile job run --rm -T migrate </dev/null | tail -1
if [ "$(val STORED_DROPS)" = true ]; then
  dc up -d --wait garage; G() { dc exec -T garage /garage "$@" 2>/dev/null </dev/null; }
  if G status | grep -q 'NO ROLE ASSIGNED'; then G layout assign -z dc1 -c "$(val GARAGE_CAPACITY | grep . || echo 20G)" "$(G node id -q | cut -d@ -f1)" >/dev/null; G layout apply --version 1 >/dev/null; fi
  G key info "$P" >/dev/null || G key import --yes -n "$P" "$(val S3_ACCESS_KEY)" "$(val S3_SECRET_KEY)" >/dev/null
  G bucket info drops >/dev/null || G bucket create drops >/dev/null
  G bucket allow --read --write drops --key "$P" >/dev/null
  dc up -d clamav
fi
dc up -d --no-build pairdrop app
if wait_ready; then sleep 5; else echo "$P: the app never became ready; stopped. Logs: docker compose -p $P logs app" >&2; dc stop app; exit 1; fi
[ "$(docker inspect -f '{{.RestartCount}}' "$(dc ps -q app)")" -le 1 ] || { echo "$P: the app keeps restarting; stopped. Logs: docker compose -p $P logs app" >&2; dc stop app; exit 1; }
echo "$P is ready on $(base_url)"
