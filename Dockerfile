FROM node:24.22.3-bookworm-slim
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN SCARF_ANALYTICS=false npm ci --no-audit --no-fund
COPY apps apps
COPY scripts scripts
RUN npm run build && chown -R node:node /app/apps/web/.next
USER node
