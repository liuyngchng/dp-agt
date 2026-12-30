#!/usr/bin/env bash
# AI 数字员工 — 集群部署脚本（微服务模式，每服务一台机器）
#
# 用法:
#   ./build/deploy.sh up control              # 在本机启动控制面
#   ./build/deploy.sh up runner               # 在本机启动 runner
#   ./build/deploy.sh down control            # 停止控制面
#   ./build/deploy.sh down runner             # 停止 runner
#   ./build/deploy.sh restart [control|runner] # 重启
#   ./build/deploy.sh logs [control|runner]   # 查看日志
#   ./build/deploy.sh ps [control|runner]     # 查看容器状态
#   ./build/deploy.sh gen-token               # 生成 RUNNER_TOKEN 并写入 data/.runner-env
#
# 环境变量（均可被同名环境变量覆盖）:
#   IMAGE_TAG   镜像版本（默认取 package.json 的 version）
#   HOST_PORT   控制面对外端口（默认 20001）
#   RUNNER_PORT runner 监听端口（默认 21001）
#   RUNNER_MAX_CONCURRENT  单 runner 最大并发（默认 8）
#   RUNNER_CONTAINER_NAME  runner 容器名（默认取部署目录名）
#   LLM_NET_SUBNET         llm_net 网桥子网（可选，如 11.234.0.0/16）
#   LLM_NET_GATEWAY        llm_net 网桥网关（可选，配合 LLM_NET_SUBNET）
#
# 首次部署会自动创建 llm_net 网桥（bridge，默认由 Docker 分配网段）。control / runner /
# api-gate 等挂在同一 llm_net 上后，控制面可用容器名（如 https://dp-agt-runner1:21001）
# 直接访问 runner，无需依赖宿主机 IP 与端口映射。
# 如需固定网段：./build/deploy.sh up control --subnet=11.234.0.0/16 --gateway=11.234.0.1
set -euo pipefail

# 定位项目根目录（本脚本位于 build/ 下）。用 BASH_SOURCE 而非 $0，
# 避免「用相对路径从项目外调用脚本」时 dirname 解析错位，导致 proj_root 算成 / 等错误值。
PROJ_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJ_ROOT"

# 默认项目名取部署目录名，让 control / runner1 / runner2 各自独立，
# 避免都落到 compose 文件所在目录名（build/）导致互相覆盖、误判孤儿容器。
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-$(basename "$PWD")}"

ENV_FILE="data/.runner-env"

# 自定义 llm_net 子网（可选）。
#   默认不指定 IP 段，由 Docker 自动分配（172.*）。
#   可通过环境变量 LLM_NET_SUBNET / LLM_NET_GATEWAY，或命令行参数 --subnet= / --gateway= 覆盖。
#   例：./build/deploy.sh up control --subnet=11.234.0.0/16 --gateway=11.234.0.1
LLM_NET_SUBNET="${LLM_NET_SUBNET:-}"
LLM_NET_GATEWAY="${LLM_NET_GATEWAY:-}"

# 从命令行参数中抽取 --subnet / --gateway（可出现在任意位置），其余参数原样返回。
PARSED_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --subnet=*)  LLM_NET_SUBNET="${1#*=}" ;;
    --gateway=*) LLM_NET_GATEWAY="${1#*=}" ;;
    --subnet)    LLM_NET_SUBNET="${2:-}"; shift ;;
    --gateway)   LLM_NET_GATEWAY="${2:-}"; shift ;;
    *)           PARSED_ARGS+=("$1") ;;
  esac
  shift
done
set -- "${PARSED_ARGS[@]}"

# ── 工具函数 ────────────────────────────────────────────────────
msg()  { printf '\n\033[1;32m[deploy]\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33m[deploy]\033[0m %s\n' "$*"; }
die()  { printf '\n\033[1;31m[deploy]\033[0m %s\n' "$*" >&2; exit 1; }

# 统一 compose 入口：优先用 `docker compose`（Docker Compose v2 插件），
# 无插件时回退到独立 `docker-compose`。当前环境（如 WSL2 Ubuntu 用 apt 装的
# docker-compose-plugin）只装了插件、没有 `docker-compose` 二进制，直接调会
# command not found，且因为脚本 set -e，静默退出导致 `up control` 无输出。
docker_compose() {
  if docker compose version >/dev/null 2>&1; then
    docker compose "$@"
  elif command -v docker-compose >/dev/null 2>&1; then
    docker-compose "$@"
  else
    die "未找到 docker compose：既没有 `docker compose`（v2 插件），也没有 `docker-compose`（v1 独立命令）。
  安装方法（任选其一）：
    Ubuntu/Debian:  sudo apt install docker-compose-plugin
    通用（官网脚本）: 见 https://docs.docker.com/compose/install/linux/"
  fi
}

pkg_version() {
  node -e "process.stdout.write(require('./package.json').version)" 2>/dev/null || echo "0.1.0"
}

load_env() {
  if [ -f "$ENV_FILE" ]; then
    # shellcheck disable=SC1090
    set -a; . "$ENV_FILE"; set +a
  fi
}

require_token() {
  if [ -z "${RUNNER_TOKEN:-}" ]; then
    die "RUNNER_TOKEN 未设置。请先执行 ./build/deploy.sh gen-token 生成，或手动 export RUNNER_TOKEN=xxx"
  fi
}

require_image() {
  local tag="${IMAGE_TAG:-$(pkg_version)}"
  if ! docker image inspect "dp-agt:$tag" >/dev/null 2>&1; then
    die "镜像 dp-agt:$tag 不存在。请执行 ./build/build.sh 构建镜像，或将镜像推送到本机 registry。"
  fi
}

# control 依赖 data/cfg.yml（llm.base_url、runner.addresses 等），缺失则直接报错，
# 避免起一个注定启动失败的容器。runner 纯靠环境变量运行，无需该文件。
require_cfg() {
  [ -f "data/cfg.yml" ] || die "缺少 data/cfg.yml：control 启动必须依赖该文件（llm.base_url、runner.addresses 等）。请参照 data/cfg.yml.template 创建。"
}

resolve_compose() {
  local role="$1"
  case "$role" in
    control)  echo "build/compose.control.yml" ;;
    runner)   echo "build/compose.runner.yml" ;;
    *)
      die "未知角色: '$role'。可选: control | runner"
      ;;
  esac
}

# 检测并自动创建 llm_net 网桥（两个 compose 都声明其为 external: true，
# 但 Docker 不会自动创建 external 网络，首次部署会直接报错）。
# control / runner 挂到同一 llm_net 后，control 才能用容器名（如 dp-agt-runner1）
# 直接访问 runner，而 api-gate / doc-util 等外部服务也在此网上。
ensure_llm_net() {
  if ! command -v docker >/dev/null 2>&1; then
    die "未找到 docker 命令，无法管理 llm_net 网桥"
  fi

  # gateway 依赖 subnet；只传 gateway 不传 subnet 时 Docker 会报错，这里提前拦截。
  if [[ -z "$LLM_NET_SUBNET" && -n "$LLM_NET_GATEWAY" ]]; then
    die "指定了 --gateway 但未指定 --subnet，请同时提供 --subnet=..."
  fi

  local create_args=(--driver bridge)
  if [[ -n "$LLM_NET_SUBNET" ]]; then
    create_args+=(--subnet="$LLM_NET_SUBNET")
    [[ -n "$LLM_NET_GATEWAY" ]] && create_args+=(--gateway="$LLM_NET_GATEWAY")
  fi

  if docker network inspect llm_net >/dev/null 2>&1; then
    # 仅当显式指定 subnet 时才校验既有网段是否一致；未指定时直接复用既有网桥。
    if [[ -n "$LLM_NET_SUBNET" ]]; then
      local current_subnet
      current_subnet=$(docker network inspect llm_net --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null)
      if [ "$current_subnet" != "$LLM_NET_SUBNET" ]; then
        warn "检测到 llm_net 网桥 subnet 为 $current_subnet，需要重建为 $LLM_NET_SUBNET"
        warn "请先 down 所有 control/runner 容器，然后 docker network rm llm_net，再重新部署"
        return 1
      fi
    fi
    return 0
  fi

  if [[ -n "$LLM_NET_SUBNET" ]]; then
    msg "检测到 llm_net 网桥不存在，自动创建 (driver=bridge, subnet=$LLM_NET_SUBNET)"
  else
    msg "检测到 llm_net 网桥不存在，自动创建 (driver=bridge, 使用 Docker 默认网段)"
  fi
  docker network create "${create_args[@]}" llm_net
}

# 预创建 compose 里所有 bind mount 的源目录（owner 为当前用户）。
# 否则目录不存在时 Docker 会用 root 自动创建，容器内以 HOST_UID 运行时写不进去（EACCES）。
# 仅处理「项目根目录内」的源路径（相对路径 ../xxx 解析后仍在本项目内）；绝对路径挂系统目录的不碰。
ensure_bind_dirs() {
  local compose_file="$1"

  docker_compose -f "$compose_file" config 2>/dev/null \
    | awk '/source:/{sub(/^[ \t]*source:[ \t]*/, ""); print}' \
    | while IFS= read -r src; do
        [ -z "$src" ] && continue
        case "$src" in
          "$PROJ_ROOT"/*)
            mkdir -p "$src"
            # 容器以 HOST_UID:HOST_GID 运行，bind mount 目录须该 uid/gid 可写。
            # root 部署时 data/ 属主是 root，不改属主会导致容器内非 root 用户写日志/数据库时报 EACCES。
            chown -R "${HOST_UID}:${HOST_GID}" "$src" 2>/dev/null || true
            ;;
          *) ;;  # 项目外路径：不预创建
        esac
      done
}

# 移除同名旧容器。control 使用固定 container_name（单点），若旧容器来自
# 另一个 compose 项目（历史部署的 COMPOSE_PROJECT_NAME 不同），`up` 会因
# 名字冲突失败。control 状态都在 data/ 卷，容器本身无状态，直接重建即可。
# runner 现在也有固定 container_name，但它每目录一个、且有运行态，强制删除会
# 杀掉在途任务；名字冲突应交由 compose 报错，而不是静默顶掉，故此处仅处理 control。
remove_stale_container() {
  local compose_file="$1"
  local role="$2"
  [ "$role" = "control" ] || return 0
  local cname
  cname=$(docker_compose -f "$compose_file" config 2>/dev/null | awk '/container_name:/{print $2; exit}')
  [ -z "$cname" ] && return 0
  if docker ps -aq -f "name=^/${cname}$" | grep -q .; then
    warn "检测到同名旧容器 $cname，先停止并移除（单点 control 直接重建）"
    docker rm -f "$cname" >/dev/null
  fi
}

# 提示词目录 seed：prompts/ 挂载宿主机后，doc1/ 等在线编辑内容持久化在宿主机。
# 首次部署（宿主机 prompts/ 缺失或为空）时，从镜像拷贝完整 prompts（含 doc1 初始模板）；
# 之后部署不再触碰，仅由交付包覆盖 claude-md.md / sections/。
seed_prompts() {
  local tag="${IMAGE_TAG:-$(pkg_version)}"
  local prompts_dir="$PROJ_ROOT/prompts"

  # 已存在且非空 → 保留在线编辑内容，不做任何改动
  if [[ -d "$prompts_dir" ]] && [[ -n "$(ls -A "$prompts_dir" 2>/dev/null)" ]]; then
    return 0
  fi

  msg "宿主机 prompts/ 为空，从镜像 dp-agt:$tag 拷贝初始提示词（含 doc1 模板）"
  local tmpc
  tmpc=$(docker create "dp-agt:$tag" true 2>/dev/null) || \
    die "无法创建临时容器从镜像 seed prompts/，请确认镜像 dp-agt:$tag 存在"
  mkdir -p "$prompts_dir"
  docker cp "$tmpc:/app/prompts/." "$prompts_dir" >/dev/null 2>&1 || \
    { docker rm -f "$tmpc" >/dev/null 2>&1; die "从镜像拷贝 /app/prompts 失败"; }
  docker rm -f "$tmpc" >/dev/null 2>&1
  chown -R "${HOST_UID}:${HOST_GID}" "$prompts_dir" 2>/dev/null || true
  msg "提示词目录已初始化（此后仅部署包覆盖 claude-md.md / sections，doc1 保留在线编辑内容）"
}

# 增量发布目录检查：web/ dist/ prompts/ 等挂载目录在 compose 里指向宿主机 ../web ../dist ../prompts，
# 必须人工（或由 delivery.sh 完整包）预先放置，缺失则直接报错退出，防止用镜像内旧内容
# 静默顶掉、导致版本错乱。control 需 web+dist+prompts，runner 仅需 dist。
require_overlay_dirs() {
  local compose_file="$1"

  local mounts
  mounts=$(docker_compose -f "$compose_file" config 2>/dev/null | awk '
    /source:/ { src=$0; sub(/^[ \t]*source:[ \t]*/, "", src) }
    /target:/ { tgt=$0; sub(/^[ \t]*target:[ \t]*/, "", tgt); if (src != "") { print src "\t" tgt; src="" } }
  ')

  local line src tgt missing=""
  while IFS=$'\t' read -r src tgt; do
    [[ -z "$src" || -z "$tgt" ]] && continue
    case "$tgt" in
      /app/web|/app/dist|/app/prompts) ;;
      *) continue ;;
    esac
    [[ "$src" == "$PROJ_ROOT"/* ]] || continue

    if [[ ! -d "$src" ]] || [[ -z "$(ls -A "$src" 2>/dev/null)" ]]; then
      missing+="  - $src  (容器内 $tgt)"$'\n'
    else
      chown -R "${HOST_UID}:${HOST_GID}" "$src" 2>/dev/null || true
    fi
  done <<< "$mounts"

  if [[ -n "$missing" ]]; then
    die "增量发布目录缺失或为空，请先解压完整交付包或 overlay 增量包后再部署：
$missing
  注：data/ 等运行时目录会自动创建，但 web/ dist/ prompts/ 需人工放置，故意不自动初始化以避免误用旧版本内容。"
  fi
}

# ── 子命令 ──────────────────────────────────────────────────────
cmd_gen_token() {
  if [ -f "$ENV_FILE" ] && grep -q '^RUNNER_TOKEN=' "$ENV_FILE" 2>/dev/null; then
    warn "$ENV_FILE 已存在 RUNNER_TOKEN，跳过生成"
    cat "$ENV_FILE"
    return 0
  fi
  local token
  token=$(openssl rand -hex 32 2>/dev/null || head -c32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  mkdir -p data
  printf 'RUNNER_TOKEN=%s\n' "$token" > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  msg "已生成 RUNNER_TOKEN 并写入 $ENV_FILE（权限 600）"
  echo ""
  echo "  该文件会被 deploy.sh 自动加载。跨机器部署时，请把此 token 复制到"
  echo "  所有 runner 服务器上（data/.runner-env），确保控制面与所有 runner 一致。"
  echo ""
  cat "$ENV_FILE"
}

cmd_up() {
  local role="${1:-}"
  [ -z "$role" ] && die "用法: ./build/deploy.sh up <control|runner>"
  local compose_file
  compose_file=$(resolve_compose "$role")
  load_env
  require_token
  require_image
  [ "$role" = "control" ] && require_cfg

  export HOST_UID="${HOST_UID:-$(id -u)}"
  export HOST_GID="${HOST_GID:-$(id -g)}"
  # Claude Code 禁止以 root 运行（bypassPermissions → --dangerously-skip-permissions 安全检查）。
  # 生产环境常以 root 执行 deploy.sh，导致 HOST_UID/HOST_GID=0、容器内即为 root、SDK 任务报错。
  # 这里统一回退到镜像内置的非 root 用户 agent（uid/gid 1000）。
  if [ "$HOST_UID" = "0" ] || [ "$HOST_GID" = "0" ]; then
    warn "检测到以 root 部署，容器用户回退为 1000:1000（Claude Code 安全限制）"
    HOST_UID=1000
    HOST_GID=1000
  fi
  export IMAGE_TAG="${IMAGE_TAG:-$(pkg_version)}"
  export HOST_PORT="${HOST_PORT:-20001}"
  export RUNNER_PORT="${RUNNER_PORT:-21001}"
  export RUNNER_MAX_CONCURRENT="${RUNNER_MAX_CONCURRENT:-8}"
  export RUNNER_TIMEOUT_MS="${RUNNER_TIMEOUT_MS:-600000}"
  export RUNNER_GRACE_MS="${RUNNER_GRACE_MS:-60000}"
  export RUNNER_TASK_RETENTION_DAYS="${RUNNER_TASK_RETENTION_DAYS:-180}"
  # runner 容器名默认取部署目录名（同机多 runner 时各自独立），
  # 控制面通过 llm_net 内置 DNS 用容器名访问，如 https://dp-agt-runner1:21001
  export RUNNER_CONTAINER_NAME="${RUNNER_CONTAINER_NAME:-$COMPOSE_PROJECT_NAME}"
  # ONLYOFFICE 文档在线预览（可选，仅 control 需要）
  # DS_URL 是 dp-agt 反向代理访问 DS 的内部地址（容器名），非浏览器地址
  export ONLYOFFICE_DS_URL="${ONLYOFFICE_DS_URL:-http://onlyoffice-document-server:80}"
  export ONLYOFFICE_INTERNAL_BASE_URL="${ONLYOFFICE_INTERNAL_BASE_URL:-http://dp-agt-control:22001}"
  export ONLYOFFICE_JWT_SECRET="${ONLYOFFICE_JWT_SECRET:-}"
  export ONLYOFFICE_DOWNLOAD_PORT="${ONLYOFFICE_DOWNLOAD_PORT:-22001}"
  # 数据共享接口地址：单机/同网络默认容器名；多机部署 export DP_AGENT_STORE_URL=https://<控制面宿主机IP>:20001/api/store
  export DP_AGENT_STORE_URL="${DP_AGENT_STORE_URL:-https://dp-agt-control:20001/api/store}"

  local host_ip
  host_ip=$(ip -4 addr show scope global | grep -oP '(?<=inet\s)\d+(\.\d+){3}' | head -1 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo "localhost")

  msg "启动 $role (镜像 dp-agt:$IMAGE_TAG)"
  ensure_llm_net
  ensure_bind_dirs "$compose_file"
  [ "$role" = "control" ] && seed_prompts
  require_overlay_dirs "$compose_file"
  remove_stale_container "$compose_file" "$role"
  docker_compose -f "$compose_file" up -d

  case "$role" in
    control)
      echo "  控制面:    https://$host_ip:${HOST_PORT}"
      echo "  健康检查:  https://$host_ip:${HOST_PORT}/health"
      echo ""
      echo "  ⚠ 自签证书，浏览器请点\"高级\"→\"继续访问\""
      echo ""
      echo "  ⚠ 同机部署时，请确认 data/cfg.yml 中 runner.addresses 用容器名（https://<容器名>:<RUNNER_PORT>）:"
      awk '/^runner:/,0' data/cfg.yml 2>/dev/null | grep -A10 'addresses:' || true
      ;;
    runner)
      echo "  runner 容器名: $RUNNER_CONTAINER_NAME"
      echo "  runner:     https://$host_ip:${RUNNER_PORT}"
      echo "  /status:    https://$host_ip:${RUNNER_PORT}/status"
      echo "  并发上限:   $RUNNER_MAX_CONCURRENT"
      echo ""
      echo "  ⚠ 同机部署时，控制面 data/cfg.yml 的 runner.addresses 请填: https://${RUNNER_CONTAINER_NAME}:${RUNNER_PORT}"
      ;;
  esac
}

cmd_down() {
  local role="${1:-}"
  [ -z "$role" ] && die "用法: ./build/deploy.sh down <control|runner>"
  local compose_file
  compose_file=$(resolve_compose "$role")
  load_env
  export IMAGE_TAG="${IMAGE_TAG:-$(pkg_version)}"
  export HOST_PORT="${HOST_PORT:-20001}"
  export RUNNER_PORT="${RUNNER_PORT:-21001}"

  msg "停止并移除 $role 容器"
  docker_compose -f "$compose_file" down
}

cmd_restart() {
  local role="${1:-}"
  [ -z "$role" ] && die "用法: ./build/deploy.sh restart <control|runner>"
  local compose_file
  compose_file=$(resolve_compose "$role")
  load_env
  export IMAGE_TAG="${IMAGE_TAG:-$(pkg_version)}"
  export HOST_PORT="${HOST_PORT:-20001}"
  export RUNNER_PORT="${RUNNER_PORT:-21001}"

  msg "重启 $role"
  docker_compose -f "$compose_file" restart
}

cmd_logs() {
  local role="${1:-}"
  [ -z "$role" ] && die "用法: ./build/deploy.sh logs <control|runner>"
  local compose_file
  compose_file=$(resolve_compose "$role")
  load_env
  docker_compose -f "$compose_file" logs -f --tail=100
}

cmd_ps() {
  local role="${1:-}"
  if [ -z "$role" ]; then
    # 显示全部角色的 compose 状态
    local found=false
    for f in build/compose.control.yml build/compose.runner.yml; do
      if [ -f "$f" ]; then
        echo "=== $f ==="
        docker_compose -f "$f" ps 2>/dev/null || echo "  (未运行)"
        found=true
      fi
    done
    $found || echo "未找到 compose 文件"
  else
    local compose_file
    compose_file=$(resolve_compose "$role")
    docker_compose -f "$compose_file" ps
  fi
}

# ── 入口 ────────────────────────────────────────────────────────
cmd="${1:-}"
shift || true
case "$cmd" in
  up)        cmd_up "$@" ;;
  down)      cmd_down "$@" ;;
  restart)   cmd_restart "$@" ;;
  logs)      cmd_logs "$@" ;;
  ps|status) cmd_ps "$@" ;;
  gen-token) cmd_gen_token ;;
  -h|--help|help)
    # 打印头部注释块（从第 2 行到 set -euo pipefail 之前），去掉行首 #。
    awk 'NR==1{next} /^set -euo pipefail/{exit} {sub(/^# ?/, ""); print}' "$0"
    ;;
  *)
    echo "用法: $0 [up|down|restart|logs|ps] <control|runner>" >&2
    echo "      $0 gen-token" >&2
    exit 1
    ;;
esac