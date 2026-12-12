# 部署说明

## 发布与更新（重要）

项目采用「基础镜像 + 增量挂载」的发布方式：镜像打包系统依赖与业务代码，
`web/`（前端页面）与 `dist/`（后端编译产物）从宿主机挂载进容器，日常小改动
只需替换这两个目录，**无需重发整包镜像**。

- `web/` 改动：替换后刷新浏览器即生效。
- `dist/` 改动：替换后需重启容器生效（`./build/deploy.sh restart <role>`）。
- `data/`：运行时数据目录，由 `deploy.sh up` 自动创建，**不要**手工清空。

### 首次部署（完整交付，含镜像）

在开发机上构建并导出完整交付物：

```bash
./build/build.sh            # 构建镜像
./build/delivery.sh image   # 导出镜像 + 部署包（含 web/ dist/）
```

产物（在项目根目录）：

- `dp-agt.<版本>.<时间戳>.tar.gz` —— 完整镜像归档
- `dp-agt-deploy-config.<版本>.<时间戳>.tar.gz` —— 部署包（脚本 + 配置 + web/ dist/）

把两个包都拷到服务器，`docker load` 导入镜像，解压部署包后按下面「启动服务」部署。

### 日常更新（增量交付，不重发镜像）

开发机上构建后打包部署文件（默认模式，不导出镜像）：

```bash
./build/build.sh              # 可选，会刷新 dist/
./build/delivery.sh           # 默认：只打部署包（脚本+配置+web/dist）
```

产物：

- `dp-agt-deploy-config.<版本>.<时间戳>.tar.gz`

拷到服务器，在项目根目录解压覆盖：

```bash
tar -xzf dp-agt-deploy-config.<版本>.<时间戳>.tar.gz -C /项目目录/
```

- 只有前端改动：刷新浏览器即可。
- 有 dist 或脚本改动：`./build/deploy.sh restart control` / `runner` 重启对应容器。

> ⚠️ `deploy.sh up` 会强制检查 `web/`、`dist/` 目录存在且非空，缺失直接报错退出，
> 防止 bind mount 用空目录（或镜像内旧内容）静默顶掉、导致版本错乱。
> 只有改 `package.json` 依赖、Node 版本、系统包或 `Dockerfile` 时才需要重新
> `./build/build.sh` + `./build/delivery.sh image` 走完整交付。

---

## 启动服务

跨机器集群部署：

```
  1. 生成 token:       ./build/deploy.sh gen-token
  2. 控制面服务器:      ./build/deploy.sh up control
  3. 每台 runner 服务器: ./build/deploy.sh up runner
```

多台服务器各跑一个 runner 时，都用默认端口 21001 即可。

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
