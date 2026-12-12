#!/usr/bin/env bash
# AI 数字员工 — 交付脚本：导出 Docker 镜像 + 打包部署文件
#
# 用法:
#   ./build/delivery.sh                     # 完整交付：导出镜像 + 部署包（含 web/dist）
#   ./build/delivery.sh overlay [version]   # 增量交付：仅打包 web/ + dist/（日常小改动用）
#
# 前置条件：
#   完整交付需已执行 ./build/build.sh 构建出对应版本的镜像；
#   增量交付只需本地有 web/ 与 dist/（src 改动后先 npm run build:all 或 build.sh 刷新 dist/）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE_NAME="${IMAGE_NAME:-dp-agt}"

# ── Usage ────────────────────────────────────────────────────────
usage() {
  cat <<'EOF'
用法: ./build/delivery.sh [overlay] [version]

模式:
  (默认)  完整交付：docker save 导出镜像 + 打包部署文件（含 web/dist）
  overlay 增量交付：仅打包 web/ + dist/ 目录，用于日常小改动
           在服务器上解压后覆盖同名目录即可（web 刷新生效，dist 重启生效）

参数:
  version  镜像版本号（位置参数）；overlay 模式下仅用于命名产物包

示例:
  ./build/delivery.sh                # 完整交付，版本取 package.json
  ./build/delivery.sh 0.1.0          # 完整交付，显式版本
  ./build/delivery.sh overlay        # 增量交付 web+dist，版本取 package.json
EOF
}

# ── 参数解析 ────────────────────────────────────────────────────
OVERLAY=false
TAG_VERSION=""
for arg in "$@"; do
  case "$arg" in
    overlay)      OVERLAY=true ;;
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

EXPORT_TS="$(date +%Y%m%d%H%M%S)"
TAR_OUT_DIR="$PROJECT_ROOT"

# ────────────────────────────────────────────────────────────────
# 增量交付（overlay）：只打 web/ + dist/，跳过镜像导出
# ────────────────────────────────────────────────────────────────
if [ "$OVERLAY" = true ]; then
  OVERLAY_BASENAME="${IMAGE_NAME}-overlay.${TAG_VERSION}"
  OVERLAY_FILE="$TAR_OUT_DIR/${OVERLAY_BASENAME}.${EXPORT_TS}.tar.gz"

  echo ""
  echo "=== 打包增量交付（web + dist）==="
  echo "[overlay] 清理历史增量包 (${IMAGE_NAME}-overlay.*.tar.gz)"
  find "$TAR_OUT_DIR" -maxdepth 1 -type f -name "${IMAGE_NAME}-overlay.*.tar.gz" -delete -print || true

  echo "[overlay] tar -czf -> ${OVERLAY_FILE}"
  tar -czf "$OVERLAY_FILE" \
    -C "$PROJECT_ROOT" \
    web \
    dist
  ls -lh "$OVERLAY_FILE"

  echo ""
  echo "============================================"
  echo " 增量包已生成: ${OVERLAY_FILE}"
  echo ""
  echo " 服务器上执行（在项目根目录解压覆盖）:"
  echo "   tar -xzf $(basename "$OVERLAY_FILE") -C /项目目录/"
  echo " 前端改动刷新浏览器即可；dist 改动需重启容器。"
  echo "============================================"
  exit 0
fi

# ────────────────────────────────────────────────────────────────
# 完整交付：导出镜像 + 部署包
# ────────────────────────────────────────────────────────────────

# 校验镜像存在
if ! docker image inspect "$FULL_TAG" >/dev/null 2>&1; then
  echo "ERROR: 镜像 $FULL_TAG 不存在，请先执行 ./build/build.sh $TAG_VERSION" >&2
  exit 1
fi

# ---- 导出镜像到 tar + tar.gz ----
TAR_BASENAME="${IMAGE_NAME}.${TAG_VERSION}"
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
# 增量发布目录 web/ dist/ 也一并打包：目标机首次部署用它们初始化挂载目录，
# 之后日常小改动只需拷对应的 web/ 或 dist/ 文件，无需重发整包镜像。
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
  package.json \
  web \
  dist
ls -lh "$BUILD_DEPLOY_FILE"

echo ""
echo "============================================"
echo " 交付完成: ${FULL_TAG}"
echo " 镜像归档: ${TAR_GZ_FILE}"
echo " 部署包:   ${BUILD_DEPLOY_FILE}"
echo "============================================"
