# 17-tool hosted build. Run from the repo root:
#   docker build -f deploy/Dockerfile -t dolores-mcp-hosted .
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production \
    DOLORES_MCP_CACHE_DIR=/app/.cache \
    DOLORES_MCP_BUNDLE_PATH=/app/data/usage-catalog.json \
    DOLORES_MCP_USAGE_PATH=/app/data/usage.json \
    DOLORES_MCP_EMBEDDINGS=local \
    PORT=8787
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY --chown=node:node tsconfig.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node deploy/gateway.mjs ./deploy/gateway.mjs
COPY --chown=node:node data/usage-catalog.json data/usage.json data/usage-mpp.raw.json ./data/
COPY --chown=node:node data/usage ./data/usage
RUN npm run warm && chown -R node:node /app/.cache
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "deploy/gateway.mjs"]
