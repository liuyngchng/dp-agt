#!/usr/bin/env bash
# 网络连通性测试容器 — Docker 默认网桥模式（bridge）
#
# 用途：使用 Docker 默认 bridge 网桥运行一个「探针」容器（不创建自定义网络），
#       便于从容器内 telnet/curl/wget 其它容器或宿主机服务，排查连通性问题。
#
# 用法:
#   ./test/deploy.sh up             # 启动探针容器（挂 Docker 默认 bridge）
#   ./test/deploy.sh exec           # 进入探针容器交互 shell
#   ./test/deploy.sh down           # 停止并移除探针容器
#   ./test/deploy.sh logs           # 查看探针容器日志
#   ./test/deploy.sh ps             # 查看探针容器状态
#
# 镜像构建/导入见 ./test/build.sh（三个脚本共用 net-test:latest）。
#
# 环境变量（均可被同名环境变量覆盖）:
#   NETTEST_IMAGE     镜像名（默认 net-test:latest）
#   NETTEST_CONTAINER 容器名（默认 net-test）
#   NETTEST_PORT      健康检查端口（默认 50000）
set -euo pipefail

# 定位项目根目录（本脚本位于 test/ 下）
PROJ_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJ_ROOT"

IMAGE="${NETTEST_IMAGE:-net-test:latest}"
CONTAINER="${NETTEST_CONTAINER:-net-test}"
PORT="${NETTEST_PORT:-50000}"

msg()  { printf '\n\033[1;32m[net-test]\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33m[net-test]\033[0m %s\n' "$*"; }
die()  { printf '\n\033[1;31m[net-test]\033[0m %s\n' "$*" >&2; exit 1; }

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

  msg "启动探针容器 $CONTAINER（挂 Docker 默认 bridge 网桥）"
  docker run -dit \
    --name "$CONTAINER" \
    --network bridge \
    --restart unless-stopped \
    -e "PORT=$PORT" \
    "$IMAGE"

  local cip
  cip=$(docker inspect "$CONTAINER" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' 2>/dev/null)
  echo "  容器名:    $CONTAINER"
  echo "  镜像:      $IMAGE"
  echo "  网络:      bridge (Docker 默认网桥)"
  echo "  容器 IP:   ${cip:-未知}"
  echo "  服务端口:  $PORT (内置 /health)"
  echo ""
  echo "  进入容器:  ./test/deploy.sh exec"
  echo "  可用命令:  telnet / curl / wget / ip / ping / ss / dig / traceroute / mtr / tcpdump / nc"
  echo ""
  echo "  健康检查:"
  echo "    docker exec $CONTAINER curl -sS http://127.0.0.1:$PORT/health"
  echo "    curl -sS http://${cip:-<容器IP>}:$PORT/health"
  echo ""
  echo "  从其它容器探测本容器（同网段）:"
  echo "    docker exec <其它容器> curl -sS http://$CONTAINER:$PORT/health"
}

cmd_exec() {
  local cid
  cid=$(docker ps -q -f "name=^/${CONTAINER}$")
  if [ -z "$cid" ]; then
    die "容器 $CONTAINER 未在运行。请先执行 ./test/deploy.sh up"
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
    sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *)
    echo "用法: $0 [up|exec|down|logs|ps]" >&2
    exit 1
    ;;
esac
