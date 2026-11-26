# syntax=docker/dockerfile:1
#
#   docker build -t lookalyke .
#   docker run -p 4100:4100 -v lookalyke:/data lookalyke
#
# Two stages: one builds the dashboard and the server with every dependency; the other holds only what runs.

# ---------------------------------------------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------------------------------------------
FROM node:22-slim AS build

# The pnpm version comes from "packageManager" in package.json.
ENV CI=true \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

WORKDIR /repo

# Manifests first, so the install layer is reused until a dependency changes.
# (better-sqlite3 ships a prebuilt binary for linux x64 and arm64, glibc and musl, so no compiler is needed here.
# Which packages may run install scripts is listed under allowBuilds in pnpm-workspace.yaml.)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/server/package.json packages/server/package.json
COPY packages/dashboard/package.json packages/dashboard/package.json
RUN pnpm install --frozen-lockfile

COPY . .
# Typechecks both packages, builds the dashboard, then the server, and copies the dashboard into the server's dist.
RUN pnpm build

# The server package with production dependencies only: dist/, package.json, node_modules/.
RUN pnpm --filter lookalyke deploy --prod /out

# ---------------------------------------------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------------------------------------------
FROM node:22-slim AS run

ENV NODE_ENV=production \
    LOOKALYKE_HOST=0.0.0.0 \
    LOOKALYKE_DATA=/data

WORKDIR /app
COPY --from=build /out /app
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/lookalyke-entrypoint

# `lookalyke` on the PATH for `docker exec <container> lookalyke reset-password you@example.com`.
RUN chmod +x /app/dist/cli.js \
 && ln -s /app/dist/cli.js /usr/local/bin/lookalyke \
 && mkdir -p /data \
 && chown node:node /data

# Mount a persistent volume at /data (-v lookalyke:/data for self-hosting, or a Railway Volume on Railway;
# Railway rejects Dockerfiles that declare VOLUME directly).
EXPOSE 4100

# Sign-in is on by default at 0.0.0.0, so the first visit creates the owner account. The health route needs no sign-in.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.LOOKALYKE_PORT||process.env.PORT||4100)+'/_lookalyke/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# Starts as root only to make /data writable (a Railway volume arrives owned by root), then runs as the node user.
ENTRYPOINT ["lookalyke-entrypoint"]
CMD ["node", "dist/cli.js"]
