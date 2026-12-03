#!/usr/bin/env bash
# AI 数字员工 Docker 镜像构建脚本
set -euo pipefail

# ---------------------------------------------------------------------------
# Usage:
#   ./build.sh                                    # 无代理构建
#   ./build.sh http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890
#   VERSION=0.1.0 ./build.sh                      # 通过环境变量指定版本
# ---------------------------------------------------------------------------

BUILD_START=$(date +%s)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE_NAME="${IMAGE_NAME:-dp-agt}"

# ── Usage ────────────────────────────────────────────────────────
usage() {
  cat <<'EOF'
用法: ./build.sh [version] [proxy...]

参数说明:
  version                 镜像版本号（位置参数）
  -h | --help             显示本帮助并退出

代理参数（可选，不带 = 时继承环境变量，仅构建时使用，不写入镜像）:
  http_proxy=<url>        设置 HTTP 代理
  https_proxy=<url>       设置 HTTPS 代理
  no_proxy=<url>          设置不走代理的地址列表

示例:
  ./build.sh 0.1.0 http_proxy=http://127.0.0.1:7890
  VERSION=0.1.0 ./build.sh
EOF
}

# ── 参数解析 ────────────────────────────────────────────────────
TAG_VERSION=""
HTTP_PROXY_VAL=""
HTTPS_PROXY_VAL=""
NO_PROXY_VAL=""

for arg in "$@"; do
  case "$arg" in
    http_proxy=*|HTTP_PROXY=*)        HTTP_PROXY_VAL="${arg#*=}" ;;
    https_proxy=*|HTTPS_PROXY=*)      HTTPS_PROXY_VAL="${arg#*=}" ;;
    no_proxy=*|NO_PROXY=*)            NO_PROXY_VAL="${arg#*=}" ;;
    -h|--help|help)                   usage; exit 0 ;;
    -*)                               echo "WARNING: 未知参数 '$arg'，已忽略（用 -h 查看用法）" ;;
    *)                                TAG_VERSION="$arg" ;;
  esac
done

# Resolve version: $VERSION env > positional arg > package.json > "0.1.0"
if [ -z "$TAG_VERSION" ]; then
  if [ -n "${VERSION:-}" ]; then
    TAG_VERSION="$VERSION"
  else
    PKG_JSON="$PROJECT_ROOT/package.json"
    if [ -f "$PKG_JSON" ] && command -v node &>/dev/null; then
      TAG_VERSION=$(node -e "process.stdout.write(require('$PKG_JSON').version)" 2>/dev/null) || true
    fi
    TAG_VERSION="${TAG_VERSION:-0.1.0}"
  fi
fi

# 不带 = 时继承环境变量
HTTP_PROXY_VAL="${HTTP_PROXY_VAL:-${HTTP_PROXY:-${http_proxy:-}}}"
HTTPS_PROXY_VAL="${HTTPS_PROXY_VAL:-${HTTPS_PROXY:-${https_proxy:-}}}"
NO_PROXY_VAL="${NO_PROXY_VAL:-${NO_PROXY:-${no_proxy:-}}}"

# 自动补全 scheme（裸 IP:端口 → http://IP:端口）
add_scheme() {
  local v="$1"
  [[ -z "$v" || "$v" == *"://"* ]] && { printf '%s' "$v"; return; }
  printf 'http://%s' "$v"
}
HTTP_PROXY_VAL="$(add_scheme "$HTTP_PROXY_VAL")"
HTTPS_PROXY_VAL="$(add_scheme "$HTTPS_PROXY_VAL")"

FULL_TAG="${IMAGE_NAME}:${TAG_VERSION}"

echo "============================================"
echo " Building ${FULL_TAG}"
echo "============================================"
if [[ -n "$HTTP_PROXY_VAL" || -n "$HTTPS_PROXY_VAL" ]]; then
  echo " 代理 (仅构建时): http=$HTTP_PROXY_VAL https=$HTTPS_PROXY_VAL no_proxy=$NO_PROXY_VAL"
fi
echo ""

# ---- 清理根目录历史导出产物（docker build 前，避免大 tar 进入 build context） ----
# 只删项目根目录一层（-maxdepth 1）。子目录里的依赖包（deploy/node-*.tar.xz 等
# Dockerfile 需要）不受影响。
echo "[prebuild] 清理根目录历史导出产物 (*.tar / *.tar.gz)"
find "$PROJECT_ROOT" -maxdepth 1 -type f \
  \( -name '*.tar' -o -name '*.tar.gz' \) \
  -delete -print || true
echo ""

# ---- 预创建运行时目录（build 阶段，避免部署到服务器时踩权限坑） ----
# 控制面 / runner 的 bind mount 源目录（data/{logs,memory,claude-config}）若不存在，
# docker-compose / docker run 会用 root 自动创建，容器内以 HOST_UID（非 root）运行
# 时写入报 EACCES。这里统一 mkdir，让目录在打包/克隆阶段就存在。
echo "[prebuild] 确保运行时目录存在 (data/{logs,memory,claude-config})"
mkdir -p "$PROJECT_ROOT/data/logs" \
         "$PROJECT_ROOT/data/memory" \
         "$PROJECT_ROOT/data/claude-config"
echo ""

# ---- Docker build args (ARG, not ENV — 不写入最终镜像) ----
DOCKER_BUILD_ARGS=()
if [[ -n "$HTTP_PROXY_VAL" || -n "$HTTPS_PROXY_VAL" ]]; then
  DOCKER_BUILD_ARGS=(
    --build-arg "HTTP_PROXY=$HTTP_PROXY_VAL"
    --build-arg "HTTPS_PROXY=$HTTPS_PROXY_VAL"
    --build-arg "NO_PROXY=$NO_PROXY_VAL"
  )
fi

# ---- prepare deploy/ (项目根目录，Docker build context) ----
rm -rf "$PROJECT_ROOT/deploy"
mkdir -p "$PROJECT_ROOT/deploy/claude-code" "$PROJECT_ROOT/deploy/certs"

# ---- Node.js tarball ----
NODE_TARBALL="node-v22.23.2-linux-x64.tar.xz"
NODE_TARBALL_PATH="$PROJECT_ROOT/deploy/$NODE_TARBALL"

# 若本地缓存目录已有该 tarball 则复用，否则联网下载
NODE_CACHE_DIR="${NODE_CACHE_DIR:-$HOME/.cache/ai-worker}"
if [ -f "$NODE_CACHE_DIR/$NODE_TARBALL" ]; then
  cp "$NODE_CACHE_DIR/$NODE_TARBALL" "$NODE_TARBALL_PATH"
  echo "[build] Node.js 从本地缓存复用"
else
  echo "[build] 下载 Node.js v22.23.2..."
  # 导出代理供 curl 使用（仅本次 shell 进程）
  if [[ -n "$HTTP_PROXY_VAL" ]]; then
    export http_proxy="$HTTP_PROXY_VAL" https_proxy="$HTTPS_PROXY_VAL"
  fi
  mkdir -p "$NODE_CACHE_DIR"
  curl -sSL "https://nodejs.org/dist/v22.23.2/$NODE_TARBALL" -o "$NODE_TARBALL_PATH"
  cp "$NODE_TARBALL_PATH" "$NODE_CACHE_DIR/$NODE_TARBALL"
  echo "[build] Node.js 已缓存到 $NODE_CACHE_DIR"
fi

# ---- Claude Code CLI local binary sync ----
CLAUDE_CODE_STAGING="$PROJECT_ROOT/deploy/claude-code"
CLAUDE_CODE_SRC=""
for candidate in \
  "$(command -v claude 2>/dev/null)" \
  "/home/linuxbrew/.linuxbrew/lib/node_modules/@anthropic-ai/claude-code/bin/claude" \
  "$HOME/.local/bin/claude" \
  "$HOME/.npm-global/bin/claude" \
  "/home/rdcli/.npm-global/bin/claude"; do
  if [[ -n "$candidate" && -f "$candidate" ]]; then
    CLAUDE_CODE_SRC="$candidate"
    break
  fi
done

if [[ -n "$CLAUDE_CODE_SRC" ]]; then
  mkdir -p "$CLAUDE_CODE_STAGING"
  cp -f "$CLAUDE_CODE_SRC" "$CLAUDE_CODE_STAGING/claude"
  chmod +x "$CLAUDE_CODE_STAGING/claude"
  echo "[build] Claude Code CLI 已本地化 ($(du -h "$CLAUDE_CODE_STAGING/claude" | cut -f1))"
  DOCKER_BUILD_ARGS+=(--build-arg "CLAUDE_CODE_OFFLINE=1")
else
  echo "[build] 未找到本地 claude，将回退到镜像内 npm install -g（需联网）"
  mkdir -p "$CLAUDE_CODE_STAGING"
  touch "$CLAUDE_CODE_STAGING/.gitkeep"
fi

# ---- HTTPS certs ----
# 自签名证书，生成一次后复用（与 doc_util 的 gen_cert.sh 参数一致）
# 服务强制 HTTPS，证书必须存在；缺少 openssl 时直接报错退出。
CERTS_DIR="$PROJECT_ROOT/deploy/certs"
CERT_FILE="$CERTS_DIR/cert.pem"
KEY_FILE="$CERTS_DIR/key.pem"

if [[ ! -f "$CERT_FILE" || ! -f "$KEY_FILE" ]]; then
  if ! command -v openssl &>/dev/null; then
    echo "[build] ERROR: 未找到 openssl，无法生成 HTTPS 证书（服务强制 HTTPS）" >&2
    exit 1
  fi
  echo "[build] 生成自签名 HTTPS 证书 (RSA-2048, 10年)"
  openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
    -keyout "$KEY_FILE" \
    -out "$CERT_FILE" \
    -subj "/C=CN/O=AI数字员工/CN=localhost" \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" 2>/dev/null
fi

echo "[build] HTTPS 证书已就绪"

# ---- Docker build ----
echo ""
echo "=== Docker build ==="

# 检查本地基础镜像
if ! docker image inspect ubuntu:24.04 >/dev/null 2>&1; then
  echo "ERROR: 本地缺少 ubuntu:24.04 基础镜像，请先拉取: docker pull ubuntu:24.04"
  exit 1
fi

docker buildx build \
    "${DOCKER_BUILD_ARGS[@]+"${DOCKER_BUILD_ARGS[@]}"}" \
    -t "${FULL_TAG}" \
    -f "$SCRIPT_DIR/Dockerfile" \
    --load \
    "$PROJECT_ROOT"

# Remove dangling images + buildx cache
echo ""
echo "=== 清理 dangling 镜像 ==="
docker image prune -f --filter "dangling=true" || true
docker builder prune -f --max-storage 2GB || true

# ---- Export image to tar + tar.gz ----
# 输出到项目根目录，命名：dp-agt.<version>.<timestamp>.tar(.gz)
TAR_BASENAME="${IMAGE_NAME}.${TAG_VERSION}"
TAR_OUT_DIR="$PROJECT_ROOT"
EXPORT_TS="$(date +%Y%m%d%H%M%S)"
TAR_FILE="$TAR_OUT_DIR/${TAR_BASENAME}.${EXPORT_TS}.tar"
TAR_GZ_FILE="${TAR_FILE}.gz"

echo ""
echo "=== 导出 Docker 镜像 ==="
echo "[export] 清理历史 docker image 导出文件 (${IMAGE_NAME}.${TAG_VERSION}.*.tar / .tar.gz)"
find "$TAR_OUT_DIR" -maxdepth 1 -type f \
  \( -name "${IMAGE_NAME}.${TAG_VERSION}.*.tar.gz" -o -name "${IMAGE_NAME}.${TAG_VERSION}.*.tar" \) \
  -delete -print || true

echo "[export] docker save ${FULL_TAG} -> ${TAR_FILE}"
docker save "${FULL_TAG}" -o "$TAR_FILE"
ls -lh "$TAR_FILE"

echo "[export] 生成 tar.gz"
gzip -f "$TAR_FILE"
ls -lh "$TAR_GZ_FILE"

# ---- 打包部署文件（server 部署必需，不含 build.sh/Dockerfile） ----
# deploy.sh 依赖 package.json 读版本号；控制面需 cfg.yml.template 初始化 cfg.yml。
BUILD_DEPLOY_BASENAME="${IMAGE_NAME}-deploy-config.${TAG_VERSION}"
BUILD_DEPLOY_FILE="$TAR_OUT_DIR/${BUILD_DEPLOY_BASENAME}.${EXPORT_TS}.tar.gz"

echo ""
echo "=== 打包部署文件 ==="
echo "[build-pkg] 清理历史部署包 (${IMAGE_NAME}-deploy-config.*.tar.gz)"
find "$TAR_OUT_DIR" -maxdepth 1 -type f -name "${IMAGE_NAME}-deploy-config.*.tar.gz" -delete -print || true

echo "[build-pkg] tar -czf -> ${BUILD_DEPLOY_FILE}"
tar -czf "$BUILD_DEPLOY_FILE" \
  -C "$PROJECT_ROOT" \
  build/deploy.sh \
  build/deploy-host.sh \
  build/compose.control.yml \
  build/compose.runner.yml \
  build/DEPLOY.md \
  data/cfg.yml.template \
  package.json
ls -lh "$BUILD_DEPLOY_FILE"

BUILD_ELAPSED=$(( $(date +%s) - BUILD_START ))
echo "============================================"
echo " Build complete: ${FULL_TAG}"
printf " 总耗时: %dm %ds\n" $(( BUILD_ELAPSED / 60 )) $(( BUILD_ELAPSED % 60 ))
echo "============================================"
echo ""
echo "跨机器集群部署:"
echo ""
echo "  1. 生成 token:       ./build/deploy.sh gen-token"
echo "  2. 控制面服务器:      ./build/deploy.sh up control"
echo "  3. 每台 runner 服务器: ./build/deploy.sh up runner"
echo ""
echo "  多台服务器各跑一个 runner 时，都用默认端口 21001 即可；"
echo "  同一台机器上跑多个 runner 才需要区分端口，例如:"
echo "    RUNNER_PORT=21001 ./build/deploy.sh up runner   # 第一个"
echo "    RUNNER_PORT=21002 ./build/deploy.sh up runner   # 第二个"
echo ""
echo "  详细说明见 ./build/deploy.sh --help  或  README.md"
echo ""
echo " 镜像归档: ${TAR_GZ_FILE}"
echo " 部署包:   ${BUILD_DEPLOY_FILE}"
echo ""
