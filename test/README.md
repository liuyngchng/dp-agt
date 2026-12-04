# net-test 网络连通性测试容器

一个用于排查容器网络连通性的「探针」镜像。三个脚本共用同一个镜像
`net-test:latest`，以三种不同网络模式各启动一个容器，容器内预装了常用网络
排查工具，并内置一个健康检查 HTTP 服务，便于从其它容器或宿主机验证连通性。

## 三种网络模式

| 脚本 | 网络模式 | 默认容器名 | 健康检查端口 |
|---|---|---|---|
| `deploy.sh` | Docker 默认 `bridge` 网桥 | `net-test` | 50000 |
| `deploy-test.sh` | 自定义 `test_net` 网桥（自动创建） | `net-test-customized-bridge` | 50001 |
| `deploy-host.sh` | `--network host`（仅 Linux） | `net-test-host` | 50002 |

三个容器可同时启动，端口互不冲突。

- `bridge`：走 Docker 默认网桥，容器有独立 IP。
- `test_net`：自定义网桥（默认子网 `11.234.0.0/16`），脚本会自动创建/校验，
  适合模拟自定义网络环境。
- `host`：与宿主机共享网络栈，直接复用宿主机 `/etc/hosts` 与端口。
  仅 Linux 生效，Docker Desktop（Windows/macOS）不支持。

## 内置工具

| 包 | 命令 |
|---|---|
| `iproute2` | `ip`、`ss` |
| `iputils-ping` | `ping` |
| `net-tools` | `ifconfig`、`route`、`netstat` |
| `dnsutils` | `dig`、`nslookup` |
| `traceroute` | `traceroute` |
| `mtr` | `mtr` |
| `tcpdump` | `tcpdump` |
| `netcat-openbsd` | `nc` |
| — | `telnet`、`curl`、`wget` |
| `python3` | 内置健康检查服务 |

## 内置健康检查服务

容器启动后自动运行 `server.py`，监听各自端口（默认 50000/50001/50002，
可通过 `NETTEST_PORT` 环境变量覆盖）。

- `GET /health`、`/healthz`、`/` → 200 JSON：
  ```json
  {"status": "ok", "service": "net-test", "container": "<容器主机名>"}
  ```
- 其它路径 → 404 JSON。

## 构建（外网，联网）

```bash
./test/build.sh                                    # 无代理
./test/build.sh http_proxy=http://127.0.0.1:7890    # 有代理
```

产物输出到项目根目录：

- `net-test.latest.<时间戳>.tar.gz` — 镜像归档
- `net-test-deploy.<时间戳>.tar.gz` — 部署脚本包（含本 README）

构建前需本地已有 `ubuntu:24.04` 基础镜像（`docker pull ubuntu:24.04`）。

## 内网离线导入

把两个 tar.gz 拷贝到内网机器后：

```bash
# 1. 解压部署脚本包（含三个 deploy 脚本与本 README）
tar -xzf net-test-deploy.<时间戳>.tar.gz -C test/

# 2. 导入镜像
docker load -i net-test.latest.<时间戳>.tar.gz
```

## 启动与使用

```bash
./test/deploy.sh up          # 默认 bridge，容器 net-test，端口 50000
./test/deploy-test.sh up     # 自定义 test_net，端口 50001
./test/deploy-host.sh up     # host 模式，端口 50002

./test/deploy.sh exec        # 进入容器交互 shell
./test/deploy.sh logs        # 查看日志
./test/deploy.sh ps          # 查看状态
./test/deploy.sh down        # 停止并移除容器
```

启动后 `up` 输出会直接给出健康检查命令，例如：

```bash
# 从宿主机访问（bridge 模式，替换为实际容器 IP）
curl -sS http://<容器IP>:50000/health

# 从容器内访问自身
docker exec net-test curl -sS http://127.0.0.1:50000/health

# 从其它容器访问（同网段时用容器名）
docker exec <其它容器> curl -sS http://net-test:50000/health
```

## 环境变量

各脚本均支持同名环境变量覆盖默认值：

| 变量 | 说明 | 默认 |
|---|---|---|
| `NETTEST_IMAGE` | 镜像名 | `net-test:latest` |
| `NETTEST_CONTAINER` | 容器名 | 见上表 |
| `NETTEST_PORT` | 健康检查端口 | 见上表 |
| `TEST_NET_SUBNET` | `test_net` 子网（仅 deploy-test.sh） | `11.234.0.0/16` |
| `TEST_NET_GATEWAY` | `test_net` 网关（仅 deploy-test.sh） | `11.234.0.1` |

## 常见排查示例

```bash
# 进入容器
./test/deploy.sh exec

# 查网卡与路由
ip addr
ip route

# 探测端口连通性（nc 或 telnet）
nc -zv <目标IP> <端口>
telnet <目标IP> <端口>

# HTTP 探测
curl -v http://<目标>:<端口>/health

# DNS 解析
dig <域名>
nslookup <域名>

# 抓包（容器内）
tcpdump -i any -nn port <端口>
```
