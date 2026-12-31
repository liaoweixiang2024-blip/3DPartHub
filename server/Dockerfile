# === Stage 1: Build (install deps + compile native modules) ===
FROM node:24-alpine AS builder

RUN apk update && apk add --no-cache python3 make g++ pkgconfig openssl pixman-dev cairo-dev pango-dev curl

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

# The runtime stage copies /app/static from here. A clean checkout has no tracked
# file under server/static (git keeps no empty directory), and the copy fails
# outright when the directory is missing.
RUN mkdir -p /app/static

COPY . .

# The OCCT STEP importer loads this wasm file relative to occt-import-js.node.cjs
# at runtime. Keep a copy at /app so Docker builds do not miss it.
RUN test -f /app/occt-import-js.wasm || cp node_modules/occt-import-js/dist/occt-import-js.wasm /app/occt-import-js.wasm

# Generate Prisma client
RUN npx prisma generate

# Compile TypeScript for production runtime
RUN npm run build

# Compile prisma seed scripts (outside src/, needs separate step).
# TypeScript 6 refuses to compile named files while a tsconfig is present unless
# --ignoreConfig is given; that also skips the tsconfig `types` entry, so node
# types must be requested explicitly.
RUN npx tsc --ignoreConfig --types node --outDir dist/prisma --rootDir prisma --module ESNext --moduleResolution bundler --target ES2022 --esModuleInterop --strict --resolveJsonModule --skipLibCheck prisma/seed-categories.ts prisma/seed-beize.ts prisma/selection-column-config.ts

# Inject version from git tag (fall back to "dev")
ARG APP_VERSION=dev
RUN echo $APP_VERSION > /app/VERSION

# Drop build-only dependencies after compilation.
RUN npm prune --omit=dev

# === Stage 2: Runtime (no compilers, no -dev headers) ===
FROM node:24-alpine

RUN apk update && apk add --no-cache openssl pixman cairo pango giflib libjpeg-turbo \
    postgresql-client curl \
    su-exec

WORKDIR /app

# Copy production runtime files.
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/prisma ./prisma
COPY --from=builder --chown=node:node /app/occt-import-js.node.cjs ./occt-import-js.node.cjs
COPY --from=builder --chown=node:node /app/occt-import-js.wasm ./occt-import-js.wasm
COPY --from=builder --chown=node:node /app/static ./static
COPY --from=builder --chown=node:node /app/static ./default-static
COPY --from=builder --chown=node:node /app/VERSION ./VERSION
COPY docker-entrypoint.sh ./docker-entrypoint.sh

RUN mkdir -p \
    uploads/.metadata \
    uploads/chunks \
    uploads/batch \
    default-static \
    static/models \
    static/thumbnails \
    static/originals \
    static/drawings \
    static/html-previews \
    static/temp-previews \
    static/ticket-attachments \
    static/inquiry-attachments \
    static/product-wall/previews \
    static/option-images \
    static/selection-assets \
    static/batch \
    static/backups \
    static/logo \
    static/favicon && \
    chmod +x /app/docker-entrypoint.sh && \
    chown -R node:node /app/uploads /app/static /app/default-static

ENV HOME=/home/node

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -fsS http://localhost:8000/api/health/ready || exit 1

CMD ["sh", "/app/docker-entrypoint.sh"]
