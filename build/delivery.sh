#!/usr/bin/env bash
# AI 数字员工 — 交付脚本：导出 Docker 镜像 + 打包部署文件
#
# 用法:
#   ./build/delivery.sh                 # 版本取 package.json
#   ./build/delivery.sh 0.1.0           # 显式指定版本
#   VERSION=0.1.0 ./build/delivery.sh   # 通过环境变量指定版本
#
# 前置条件：已执行 ./build/build.sh 构建出对应版本的镜像。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE_NAME="${IMAGE_NAME:-dp-agt}"

# ── Usage ────────────────────────────────────────────────────────
usage() {
  cat <<'EOF'
用法: ./build/delivery.sh [version]

参数说明:
  version                 镜像版本号（位置参数）
  -h | --help             显示本帮助并退出

说明:
  导出本地已构建的 Docker 镜像为 tar.gz，并打包部署脚本/配置文件。
  请先执行 ./build/build.sh 构建镜像。
EOF
}

# ── 参数解析 ────────────────────────────────────────────────────
TAG_VERSION=""
for arg in "$@"; do
  case "$arg" in
    -h|--help|help) usage; exit 0 ;;
    -*)             echo "WARNING: 未知参数 '$arg'，已忽略（用 -h 查看用法）" ;;
    *)              TAG_VERSION="$arg" ;;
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

FULL_TAG="${IMAGE_NAME}:${TAG_VERSION}"

# 校验镜像存在
if ! docker image inspect "$FULL_TAG" >/dev/null 2>&1; then
  echo "ERROR: 镜像 $FULL_TAG 不存在，请先执行 ./build/build.sh $TAG_VERSION" >&2
  exit 1
fi

# ---- 导出镜像到 tar + tar.gz ----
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

echo ""
echo "============================================"
echo " 交付完成: ${FULL_TAG}"
echo " 镜像归档: ${TAR_GZ_FILE}"
echo " 部署包:   ${BUILD_DEPLOY_FILE}"
echo "============================================"
