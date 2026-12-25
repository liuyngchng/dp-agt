#!/usr/bin/env bash
set -euo pipefail

# ────────────────────────────────────────────────────────────────
# 部署 ONLYOFFICE Document Server（bridge 模式，加入 llm_net 网桥）
#   ./deploy/deploy-onlyoffice.sh
#
# 用于 dp-agt 会话工作目录文件的在线预览。
# Document Server 加入 llm_net 网桥，供 dp-agt 控制面内部访问：
#   Document Server 在网桥内监听 http://onlyoffice-document-server:80
#   dp-agt 控制面通过 http://onlyoffice-document-server:80 拉取文件（internal url）
#   浏览器通过 http://localhost:21005 访问（DS_URL）
#
# JWT_SECRET 必须与 dp-agt 控制面 ONLYOFFICE_JWT_SECRET 环境变量完全一致。
# ────────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONTAINER="onlyoffice-document-server"
IMAGE="${DS_IMAGE:-onlyoffice/documentserver:latest}"
NETWORK="llm_net"
DS_PORT="${DS_PORT:-21005}"
DATA_ROOT="${DATA_ROOT:-/data/onlyoffice/DocumentServer}"

# JWT 密钥：优先环境变量，其次密钥文件，否则自动生成并落盘。
JWT_FILE="$SCRIPT_DIR/.jwt_secret"
JWT_SECRET="${JWT_SECRET:-}"

# 读取项目根目录 .env 配置文件（若存在）。
# 优先级：命令行环境变量 > .env > 脚本内置默认值。
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

# 上面 source .env 后，DS_IMAGE / DS_PORT / DATA_ROOT 已被 .env 覆盖；
# 这里再做一次 ${VAR:-default}，保证即使 .env 没定义也用默认值。
IMAGE="${DS_IMAGE:-onlyoffice/documentserver:latest}"
DS_PORT="${DS_PORT:-21005}"
DATA_ROOT="${DATA_ROOT:-/data/onlyoffice/DocumentServer}"
JWT_SECRET="${JWT_SECRET:-}"

# llm_net 自定义网段（可选，与 doc-util 保持一致）
LLM_NET_SUBNET="${LLM_NET_SUBNET:-}"
LLM_NET_GATEWAY="${LLM_NET_GATEWAY:-}"

usage() {
  cat <<'EOF'
用法: ./deploy/deploy-onlyoffice.sh [--subnet=<网段>] [--gateway=<网关>]

说明:
  以 bridge 容器方式启动 ONLYOFFICE Document Server，加入 llm_net 网桥。
  端口映射 21005:80，浏览器通过 http://localhost:21005 访问。

参数（均可选）:
  --subnet=<网段>      llm_net 网桥子网，如 11.234.0.0/16
  --gateway=<网关>     llm_net 网桥网关，配合 --subnet 使用
  -h | --help         显示本帮助并退出

环境变量（均可选）:
  JWT_SECRET      JWT 密钥（可选。优先用环境变量，否则读 .jwt_secret 文件，都没有则自动生成）
  DS_IMAGE        镜像名（默认 onlyoffice/documentserver:latest，可换镜像源）
  DS_PORT         宿主端口（默认 21005）
  DATA_ROOT       持久化数据根目录（默认 /data/onlyoffice/DocumentServer）

示例:
  ./deploy/deploy-onlyoffice.sh
  ./deploy/deploy-onlyoffice.sh --subnet=11.234.0.0/16 --gateway=11.234.0.1
  DS_IMAGE=docker.1ms.run/onlyoffice/documentserver:latest ./deploy/deploy-onlyoffice.sh
EOF
}

# ── 参数解析 ────────────────────────────────────────────────────
for arg in "$@"; do
  case "$arg" in
    --subnet=*)            LLM_NET_SUBNET="${arg#*=}" ;;
    --gateway=*)           LLM_NET_GATEWAY="${arg#*=}" ;;
    --subnet)              LLM_NET_SUBNET="${2:-}"; shift ;;
    --gateway)             LLM_NET_GATEWAY="${2:-}"; shift ;;
    -h|--help|help)        usage; exit 0 ;;
    *)                     echo "WARNING: 未知参数 '$arg'，已忽略（用 -h 查看用法）" ;;
  esac
done

# ── 校验 JWT_SECRET ─────────────────────────────────────────────
if [[ -z "$JWT_SECRET" ]]; then
  if [[ -f "$JWT_FILE" ]]; then
    JWT_SECRET="$(cat "$JWT_FILE")"
    echo "从 $JWT_FILE 读取 JWT_SECRET"
  fi
fi
if [[ -z "$JWT_SECRET" ]]; then
  # 自动生成 48 位随机字符串并落盘
  JWT_SECRET="$(openssl rand -hex 24)"
  echo "$JWT_SECRET" > "$JWT_FILE"
  chmod 600 "$JWT_FILE"
  echo "已自动生成 JWT_SECRET -> $JWT_FILE"
fi
echo ""
echo "JWT_SECRET=${JWT_SECRET}"
echo "⚠  该值必须与 dp-agt 控制面的 ONLYOFFICE_JWT_SECRET 环境变量一致"
echo ""

# ── gateway 依赖 subnet ─────────────────────────────────────────
if [[ -z "$LLM_NET_SUBNET" && -n "$LLM_NET_GATEWAY" ]]; then
  echo "错误：指定了 --gateway 但未指定 --subnet，请同时提供 --subnet=..."
  exit 1
fi

# ── llm_net 网桥（与 doc-util deploy.sh 完全相同逻辑） ────────────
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
      echo "请先 docker rm -f 相关容器，然后 docker network rm $NETWORK，再重新部署"
      exit 1
    fi
  fi
else
  if [[ -n "$LLM_NET_SUBNET" ]]; then
    echo "创建 $NETWORK 网桥 (driver=bridge, subnet=$LLM_NET_SUBNET)"
  else
    echo "创建 $NETWORK 网桥 (driver=bridge, 使用 Docker 默认网段)"
  fi
  docker network create "${CREATE_ARGS[@]}" "$NETWORK"
fi

# ── 持久化目录 ──────────────────────────────────────────────────
mkdir -p \
  "$DATA_ROOT/logs" \
  "$DATA_ROOT/data" \
  "$DATA_ROOT/lib" \
  "$DATA_ROOT/db"

# ── 拉取镜像（本地已有则跳过） ────────────────────────────────────
if ! docker image inspect "$IMAGE" &>/dev/null; then
  echo "拉取镜像 $IMAGE ..."
  docker pull "$IMAGE"
fi

# ── 停止并删除旧容器（幂等） ──────────────────────────────────────
docker stop "$CONTAINER" 2>/dev/null || true
docker rm "$CONTAINER" 2>/dev/null || true

echo "正在启动容器 $CONTAINER ..."
docker run -dit \
  --restart=always \
  --network="$NETWORK" \
  -p "${DS_PORT}:80" \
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

echo -e "\n\033[1;32m══════════════════════════════════════════════════════════════\033[0m"
echo -e "\033[1;32m  Document Server 已启动                                  \033[0m"
echo -e "\033[1;32m  浏览器访问（DS_URL）：http://localhost:${DS_PORT}      \033[0m"
echo -e "\033[1;32m  llm_net 网桥内地址：http://${CONTAINER}:80              \033[0m"
echo -e "\033[1;32m  持久化目录：$DATA_ROOT                                \033[0m"
echo -e "\033[1;32m══════════════════════════════════════════════════════════════\033[0m"
echo ""
echo "验证服务状态（命令行）:"
echo "  curl http://localhost:${DS_PORT}/welcome"
echo ""

# ── 等待就绪（首次启动约 30s~1min） ──────────────────────────────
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

echo ""
echo "下一步（配置 dp-agt 控制面环境变量）:"
echo "  ONLYOFFICE_DS_URL=http://localhost:${DS_PORT}"
echo "  ONLYOFFICE_JWT_SECRET=${JWT_SECRET}"
echo "  ONLYOFFICE_INTERNAL_BASE_URL=http://<控制面容器名>:20002"
echo "  ONLYOFFICE_DOWNLOAD_PORT=20002"
echo ""
echo "  同机部署时控制面容器名默认 dp-agt-control；多机部署用宿主机 IP。"
echo "  请将这些值配置到 dp-agt 控制面（docker-compose 或启动环境变量）。"
