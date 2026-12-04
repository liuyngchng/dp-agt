#!/usr/bin/env bash
# 网络连通性测试容器 — host 网络模式
#
# 用途：以 --network host 方式运行一个「探针」容器，与宿主机共享网络栈，
#       便于测试 host 部署模式下与宿主机 / 其它容器 / 外部服务的连通性。
#
# 注意：
#   - host 模式仅在 Linux 上生效，Docker Desktop (Windows/macOS) 不支持。
#   - host 模式下容器直接复用宿主机 /etc/hosts 与端口。
#
# 用法:
#   ./test/deploy-host.sh up          # 启动探针容器（--network host）
#   ./test/deploy-host.sh exec        # 进入探针容器交互 shell
#   ./test/deploy-host.sh down        # 停止并移除探针容器
#   ./test/deploy-host.sh logs        # 查看探针容器日志
#   ./test/deploy-host.sh ps          # 查看探针容器状态
#
# 镜像构建/导入见 ./test/build.sh（三个脚本共用 net-test:latest）。
#
# 环境变量（均可被同名环境变量覆盖）:
#   NETTEST_IMAGE     镜像名（默认 net-test:latest）
#   NETTEST_CONTAINER 容器名（默认 net-test-host）
#   NETTEST_PORT      健康检查端口（默认 50002）
set -euo pipefail

# 定位项目根目录（本脚本位于 test/ 下）
PROJ_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJ_ROOT"

IMAGE="${NETTEST_IMAGE:-net-test:latest}"
CONTAINER="${NETTEST_CONTAINER:-net-test-host}"
PORT="${NETTEST_PORT:-50002}"

msg()  { printf '\n\033[1;32m[net-test-host]\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33m[net-test-host]\033[0m %s\n' "$*"; }
die()  { printf '\n\033[1;31m[net-test-host]\033[0m %s\n' "$*" >&2; exit 1; }

require_image() {
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    die "镜像 $IMAGE 不存在。请先执行 ./test/build.sh 构建（内网则用 docker load -i 导入镜像归档）"
  fi
}

cmd_up() {
  require_image

  # 幂等：若同名容器已存在则先移除（测试探针无状态，可安全重建）
  if docker ps -aq -f "name=^/${CONTAINER}$" | grep -q .; then
    warn "检测到同名容器 $CONTAINER，先移除后重建"
    docker rm -f "$CONTAINER" >/dev/null
  fi

  msg "启动探针容器 $CONTAINER（--network host，与宿主机共享网络栈）"
  docker run -dit \
    --name "$CONTAINER" \
    --network host \
    --restart unless-stopped \
    -e "PORT=$PORT" \
    "$IMAGE"

  local host_ip
  host_ip=$(ip -4 addr show scope global | grep -oP '(?<=inet\s)\d+(\.\d+){3}' | head -1 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo "localhost")

  echo "  容器名:    $CONTAINER"
  echo "  镜像:      $IMAGE"
  echo "  网络:      host（复用宿主机网络栈）"
  echo "  宿主机 IP: $host_ip"
  echo "  服务端口:  $PORT (内置 /health)"
  echo ""
  echo "  进入容器:  ./test/deploy-host.sh exec"
  echo "  可用命令:  telnet / curl / wget / ip / ping / ss / dig / traceroute / mtr / tcpdump / nc"
  echo ""
  echo "  健康检查:"
  echo "    docker exec $CONTAINER curl -sS http://127.0.0.1:$PORT/health"
  echo "    curl -sS http://$host_ip:$PORT/health"
}

cmd_exec() {
  local cid
  cid=$(docker ps -q -f "name=^/${CONTAINER}$")
  if [ -z "$cid" ]; then
    die "容器 $CONTAINER 未在运行。请先执行 ./test/deploy-host.sh up"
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
  up)    cmd_up "$@" ;;
  exec)  cmd_exec "$@" ;;
  down)  cmd_down "$@" ;;
  logs)  cmd_logs "$@" ;;
  ps|status) cmd_ps "$@" ;;
  -h|--help|help)
    sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *)
    echo "用法: $0 [up|exec|down|logs|ps]" >&2
    exit 1
    ;;
esac
