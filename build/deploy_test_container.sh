#!/usr/bin/env bash
# 网络连通性测试容器 — 非 host 模式（llm_net 网桥）
#
# 用途：以与 dp-agt control/runner 相同的 llm_net 网桥方式运行一个「探针」容器，
#       便于从容器内 telnet/curl/wget 其它容器或宿主机服务，排查连通性问题。
#
# 用法:
#   ./build/deploy_test_container.sh build          # 构建测试镜像 dp-agt-nettest:latest
#   ./build/deploy_test_container.sh up             # 启动探针容器（挂 llm_net）
#   ./build/deploy_test_container.sh exec           # 进入探针容器交互 shell
#   ./build/deploy_test_container.sh down           # 停止并移除探针容器
#   ./build/deploy_test_container.sh logs           # 查看探针容器日志
#   ./build/deploy_test_container.sh ps             # 查看探针容器状态
#
# 环境变量（均可被同名环境变量覆盖）:
#   NETTEST_IMAGE     镜像名（默认 dp-agt-nettest:latest）
#   NETTEST_CONTAINER 容器名（默认 dp-agt-nettest）
#   LLM_NET_SUBNET    llm_net 网桥子网（默认 11.234.0.0/16）
#   LLM_NET_GATEWAY   llm_net 网桥网关（默认 11.234.0.1）
set -euo pipefail

# 定位项目根目录（本脚本位于 build/ 下）
PROJ_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJ_ROOT"

IMAGE="${NETTEST_IMAGE:-dp-agt-nettest:latest}"
CONTAINER="${NETTEST_CONTAINER:-dp-agt-nettest}"

# 与 deploy.sh 保持一致，避免 subnet 不一致的旧网桥被复用
LLM_NET_SUBNET="${LLM_NET_SUBNET:-11.234.0.0/16}"
LLM_NET_GATEWAY="${LLM_NET_GATEWAY:-11.234.0.1}"

msg()  { printf '\n\033[1;32m[nettest]\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33m[nettest]\033[0m %s\n' "$*"; }
die()  { printf '\n\033[1;31m[nettest]\033[0m %s\n' "$*" >&2; exit 1; }

# 确保 llm_net 网桥存在（与 deploy.sh 相同语义；existing subnet 不一致时报错）
ensure_llm_net() {
  if docker network inspect llm_net >/dev/null 2>&1; then
    local current_subnet
    current_subnet=$(docker network inspect llm_net --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null)
    if [ "$current_subnet" != "$LLM_NET_SUBNET" ]; then
      die "llm_net 网桥 subnet 为 $current_subnet，与期望 $LLM_NET_SUBNET 不一致。请先 down 相关容器并 docker network rm llm_net 后重建。"
    fi
    return 0
  fi
  msg "检测到 llm_net 网桥不存在，自动创建 (driver=bridge, subnet=$LLM_NET_SUBNET)"
  docker network create \
    --driver bridge \
    --subnet="$LLM_NET_SUBNET" \
    --gateway="$LLM_NET_GATEWAY" \
    llm_net
}

require_image() {
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    die "镜像 $IMAGE 不存在。请先执行 ./build/deploy_test_container.sh build"
  fi
}

cmd_build() {
  msg "构建测试镜像 $IMAGE (基于本机 ubuntu:24.04，预装 telnet/curl/wget)"
  docker build \
    -t "$IMAGE" \
    -f "$PROJ_ROOT/build/Dockerfile.nettest" \
    "$PROJ_ROOT/build"
  msg "构建完成: $IMAGE"
}

cmd_up() {
  require_image
  ensure_llm_net

  # 幂等：若同名容器已存在则先移除（测试探针无状态，可安全重建）
  if docker ps -aq -f "name=^/${CONTAINER}$" | grep -q .; then
    warn "检测到同名容器 $CONTAINER，先移除后重建"
    docker rm -f "$CONTAINER" >/dev/null
  fi

  msg "启动探针容器 $CONTAINER（挂 llm_net 网桥，非 host 模式）"
  docker run -dit \
    --name "$CONTAINER" \
    --network llm_net \
    --restart unless-stopped \
    "$IMAGE"

  local cip
  cip=$(docker inspect "$CONTAINER" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' 2>/dev/null)
  echo "  容器名:    $CONTAINER"
  echo "  镜像:      $IMAGE"
  echo "  网络:      llm_net (bridge)"
  echo "  容器 IP:   ${cip:-未知}"
  echo ""
  echo "  进入容器:  ./build/deploy_test_container.sh exec"
  echo "  可用命令:  telnet / curl / wget"
  echo ""
  echo "  同网段探活示例（替换为目标容器名/IP）:"
  echo "    docker exec $CONTAINER curl -sS --max-time 5 https://dp-agt-control:20001/health"
  echo "    docker exec $CONTAINER telnet <目标IP> <端口>"
}

cmd_exec() {
  local cid
  cid=$(docker ps -q -f "name=^/${CONTAINER}$")
  if [ -z "$cid" ]; then
    die "容器 $CONTAINER 未在运行。请先执行 ./build/deploy_test_container.sh up"
  fi
  docker exec -it "$CONTAINER" bash
}

cmd_down() {
  msg "停止并移除探针容器 $CONTAINER"
  docker rm -f "$CONTAINER" 2>/dev/null || true
}

cmd_logs() {
  docker logs -f --tail=100 "$CONTAINER"
}

cmd_ps() {
  docker ps -a --filter "name=^/${CONTAINER}$" \
    --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Networks}}\t{{.Ports}}'
}

cmd="${1:-}"
shift || true
case "$cmd" in
  build) cmd_build "$@" ;;
  up)    cmd_up "$@" ;;
  exec)  cmd_exec "$@" ;;
  down)  cmd_down "$@" ;;
  logs)  cmd_logs "$@" ;;
  ps|status) cmd_ps "$@" ;;
  -h|--help|help)
    sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *)
    echo "用法: $0 [build|up|exec|down|logs|ps]" >&2
    exit 1
    ;;
esac
