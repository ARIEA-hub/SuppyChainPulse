# SupplyChainPulse — web and workers.
#
# One Dockerfile, two runtime targets, because they need different things:
#
#   web     — the Next.js standalone server. No toolchain, no source, no dev dependencies.
#   worker  — the background workers and the operational CLIs (migrations, screening, calibration).
#             These are TypeScript run through tsx, so this target keeps node_modules and source.
#
# Secrets are never baked in. `.env` is excluded by .dockerignore and injected at run time, so the
# same image is safe to push to a registry and to run in any environment.

# ---------------------------------------------------------------------------------------------------------------------
FROM node:24-alpine AS deps
WORKDIR /app

# Dependencies first so the layer caches across source edits.
COPY package.json package-lock.json ./
RUN npm ci

# ---------------------------------------------------------------------------------------------------------------------
FROM node:24-alpine AS builder
WORKDIR /app

ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# The build reads no secrets: every value the app needs is resolved at run time, which is why the
# same artefact can be promoted from staging to production unchanged.
RUN npm run build

# ---------------------------------------------------------------------------------------------------------------------
FROM node:24-alpine AS web
WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# Run as a non-root user that owns nothing it does not need.
RUN addgroup --system --gid 10001 nodejs \
 && adduser --system --uid 10001 --ingroup nodejs nextjs

COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

USER nextjs
EXPOSE 3000

# The health endpoint reports the database too, so an unhealthy container is one that cannot answer
# for the pipeline rather than merely one that has stopped serving.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]

# ---------------------------------------------------------------------------------------------------------------------
FROM node:24-alpine AS worker
WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 10001 nodejs \
 && adduser --system --uid 10001 --ingroup nodejs worker

# Workers and CLIs run TypeScript directly, so this target keeps the full dependency tree and source.
COPY --from=deps --chown=nodejs:nodejs /app/node_modules ./node_modules
COPY --chown=nodejs:nodejs . .

# The file email provider writes here. The source tree above is read-only to the worker on purpose,
# so the one directory it writes to is created and owned separately (compose mounts a volume on it).
RUN mkdir -p /app/outbox && chown worker:nodejs /app/outbox

USER worker

# Overridden per service in compose; the default is the matching pipeline worker.
CMD ["npx", "tsx", "workers/signal-pipeline.worker.ts"]
