#!/bin/bash
# The deploy's own route, end to end: Pebble issues the relay's certificate over
# TLS-ALPN-01 through Traefik 3.7 started with Coolify's flags and
# deploy/traefik.yaml, PROXY v2 on. Needs Docker and Go; leaves nothing running.
# Ports: 5001 (Traefik, Pebble's TLS-ALPN-01 port), 5443, 8053, 14000, 15000, 18080.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
GOBIN=$work/bin go install github.com/letsencrypt/pebble/v2/cmd/pebble@v2.10.3 \
  github.com/letsencrypt/pebble/v2/cmd/pebble-challtestsrv@v2.10.3 || exit 1
pebble=$(go env GOMODCACHE)/github.com/letsencrypt/pebble/v2@v2.10.3
(cd "$here" && cargo build -q) || exit 1
mkdir -p "$work/dynamic" "$work/state"
# The zone becomes relay.localhost, and Traefik dials the relay on this host.
sed -e 's/\\\.wainhq\\\.com/\\.localhost/g' \
    -e 's/relay\.wainhq\.com/relay.localhost/g; s/wain-relay:8443/host.docker.internal:5443/' \
    "$here/deploy/traefik.yaml" > "$work/dynamic/wain-relay.yaml"

cd "$pebble"
"$work/bin/pebble-challtestsrv" -defaultIPv4 127.0.0.1 -defaultIPv6 "" -dnsserver :8053 \
  -http01 "" -https01 "" -tlsalpn01 "" -doh "" -management :8055 > "$work/dns.log" 2>&1 &
dns=$!
PEBBLE_VA_NOSLEEP=1 "$work/bin/pebble" -config test/config/pebble-config.json \
  -dnsserver 127.0.0.1:8053 > "$work/pebble.log" 2>&1 &
ca=$!
docker run -d --rm --name wain-relay-traefik-test -p 5001:443 --add-host host.docker.internal:host-gateway \
  -v "$work/dynamic:/traefik/dynamic:ro" traefik:v3.7 \
  --entrypoints.http.address=:80 --entrypoints.https.address=:443 --entrypoints.https.http3 \
  --providers.file.directory=/traefik/dynamic/ --providers.file.watch=true \
  --certificatesresolvers.letsencrypt.acme.httpchallenge=true \
  --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=http \
  --certificatesresolvers.letsencrypt.acme.storage=/tmp/acme.json > /dev/null
sleep 3
HTTPS_PORT=5443 HEALTH_PORT=18080 RELAY_PUBLIC_PORT=5001 RELAY_PROXY_PROTOCOL=1 RELAY_STATE_DIR="$work/state" \
  ACME_LETSENCRYPT_DIRECTORY=https://localhost:14000/dir ACME_ROOT_CERT="$pebble/test/certs/pebble.minica.pem" \
  "$here/target/debug/wain-relay" > "$work/relay.log" 2>&1 &
relay=$!
for _ in $(seq 60); do grep -q own.installed "$work/relay.log" && break; sleep 1; done
curl -sk https://localhost:15000/roots/0 > "$work/root.pem"
status=$(curl -s --cacert "$work/root.pem" --resolve relay.localhost:5001:127.0.0.1 https://relay.localhost:5001/status)
bare=$(curl -s -m 3 -k --resolve relay.localhost:5443:127.0.0.1 https://relay.localhost:5443/healthz; echo "exit $?")
grep -v '^$' "$work/relay.log"
kill $relay $ca $dns 2>/dev/null
docker stop wain-relay-traefik-test > /dev/null
rm -rf "$work"

fail=0
[[ $status == *'"bridges":0'* ]] || { echo "FAIL: /status through Traefik with Pebble's root: $status"; fail=1; }
[[ $bare != *ok* ]] || { echo "FAIL: a connection with no PROXY header was served"; fail=1; }
[[ $fail == 0 ]] && echo "PASS: issued over TLS-ALPN-01 through Traefik; served under it; bare connection refused"
exit $fail
