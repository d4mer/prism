FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /app
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN pnpm install --frozen-lockfile
COPY packages packages
RUN pnpm -r build
RUN pnpm --filter @prism/server deploy --prod --legacy /deploy/server

FROM node:22-alpine AS runtime
# GIT_AUTOCOMMIT shells out to git (issue #21). Alpine ships none, and a bare
# container also lacks a committer identity and trips git's dubious-ownership
# check on bind-mounted bundles — cover all three here. The wildcard
# safe.directory is acceptable in a single-purpose container whose only
# writable tree is the bundle.
RUN apk add --no-cache git \
 && git config --system --add safe.directory '*' \
 && git config --system user.name "prism" \
 && git config --system user.email "prism@localhost"
WORKDIR /app
COPY --from=build /deploy/server server
COPY --from=build /app/packages/web/dist web/dist

ENV NODE_ENV=production BUNDLE_ROOT=/bundle PORT=3800
EXPOSE 3800
VOLUME /bundle

# Operator commands (`prism reindex`, `prism maintain`) run inside the
# container:
#   docker compose exec prism node server/bin/prism reindex /bundle
# This matters because the server runs as root and owns the bundle's .prism/
# folder, so the same command on the host fails with EACCES. Profile
# management: `docker compose exec prism node server/dist/profiles-cli.js`.

# PRISM-49: lets `docker compose up` and `docker ps` report real readiness
# (AC1 — "reachable in a browser") instead of only "container is running".
# Uses node's own http client rather than curl/wget, neither of which ships
# on node:alpine by default.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3800)+'/', r => process.exit(r.statusCode < 500 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "server/dist/index.js"]
