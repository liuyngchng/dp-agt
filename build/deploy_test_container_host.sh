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
#   ./build/deploy_test_container_host.sh build       # 构建测试镜像 dp-agt-nettest:latest
#   ./build/deploy_test_container_host.sh up          # 启动探针容器（--network host）
#   ./build/deploy_test_container_host.sh exec        # 进入探针容器交互 shell
#   ./build/deploy_test_container_host.sh down        # 停止并移除探针容器
#   ./build/deploy_test_container_host.sh logs        # 查看探针容器日志
#   ./build/deploy_test_container_host.sh ps          # 查看探针容器状态
#
# 环境变量（均可被同名环境变量覆盖）:
#   NETTEST_IMAGE     镜像名（默认 dp-agt-nettest:latest）
#   NETTEST_CONTAINER 容器名（默认 dp-agt-nettest-host）
set -euo pipefail

# 定位项目根目录（本脚本位于 build/ 下）
PROJ_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJ_ROOT"

IMAGE="${NETTEST_IMAGE:-dp-agt-nettest:latest}"
CONTAINER="${NETTEST_CONTAINER:-dp-agt-nettest-host}"

msg()  { printf '\n\033[1;32m[nettest-host]\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33m[nettest-host]\033[0m %s\n' "$*"; }
die()  { printf '\n\033[1;31m[nettest-host]\033[0m %s\n' "$*" >&2; exit 1; }

require_image() {
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    die "镜像 $IMAGE 不存在。请先执行 ./build/deploy_test_container.sh build（两者共用同一镜像）"
  fi
}

cmd_build() {
  # 与 deploy_test_container.sh 共用同一个 Dockerfile.nettest 与镜像
  msg "构建测试镜像 $IMAGE (基于本机 ubuntu:24.04，预装 telnet/curl/wget)"
  docker build \
    -t "$IMAGE" \
    -f "$PROJ_ROOT/build/Dockerfile.nettest" \
    "$PROJ_ROOT/build"
  msg "构建完成: $IMAGE"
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
    "$IMAGE"

  local host_ip
  host_ip=$(ip -4 addr show scope global | grep -oP '(?<=inet\s)\d+(\.\d+){3}' | head -1 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo "localhost")

  echo "  容器名:    $CONTAINER"
  echo "  镜像:      $IMAGE"
  echo "  网络:      host（复用宿主机网络栈）"
  echo "  宿主机 IP: $host_ip"
  echo ""
  echo "  进入容器:  ./build/deploy_test_container_host.sh exec"
  echo "  可用命令:  telnet / curl / wget"
  echo ""
  echo "  host 模式探活示例（直接访问宿主机端口）:"
  echo "    docker exec $CONTAINER curl -sS --max-time 5 https://127.0.0.1:20001/health"
  echo "    docker exec $CONTAINER telnet <宿主机IP> <端口>"
}

cmd_exec() {
  local cid
  cid=$(docker ps -q -f "name=^/${CONTAINER}$")
  if [ -z "$cid" ]; then
    die "容器 $CONTAINER 未在运行。请先执行 ./build/deploy_test_container_host.sh up"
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
    sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *)
    echo "用法: $0 [build|up|exec|down|logs|ps]" >&2
    exit 1
    ;;
esac
