# 基础镜像走国内加速源（Docker Hub 直连常被墙）。
# 若你的环境已配置 registry-mirrors，可改回 node:22-alpine。
ARG NODE_IMAGE=docker.m.daocloud.io/library/node:22-alpine
FROM ${NODE_IMAGE}

ENV NODE_ENV=production \
    PORT=3789 \
    TZ=Asia/Shanghai

WORKDIR /app

# 先装依赖（利用 Docker 缓存）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 运行时代码
COPY src ./src
COPY public ./public

# 时区数据 + 数据目录（store.json / downloads 均写在这里）
RUN apk add --no-cache tzdata \
    && mkdir -p /app/data /app/data/downloads \
    && chmod -R a+rX /app \
    && chown -R node:node /app

USER node

EXPOSE 3789

VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3789) + '/login.html').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
