# syntax=docker/dockerfile:1
#
# Cevarr — multi-stage Docker image.
#
# Stage 1 (builder): full install (dev deps included so `bun compile` can
# resolve the JSX runtime), then AOT-compile into a native executable.
# Stage 2 (runner): Debian trixie-slim, non-root user, /data volume,
# port 3000, healthcheck. The compiled binary is self-contained — it links
# against glibc (same as the builder) so no Bun or node_modules needed at
# runtime.

FROM oven/bun:1.5.0 AS builder
WORKDIR /app
ENV NODE_ENV=production
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY src ./src
COPY migrations ./migrations
COPY public ./public
COPY tsconfig.json ./

# Ahead-of-time compile for faster cold starts, less memory, no JIT.
# Bun 1.5 compiles TypeScript + dependencies into a native executable.
# --production omits dev-only paths; --trim drops unused Bun/Node APIs.
RUN bun compile ./src/index.ts --production --trim --outfile ./cevarr

# The licences of the installed packages travel with the image.
RUN mkdir /licenses \
    && cd node_modules \
    && find . -iname 'licen[sc]e*' -type f -exec cp --parents {} /licenses/ \;

FROM debian:trixie-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    CEVARR_DATA_DIR=/data \
    CEVARR_HOST=0.0.0.0 \
    CEVARR_PORT=3000 \
    CEVARR_LOG_LEVEL=info

# curl for the HEALTHCHECK; ca-certificates for TLS to indexers/TMDB.
# A new volume takes its owner from /data here; 1000 is also the user in compose.yaml.
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 bun \
    && useradd --uid 1000 --gid bun --create-home --shell /usr/sbin/nologin bun \
    && install -d -o bun -g bun -m 700 /data

COPY --from=builder /app/cevarr ./cevarr
COPY --from=builder /app/migrations ./migrations
COPY --from=builder /app/public ./public
COPY --from=builder /licenses ./licenses
COPY LICENSE ./

RUN chown -R bun:bun /app

USER bun

VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/health > /dev/null || exit 1

CMD ["./cevarr"]
