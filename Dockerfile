# syntax=docker/dockerfile:1.6

# --- stage 1: build the wrapper (runs natively on the builder arch — no QEMU) ---
# dist/ and node_modules are pure JS (no native deps), so building once on the
# host arch and copying into each per-arch runtime stage is safe and avoids the
# arm64-under-QEMU "illegal instruction" crash during pnpm install.
FROM --platform=$BUILDPLATFORM node:26-alpine AS build
WORKDIR /app
# Node 25+ no longer bundles corepack; install it to keep using the pnpm pinned in packageManager.
RUN npm install -g corepack && corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src/ ./src/
RUN pnpm run build && pnpm prune --prod

# --- stage 2: minimal runtime ---
FROM node:26-alpine
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json

ENV NODE_ENV=production \
    BEACONIFY_PORT=9099 \
    DISCOVERY_PORT=9099

EXPOSE 9099 9099/udp

# Unprivileged user (uid 1000) shipped with the node image. The app files stay
# root-owned: the process only reads them and writes nothing to disk.
USER node

CMD ["node", "dist/index.js"]
