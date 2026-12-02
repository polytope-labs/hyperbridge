FROM docker.io/library/debian:bookworm-slim

RUN apt-get update && apt-get install -y ca-certificates && update-ca-certificates

WORKDIR /omniplex

COPY ./target/release/omniplex /usr/local/bin/omniplex
COPY ./omniplex/config ./config

ENV INDEXER_RUN_DIR=/omniplex/run

# Prometheus /metrics and /health. The binary listens on loopback unless told otherwise; in a
# container, the host and other containers reach it on the container's interfaces.
ENV INDEXER_METRICS_LISTEN=0.0.0.0:8080
EXPOSE 8080

ENTRYPOINT ["omniplex"]
