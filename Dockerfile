# syntax=docker/dockerfile:1
#
# Cevarr — multi-stage Docker image.
#
# Stage 1 (deps): install production dependencies only.
# Stage 2 (runner): non-root user, /data volume, port 3000, healthcheck.

FROM oven/bun:1.5.0 AS deps
WORKDIR /app
ENV NODE_ENV=production
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.5.0 AS runner
WORKDIR /app

ENV NODE_ENV=production \
    CEVARR_DATA_DIR=/data \
    CEVARR_HOST=0.0.0.0 \
    CEVARR_PORT=3000 \
    CEVARR_LOG_LEVEL=info

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
COPY public ./public

# Ahead-of-time compile for faster cold starts, less memory, no JIT.
# Bun 1.5 compiles TypeScript + dependencies into a native executable.
# --production omits dev-only paths; --trim drops unused Bun/Node APIs.
RUN bun compile ./src/index.ts --production --trim --outfile ./cevarr

RUN chown -R bun:bun /app

USER bun

VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:3000/health').then((r) => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"

CMD ["./cevarr"]
