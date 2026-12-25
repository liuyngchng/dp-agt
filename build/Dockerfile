# ============================================================================
# Stage 1 - build TypeScript from local source
# ============================================================================
FROM ubuntu:24.04 AS builder

ARG HTTP_PROXY=""
ARG HTTPS_PROXY=""
ARG NO_PROXY=""
ARG http_proxy="$HTTP_PROXY"
ARG https_proxy="$HTTPS_PROXY"
ARG no_proxy="$NO_PROXY"

RUN if [ -n "$HTTP_PROXY" ]; then \
        echo 'Acquire::http::Proxy "'$HTTP_PROXY'";' > /etc/apt/apt.conf.d/01proxy; \
    fi; \
    if [ -n "$HTTPS_PROXY" ]; then \
        echo 'Acquire::https::Proxy "'$HTTPS_PROXY'";' >> /etc/apt/apt.conf.d/01proxy; \
    fi

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils \
    && rm -f /etc/apt/apt.conf.d/01proxy

# Node.js from local tarball
COPY deploy/node-v22.23.2-linux-x64.tar.xz /tmp/
RUN tar -xJf /tmp/node-v22.23.2-linux-x64.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node-v22.23.2-linux-x64.tar.xz

WORKDIR /build
COPY package.json tsconfig.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm install --no-audit --no-fund
COPY src/ src/
RUN npm run build:all

# ============================================================================
# Stage 2 - final runtime image
# ============================================================================
FROM ubuntu:24.04

ARG HTTP_PROXY=""
ARG HTTPS_PROXY=""
ARG NO_PROXY=""
ARG http_proxy="$HTTP_PROXY"
ARG https_proxy="$HTTPS_PROXY"
ARG no_proxy="$NO_PROXY"

RUN if [ -n "$HTTP_PROXY" ]; then \
        echo 'Acquire::http::Proxy "'$HTTP_PROXY'";' > /etc/apt/apt.conf.d/01proxy; \
    fi; \
    if [ -n "$HTTPS_PROXY" ]; then \
        echo 'Acquire::https::Proxy "'$HTTPS_PROXY'";' >> /etc/apt/apt.conf.d/01proxy; \
    fi

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=Asia/Shanghai

# ---- System dependencies ----
# file/xxd/zip/wget 供 Agent 的 shell 使用：判断 PDF/DOC/DOCX 真实格式
# （magic bytes），十六进制查看，以及操作 zip 类格式（docx/xmind 本质是 zip）。
# 注：PDF 文本/页数解析一律走 doc-util 接口（支持扫描版 OCR），故不装 poppler-utils；
#     临时脚本可用镜像内已有的 node 或 python3。
# ping/telnet/ps/netstat/nslookup 供 Agent 排查网络连通性、DNS 与进程状态。
# nc(端口探测)、openssl(证书/哈希)、7z(解 rar/7z)、uchardet(中文编码检测)、lsof(端口/文件占用)。
# 不装 git：本系统是文档流程处理，Agent 不做代码开发，无需版本控制命令。
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    dnsutils \
    file \
    iputils-ping \
    jq \
    lsof \
    net-tools \
    netcat-openbsd \
    openssl \
    p7zip-full \
    procps \
    python3 \
    ripgrep \
    sqlite3 \
    telnet \
    uchardet \
    unzip \
    vim-tiny \
    wget \
    xxd \
    xz-utils \
    zip \
    && rm -f /etc/apt/apt.conf.d/01proxy

# ---- Node.js ----
COPY deploy/node-v22.23.2-linux-x64.tar.xz /tmp/
RUN tar -xJf /tmp/node-v22.23.2-linux-x64.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node-v22.23.2-linux-x64.tar.xz

# ---- Runtime user ----
RUN userdel -r ubuntu 2>/dev/null || true \
    && useradd -r -m -d /home/agent -u 1000 -s /bin/bash agent

# 容器可能以任意 HOST_UID/HOST_GID 运行（deploy.sh --user $HOST_UID），
# 而 /home/agent 是 useradd 按 uid 1000 创建的 700 目录、.bashrc 属主也是 1000。
# 其它 uid 的进程 source /home/agent/.bashrc 时就会报 Permission denied
# （会话记录里每条 shell 都带 /bin/bash: /home/agent/.bashrc: Permission denied）。
# 把 home 与 shell 配置放开为 world-readable，消除噪声。
RUN chmod 755 /home/agent \
    && chmod 644 /home/agent/.bashrc /home/agent/.profile /home/agent/.bash_logout 2>/dev/null || true

USER agent
ENV HOME=/home/agent

# ---- Claude Code CLI ----
# When build.sh finds a host-installed claude binary, it copies it into
# deploy/claude-code/ and sets CLAUDE_CODE_OFFLINE=1 — offline install.
# Otherwise falls back to `npm install -g`.
ARG CLAUDE_CODE_OFFLINE=""
COPY --chown=agent:agent deploy/claude-code/ /tmp/claude-code/

# Offline path: use the host-provided binary
RUN if [ -n "$CLAUDE_CODE_OFFLINE" ] && [ -f /tmp/claude-code/claude ]; then \
      echo "Installing Claude Code CLI from local binary"; \
      mkdir -p /home/agent/.local/bin; \
      cp /tmp/claude-code/claude /home/agent/.local/bin/claude; \
      chmod +x /home/agent/.local/bin/claude; \
    fi

# Online fallback
RUN --mount=type=cache,target=/home/agent/.npm,uid=1000,gid=1000 \
    if [ -z "$CLAUDE_CODE_OFFLINE" ] || [ ! -f /tmp/claude-code/claude ]; then \
      echo "Claude Code CLI local binary not found, falling back to npm install"; \
      npm set prefix /home/agent/.local; \
      npm install -g @anthropic-ai/claude-code \
        --fetch-retries=5 \
        --fetch-retry-mintimeout=20000 \
        --fetch-retry-maxtimeout=120000 \
        --fetch-timeout=600000 \
        --no-audit \
        --no-fund; \
    fi

RUN rm -rf /tmp/claude-code

ENV PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin

# ---- App ----
WORKDIR /app
# dist/ 与 web/ 不再打入镜像：两者由 compose/deploy.sh 的 bind mount 从宿主机
# 挂载到 /app/dist、/app/web（deploy.sh up 会强制检查宿主机目录存在且非空）。
# 镜像内只保留 node_modules / package.json / prompts / assets 等不随日常改动变化的内容。
COPY --chown=agent:agent --from=builder /build/node_modules/ /app/node_modules/
COPY --chown=agent:agent package.json tsconfig.json /app/
COPY --chown=agent:agent prompts/ /app/prompts/

# /app/prompts 会被模板上传接口 rmSync 后重建，且容器可能以任意 HOST_UID 运行
# （deploy.sh 的 --user $HOST_UID）。删除目录项还需要父目录 /app 的写权限，
# 因此 /app 与 /app/prompts 都需任意 uid 可写（与 /app/runtime 的 777 同理）。
RUN chmod 777 /app && chmod -R 777 /app/prompts

# ---- 第2类静态资源（镜像内，不依赖宿主机挂载） ----
# mock.json 为模拟数据，打进镜像。该文件不在 git 中（.gitignore 忽略），
# 构建前由 build.sh 兜底：缺失时生成脱敏占位，保证本 COPY 一定成功。
COPY --chown=agent:agent data/cfg.csv.template data/mock.json /app/assets/

# ---- 运行时工作目录（第3类：tasks/ + claude-config/，纯容器内 ephemeral） ----
# chmod 777 是因为 run.sh 通过 --user $HOST_UID 启动，UID 不固定
RUN mkdir -p /app/runtime && chmod 777 /app/runtime

# ---- HTTPS certs ----
# 证书由 build.sh 生成，直接打入镜像（不依赖宿主机挂载），chmod 644 保证任意 uid 可读
COPY --chown=agent:agent deploy/certs/ /app/deploy/certs/
RUN chmod 644 /app/deploy/certs/cert.pem /app/deploy/certs/key.pem

# ---- Runtime ----
WORKDIR /app
EXPOSE 20001 20002

ENV DATA_DIR=/app/data

CMD ["node", "dist/index.js"]