FROM node:26-bookworm
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers ASTRO_TELEMETRY_DISABLED=1
WORKDIR /app
COPY package*.json ./
RUN npm ci && npx playwright install --with-deps chromium && chown node:node /app
RUN mkdir -p node_modules/.astro node_modules/.vite && chown node:node node_modules/.astro node_modules/.vite
COPY --chown=node:node astro.config.mjs tsconfig.json ./
COPY --chown=node:node public public
COPY --chown=node:node src src
COPY --chown=node:node admin admin
RUN npm ci --prefix admin
COPY scripts/record-clpr.mjs scripts/
COPY --chown=node:node business/*.mjs business/defaults.json business/
COPY --chown=node:node business/templates business/templates
COPY --chown=node:node business/examples business/examples
USER node
CMD ["node","admin/server.mjs"]
