#!/usr/bin/env bash
# On a THROWAWAY broker: the user "campus-drop" with its queues and exactly the rights, as a real broker must have them. Prints its address (AMQP_URL).
# With STAND_IN=1 also a user "stand-in" who may do everything and sends test events as Crispr One would.
set -euo pipefail
B="${BROKER_CONTAINER:-cd-stand-ins-rabbitmq-1}"; ctl() { "${RUNTIME:-docker}" exec -i "$B" rabbitmqctl -q "$@" >/dev/null; }
pw="$(openssl rand -hex 24)"
Q=campus-drop.events; X=campus-drop.retry; none='^(?!)'
ex() { printf '{"vhost":"/","name":"%s","type":"%s","durable":true,"auto_delete":false,"internal":false,"arguments":{}}' "$1" "$2"; }
qu() { printf '{"vhost":"/","name":"%s","durable":true,"auto_delete":false,"arguments":{%s}}' "$1" "$2"; }
bi() { printf '{"vhost":"/","source":"%s","destination":"%s","destination_type":"queue","routing_key":"%s","arguments":{}}' "$1" "$2" "$3"; }
# The app itself may create nothing, so all this must be there before it starts
printf '{"exchanges":[%s,%s,%s],"queues":[%s,%s,%s],"bindings":[%s,%s,%s,%s]}' "$(ex crisper.events topic)" "$(ex crisper.dlx topic)" "$(ex $X direct)" \
  "$(qu $Q "\"x-dead-letter-exchange\":\"crisper.dlx\",\"x-dead-letter-routing-key\":\"$Q.dead\"")" "$(qu $Q.dlq '')" \
  "$(qu $Q.retry "\"x-message-ttl\":${RETRY_MS:-30000},\"x-dead-letter-exchange\":\"$X\",\"x-dead-letter-routing-key\":\"$Q\"")" \
  "$(bi crisper.dlx $Q.dlq $Q.dead)" "$(bi $X $Q.retry $Q.retry)" "$(bi $X $Q $Q)" "$(bi crisper.events $Q user.deleted)" \
  | "${RUNTIME:-docker}" exec -i "$B" sh -c 'cat > /tmp/d.json; rabbitmqctl -q import_definitions /tmp/d.json >/dev/null </dev/null'
ctl add_user campus-drop "$pw" 2>/dev/null || ctl change_password campus-drop "$pw"
ctl set_topic_permissions -p / campus-drop crisper.events "$none" "$none"
ctl set_permissions -p / campus-drop "$none" '^(campus-drop\.retry)$' '^(campus-drop\.events|campus-drop\.events\.dlq|campus-drop\.events\.retry)$'
if [ -n "${STAND_IN:-}" ]; then ctl add_user stand-in stand-in 2>/dev/null || true; ctl set_permissions -p / stand-in '.*' '.*' '.*'; fi
echo "amqp://campus-drop:$pw@${BROKER_ADDRESS:-crisper-broker:5672}/"
