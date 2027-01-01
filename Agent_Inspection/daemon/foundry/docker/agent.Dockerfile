# Every container Foundry starts uses this image: agents, setup and checks.
FROM node:22-bookworm-slim

ARG CLAUDE_VERSION=2.1.358
ARG CODEX_VERSION=0.174.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl jq ripgrep python3 python3-venv python3-pip build-essential

COPY ca/ /usr/local/share/ca-certificates/foundry/
RUN update-ca-certificates
# Node, Codex and pip each ship their own certificate list; point them all at the system's.
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt

RUN npm install -g --no-fund --no-audit "@anthropic-ai/claude-code@${CLAUDE_VERSION}" "@openai/codex@${CODEX_VERSION}"

# New volumes copy the ownership of the folder they are mounted on.
RUN useradd --create-home --uid 10001 agent && mkdir /work && chown agent:agent /work

ENV DISABLE_AUTOUPDATER=1 NPM_CONFIG_UPDATE_NOTIFIER=false PIP_DISABLE_PIP_VERSION_CHECK=1
USER agent
WORKDIR /work
