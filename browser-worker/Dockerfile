# browser-worker/Dockerfile - 独立 headless Chromium worker（可选 sidecar）
# 构建上下文为仓库根（CI docker-build.yml 的 context: .），以便直接复用平台统一出站安全模块，不重复维护 IP 校验代码。
FROM node:22-slim

# 国内网络:apt 源换清华镜像,避免 deb.debian.org 拉取较慢
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g; s|security.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list 2>/dev/null || true \
 && apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-noto-cjk ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./package.json
COPY lib/core/outbound-http.js ./lib/core/outbound-http.js
COPY browser-worker/server.mjs browser-worker/egress-proxy.mjs ./browser-worker/

ENV NODE_ENV=production \
    PORT=8201 \
    CHROME_PATH=/usr/bin/chromium

USER node
EXPOSE 8201

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8201/health').then(r=>r.json()).then(j=>process.exit(j.connected?0:1)).catch(()=>process.exit(1))"

CMD ["node", "browser-worker/server.mjs"]
