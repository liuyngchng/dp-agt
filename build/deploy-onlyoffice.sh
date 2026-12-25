#!/usr/bin/env bash
set -euo pipefail

# ────────────────────────────────────────────────────────────────
# 部署 ONLYOFFICE Document Server（bridge 模式，加入 llm_net 网桥）
#   ./build/deploy-onlyoffice.sh
#
# 用于 dp-agt 会话工作目录文件的在线预览。
#
# 架构：
#   Document Server 加入 llm_net 网桥，dp-agt 控制面通过反向代理将 DS 所有资源
#   以同源 HTTPS 暴露给浏览器。浏览器全程只与 dp-agt 交互，无跨域/混合内容/证书问题。
#
#   DS 在网桥内监听 http://onlyoffice-document-server:80（纯内部，不对外暴露端口）。
#   对外调试端口（默认 21005）仅用于 curl /welcome 验证状态，不影响核心功能。
#
#   JWT_SECRET 必须与 dp-agt 控制面 ONLYOFFICE_JWT_SECRET 环境变量完全一致。
# ────────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONTAINER="onlyoffice-document-server"
IMAGE="${DS_IMAGE:-onlyoffice/documentserver:latest}"
NETWORK="llm_net"
DS_PORT="${DS_PORT:-21005}"   # 仅调试用，可不映射
DATA_ROOT="${DATA_ROOT:-/data/onlyoffice/DocumentServer}"

# JWT 密钥：优先环境变量，其次密钥文件，否则自动生成并落盘。
JWT_FILE="$SCRIPT_DIR/.jwt_secret"
JWT_SECRET="${JWT_SECRET:-}"

# 读取项目根目录 .env 配置文件（若存在）。
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

IMAGE="${DS_IMAGE:-onlyoffice/documentserver:latest}"
DS_PORT="${DS_PORT:-21005}"
DATA_ROOT="${DATA_ROOT:-/data/onlyoffice/DocumentServer}"
JWT_SECRET="${JWT_SECRET:-}"

LLM_NET_SUBNET="${LLM_NET_SUBNET:-}"
LLM_NET_GATEWAY="${LLM_NET_GATEWAY:-}"

usage() {
  cat <<'EOF'
用法: ./build/deploy-onlyoffice.sh [--no-debug-port] [--subnet=<网段>] [--gateway=<网关>]

说明:
  以 bridge 容器方式启动 ONLYOFFICE Document Server，加入 llm_net 网桥。
  dp-agt 控制面通过反向代理将 DS 资源以同源 HTTPS 暴露，浏览器不直连 DS。

参数（均可选）:
  --no-debug-port     不映射对外调试端口 21005（纯内部使用）
  --subnet=<网段>      llm_net 网桥子网，如 11.234.0.0/16
  --gateway=<网关>     llm_net 网桥网关，配合 --subnet 使用
  -h | --help         显示本帮助并退出

环境变量（均可选）:
  JWT_SECRET     JWT 密钥（优先环境变量 > .jwt_secret > 自动生成）
  DS_IMAGE       镜像名（默认 onlyoffice/documentserver:latest）
  DS_PORT        调试端口（默认 21005）
  DATA_ROOT      持久化数据根目录（默认 /data/onlyoffice/DocumentServer）

示例:
  ./build/deploy-onlyoffice.sh                    # 带调试端口
  ./build/deploy-onlyoffice.sh --no-debug-port     # 纯内部
  DS_IMAGE=docker.1ms.run/onlyoffice/documentserver:latest ./build/deploy-onlyoffice.sh
EOF
}

NO_DEBUG_PORT=false
for arg in "$@"; do
  case "$arg" in
    --no-debug-port)       NO_DEBUG_PORT=true ;;
    --subnet=*)            LLM_NET_SUBNET="${arg#*=}" ;;
    --gateway=*)           LLM_NET_GATEWAY="${arg#*=}" ;;
    --subnet)              LLM_NET_SUBNET="${2:-}"; shift ;;
    --gateway)             LLM_NET_GATEWAY="${2:-}"; shift ;;
    -h|--help|help)        usage; exit 0 ;;
    *)                     echo "WARNING: 未知参数 '$arg'，已忽略（用 -h 查看用法）" ;;
  esac
done

# ── JWT_SECRET ──────────────────────────────────────────────────
if [[ -z "$JWT_SECRET" ]]; then
  if [[ -f "$JWT_FILE" ]]; then
    JWT_SECRET="$(cat "$JWT_FILE")"
    echo "从 $JWT_FILE 读取 JWT_SECRET"
  fi
fi
if [[ -z "$JWT_SECRET" ]]; then
  JWT_SECRET="$(openssl rand -hex 24)"
  echo "$JWT_SECRET" > "$JWT_FILE"
  chmod 600 "$JWT_FILE"
  echo "已自动生成 JWT_SECRET -> $JWT_FILE"
fi
echo ""
echo "JWT_SECRET=${JWT_SECRET}"

# ── 自动写入 data/.runner-env（仅追加 key，不覆盖已有值） ─────────
RUNNER_ENV="$SCRIPT_DIR/data/.runner-env"
if [ -f "$RUNNER_ENV" ] && grep -q '^ONLYOFFICE_JWT_SECRET=' "$RUNNER_ENV" 2>/dev/null; then
  echo "data/.runner-env 已有 ONLYOFFICE_JWT_SECRET，跳过写入"
else
  mkdir -p "$SCRIPT_DIR/data"
  printf 'ONLYOFFICE_JWT_SECRET=%s\n' "$JWT_SECRET" >> "$RUNNER_ENV"
  chmod 600 "$RUNNER_ENV" 2>/dev/null || true
  echo "已写入 data/.runner-env（后续 control 重启自动加载）"
fi
echo ""

# ── gateway 依赖 subnet ─────────────────────────────────────────
if [[ -z "$LLM_NET_SUBNET" && -n "$LLM_NET_GATEWAY" ]]; then
  echo "错误：指定了 --gateway 但未指定 --subnet，请同时提供 --subnet=..."
  exit 1
fi

# ── llm_net 网桥 ─────────────────────────────────────────────────
CREATE_ARGS=(--driver bridge)
if [[ -n "$LLM_NET_SUBNET" ]]; then
  CREATE_ARGS+=(--subnet="$LLM_NET_SUBNET")
  [[ -n "$LLM_NET_GATEWAY" ]] && CREATE_ARGS+=(--gateway="$LLM_NET_GATEWAY")
fi

if docker network inspect "$NETWORK" >/dev/null 2>&1; then
  if [[ -n "$LLM_NET_SUBNET" ]]; then
    current_subnet=$(docker network inspect "$NETWORK" --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null)
    if [ "$current_subnet" != "$LLM_NET_SUBNET" ]; then
      echo "错误：检测到 $NETWORK 网桥 subnet 为 $current_subnet，需要重建为 $LLM_NET_SUBNET"
      echo "请先 down 所有容器，然后 docker network rm $NETWORK，再重新部署"
      exit 1
    fi
  fi
else
  echo "创建 $NETWORK 网桥 (driver=bridge${LLM_NET_SUBNET:+, subnet=$LLM_NET_SUBNET})"
  docker network create "${CREATE_ARGS[@]}" "$NETWORK"
fi

# ── 持久化目录 ──────────────────────────────────────────────────
mkdir -p "$DATA_ROOT/logs" "$DATA_ROOT/data" "$DATA_ROOT/lib" "$DATA_ROOT/db"

# ── 拉取镜像 ────────────────────────────────────────────────────
if ! docker image inspect "$IMAGE" &>/dev/null; then
  echo "拉取镜像 $IMAGE ..."
  docker pull "$IMAGE"
fi

# ── 停止并删除旧容器（幂等） ────────────────────────────────────
docker stop "$CONTAINER" 2>/dev/null || true
docker rm "$CONTAINER" 2>/dev/null || true

# ── 启动容器 ─────────────────────────────────────────────────────
PORT_ARGS=()
if [ "$NO_DEBUG_PORT" = false ]; then
  PORT_ARGS=(-p "${DS_PORT}:80")
fi

echo "正在启动容器 $CONTAINER ..."
docker run -dit \
  --restart=always \
  --network="$NETWORK" \
  "${PORT_ARGS[@]}" \
  -e TZ=Asia/Shanghai \
  -v /etc/localtime:/etc/localtime:ro \
  -e JWT_ENABLED=true \
  -e JWT_SECRET="$JWT_SECRET" \
  -e JWT_HEADER=Authorization \
  -v "$DATA_ROOT/logs:/var/log/onlyoffice" \
  -v "$DATA_ROOT/data:/var/www/onlyoffice/Data" \
  -v "$DATA_ROOT/lib:/var/lib/onlyoffice" \
  -v "$DATA_ROOT/db:/var/lib/postgresql" \
  --name "$CONTAINER" \
  "$IMAGE"

docker ps --filter "name=$CONTAINER" --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'

# ── 修 ONLYOFFICE 9.x 的 sharp 缓存目录权限（已知 bug：.cache 是 root 所有） ─
# 注意：容器内运行用户是 ds（不是 onlyoffice），chown 必须用 ds:ds。
# 且需 chown 后 restart，docservice 在启动瞬间初始化 sharp，失败不会自动重试。
echo "修复 .cache 目录权限（ds:ds）..."
docker exec "$CONTAINER" bash -c \
  'mkdir -p /var/www/onlyoffice/documentserver/.cache/pkg && chown -R ds:ds /var/www/onlyoffice/documentserver/.cache' \
  2>/dev/null || true
echo "重启容器使 sharp 重新初始化..."
docker restart "$CONTAINER" >/dev/null 2>&1 || true

echo -e "\n\033[1;32m══════════════════════════════════════════════════════════════\033[0m"
echo -e "\033[1;32m  Document Server 已启动                                  \033[0m"
echo -e "\033[1;32m  llm_net 网桥内地址：http://${CONTAINER}:80              \033[0m"
echo -e "\033[1;32m  持久化目录：$DATA_ROOT                                \033[0m"
echo -e "\033[1;32m══════════════════════════════════════════════════════════════\033[0m"
echo ""
if [ "$NO_DEBUG_PORT" = false ]; then
  echo "调试验证: curl http://localhost:${DS_PORT}/welcome"
fi
echo ""
echo "\033[1;33m启动 dp-agt 控制面时请设置:\033[0m"
echo "  ONLYOFFICE_JWT_SECRET=${JWT_SECRET}"
echo ""
echo "  浏览器不直连 DS。dp-agt 控制面通过反向代理 (/admin/onlyoffice-proxy/*)"
echo "  将 DS 资源以同源 HTTPS 暴露给浏览器，无跨域/混合内容问题。"

# ── 等待就绪（仅当有调试端口时） ─────────────────────────────────
if [ "$NO_DEBUG_PORT" = false ]; then
  echo ""
  echo "等待 Document Server 就绪（首次启动较慢，约 30s~1min）..."
  ready=0
  for i in $(seq 1 90); do
    if curl -fsS "http://localhost:${DS_PORT}/welcome" >/dev/null 2>&1; then
      echo "Document Server 已就绪: http://localhost:${DS_PORT}/welcome"
      ready=1
      break
    fi
    sleep 2
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "警告：等待超时，可稍后手动验证: curl http://localhost:${DS_PORT}/welcome"
  fi
fi