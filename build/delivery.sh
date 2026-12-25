#!/usr/bin/env bash
# AI 数字员工 — 交付脚本：打包部署文件，可选导出 Docker 镜像
#
# 用法:
#   ./build/delivery.sh                     # 默认：仅打包部署文件（脚本+配置+web/dist）
#   ./build/delivery.sh image [version]     # 同时导出 Docker 镜像 + 部署文件
#
# 前置条件：
#   image 模式需已执行 ./build/build.sh 构建出对应版本的镜像；
#   默认模式只需本地有 web/ 与 dist/（src 改动后先 npm run build:all 或 build.sh 刷新 dist/）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE_NAME="${IMAGE_NAME:-dp-agt}"

# ── Usage ────────────────────────────────────────────────────────
usage() {
  cat <<'EOF'
用法: ./build/delivery.sh [image] [version]

模式:
  (默认)  仅打包部署文件（deploy.sh + compose + web/dist），不导出镜像。
           日常改动发布用这个：解压覆盖服务器上的脚本、配置与 web/dist，
           随后重启容器即可（web 改动刷新生效，dist 改动重启生效）。
  image   完整交付：docker save 导出镜像 + 打包部署文件。首次部署或
           升级依赖/系统包时才需要。

参数:
  version  镜像版本号（位置参数）；默认模式下仅用于命名产物包

示例:
  ./build/delivery.sh                # 默认：仅打包部署文件，版本取 package.json
  ./build/delivery.sh 0.1.0          # 默认：显式版本
  ./build/delivery.sh image          # 导出镜像 + 部署文件，版本取 package.json
EOF
}

# ── 参数解析 ────────────────────────────────────────────────────
EXPORT_IMAGE=false
TAG_VERSION=""
for arg in "$@"; do
  case "$arg" in
    image)        EXPORT_IMAGE=true ;;
    -h|--help|help) usage; exit 0 ;;
    -*)
      echo "ERROR: 未知参数 '$arg'（用 -h 查看用法）" >&2
      exit 1
      ;;
    *)
      # 位置参数只接受版本号（如 0.1.0 / v0.1.0 / 0.1.0-beta）。
      # images、overlay 这类拼写错误会命中这里，直接报错拦截，而不是被当成
      # 版本号静默执行、打出错误命名的产物包。
      if ! [[ "$arg" =~ ^v?[0-9]+(\.[0-9]+){1,2}(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
        echo "ERROR: 无法识别的参数 '$arg'。位置参数仅接受版本号（如 0.1.0），或使用 image 导出镜像。" >&2
        exit 1
      fi
      TAG_VERSION="$arg"
      ;;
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

# 部署包：deploy.sh 依赖 package.json 读版本号；控制面需 cfg.yml.template 初始化 cfg.yml。
# web/ dist/ 也一并打包：目标机用它们覆盖增量挂载目录，无需重发整包镜像。
BUILD_DEPLOY_BASENAME="${IMAGE_NAME}-deploy-config.${TAG_VERSION}"
BUILD_DEPLOY_FILE="$TAR_OUT_DIR/${BUILD_DEPLOY_BASENAME}.${EXPORT_TS}.tar.gz"

build_deploy_config_pkg() {
  echo ""
  echo "=== 打包部署文件 ==="
  echo "[build-pkg] 清理历史部署包 (${IMAGE_NAME}-deploy-config.*.tar.gz)"
  find "$TAR_OUT_DIR" -maxdepth 1 -type f -name "${IMAGE_NAME}-deploy-config.*.tar.gz" -delete -print || true

  echo "[build-pkg] tar -czf -> ${BUILD_DEPLOY_FILE}"
  # prompts 只打包 claude-md.md 与 sections/：这两者是系统级提示词，随部署更新；
  # doc1/ 等业务任务模板由服务器在线编辑维护，不随部署包覆盖（持久化在宿主机 prompts/）。
  tar -czf "$BUILD_DEPLOY_FILE" \
    -C "$PROJECT_ROOT" \
    build/deploy.sh \
    build/deploy-host.sh \
    build/deploy-onlyoffice.sh \
    build/compose.control.yml \
    build/compose.runner.yml \
    build/DEPLOY.md \
    data/cfg.yml.template \
    package.json \
    prompts/claude-md.md \
    prompts/sections \
    web \
    dist
  ls -lh "$BUILD_DEPLOY_FILE"
}

# ────────────────────────────────────────────────────────────────
# 导出镜像（仅 image 模式）
# ────────────────────────────────────────────────────────────────
TAR_GZ_FILE=""
if [ "$EXPORT_IMAGE" = true ]; then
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
fi

# 打包前先刷新 dist/（src 改动 → dist/index.js + dist/runner.js），
# 避免把旧的构建产物打进部署包。npm 自定义脚本需带 run。
echo ""
echo "=== 构建 dist（npm run build:all） ==="
if ! npm run build:all; then
  echo "ERROR: npm run build:all 失败，已中止打包" >&2
  exit 1
fi

# 无论哪种模式都打部署包
build_deploy_config_pkg

echo ""
echo "============================================"
if [ "$EXPORT_IMAGE" = true ]; then
  echo " 已导出镜像归档:   ${TAR_GZ_FILE}"
  echo " 已导出部署包:     ${BUILD_DEPLOY_FILE}"
else
  echo " 已导出部署包:     ${BUILD_DEPLOY_FILE}"
fi
echo ""
echo " 服务器上执行（在项目根目录解压覆盖）:"
echo "   tar -xzf $(basename "$BUILD_DEPLOY_FILE") -C /项目目录/"
echo " 覆盖后：web 改动刷新浏览器即可；dist / 脚本改动需重启容器。"
if [ "$EXPORT_IMAGE" = true ]; then
  echo " 镜像升级：docker load -i $(basename "$TAR_GZ_FILE")"
fi
echo "============================================"
