# syntax=docker/dockerfile:1
# ---- 构建阶段:Rust 编译平台主程序 ----
FROM rust:1-bookworm AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked --bin tools-center

# ---- 运行阶段 ----
FROM node:22-bookworm-slim

# 平台本体已是 Rust 静态二进制；Node 仅作为被托管工具(templates/*/server.mjs 等)的运行时保留。
# zip 解压 + Git 导入支持 + Python3/PyYAML（供 manifest.runtime=python 工具与看板 preflight 门禁使用）
# 国内网络:apt 源换清华镜像,避免 deb.debian.org 拉取极慢(可选:注释掉即用官方源)
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g; s|security.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list 2>/dev/null || true \
 && apt-get update && apt-get install -y --no-install-recommends unzip git python3 python3-yaml openssh-client ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /build/target/release/tools-center /usr/local/bin/tools-center
COPY public ./public
# 过渡兼容层：仅旧 JS 工具（NAS 已部署副本）相对导入 ../../lib/sdk.js 与 ../../lib/core/outbound-http.js 时需要，
# 平台本体为 Rust、不依赖 Node 或本目录；全部工具迁移完成后随 Node 一起移除。
# lib/package.json 显式声明 "type":"module"，避免依赖 Node 的 .js 语法探测。
COPY lib ./lib
RUN test -s ./lib/sdk.js && test -s ./lib/core/outbound-http.js && test -s ./lib/package.json
# AI 接入规范是 get_guide / MCP resource tc://guide 的运行时依赖，必须随镜像打包。
# .dockerignore 用 docs/* + !docs/AI接口.md 只放行这一个文件，避免把整个 docs/ 带进镜像。
COPY docs/AI接口.md ./docs/AI接口.md
RUN test -s ./docs/AI接口.md

ENV PORT=8080

# 注意:不再声明 VOLUME。此前 VOLUME ["/app/tools","/app/data"] 与本机 docker compose
# Recreate 的 bind mount 冲突,导致重建后挂载回退/匿名卷接管、宿主目录被波及(2026-08-05 事故)。
# 数据目录统一由 compose 显式 bind mount(见 docker-compose.local.yml),这里不重复声明。

EXPOSE 8080

# 默认以非 root 运行(更安全);宿主挂载卷需要写权限时,
# 在 compose/run 里用 user: root 覆盖(家庭内网部署的常见做法,见 docker-compose.yml)
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/tools-center", "--health"]

CMD ["/usr/local/bin/tools-center"]
