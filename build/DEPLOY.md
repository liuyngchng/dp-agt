跨机器集群部署:

  1. 生成 token:       ./build/deploy.sh gen-token
  2. 控制面服务器:      ./build/deploy.sh up control
  3. 每台 runner 服务器: ./build/deploy.sh up runner

  多台服务器各跑一个 runner 时，都用默认端口 21001 即可；

 同一台机器上跑多个 runner 才需要区分端口（注意 runner 不会使用任何 ./data/cfg.yml 中的配置参数）例如:

```sh
RUNNER_PORT=21001 RUNNER_MAX_CONCURRENT=8 ./build/deploy.sh up runner   # 第一个
RUNNER_PORT=21002 RUNNER_MAX_CONCURRENT=8  ./build/deploy.sh up runner   # 第二个
```

 详细说明见 ./build/deploy.sh --help

---

## llm_net 网桥（自动创建）

`deploy.sh up` 会自动检测并创建 `llm_net`（bridge）网桥，无需手动 `docker network create`。
control / runner / api-gate / doc-util 等外部服务挂在同一 `llm_net` 上，可通过容器名互访。

**默认网段由 Docker 自动分配**（172.x）。如需固定网段（如 `11.234.0.0/16`），用命令行参数或环境变量，各服务需保持同一网段：

```bash
./build/deploy.sh up control --subnet=11.234.0.0/16 --gateway=11.234.0.1
LLM_NET_SUBNET=11.234.0.0/16 LLM_NET_GATEWAY=11.234.0.1 ./build/deploy.sh up runner
```

查看完整用法：`./build/deploy.sh --help`。

同机部署时，控制面用容器名访问 runner（而非宿主机 IP），data/cfg.yml 里填：

```yaml
runner:
  addresses:
    - name: runner-1
      addr: https://dp-agt-runner1:21001
    - name: runner-2
      addr: https://dp-agt-runner2:21002
```

runner 的容器名默认取**部署目录名**（可显式用 `RUNNER_CONTAINER_NAME` 覆盖）：
- 目录 `/data/dp-agt-runner1/` → 容器名 `dp-agt-runner1`
- 目录 `/data/dp-agt-runner2/` → 容器名 `dp-agt-runner2`

控制面容器名固定为 `dp-agt-control`。跨机器部署（不同物理机）时无共享 llm_net，
addr 仍填各 runner 服务器的内网 IP。
