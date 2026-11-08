# syntax=docker/dockerfile:1

# Node 22 is a floor, not a preference: node:sqlite (the default storage
# driver) and the test runner's glob support both need it.
FROM node:22-bookworm-slim AS build
WORKDIR /app

# Dependencies first, so a source change does not reinstall them.
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && cp -R node_modules /runtime_modules && npm ci

COPY tsconfig.json ./
COPY src ./src
COPY tests ./tests
RUN npx tsc

# Tests run in the image that will ship, against the compiled output, so
# a build cannot pass while the suite is red.
RUN cp tests/helpers/*.js dist/tests/helpers/ \
 && TOOL_TIMEOUT_MS=1500 node --test --no-warnings "dist/tests/**/*.test.js"

# ---

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Unprivileged, and the data directory is owned by it: the SQLite file,
# the JSON snapshot and the speech cache are all written at runtime.
RUN mkdir -p /app/.data && chown -R node:node /app

COPY --from=build /runtime_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
COPY package.json ./

USER node
EXPOSE 3000

# API_TOKEN has no default on purpose — the server refuses to start
# without one, which is the behaviour that makes an unset variable
# unable to open the API.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/src/server.js"]
