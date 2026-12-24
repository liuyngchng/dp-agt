## 1. 日志位置

运行日志写入`APP` 当前目录下的  `data/logs/`（`DATA_DIR/logs`，Docker 中为 `/app/data/logs`），按天滚动：

- 文件名：`app.<yyyy-MM-dd>.<n>.log`（当天活跃文件）；滚动后的旧文件压缩为 `app.<yyyy-MM-dd>.<n>.log.gz`
- 格式：每行一条 `JSON`，含 `datetime`（`YYYY-MM-DD HH:mm:ss`）、`msg`（事件名）、`task_id`、`linkid` 等字段
- `zgrep` 能同时读未压缩的 `.log` 与压缩的 `.gz`，历史日志无需先解压

## 2. 关键事件

按 `msg` 字段（事件名）区分日志类型：

| 事件 `msg`                                                   | 含义                          | 关键字段                                                  |
| ------------------------------------------------------------ | ----------------------------- | --------------------------------------------------------- |
| `request_received`                                           | 收到调用方请求                | `path`、`body`（含 `linkid`、`files`、`callback_url` 等） |
| `api_request_completed`                                      | 入队成功，返回给调用方        | `task_id`、`linkid`、`response`                           |
| `request_rejected`                                           | 请求被拒绝（400/404/409/503） | `request`、`response`（错误码/原因）                      |
| `task_processing` / `task_done` / `task_failed` / `task_cancelled` | 任务状态流转                  | `task_id`、`linkid`                                       |
| `sdk_run_start` / `sdk_run_complete` / `sdk_run_error`       | Claude Agent `SDK` 执行起止   | `taskId`、`linkid`、`durationMs`                          |
| `callback_request`                                           | Agent 发起回调的 curl 命令    | `command`                                                 |
| `callback_response`                                          | 回调对方的返回内容            | `callbackResponse`                                        |
| `auth_login_wrong_password` / `auth_login_user_not_found`    | 登录失败（密码错误 / 用户不存在） | `username`、`ip`                                        |
| `auth_login_account_locked` / `auth_login_ip_locked`         | 登录触发锁定（账号 / IP 维度） | `username` / `ip`、`fails`、`lockLevel`（阶梯档位）       |
| `user_login` / `user_logout_and_tokens_invalidated`          | 登录成功 / 登出（旧 token 失效） | `user`                                                  |
| `prompt_file_updated`                                        | 在线保存提示词 `.md`（写回磁盘） | `file`、`by`、`from_ip`、`force`                         |
| `prompt_version_rollback`                                    | 单文件提示词回滚到历史版本      | `file`、`version_id`、`to_hash`、`by`、`from_ip`          |
| `prompt_version_batch_rollback`                              | 整批回滚上传的提示词包          | `batch_id`、`files`、`by`、`from_ip`                      |

> 说明：`SDK` 的**最终输出正文**不落日志文件（只记长度 `outputLen`），完整结果存于数据库 `task_logs.sdk_output`，可在管理后台的「任务」/「数据表」页面查看。

> 提示词在线编辑保存（`PUT /admin/prompt-file`）每次都会写一条 `prompt_file_updated`，记录操作人 `by`、来源 IP `from_ip`、文件路径 `file`、是否强制覆盖 `force`。`from_ip` 取 socket 对端地址（不信任 `X-Forwarded-For`，避免伪造来源绕过按 IP 限流/锁定）。日志不落文件内容，仅记路径与操作人，避免泄露提示词正文。

> 登录防爆破（限流/锁定/退避）产生的 `429` 拒绝不在 `request_rejected` 里记录，而是由 `login-guard.ts` 直接返回 `429` + `Retry-After`，可通过 `auth_login_*_locked` 日志观察锁定行为。

## 3. 按 `linkid` 查看

假设 `linkid` 为 `xxxx`：

```bash
cd data/logs

# ① request —— 调用方的请求体 + 系统同步返回体
zgrep -h 'request_received\|api_request_completed\|request_rejected' app.*.log* \
  | grep 'xxxx'

# ② response —— 系统返回给调用方的响应体
zgrep -h 'api_request_completed' app.*.log* | grep 'xxxx'

# ③ callback —— Agent 回调的 curl 命令 + 对方返回内容
zgrep -h 'callback_request\|callback_response' app.*.log* | grep 'xxxx'

# ④ 一键串起完整链路（request → 任务流转 → SDK → callback）
zgrep -h -e 'request_received' -e 'api_request_completed' -e 'request_rejected' \
  -e 'task_processing' -e 'task_done' -e 'task_failed' -e 'task_cancelled' \
  -e 'sdk_run_start' -e 'sdk_run_complete' -e 'sdk_run_error' \
  -e 'callback_request' -e 'callback_response' \
  app.*.log* | grep 'xxxx'
```

每行是一条 `JSON`，可直接交给 `jq` 美化查看：

```bash
zgrep -h 'callback_response' app.*.log* | grep 'xxxx' | jq .
```

## 4. 技巧

- **只查某天**：把 glob 换成具体日期，如 `zgrep 'xxxx' app.2025-11-23.*.log*`
- **同一 `linkid` 有多轮任务**（session 复用）时，用 `task_id` 区分每次提交：先由 `api_request_completed` 拿到 `task_id`，再用 `grep '<task_id>'` 追对应的 `SDK` / `callback`记录
- **注意脱敏**：`request_received` 的 `body` 会打印原始请求体，可能含真实单位/人名，导出或贴出日志前先按需脱敏

## 5. 子智能体（`Agent` 工具）触发排查

某些任务（如 `doc1/auto` 的步骤 3B）会通过 `Agent` 工具启动一个独立的子智能体（Plan B）。子智能体的触发情况不落在 `data/logs/` 的文本日志里，需查数据库 `sdk_traces` 表（保存了 Agent SDK 全量消息流 JSON）。

**① 判断子智能体是否被触发**

子智能体被调用时，trace 中会出现 `"name":"Agent"` 的 `tool_use` 块：

```bash
sqlite3 data/app.db \
  "SELECT task_id FROM sdk_traces WHERE sdk_trace LIKE '%\"name\":\"Agent\"%' ORDER BY id DESC LIMIT 10;"
```

返回的 `task_id` 即调用了子智能体的任务。

**② 判断子智能体是否完成并返回**

子智能体返回结果时，trace 中会有对应 `tool_use_id` 的 `tool_result` 块，且内容含子智能体输出的 JSON（如 `opinion_text`、`suggest_leaders`）：

```bash
# 找到有 tool_result 的任务
sqlite3 data/app.db \
  "SELECT task_id FROM sdk_traces WHERE sdk_trace LIKE '%\"type\":\"tool_result\"%' AND sdk_trace LIKE '%opinion_text%' ORDER BY id DESC LIMIT 10;"
```

**③ 子智能体产生的消息会带 `agent_id`**

主线程消息无 `agent_id`，子智能体产生的消息带 `agent_id` 字段，可据此区分主/子智能体：

```bash
sqlite3 data/app.db \
  "SELECT task_id FROM sdk_traces WHERE sdk_trace LIKE '%\"agent_id\"%' ORDER BY id DESC LIMIT 10;"
```

**④ 关键判断对照表**

| 现象 | 含义 |
|------|------|
| trace 有 `"name":"Agent"` 的 `tool_use` | ✅ 子智能体已触发 |
| 有 `tool_use` 且后续有 `tool_result` | ✅ 子智能体完成并返回结果 |
| 搜不到 `"name":"Agent"` | ❌ 子智能体未被调用（主智能体未执行该步骤） |
| 有 `tool_use` 但无对应 `tool_result` | ❌ 子智能体启动后异常，查任务 `error_message` |

> 说明：完整的消息流也可在管理后台「任务详情 → sdk_output / SDK Trace」查看，`Agent` 工具的 `tool_use.input.prompt` 即传给子智能体的提示词，`tool_result` 里的 `text` 即子智能体的最终输出。