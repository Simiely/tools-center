# syntax=docker/dockerfile:1
# browser-worker/Dockerfile - 独立 headless Chromium worker（可选 sidecar，Rust 实现）
# 构建上下文为仓库根（CI docker-build.yml 的 context: .），复用同一 Cargo 工程。
# ---- 构建阶段 ----
FROM rust:1-bookworm AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked --bin tc-browser-worker

# ---- 运行阶段 ----
FROM debian:bookworm-slim

# 国内网络:apt 源换清华镜像,避免 deb.debian.org 拉取较慢
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g; s|security.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list 2>/dev/null || true \
 && apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-noto-cjk ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -u 10001 tcuser

WORKDIR /app
COPY --from=builder /build/target/release/tc-browser-worker /usr/local/bin/tc-browser-worker

ENV PORT=8201 \
    CHROME_PATH=/usr/bin/chromium

USER tcuser
EXPOSE 8201

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/usr/local/bin/tc-browser-worker", "--health"]

CMD ["/usr/local/bin/tc-browser-worker"]
