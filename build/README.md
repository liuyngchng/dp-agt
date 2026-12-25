# 部署指南（集群模式 · 微服务）

> 适用分支：cluster。控制面与 runner 分离，**每服务一台服务器**，runner 可水平扩容。

---

## 1. 架构与拓扑

> 端口一览：
> | 端口 | 归属 | 协议 | 说明 |
> |------|------|------|------|
> | `20001` | control | HTTPS | 主服务（管理后台 · 对外 API · 反向代理） |
> | `22001` | control | HTTP | ONLYOFFICE 内部下载服务（仅 llm_net 内部，不映射宿主机） |
> | `21001` | runner | HTTPS | runner 监听端口（同机多 runner 才需 `21002` 等不同端口） |
>
> 外部服务端口由 `cfg.yml` 的 `llm.base_url` 与 `prompt_config` 表（注入为 `DP_*` 环境变量）决定，非固定值。

![集群拓扑](../doc/topology.svg)

- **控制面**：唯一 SQLite 写者，挂载 `data/` 持久化目录。轻量，单实例。
- **runner**：无状态执行节点，不读 SQLite / prompts / secrets；本地 `runtime/tasks/` 重启即丢，但会话历史 `runtime/claude-config/` 挂载到 `data/claude-config` 持久化，重建后仍可 resume。
- **出站依赖**：runner 在执行任务时会以出站方式访问 LLM 网关（`api-gate`）、doc-util（WPS 续期）、rd-cli（审稿，异步+轮询）、业务回调、工作流服务、文件下载白名单。地址/令牌由 `prompt_config` 表加密注入 Agent 子进程环境变量（`DP_*`）。
- 控制面通过 `data/cfg.yml` 的 `runner.addresses` 静态认识各 runner，按容量 + 心跳选路。

---

## 2. 前置要求

| 依赖 | 说明 |
|------|------|
| Docker ≥ 24 | 本脚本用 `docker-compose`（v5 兼容 v2） |
| Node.js ≥ 22 | 仅构建机需要（`build.sh` 读取 `package.json` 版本号） |
| 内网互通 | 控制面能访问各 runner 的 `21001` 端口（同机多 runner 时为各自端口）；runner 能访问 LLM 网关 |
| 镜像分发 | 各服务器需要同一份 `dp-agt` 镜像（推 registry 或 `docker save/load`） |

## 3. 网络策略（内网需申请开通）

> 内网默认端口不通，需向网络管理员申请放行。下表是整套集群**运行时所有**需要的网络策略，缺一条会导致对应功能不可用。

### 3.1 必开策略

| # | 源 | 目的 | 端口 | 协议 | 用途 |
|---|-----|------|------|------|------|
| 1 | 外部业务系统 | 控制面服务器 | `20001` | HTTPS | 提交任务、查询结果 |
| 2 | 管理员终端 | 控制面服务器 | `20001` | HTTPS | 管理后台 |
| 3 | 控制面服务器 | 各 runner 服务器 | `21001`（同机多 runner 为各自端口） | HTTPS | 任务派发 / 心跳 / 取消 / 会话代理 |
| 4 | 各 runner 服务器 | LLM 网关 | `<网关端口>` | HTTP(S) | 跑 Claude Agent SDK |
| 5 | 控制面服务器 | LLM 网关 | `<网关端口>` | HTTP(S) | 管理后台 chat（不用可不开） |

### 3.2 按需策略（业务相关，runner 出站方向）

| # | 源 | 目的 | 端口 | 协议 | 用途 |
|---|-----|------|------|------|------|
| 6 | 各 runner 服务器 | 文件下载白名单地址 | 业务端口 | HTTPS | Agent 下载待处理文件 |
| 7 | 各 runner 服务器 | 业务回调地址（`DP_CALLBACK_URL`） | 业务端口 | HTTPS | Agent 回调处理结果 |
| 8 | 各 runner 服务器 | doc-util（`DP_DOC_RENEW_FILE_URL_API`） | 业务端口 | HTTP(S) | WPS 文件下载链接续期 |
| 9 | 各 runner 服务器 | rd-cli（`DP_DOC_AUDIT_API_URL`） | 业务端口 | HTTP(S) | 文档审稿（异步 + 轮询） |
| 10 | 各 runner 服务器 | 工作流服务（`DP_DOC_WORKFLOW_*`） | 业务端口 | HTTP(S) | 工作流配置 / 流转信息查询 |

### 3.3 基础设施策略

| # | 源 | 目的 | 端口 | 协议 | 用途 |
|---|-----|------|------|------|------|
| 11 | 各服务器 | 内网 DNS | `53` | TCP/UDP | 域名解析（仅当 `addr` 用域名时；用 IP 则不需要） |

### 3.4 申请清单模板（直接复制提交）

```
申请开通以下网络策略（AI 数字员工集群部署）：

【必开】
1. 外部系统      → 控制面服务器 <IP>:20001/tcp  (HTTPS)  任务提交与结果查询
2. 管理员终端    → 控制面服务器 <IP>:20001/tcp  (HTTPS)  管理后台
3. 控制面服务器  → 各 runner 服务器 <IP>:21001/tcp (HTTPS)  任务派发与心跳（同机多 runner 时为 21002 等各自端口）
4. 各 runner 服务器 → LLM 网关 (api-gate) <IP>:<端口>  (HTTP/HTTPS)  模型调用
5. 控制面服务器  → LLM 网关 (api-gate) <IP>:<端口>  (HTTP/HTTPS)  后台 chat（可选）

【按需·业务（runner 出站）】
6. 各 runner 服务器 → 文件下载白名单地址 <IP>:<端口>  下载文件
7. 各 runner 服务器 → 业务回调地址 <IP>:<端口>  结果回调
8. 各 runner 服务器 → doc-util <IP>:<端口>  WPS 链接续期
9. 各 runner 服务器 → rd-cli <IP>:<端口>  文档审稿
10. 各 runner 服务器 → 工作流服务 <IP>:<端口>  流转信息查询

【基础设施】
11. 各服务器      → 内网 DNS <IP>:53/tcp+udp  域名解析（用域名时）
```

### 3.5 注意点

- **端口号可配**：`20001` = `HOST_PORT`，`21001` = `RUNNER_PORT`（默认）；LLM 网关端口以 `cfg.yml` 的 `llm.base_url` 为准，外部服务端口以 `prompt_config` 表的 `DP_*` 配置为准。
- **第 3 条是集群内部通信**（控制面 → runner 的 `21001`，同机多 runner 时为各自端口），除对外端口外需单独开通。
- **runner 是"发起方"**：第 4、6、7、8、9、10 条都是 **runner 出站**流量，不是入站。只开入站端口，runner 会因访问不了 LLM 网关 / 文件服务器 / 外部服务而失败。
- **镜像离线分发**：镜像走本地打包 + 拷贝到服务器（`docker save/load`），不走 registry，无需为镜像拉取开网络策略。
- **构建机的联网**（下载 Node 二进制、`npm install`）属构建时行为，走代理即可，不列入运行时策略。

---

## 4. 快速开始

### 4.1 构建镜像

```bash
# 在构建机上执行一次
./build/build.sh 0.1.0
# 产出本地镜像 dp-agt:0.1.0（不导出、不打部署包）
```

### 4.2 交付：导出镜像 + 打包部署文件

```bash
# 构建镜像后，单独执行交付脚本，导出镜像归档 + 部署包
./build/delivery.sh 0.1.0
# 产出 dp-agt.0.1.0.<timestamp>.tar.gz       （Docker 镜像归档）
# 产出 dp-agt-deploy-config.0.1.0.<timestamp>.tar.gz （部署脚本/配置包）
```

> `delivery.sh` 不重新构建，只从本地已存在的镜像导出并打包部署文件。
> 版本号解析与 `build.sh` 一致（`VERSION` env > 位置参数 > `package.json`）。

### 4.3 分发镜像到各服务器（本地打包拷贝）

把上一步生成的镜像归档拷贝到各服务器后加载：

```bash
# 拷贝到每台 runner / 控制面服务器
scp dp-agt.0.1.0.<timestamp>.tar.gz user@<server-host>:/tmp/

# 各服务器：加载
ssh user@<server-host> "docker load < /tmp/dp-agt.0.1.0.<timestamp>.tar.gz"
```

> 每台服务器都需本地加载一份 `dp-agt` 镜像，`deploy.sh` 启动时会检查本地镜像是否存在。
> （等价的手动命令仍是 `docker save dp-agt:0.1.0 | gzip > dp-agt-0.1.0.tar.gz`，但推荐直接用 `delivery.sh`。）

### 4.4 生成认证 token

在**控制面服务器**上执行一次：

```bash
./build/deploy.sh gen-token
# 生成随机 token 写入 data/.runner-env（权限 600，已被 git 忽略）
```

把 `data/.runner-env` 复制到**每一台 runner 服务器**的同名路径，确保控制面与所有 runner 的 token 一致。

### 4.5 启动 runner

在**每台 runner 服务器**上（已放好镜像 + `data/.runner-env`）：

```bash
./build/deploy.sh up runner          # 默认监听 21001
```

> `deploy.sh up` 会自动 `mkdir -p` + `chown` runner 的 bind mount 源目录
> `data/{logs,claude-config,memory}`（见 `deploy.sh` 的 `ensure_bind_dirs`），
> 无需手动创建。若绕过脚本直接 `docker-compose -f build/compose.runner.yml up -d`，
> 请先手动执行：
>
> ```bash
> mkdir -p data/logs data/claude-config data/memory
> chown -R "${HOST_UID}:${HOST_GID}" data/logs data/claude-config data/memory
> ```
>
> 否则目录不存在时 Docker 会用 root 自动创建，容器内以 `HOST_UID`（非 root）运行
> 时写入日志 / 会话历史 / 记忆库会报 `EACCES`。

多台服务器各跑一个 runner 时，都用默认 21001 即可（宿主机端口互不冲突）；只有**同一台机器**上跑多个 runner 时才需要区分端口：

```bash
RUNNER_PORT=21001 ./build/deploy.sh up runner   # 第一个
RUNNER_PORT=21002 ./build/deploy.sh up runner   # 第二个
```

> ⚠ **同机多 runner 必须放在不同目录**：`deploy.sh` 会以部署目录名作为 compose 项目名（`COMPOSE_PROJECT_NAME`），不同目录才互不干扰。若都放在同名目录（或都叫 `build/` 目录），会因项目名相同而互相覆盖——后面启动的 runner 会把前面那个 stop 掉（旧版本还因 `container_name` 写死为 `dp-agt-runner` 直接顶掉）。推荐布局：

```bash
/data/dp-agt-runner1/   # RUNNER_PORT=21001 ./build/deploy.sh up runner
/data/dp-agt-runner2/   # RUNNER_PORT=21002 ./build/deploy.sh up runner
```

> 容器名由 compose 自动生成为 `项目名_runner_1`（如 `dp-agt-runner1-runner-1`、`dp-agt-runner2-runner-1`），无需手动指定；`down` / `restart` / `logs` 在各自目录内执行即可精准命中对应实例。

### 4.5.1 自定义 llm_net 网段（可选）

`deploy.sh up` 会自动创建共享网桥 `llm_net`（bridge），**默认网段由 Docker 自动分配（172.x）**，无需手动 `docker network create`。

如需固定网段（例如与已有 `11.234.0.0/16` 环境保持一致），两种方式任选：

```bash
# 方式一：命令行参数（推荐）
./build/deploy.sh up control --subnet=11.234.0.0/16 --gateway=11.234.0.1
./build/deploy.sh up runner   --subnet=11.234.0.0/16 --gateway=11.234.0.1

# 方式二：环境变量
LLM_NET_SUBNET=11.234.0.0/16 LLM_NET_GATEWAY=11.234.0.1 ./build/deploy.sh up control
```

> 注意：`llm_net` 是 control / runner / api-gate / doc-util 共享的网桥。只要在任意一个服务上首次创建，其余服务会直接复用；因此**固定网段时各服务应使用同一网段**。查看完整用法：`./build/deploy.sh --help`。

验证：

```bash
./build/deploy.sh ps runner
curl -k https://localhost:21001/status -H "Authorization: Bearer <token>"
# 返回 { "capacity": 5, "running_count": 0, "uptime_ms": ... }
```

### 4.6 配置并启动控制面

**① 编辑控制面服务器的 `data/cfg.yml`，填写各 runner 地址：**

```yaml
runner:
  addresses:
    - name: runner-1
      addr: https://192.168.1.11:21001     # runner 服务器 A 的内网 IP
      capacity: 5
    - name: runner-2
      addr: https://192.168.1.12:21001     # runner 服务器 B 的内网 IP
      capacity: 5
```

> `addr` 用 `https://`（runner 默认 HTTPS，自签证书，控制面客户端不校验）。
> 如需 HTTP，在 runner 环境变量设 `RUNNER_USE_HTTPS=0`，`addr` 相应改 `http://`。

**② 启动控制面：**

```bash
./build/deploy.sh up control
```

**③ 验证：**

```bash
./build/deploy.sh logs control     # 观察 runner_heartbeat 是否成功
curl -k https://<控制面IP>:20001/health
```

> 控制面启动后会把 `cfg.yml` 的 runner 列表同步进 SQLite 的 `runners` 表，并开始心跳探测。
> **修改 runner 列表后需重启控制面**：`./build/deploy.sh restart control`。

---

## 5. 扩容 runner

1. 新服务器放好镜像 + `data/.runner-env`
2. 启动 runner：`./build/deploy.sh up runner`
3. 在控制面 `data/cfg.yml` 的 `runner.addresses` 增加一行（name 唯一、addr 为新 IP）
4. 重启控制面：`./build/deploy.sh restart control`

---

## 6. 运维命令

```bash
# 通用
./build/deploy.sh ps                     # 查看本机 compose 状态（自动识别 control/runner）
./build/deploy.sh logs control           # 跟踪控制面日志
./build/deploy.sh logs runner            # 跟踪 runner 日志
./build/deploy.sh restart control        # 重启控制面
./build/deploy.sh restart runner         # 重启 runner
./build/deploy.sh down control           # 下线控制面
./build/deploy.sh down runner            # 下线 runner
```

---

## 7. 环境变量参考

| 变量 | 默认值 | 作用范围 | 说明 |
|------|--------|---------|------|
| `IMAGE_TAG` | `package.json` 版本 | 两者 | 镜像 tag；`deploy.sh` 默认用 `package.json` 版本 |
| `COMPOSE_PROJECT_NAME` | 部署目录名 | 两者 | compose 项目名；同机多 runner 时靠不同部署目录自动区分，一般无需手动设置 |
| `RUNNER_TOKEN` | 空 | 两者 | 控制面↔runner 认证，必填（`gen-token` 生成） |
| `HOST_UID` / `HOST_GID` | `id -u` / `id -g` | 两者 | 容器运行用户，匹配 `data/` 目录属主 |
| `HOST_PORT` | `20001` | 控制面 | 对外端口 |
| `RUNNER_PORT` | `21001` | runner | runner 监听端口（同机多 runner 才需区分，如 `21001`/`21002`） |
| `RUNNER_MAX_CONCURRENT` | `5` | runner | 单 runner 最大并发 SDK 数 |
| `RUNNER_TIMEOUT_MS` | `600000` | runner | 看门狗滑动超时 |
| `RUNNER_GRACE_MS` | `60000` | runner | 看门狗宽限 |
| `RUNNER_USE_HTTPS` | `1` | runner | `0` 退化为 HTTP |
| `LLM_NET_SUBNET` | 空（Docker 自动分配 172.x） | 两者 | `llm_net` 网桥子网，如 `11.234.0.0/16` |
| `LLM_NET_GATEWAY` | 空 | 两者 | `llm_net` 网桥网关，配合 `LLM_NET_SUBNET` |
| `ONLYOFFICE_DS_URL` | `http://onlyoffice-document-server:80` | 控制面 | DS 内部地址（反向代理目标，非浏览器地址） |
| `ONLYOFFICE_INTERNAL_BASE_URL` | `http://dp-agt-control:22001` | 控制面 | DS 下载文件时访问本服务的内部地址 |
| `ONLYOFFICE_JWT_SECRET` | 空 | 控制面 | 与 Document Server 的 JWT_SECRET 完全一致，为空则禁用 ONLYOFFICE |
| `ONLYOFFICE_DOWNLOAD_PORT` | `22001` | 控制面 | 内部下载服务监听端口 |

### ONLYOFFICE 文档在线预览（可选）

> 仅在配置 `ONLYOFFICE_JWT_SECRET` 后启用。未配置时系统行为与改动前完全一致：doc/docx 走 doc-util→PDF，xlsx/pptx 等无预览。

**部署步骤**：

```bash
# 1. 启动 Document Server（自动生成 JWT_SECRET 并写入 data/.runner-env）
./build/deploy-onlyoffice.sh

# 2. 重启控制面（自动加载 .runner-env 里的 ONLYOFFICE_JWT_SECRET）
./build/deploy.sh up control   # 用 up 而非 restart，确保新环境变量注入
```

**预览链路**：

```
浏览器 → control(20001 HTTPS) → 反向代理 → DS(80, llm_net 内部)
                                   ↓
                          DS 下载文件：control(22001 内部下载服务)
```

**关键设计**：

- **同源反向代理**：`/admin/onlyoffice-proxy/*` 和 `/cache/*` 两条路由把 DS 资源以同源 HTTPS 暴露给浏览器，无跨域/混合内容/证书问题；
- **doc 格式识别**：用 magic number 判真实格式，老 `.doc`（OLE2）先经 doc-util `/convert/doc` 转 docx 再渲染（doc-util 自带内容哈希缓存），真实 `.docx` 直接用原始文件；
- **缓存文件**：doc→docx 转换产物缓存到控制面本地 `runtime_dir/onlyoffice-cache/`，DS 经下载服务器 `cache:true` token 读取；
- **故障隔离**：任何 ONLYOFFICE 组件失败只打 `warn` 日志，不影响系统其他功能（详见 `src/services/onlyoffice-*.ts` 的 try/catch 与 error 事件处理）。

---

## 8. 常见问题

### Q1：控制面日志里 `runner_heartbeat_failed` 一直刷？

- 检查控制面能否访问 runner 的 `21001` 端口（`curl -k https://<runner-ip>:21001/status`；同机多 runner 时换成对应端口）
- 检查 `data/.runner-env` 里 token 是否与 runner 完全一致
- 检查 `cfg.yml` 的 `addr` 是否写对了协议（默认 `https://`）

### Q2：runner 起来后控制面不派任务过去？

- 控制面**启动后**才同步 `runners` 表，改完 `cfg.yml` 要 `restart control`
- 看 `runners.status` 是否 `up`（`docker exec dp-agt-control sqlite3 /app/data/app.db "select * from runners;"`）

### Q3：同一个 linkid 的任务会路由到不同 runner 吗？

不会。控制面用 `sessions.runner_id` 记住每个 linkid 的 session 归属，同 linkid 永远路由回原 runner（除非它已 down，则降级新建 session）。

### Q4：runner 挂了，上面的 session/workdir 丢失怎么办？

`claude-config/` 已挂载到宿主机 `data/claude-config`，runner 重建后会话历史仍在，可直接 resume。只有 `tasks/`（任务工作目录）会丢，但里面只是下载的临时文件，可重新下载、CLAUDE.md 可重新注入。若个别 runner 的宿主机数据也被清理，控制面发现原 runner down / session 丢失，会降级新建 session，业务仍可继续。

---

## 9. 目录与文件

| 路径 | 说明 |
|------|------|
| `build/build.sh` | 构建镜像 |
| `build/delivery.sh` | 交付：导出镜像归档 + 打包部署文件 |
| `build/compose.control.yml` | 控制面 compose 定义 |
| `build/compose.runner.yml` | runner compose 定义 |
| `build/deploy.sh` | 部署脚本（角色化命令） |
| `build/topology.svg` | 集群拓扑图（SVG） |
| `data/.runner-env` | 认证 token（本地生成，勿提交） |
| `data/cfg.yml` | 控制面配置（含 runner 列表） |
