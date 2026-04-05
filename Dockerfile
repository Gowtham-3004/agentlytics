# ── Stage 1: Build the React UI ──────────────────────────────────────────────
FROM node:22-alpine AS ui-builder

WORKDIR /app/ui

COPY ui/package*.json ./
RUN npm ci

COPY ui/ ./
RUN npm run build

# ── Stage 2: Production server ────────────────────────────────────────────────
FROM node:22-alpine AS server

# Install OS-level packages needed by better-sqlite3 native binding
RUN apk add --no-cache python3 make g++

WORKDIR /app

# Install production dependencies only
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application source
COPY index.js server.js cache.js relay-server.js relay-client.js \
     mcp-server.js pricing.js pricing.json share-image.js \
     logger.js validation.js ./

COPY editors/ ./editors/

# Copy compiled UI from stage 1
COPY --from=ui-builder /app/ui/dist ./public/

# Runtime configuration
ENV NODE_ENV=production \
    PORT=4637 \
    LOG_LEVEL=info

EXPOSE 4637

# Health check — calls the /api/health endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:${PORT}/api/health | grep -q '"status":"ok"' || exit 1

# Run as non-root for security
RUN addgroup -S agentlytics && adduser -S -G agentlytics agentlytics
USER agentlytics

CMD ["node", "index.js"]
