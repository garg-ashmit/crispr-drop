#!/usr/bin/env bash
# Is everything as it should be? Prints one line per check, ends with 0 only when all are good.   ./check.sh [--wait]   (--wait: up to a minute)
set -uo pipefail
cd "$(dirname "$0")"; . ./lib.sh
bad=0; is() { if eval "$2" >/dev/null 2>&1; then echo "ok    $1"; else echo "FAIL  $1"; bad=1; fi; }
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$(dc ps -q "$1")"; }
metric() { curl -fsS -m 5 "$(base_url)/metrics" | grep -xF "$1" >/dev/null; }
settled() { [ "$(health db)" = healthy ] && [ "$(health pairdrop)" = healthy ] && [ "$(health app)" = healthy ] && metric 'event_broker_connected 1'; }
if [ "${1:-}" = --wait ]; then for _ in $(seq 30); do settled 2>/dev/null && break; sleep 2; done; fi
for s in db pairdrop app; do is "$s is healthy" "[ \"\$(health $s)\" = healthy ]"; done
is "the app is alive (/healthz)" "curl -fsS -m 5 $(base_url)/healthz"
is "the app reaches its database and PairDrop (/readyz)" ready
is "metrics answer (/metrics)" "curl -fsS -m 5 $(base_url)/metrics | grep ^live_connections"
is "the app listens to the broker (user.deleted)" "metric 'event_broker_connected 1'"
is "Live Drop asks for a sign-in" "[ \"\$(curl -s -m 5 -o /dev/null -w '%{http_code}' $(base_url)/live/scripts/main.js)\" = 401 ]"
is "the login server answers" "dc exec -T app node -e \"import('/app/dist/auth/oidc.js').then(m=>m.discover({issuer:process.env.OIDC_ISSUER,identityUrl:process.env.IDENTITY_URL||undefined})).then(()=>process.exit(0),()=>process.exit(1))\""
want="$(val BIND_ADDR)"; want="${want:-127.0.0.1}:18600"
is "one port is published, on $want" "[ \"\$(docker ps --filter label=com.docker.compose.project=$P --format '{{.Ports}}' | grep -oE '[^ ,]+->' | sort -u)\" = '$want->' ]"
safe() { # one container: prints what is wrong with it
  local c=$1 got
  docker top "$c" -eo pid,uid | awk 'NR > 1 && $2 == 0 { print "a process runs as root"; exit }'
  got="$(docker inspect -f 'readonly={{.HostConfig.ReadonlyRootfs}} privileged={{.HostConfig.Privileged}} drop={{.HostConfig.CapDrop}} add={{if .HostConfig.CapAdd}}yes{{else}}no{{end}} memory={{.HostConfig.Memory}} cpu={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}} net={{.HostConfig.NetworkMode}}' "$c" 2>&1)"
  case "$got" in "readonly=true privileged=false drop=[ALL] add=no memory="[1-9]*" cpu="[1-9]*" pids="[1-9]*" net=campus-drop_"*|*" net=crisper-shared") ;; *) echo "$got";; esac
}
for c in $(dc ps -q); do
  n="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$c")"; wrong="$(safe "$c" 2>&1)"
  is "$n: not root, read-only, no rights, limited${wrong:+: $wrong}" "[ -z \"\$wrong\" ]"
done
is ".env can be read by its owner only" "[ \"\$(stat -c %a .env)\" = 600 ]"
[ $bad = 0 ] && echo "ALL GOOD ($(cat ../DEPLOYED 2>/dev/null || val IMAGE_TAG))" || echo "SOMETHING IS WRONG: docker compose -p $P logs <name>"
exit $bad
