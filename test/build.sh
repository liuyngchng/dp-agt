#!/usr/bin/env bash
# 网络连通性测试镜像构建脚本（离线导出）
#
# 构建 net-test:latest 测试镜像，导出为镜像归档 tar.gz，并打包部署脚本
# （deploy.sh / deploy-test.sh / deploy-host.sh）为 tar.gz，
# 便于拷贝到内网离线环境使用。
#
# 用法:
#   ./test/build.sh                                   # 无代理构建
#   ./test/build.sh http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890
#
# 产物（输出到项目根目录）:
#   net-test.latest.<ts>.tar.gz     镜像归档，内网执行 docker load -i 导入
#   net-test-deploy.<ts>.tar.gz     部署脚本包
set -euo pipefail

BUILD_START=$(date +%s)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJ_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

IMAGE="${NETTEST_IMAGE:-net-test:latest}"
IMAGE_BASENAME="${IMAGE//:/.}"          # net-test.latest
EXPORT_TS="$(date +%Y%m%d%H%M%S)"
OUT_DIR="$PROJ_ROOT"

usage() {
  cat <<'EOF'
用法: ./test/build.sh [proxy...]

代理参数（可选，仅构建时使用，不写入镜像）:
  http_proxy=<url>        设置 HTTP 代理
  https_proxy=<url>       设置 HTTPS 代理
  no_proxy=<url>          设置不走代理的地址列表

示例:
  ./test/build.sh http_proxy=http://127.0.0.1:7890
EOF
}

HTTP_PROXY_VAL=""
HTTPS_PROXY_VAL=""
NO_PROXY_VAL=""

for arg in "$@"; do
  case "$arg" in
    http_proxy=*|HTTP_PROXY=*)   HTTP_PROXY_VAL="${arg#*=}" ;;
    https_proxy=*|HTTPS_PROXY=*) HTTPS_PROXY_VAL="${arg#*=}" ;;
    no_proxy=*|NO_PROXY=*)       NO_PROXY_VAL="${arg#*=}" ;;
    -h|--help|help)              usage; exit 0 ;;
    *)                           echo "WARNING: 未知参数 '$arg'，已忽略（-h 查看用法）" ;;
  esac
done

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

echo "============================================"
echo " Building $IMAGE"
echo "============================================"
if [[ -n "$HTTP_PROXY_VAL" || -n "$HTTPS_PROXY_VAL" ]]; then
  echo " 代理 (仅构建时): http=$HTTP_PROXY_VAL https=$HTTPS_PROXY_VAL no_proxy=$NO_PROXY_VAL"
fi
echo ""

# 检查本地基础镜像
if ! docker image inspect ubuntu:24.04 >/dev/null 2>&1; then
  echo "ERROR: 本地缺少 ubuntu:24.04 基础镜像，请先拉取: docker pull ubuntu:24.04" >&2
  exit 1
fi

DOCKER_BUILD_ARGS=()
if [[ -n "$HTTP_PROXY_VAL" || -n "$HTTPS_PROXY_VAL" ]]; then
  DOCKER_BUILD_ARGS=(
    --build-arg "HTTP_PROXY=$HTTP_PROXY_VAL"
    --build-arg "HTTPS_PROXY=$HTTPS_PROXY_VAL"
    --build-arg "NO_PROXY=$NO_PROXY_VAL"
  )
fi

echo "=== Docker build ==="
docker build \
  "${DOCKER_BUILD_ARGS[@]}" \
  -t "$IMAGE" \
  -f "$SCRIPT_DIR/Dockerfile.test" \
  "$SCRIPT_DIR"

# ---- 清理 dangling 镜像 + build 缓存 ----
# 反复构建同名 net-test:latest 时，旧镜像层会变成 dangling image，构建缓存也会
# 持续膨胀，这里统一清理（与 build/build.sh 保持一致）。
echo ""
echo "=== 清理 dangling 镜像与构建缓存 ==="
docker image prune -f --filter "dangling=true" || true
docker builder prune -f --max-storage 2GB || true

# ---- 清理历史导出产物 ----
echo ""
echo "=== 清理历史导出产物 ==="
find "$OUT_DIR" -maxdepth 1 -type f \
  \( -name "${IMAGE_BASENAME}.*.tar.gz" -o -name "net-test-deploy.*.tar.gz" \) \
  -delete -print || true

# ---- 导出镜像 ----
TAR_GZ_FILE="$OUT_DIR/${IMAGE_BASENAME}.${EXPORT_TS}.tar.gz"

echo ""
echo "=== 导出 Docker 镜像 ==="
echo "[export] docker save $IMAGE | gzip -> $TAR_GZ_FILE"
docker save "$IMAGE" | gzip > "$TAR_GZ_FILE"
ls -lh "$TAR_GZ_FILE"

# ---- 打包部署脚本 ----
DEPLOY_BASENAME="net-test-deploy"
DEPLOY_FILE="$OUT_DIR/${DEPLOY_BASENAME}.${EXPORT_TS}.tar.gz"

echo ""
echo "=== 打包部署脚本 ==="
tar -czf "$DEPLOY_FILE" \
  -C "$SCRIPT_DIR" \
  deploy.sh \
  deploy-test.sh \
  deploy-host.sh \
  README.md
ls -lh "$DEPLOY_FILE"

BUILD_ELAPSED=$(( $(date +%s) - BUILD_START ))
echo "============================================"
echo " Build complete: $IMAGE"
printf " 总耗时: %dm %ds\n" $(( BUILD_ELAPSED / 60 )) $(( BUILD_ELAPSED % 60 ))
echo "============================================"
echo ""
echo "离线内网使用步骤:"
echo ""
echo "  1. 拷贝两个归档到内网机器:"
echo "     ${TAR_GZ_FILE}"
echo "     ${DEPLOY_FILE}"
echo ""
echo "  2. 内网解压部署脚本包，并导入镜像:"
echo "     tar -xzf $(basename "$DEPLOY_FILE") -C test/"
echo "     docker load -i ${IMAGE_BASENAME}.${EXPORT_TS}.tar.gz"
echo ""
echo "  3. 启动探针容器:"
echo "     ./test/deploy.sh up        # 默认 bridge"
echo "     ./test/deploy-test.sh up   # 自定义 test_net"
echo "     ./test/deploy-host.sh up   # host 模式"
echo ""
