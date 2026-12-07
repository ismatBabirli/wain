# The relay, deployed on Coolify (README.md, "Deploy"). Built from the repository
# root, since it needs crates/wain-relay too; the root .dockerignore lets in only that.
FROM rust:1-bookworm AS build
WORKDIR /repo
COPY crates/wain-relay crates/wain-relay
COPY apps/relay apps/relay
RUN cd apps/relay && cargo build --release --locked

FROM debian:bookworm-slim
# curl for the health check alone.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home-dir /state relay && mkdir /state && chown relay /state
COPY --from=build /repo/apps/relay/target/release/wain-relay /usr/local/bin/wain-relay
USER relay
# Unprivileged ports: Traefik owns 443 and passes it through to 8443 with a
# PROXY header. RELAY_PUBLIC_PORT is what servers tell their visitors to dial.
ENV HTTPS_PORT=8443 HEALTH_PORT=8080 RELAY_PUBLIC_PORT=443 RELAY_PROXY_PROTOCOL=1 RELAY_STATE_DIR=/state
EXPOSE 8443
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1
CMD ["wain-relay"]
