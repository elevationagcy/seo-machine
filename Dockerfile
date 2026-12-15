# One image for the api and worker services (docker-compose.yml picks the command).
# Build:  docker compose --env-file /opt/seo/secrets.env build

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/kernel/package.json packages/kernel/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
COPY legacy/artifact/src ./legacy/artifact/src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages/kernel/package.json /app/packages/kernel/package.json
COPY --from=build --chown=node:node /app/packages/kernel/dist /app/packages/kernel/dist
COPY --from=build --chown=node:node /app/apps/server/package.json /app/apps/server/package.json
COPY --from=build --chown=node:node /app/apps/server/dist /app/apps/server/dist
COPY --from=build --chown=node:node /app/apps/web/dist /app/apps/web/dist
COPY --chown=node:node config/owner.yaml /app/config/owner.yaml
COPY --chown=node:node legacy/data /app/legacy/data
USER node
EXPOSE 3411
CMD ["node", "apps/server/dist/api.js"]
