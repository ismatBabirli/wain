# Wain relay

Remote access and public links for every Wain server, in place of opentunnel.
A phone or another Mac reaches a `wain-serve` at a stable address through one
small service of ours, which sees nothing but ciphertext. It runs on Coolify,
node 2, at `relay.wainhq.com`, behind the node's Traefik.

**A public link (`wain share`) is one more server to the relay**: its own
Ed25519 key in `<WAIN_HOME>/share-links/<session>-<port>/`, its own bridge
and certificate, its own `<id>.relay.wainhq.com`, so nothing here tells it
from Remote access. Its name is in CT logs like any other, so `wain-serve`
checks a key the link carries (`?wain=…`, then a cookie) inside the TLS it
ends, and the host alone reaches nothing. A settled session's link names go
back to a pool under a fresh key, and a server that has shared keeps one
certified there, so a new link usually costs no certificate and no wait:
certificates grow with links open at once, not links ever made. Putting
`relay.wainhq.com` on the Public Suffix List would also make Let's
Encrypt's 50 a week count per server rather than for all of wainhq.com: a
later option, not done.

## How it works

```
phone ──TLS──▶ Traefik :443 ──passthrough + PROXY v2──▶ relay :8443 ─┐  routes by SNI, reads nothing else
                                                                     │
wain-serve ◀──────────────── bridge WebSocket ───────────────────────┘  one per server, dialled out by it
   │
   └─ ends the phone's TLS with its own key, then the serve wire as ever
```

- **Each server keeps one WebSocket open to the relay**, the bridge, at
  `wss://relay.wainhq.com/v1/bridge`. Both ends ping every 10s and give up
  after 30s of silence. A dropped bridge comes back after a jittered backoff
  from 250ms to 8s, at once on a network change or when the relay says it is
  restarting (`drain`).
- **A server's address is one name**, `<id>.relay.wainhq.com`, port 443. The
  id is a hash of the server's Ed25519 key, proved by signing the relay's
  challenge on every attach, so nothing is registered anywhere: the server's
  keys in `<WAIN_HOME>/relay/` are its identity, and the address follows them.
- **A visitor's TLS is routed, never ended.** Traefik passes 443 through by
  SNI; the relay reads the ClientHello's name, finds the bridge for that id
  and carries the bytes over it, the hello included. `wain-serve` ends TLS
  with a key that never leaves it, so the token in the client's hello, and
  everything after it, is unreadable to the relay and its host. Only the
  zone's own name, `relay.wainhq.com`, ends TLS in the relay, under its own
  certificate: the bridge and `/healthz`.
- **A visitor arriving while its server reconnects is held** up to 10s rather
  than refused, so a client's retry lands the moment the bridge is back.
- **Streams have their own flow control**: 256 KiB of credit each way, handed
  back in 64 KiB steps, so one slow visitor fills its own window and never
  stalls the bridge or another visitor.
- **Nothing to lose.** Bridges live in memory, and a restart costs every
  server one reconnect; the newest attach for an id wins. The state volume
  holds the ACME accounts, the relay's own certificate and the blocklist: lost,
  the first two are made again.

The wire is in [crates/wain-relay](../../crates/wain-relay/src/lib.rs), shared
with `wain-serve`'s side, [relay.rs](../desktop/src-tauri/src/relay.rs).

### Certificates

A server sends a CSR for exactly its name over its authenticated bridge and
keeps the key. The relay checks the CSR names that server and nothing else,
then orders the certificate over **ACME TLS-ALPN-01, answered on 443 itself**:
a CA's check is a ClientHello offering `acme-tls/1`, which Traefik passes
through like any visitor and the relay answers with the challenge certificate.
Port 80 stays Traefik's. The CAs, in order, each given 2½ minutes:

1. **Google Trust Services**, where `GOOGLE_EAB_KID` and `GOOGLE_EAB_HMAC_KEY`
   are set. The one to use: it offers TLS-ALPN-01 and has no per-domain weekly cap.
2. **ZeroSSL**, where `ZEROSSL_EAB_KID` and `ZEROSSL_EAB_HMAC_KEY` are set.
3. **Let's Encrypt**, unless `RELAY_NO_LETSENCRYPT=1`. Its limit is 50 new
   certificates a week for all of wainhq.com, the site's included, so it is a
   backup only.

A CA that offers no TLS-ALPN-01 is skipped for the rest of the process. The
relay's own certificate comes the same way. Each is renewed once a third of
its life is left.

One-label addresses keep the relay from ever holding a wildcard, which would
let it read every server's traffic, and need no DNS token: the zone is two
static records. What we give up is opentunnel's secret route label: a server's
id is in certificate-transparency logs. The 256-bit token is what keeps
strangers out, and it always was.

### Trust

The relay never holds a server token or a server's TLS key, and cannot read
the traffic it carries. It does answer TLS-ALPN-01 for every name under the
zone, so whoever runs it could get a certificate for a server's name: the
power any host of a domain has over it. Issuance is public in CT logs. A CAA
record on `relay.wainhq.com` naming the relay's ACME accounts (`accounturi=`)
would keep anyone else from issuing.

Any Wain server may attach, which is what [Limits](#limits) are for. A relay
URL may carry a named key from `RELAY_KEYS` (`?key=…`), so a contributor's
server is named in the logs rather than `public`, and is not metered on
attach; logs never print the key. `RELAY_CLOSED=1` takes named keys alone. A
server refused for good (`not_allowed`: closed relay, blocklist) stops its
bridge and says so on the This Mac row; Remote access tries again once a minute.

Anyone can serve a page at `<id>.relay.wainhq.com` with a valid certificate,
as on any tunnel service. Nothing on wainhq.com is at risk from that: the
site's cookies are host-only, so a page under the relay never sees them.

## Limits

In [limits.rs](src/limits.rs) and [issuer.rs](src/issuer.rs). All in memory,
so a restart forgives everyone. An IPv6 address counts by its /64.

| What | Limit | Against |
|---|---|---|
| Connections on 443, all together | 40,000 | file descriptors |
| Connections from one address still before their ClientHello | 32 (each 10s at most) | slow-handshake floods |
| Bridges, all together | 15,000 | memory, ~100 KB each |
| Bridges from one address | 100 | one host filling the relay |
| Attaches from one address | 60 at once, then 1 a second | reconnect loops, scans for ids |
| Attaches by one server | 20 at once, then 1 every 3s | a server in a loop |
| New visitors from one address | 60 at once, then 2 a second | connection floods |
| Visitors from one address at once | 64 | holding streams open |
| New visitors to one server | 200 at once, then 10 a second, bar its proven addresses | floods aimed at one server |
| Visitors on one server at once | 256; a proven address takes the youngest unproven one's slot | the same |
| A visitor routed to a server, to finish TLS | 15s to its first application-data record | stalled handshakes holding slots |
| A visitor whose server has closed, to close too | 5s | visitors ignoring the close |
| A visitor with no byte moving either way | 5 minutes | dead and abandoned sockets |
| Bytes through one server, both ways | 8 MB/s, 16 MB burst | a few servers taking the whole link |
| Certificates for one server | 5 a day | a broken server |
| Certificates for one address | 20 a day | farming certificates with fresh ids |
| Certificates, all together | 1,200 an hour, 16 at once | the CAs' patience on switch-over day |

Per-address limits see the visitor's real address through Traefik's PROXY v2
header (`RELAY_PROXY_PROTOCOL=1`, set in the image). With it on, a connection
without the header is refused, so the header cannot be skipped or forged from
outside.

**A server's address is public** (CT logs), so its 256 slots must not be
something a stranger can hold. The relay can't read a token, so it goes by
time ([guard.rs](src/guard.rs)): every client pings within 25s, so 5 minutes
of silence is a vanished client; a server closes a connection that has not
passed its token within ~20s, and a visitor ignoring that close gets 5s; a
stream up 60s and not closed by its server holds the token, and its address is
**proven** for that server for a day (32 kept per server). A proven address
skips the server's arrival budget and finds a slot even when the server is
full, so a flood can't lock out a phone or Mac that has connected from that
address before.

**Blocklist**: one server id or IP address per line in `/state/blocked` (`#`
for comments), read again within 30s of an edit. A blocked address is dropped
at accept; a blocked id is refused on attach and to visitors.

## Logs

One logfmt line per event on stdout, in Coolify's log view:

```
bridge.attach  id key version peer session replaced
bridge.drop    id session reason after_s streams
bridge.refused peer reason                           bad_signature, not_allowed, blocked, rate_limited, full, draining…
visitor.close  id conn peer up down after_s held_ms known proven [reason]
visitor.miss   id peer waited_ms                     no bridge within the 10s hold
visitor.refused peer reason [sni]                    no PROXY v2 header, rate_limited_ip/_server, too_many_streams…
acme.challenge_answered / acme.refused  peer sni    a CA's TLS-ALPN-01 check
cert.issued / cert.failed  id after_ms [reason]     a server's certificate
acme.issued / acme.failed  ca name [reason]         per CA tried
cert.own_issued / own.installed                     the relay's own
relay.start / relay.drain / relay.fatal
```

`https://relay.wainhq.com/healthz` answers `ok`; `/status` counts bridges and
streams, naming nobody. Both also answer in plain HTTP on the health port,
8080, inside the container.

## Choosing a relay

Every server uses this relay by default: `wss://relay.wainhq.com/`. A server
is sent to another by either:

- `WAIN_RELAY=wss://relay.wainhq.com/` in the server's environment, or
- the same URL as the first line of `<WAIN_HOME>/relay-url` — `~/.wain/relay-url`
  for a release, which is the way for a Mac, whose launchd server gets no
  environment of yours.

Then Remote access off and on (`wain server tunnel off && wain server tunnel
on`), or restart the server. Public links take the relay named when each is
made. Deleting `<WAIN_HOME>/relay/` gives the server a new id, and a new
address; deleting `<WAIN_HOME>/share-links/` does that for its links. The word
`opentunnel`, once the way back to it, now means this relay.

A server that has never had a relay identity derives one from its serve
token (`wain-relay-identity-v1` seed, in `crates/wain-relay`), so a client
still holding that token — a phone paired through the old tunnel address,
already unreachable — can compute the new hostname itself, connect, and move
its saved address there in place (#423). Explicit choices still win: a
tailnet Remote access serves no bridge, and a named relay is used as named.

## Deploy

On Coolify, node 2 (159.195.241.119), project `wainhq.com`, beside `wain-web`.
Nothing here is deployed yet; each step changes production, so each waits for
a yes.

1. **DNS** in Cloudflare's wainhq.com zone: `relay` and `*.relay`, A records to
   159.195.241.119, **DNS only**, never proxied: Cloudflare's proxy would end
   the TLS that must end in the server. TTL 300s or less. (infra's
   `dns-wain.sh` makes the site's records proxied, so these need their own
   lines there.) If wainhq.com carries a CAA record, it must also allow
   `pki.goog` for Google Trust Services.
2. **Google Trust Services EAB key**, in any Google Cloud project with the
   Public CA API on: `gcloud publicca external-account-keys create`. It
   prints a key id and a base64url HMAC key. Without it the relay falls back
   to Let's Encrypt and its weekly cap.
3. **Traefik must not answer TLS-ALPN-01 itself.** It passes `acme-tls/1`
   through only while no resolver of its own uses the TLS challenge. Check:
   `docker inspect coolify-proxy --format '{{join .Args "\n"}}' | grep -i challenge`
   shows `httpchallenge` and no `tlschallenge`, as Coolify's default does.
4. **The app**: in Coolify, a new resource from the GitHub repo
   `ismatbabirli/wain` (the coolify-self-hosted-ismat app), branch `main`:
   - Build pack **Dockerfile**, base directory `/`, Dockerfile
     `/apps/relay/Dockerfile`. Name `wain-relay`.
   - **No domains and no port mappings**: Coolify must write no HTTP route
     for it, and nothing outside reaches it but through Traefik.
   - Advanced → **Custom Container Name** `wain-relay`, the network alias
     Traefik dials. Check after the first deploy:
     `docker exec coolify-proxy wget -qO- http://wain-relay:8080/healthz`
     answers `ok`.
   - Persistent storage: a volume mounted at `/state`.
   - Health check: on, HTTP, port 8080, path `/healthz`. The image carries
     the same as its `HEALTHCHECK`.
   - Auto deploy off, as for `wain-web`.
   - Environment:

     | Variable | Value |
     |---|---|
     | `RELAY_ZONE` | `relay.wainhq.com` |
     | `ACME_EMAIL` | the contact for the ACME accounts |
     | `GOOGLE_EAB_KID`, `GOOGLE_EAB_HMAC_KEY` | from step 2 |
     | `RELAY_KEYS` | optional, `name:key,…` (keys 16+ characters) |

     The image sets the rest: `HTTPS_PORT=8443`, `HEALTH_PORT=8080`,
     `RELAY_PUBLIC_PORT=443`, `RELAY_PROXY_PROTOCOL=1`, `RELAY_STATE_DIR=/state`.
5. **The route**: copy [deploy/traefik.yaml](deploy/traefik.yaml) to
   `/data/coolify/proxy/dynamic/wain-relay.yaml` on node 2. Traefik picks it
   up without a restart. Its TCP router wins over HTTP routers only for
   `relay.wainhq.com` and its subdomains, so no other site moves.
6. **Check**: the logs show `acme.challenge_answered` then `own.installed`
   within a minute of DNS resolving; `curl https://relay.wainhq.com/healthz`
   answers `ok`. Then one server: `wss://relay.wainhq.com/` in its
   `<WAIN_HOME>/relay-url` (or `WAIN_RELAY` on a `wain-serve`), Remote access
   off and on, and the logs show `bridge.attach` and `cert.issued`.

**Redeploys** drain: the old container tells every server to reconnect as it
stops, and they land on the new one within about a second. While both run, a
visitor can reach the one without its bridge, wait out the 10s hold, and
retry.

**Moving hosts**: deploy on the new node, switch the two DNS records, stop the
old one. Its drain sends every server back, and they resolve the name again:
same addresses, same server certificates, no re-pairing. Copying the state
volume keeps the ACME accounts and the relay's own certificate.

Test-only settings: `RELAY_DEV_CA` (a local CA in place of ACME),
`RELAY_DEV_DAYS`, `HTTPS_PORT`, `HEALTH_PORT`, `RELAY_PUBLIC_PORT`,
`RELAY_STATE_DIR`, `RELAY_INSTANCE`, `ACME_GOOGLE_DIRECTORY`,
`ACME_ZEROSSL_DIRECTORY`, `ACME_LETSENCRYPT_DIRECTORY`, `ACME_ROOT_CERT` (a
PEM file), `RELAY_NO_LETSENCRYPT=1`, `RELAY_CLOSED=1`.

## Testing

`cargo test` here and in `crates/wain-relay`. [test/traefik.sh](test/traefik.sh)
runs the deploy's own route end to end on a Mac or Linux box with Docker and
Go: Pebble (Let's Encrypt's test CA) issues the relay's certificate over
TLS-ALPN-01 through Traefik 3.7 started with Coolify's flags and
[deploy/traefik.yaml](deploy/traefik.yaml), with PROXY v2 on.
