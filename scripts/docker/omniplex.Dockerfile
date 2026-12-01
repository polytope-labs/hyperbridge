FROM docker.io/library/debian:bookworm-slim

RUN apt-get update && apt-get install -y ca-certificates && update-ca-certificates

WORKDIR /omniplex

COPY ./target/release/omniplex /usr/local/bin/omniplex
COPY ./omniplex/config ./config

ENV INDEXER_RUN_DIR=/omniplex/run

# Prometheus /metrics and /health (INDEXER_METRICS_LISTEN).
EXPOSE 8080

ENTRYPOINT ["omniplex"]
