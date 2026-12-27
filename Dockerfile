# Vinted MCP over HTTP. Run it with compose.yaml.

FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Exactly the versions in package-lock.json.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run bundle && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:26-bookworm-slim
ENV NODE_ENV=production \
    VINTED_MCP_TRANSPORT=http \
    VINTED_MCP_HOST=0.0.0.0 \
    VINTED_MCP_PORT=3001 \
    VINTED_MCP_ENABLE_LEGACY_SSE=false
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE.md ./
USER node
EXPOSE 3001
CMD ["node", "dist/bundle.js"]
