FROM node:20-alpine

ENV NODE_ENV=production \
    PORT=3789 \
    TZ=Asia/Shanghai

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src
COPY public ./public

RUN apk add --no-cache tzdata \
    && mkdir -p /app/data \
    && chown -R node:node /app

USER node

EXPOSE 3789

VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3789) + '/api/settings').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
