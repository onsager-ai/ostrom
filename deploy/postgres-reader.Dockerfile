FROM node:24.22.2-bookworm-slim AS base
WORKDIR /app

FROM base AS dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM base
# The reader and its shared platform modules use these two runtime packages.
COPY --from=dependencies /app/node_modules/postgres/ ./node_modules/postgres/
COPY --from=dependencies /app/node_modules/yaml/ ./node_modules/yaml/
COPY package.json ./
COPY scripts/ ./scripts/
COPY src/ ./src/
COPY --chmod=0755 deploy/reader-entrypoint.sh /usr/local/bin/ostrom-reader-entrypoint

# Fly writes secret files here before the entrypoint runs.
RUN install -d -o root -g root -m 0700 /root/ostrom-reader /root/ostrom-service

ARG REVISION
LABEL org.opencontainers.image.revision="${REVISION}"
RUN if [ -n "$REVISION" ]; then printf '%s' "$REVISION" > /app/build-revision; fi

ENTRYPOINT ["/usr/local/bin/ostrom-reader-entrypoint"]
CMD ["node", "scripts/serve-postgres-reader.mjs", "--http-listen", "fly-local-6pn:8080", "--dsn-file", "/run/ostrom/reader.url", "--http-tokens-file", "/run/ostrom/reader-tokens.json"]
