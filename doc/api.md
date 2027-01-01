# AI 数字员工 对外接口文档

Base URL: `https://<host>:20001`

认证方式：请求头 `Authorization: Bearer <token>` 或 `X-Api-Key: <token>`

---

## 1. 提交任务

```
POST /api/v1/<path>
```

核心业务接口。path 由管理员在后台配置，每个 path 绑定一套提示词模板。请求到达后立即返回 task_id，异步处理完成后回调 `callback_url`。

**请求体（JSON）**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `linkid` | string | 是 | 业务流水号，回调时原样带回 |
| `callback_url` | string | 是 | 回调地址，处理完后 POST 到这里 |
| `*` | any | 否 | 其他字段无限制，全部透传给 AI 智能体 |

**响应** (200)

```json
{
  "code": 0,
  "timestamp": "2026-01-01 12:00:00",
  "message": "success",
  "task_id": "550e8400-e29b-41d4-a716-446655440000",
  "linkid": "doc_001"
}
```

**错误响应**

| code | HTTP | 说明 |
|------|------|------|
| 1001 | 404 | 接口路径不存在 |
| 1001 | 400 | 缺少 linkid / callback_url / 请求体为空 |
| 1003 | 401 | API Token 无效 |
| 2002 | 503 | 任务队列已满 |

**回调格式**（AI 数字员工 → callback_url）

成功：
```json
{
  "code": 0,
  "timestamp": "2026-01-01 12:02:30",
  "message": "success",
  "task_id": "550e8400-...",
  "linkid": "doc_001",
  "data": { ... }
}
```

失败：
```json
{
  "code": 5000,
  "timestamp": "2026-01-01 12:02:30",
  "message": "Agent 处理失败: <错误原因>",
  "task_id": "550e8400-...",
  "linkid": "doc_001",
  "data": null
}
```

回调失败会自动重试（最多 3 次，指数退避）。

**示例**

```bash
curl -k -w'\n' --noproxy '*' -X POST https://localhost:20001/api/v1/document/classify \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your_api_token" \
  -d '{
    "linkid": "doc_20260101_0001",
    "callback_url": "https://your-system/api/callback",
    "process_type": "company_receive",
    "current_step": "收文登记",
    "form_data": {
      "title": "关于2026年度工作安排的通知",
      "from_org": "集团办公室",
      "deadline": "2026-02-15"
    },
    "files": [
      {
        "file_url": "https://file-server/attachments/doc.pdf",
        "file_type": "main_body",
        "file_name": "红头文件.pdf"
      }
    ],
    "next_nodes": ["部门会签", "领导审批"]
  }'
```

---

## 2. 查询进行中任务

```
GET /api/v1/tasks
```

列出所有未结束的任务（pending / processing 状态）。

**响应** (200)

```json
{
  "code": 0,
  "timestamp": "2026-01-01 12:05:00",
  "message": "success",
  "task_id": "",
  "linkid": "",
  "data": {
    "total": 2,
    "tasks": [
      {
        "task_id": "550e8400-...",
        "session_id": "xxx",
        "interface_path": "document/classify",
        "status": "processing",
        "created_at": "2026-01-01 12:00:00"
      },
      {
        "task_id": "660e8400-...",
        "session_id": "yyy",
        "interface_path": "document/route",
        "status": "pending",
        "created_at": "2026-01-01 12:04:00"
      }
    ]
  }
}
```

**示例**

```bash
curl -k -w'\n' --noproxy '*' https://localhost:20001/api/v1/tasks \
  -H "Authorization: Bearer your_api_token"
```

---

## 3. 取消任务

```
DELETE /api/v1/tasks/<task_id>
```

取消一个任务。支持 `pending`（排队中）和 `processing`（执行中）两种状态。

- `pending`：从队列移除并置 `cancelled`，同步返回「任务已取消」。
- `processing`：中断 SDK 执行，先置 `cancelled`，返回「任务停止中」，执行体收尾后覆盖最终信息。

**响应** (200)

```json
{
  "code": 0,
  "message": "任务已取消",
  "task_id": "550e8400-..."
}
```

**注意**：`processing` 取消时 `message` 为「任务停止中」。已结束（`completed` / `failed` / `cancelled`）的任务无法取消。

**示例**

```bash
curl -k -w'\n' --noproxy '*' -X DELETE https://localhost:20001/api/v1/tasks/550e8400-e29b-41d4-a716-446655440000 \
  -H "Authorization: Bearer your_api_token"
```

---

## 4. 任务日志（快照）

```
GET /api/v1/task/log?taskid=<task_id>
```

查看任务的完整上下文，包括原始请求、渲染后的提示词、AI 智能体输出等（`task_logs` 表快照）。

**响应** (200)

```json
{
  "code": 0,
  "timestamp": "2026-01-01 12:10:00",
  "message": "success",
  "task_id": "550e8400-...",
  "data": {
    "task_id": "550e8400-...",
    "session_id": "xxx",
    "path": "document/classify",
    "status": "completed",
    "request_body": { "linkid": "doc_001", ... },
    "prompt": "# 文档处理任务\n\n...",
    "sdk_output": "```json\n{\"need_human\": false, ...}\n```",
    "error_message": null,
    "created_at": "2026-01-01 12:00:00",
    "finished_at": "2026-01-01 12:02:30"
  }
}
```

**字段说明**

| 字段 | 说明 |
|------|------|
| `request_body` | 原始请求 JSON |
| `prompt` | 占位符渲染后的完整提示词 |
| `sdk_output` | AI 智能体输出的原始文本 |
| `error_message` | 失败时的错误信息 |

**示例**

```bash
curl -k -w'\n' --noproxy '*' "https://localhost:20001/api/v1/task/log?taskid=550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer your_api_token"
```

---

## 5. 任务状态（轻量）

```
GET /api/v1/task/status?taskid=<task_id>
```

仅返回任务当前状态，不返回日志/输出等大字段。

**响应** (200)

```json
{
  "code": 0,
  "timestamp": "2026-01-01 12:10:00",
  "message": "success",
  "task_id": "550e8400-...",
  "data": {
    "status": "processing"
  }
}
```

`data.status` 取值见文末「任务状态说明」。

**示例**

```bash
curl -k -w'\n' --noproxy '*' "https://localhost:20001/api/v1/task/status?taskid=550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer your_api_token"
```

---

## 6. 任务审计日志（时间线）

```
GET /api/v1/task/audit/<task_id>[?format=json|html]
```

查看任务生命周期的时间线，按创建 → 渲染 → 执行 → 回调的顺序展示完整事件链。默认返回 HTML（`format=html`），指定 `?format=json` 返回 JSON。

**响应** (200, `format=json`)

```json
{
  "code": 0,
  "timestamp": "2026-01-01 12:10:00",
  "message": "success",
  "task_id": "550e8400-...",
  "data": {
    "task_id": "550e8400-...",
    "session_id": "xxx",
    "path": "document/classify",
    "status": "completed",
    "created_at": "2026-01-01 12:00:00",
    "finished_at": "2026-01-01 12:02:30",
    "timeline": [
      {
        "time": "2026-01-01 12:00:00",
        "type": "create",
        "title": "任务创建",
        "detail": "访问路径: document/classify"
      },
      {
        "time": "2026-01-01 12:00:00",
        "type": "input",
        "title": "收到请求数据",
        "detail": "{\n  \"linkid\": \"doc_001\", ...\n}"
      }
    ]
  }
}
```

`format=html`（默认）时返回一个可直接在浏览器中查看的 HTML 页面，带时间线可视化。

**示例**

```bash
# HTML 格式（默认）
curl -k -w'\n' --noproxy '*' "https://localhost:20001/api/v1/task/audit/550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer your_api_token"

# JSON 格式
curl -k -w'\n' --noproxy '*' "https://localhost:20001/api/v1/task/audit/550e8400-e29b-41d4-a716-446655440000?format=json" \
  -H "Authorization: Bearer your_api_token"
```

---

## 7. 完整对话记录

```
GET /api/v1/task/trace?taskid=<task_id>[&format=json|html|md]
```

返回该任务 Agent 的完整 SDK 消息流（已过滤 `system` 内部记账消息），用于了解任务「为什么这么处理」的全过程。

`format` 参数：

| 值 | 默认 | 说明 |
|---|---|---|
| `json` | ✅ | 返回 JSON，`data.messages` 为消息对象数组 |
| `html` | | 返回可直接在浏览器中查看的 HTML 页面，按序号平铺，无折叠、无语法着色 |
| `md` | | 返回 Markdown 文本，可直接保存为 `.md` 文件 |

**响应** (200, `format=json`)

```json
{
  "code": 0,
  "timestamp": "2026-01-01 12:10:00",
  "message": "success",
  "task_id": "550e8400-...",
  "data": {
    "task_id": "550e8400-...",
    "session_id": "xxx",
    "path": "document/classify",
    "status": "completed",
    "messages": [
      { "type": "user", "message": { ... } },
      { "type": "assistant", "message": { "content": [ ... ] } },
      { "type": "assistant", "message": { "content": [ ... ] } }
    ]
  }
}
```

`messages` 为 Agent SDK 消息流数组，元素类型包括 `user` / `assistant`（含 `text` 与 `tool_use` 块）/ `tool_result` / `result` 等（`system` 已过滤）。

**HTML / Markdown 展示内容**

每条消息按顺序展示，包含时间戳和角色标签（`[用户]` / `[助手]` / `[结果]`）：
- `text` 文本块以代码块/`<pre>` 展示
- `tool_use` 工具调用展示工具名和参数 JSON
- `tool_result` 工具返回展示返回文本
- `thinking` / `redacted_thinking` 展示思考内容或过滤提示

**示例**

```bash
# JSON（默认）
curl -k -w'\n' --noproxy '*' "https://localhost:20001/api/v1/task/trace?taskid=550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer your_api_token"

# HTML 页面
curl -k -w'\n' --noproxy '*' "https://localhost:20001/api/v1/task/trace?taskid=550e8400-e29b-41d4-a716-446655440000&format=html" \
  -H "Authorization: Bearer your_api_token"

# Markdown
curl -k -w'\n' --noproxy '*' "https://localhost:20001/api/v1/task/trace?taskid=550e8400-e29b-41d4-a716-446655440000&format=md" \
  -H "Authorization: Bearer your_api_token"
```

---

## 8. 实时对话记录流（SSE）

```
GET /api/v1/task/trace/stream?taskid=<task_id>
```

以 Server-Sent Events（SSE）长连接实时推送任务执行过程中的对话记录。与后台「过程跟踪」弹窗使用同一数据源，可在任务**处理中**边执行边看到逐步输出，任务**已结束**时同样可用（直接推完整快照后关流）。

> 与第 7 节「完整对话记录」的区别：第 7 节读的是任务结束后的落库快照，处理中查不到；本接口处理中即可实时返回。

**请求方式**：GET 长连接，鉴权与其它接口一致（`Authorization: Bearer <token>` 或 `X-Api-Key: <token>`）。

**SSE 事件序列**

连接建立后，服务端按以下顺序推送事件，每个事件为一行 `data: <JSON>`：

1. 先推一条快照（`type=snapshot`），含当前已产生的全部消息；
2. 任务处理中，逐条推送增量消息（`type` 与第 7 节 `messages` 元素一致，如 `user` / `assistant`）；
3. 任务结束时推 `type=end`，随后关闭连接。

**事件类型**

| type | 说明 |
|------|------|
| `snapshot` | 全量快照，`messages` 为当前已产生的消息数组，`session_id` 为会话 ID |
| `user` | 用户消息（含任务请求、工具返回等） |
| `assistant` | 助手消息（含文本、工具调用、思考等） |
| `end` | 任务结束，`status` 为最终状态，`session_id` 为会话 ID |
| `error` | 读取快照失败等错误（不常见，`message` 为错误信息） |

**示例**

```bash
curl -kN --noproxy '*' "https://localhost:20001/api/v1/task/trace/stream?taskid=550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer your_api_token"
```

输出示例（处理中的任务）：

```
data: {"type":"snapshot","session_id":"xxx","messages":[...]}

data: {"type":"assistant","session_id":"xxx","message":{"timestamp":"...","content":[...]}}

data: {"type":"end","session_id":"xxx","status":"completed"}
```

**对方后端对接要点**

- SSE 为长连接，客户端需按流式读取（如 Python `requests.get(..., stream=True)` 逐行读 `data:` 行）。
- 自签证书场景下，对方**服务端**需配置信任证书（如 `verify=False` 或导入 CA），与浏览器 iframe 无关。
- 任务还在排队（`pending`）时 `session_id` 尚未生成，接口会先返回空快照，待会话建立后补发快照与增量。
- 连接断开后如需继续，可重新请求本接口，重新拿到快照 + 后续增量。
- `end` 事件的 `status` 取值见文末「任务状态说明」。

**可靠性与限流（重要）**

- 本接口为**尽力而为**的实时流：任务处理中，当服务端发送缓冲满（背压）时，会丢弃部分非终态消息以保护服务端稳定，**不保证不漏消息**。`snapshot` 与 `end` 不会丢弃。
- 同一会话（`session_id`）最多 **4 个**同时订阅者，超出返回 `error` 事件并关闭连接。
- **任务已完成时**：本接口退化为「读会话 transcript 推 `snapshot` + `end`」，仍为完整记录，但**读的是会话磁盘文件，依赖 workdir 未被回收**；建议任务结束后直接改用第 7 节「完整对话记录」，它读 `task_logs` 落库快照，生命周期更长、返回格式可选（`json` / `html` / `md`），且不依赖 workdir。
- 两个接口数据源不同：第 7 节读 `sdk_traces` 落库表，本接口读会话 transcript。内容高度重叠但非同一份数据，极端清理时序下可能一边有、一边没有。

---

## 任务状态说明

| 状态 | 说明 |
|------|------|
| `pending` | 排队等待处理 |
| `processing` | 智能体正在执行 |
| `completed` | 回调成功，任务完结 |
| `failed` | 智能体执行失败 |
| `cancelled` | 用户取消 |