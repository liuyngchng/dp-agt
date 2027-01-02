// ============================================================
// 访问路径（path + 提示词模板）
// ============================================================
export interface AgentInterface {
  id: string;
  name: string;
  path: string;
  prompt: string;
  created_at: string;       // YYYY-MM-DD HH:MM:ss.SSS 本地时间
  updated_at: string;
  created_ts: number | null; // Unix 毫秒时间戳（检索用）
  updated_ts: number | null;
}

// ============================================================
// 任务状态
// ============================================================
export type TaskStatus =
  | 'pending'
  | 'processing'
  | 'failed'
  | 'completed'
  | 'cancelled';

// ============================================================
// 任务日志
// ============================================================
export interface TaskLog {
  task_id: string;
  session_id: string | null;   // 关联的 Claude Agent SDK session（resume 用）
  path: string;
  interface_id: string | null;
  status: TaskStatus;
  title: string | null;        // 入队时按 sys.display_field 提取的标题快照（检索用，建索引）
  session_key: string | null;  // 入队时按 sys.session_key 提取的会话分组值快照（检索用，建索引）
  request_body: string;
  request_response: string | null;   // 我方对请求的同步响应
  prompt: string;
  sdk_output: string | null;         // Agent 最终输出（业务产出）
  error_message: string | null;
  runner_id: string | null;          // 任务被派到哪个 runner（观测用）
  created_at: string;           // YYYY-MM-DD HH:MM:ss.SSS 本地时间
  started_at: string | null;    // 进入 processing 的本地时间（人读，与 started_ts 对应）
  finished_at: string | null;
  created_ts: number | null;    // Unix 毫秒时间戳（检索用）
  finished_ts: number | null;
  started_ts: number | null;    // 进入 processing 的时间戳（检索/看门狗用）
}

// ============================================================
// Session（公文 ↔ Claude Agent SDK 会话映射）
// ============================================================
export type SessionStatus = 'active' | 'closed';

// ============================================================
// SDK Trace（独立存储，避免拖慢 task_logs 列表查询）
// ============================================================
export interface SdkTrace {
  id: number;           // 自增主键
  task_id: string;      // 关联 task_logs.task_id
  sdk_trace: string;    // Agent SDK 全量消息流 JSON
}

// ============================================================
// 异步导出任务（task_logs → SQLite db）
// ============================================================
export type ExportJobStatus = 'running' | 'done' | 'failed';

export interface ExportJob {
  id: string;
  type: string;               // 固定 'task_logs'
  status: ExportJobStatus;
  format: string;             // 固定 'sqlite'
  start_at: string;           // 请求的起始本地时间（YYYY-MM-DD HH:MM:ss）
  end_at: string;             // 请求的结束本地时间（YYYY-MM-DD HH:MM:ss）
  start_ts: number;           // created_ts 过滤区间 [start_ts, end_ts)
  end_ts: number;
  file_name: string;          // 产物文件名
  file_path: string;          // 产物绝对路径
  size_bytes: number;         // 产物字节数
  row_count: number;          // 导出行数
  error: string;
  created_at: string;
  created_ts: number;
  finished_at: string | null;
}

export interface Session {
  session_id: string;            // 系统生成的会话 ID，同时作为工作目录名
  session_key: string | null;    // 会话分组键值（管理员配置字段的取值）；null = 不复用，每次新建
  status: SessionStatus;
  resume_count: number;          // 已复用（resume）次数，达上限后新建会话
  runner_id: string | null;   // 持有该 session/workdir 的 runner
  created_at: string;
  updated_at: string;
  created_ts: number | null;
  updated_ts: number | null;
}

// ============================================================
// API 响应信封
// ============================================================
export interface ApiResponse<T = unknown> {
  code: number;
  timestamp: string;
  message: string;
  task_id: string;
  data: T;
}

// ============================================================
// 请求体（最小约束：仅要求可索引，业务字段由模板/session_key 动态引用）
// ============================================================
export interface ProcessRequest {
  [key: string]: unknown;
}

// ============================================================
// 任务队列项
// ============================================================
export interface QueueItem {
  task_id: string;
  path: string;
  iface: AgentInterface;
  body: ProcessRequest;
}

// ============================================================
// 提示词历史版本（prompts/ 下 .md 的改动快照，供回溯）
// ============================================================
export interface PromptVersion {
  id: number;              // 自增主键
  file: string;            // 相对路径，如 doc/classify.md
  version: number;         // 该文件自增版本号
  content: string;         // 该版本完整内容
  content_hash: string;    // sha256 去重用
  prev_hash: string | null;// 上一版内容哈希（回溯链）
  batch_id: string | null; // 上传批次 ID（整批回滚用）
  batch_label: string | null;
  source: 'edit' | 'upload' | 'rollback';
  stage: 'before' | 'after' | null;  // 上传批次内的 before/after；非上传为 null
  by: string | null;       // 操作人
  from_ip: string | null;
  created_ts: number;      // Unix 毫秒时间戳
  created_at: string;      // 本地时间
}

// ============================================================
// 用户
// ============================================================
export interface User {
  id: number;
  username: string;
  password_hash: string;
  role: number;          // 1 = admin, 0 = normal
  note: string;
  must_change_pwd: boolean;
  user_version: number;  // 递增可使该用户所有旧 token 失效（改密/登出时 +1）
  created_at: string;
  created_ts: number | null; // Unix 毫秒时间戳（检索用）
}

// ============================================================
// Runner（横向扩展：控制面注册表里的执行节点）
// ============================================================
export type RunnerStatus = 'up' | 'down';

export interface Runner {
  id: string;
  name: string;
  addr: string;              // 例：https://runner-1:21001
  capacity: number;          // 最大并发 SDK 数
  status: RunnerStatus;
  last_heartbeat_ts: number | null;
  created_at: string;
  updated_at: string;
}

// ============================================================
// 控制面 → runner 派发请求
// ============================================================
export interface RunSdkOptions {
  model: string;
  max_turns: number;
  effort_level: string;
  disable_nonessential_traffic: boolean;
  attribution_header: boolean;
  auto_mode_server: boolean;
}

export interface RunRequest {
  task_id: string;
  session_id: string;            // 本次会话的稳定 ID（新建 = 新 UUID；resume = 旧 ID），同时作为工作目录名
  mode: 'task' | 'chat';
  prompt: string;
  claude_md: string | null;      // resume 时可为 null（不覆盖既有 CLAUDE.md）
  resume_session_id: string | null;
  sdk_options: RunSdkOptions;
  env: Record<string, string>;
}

// ============================================================
// Runner 状态上报（GET /status）
// ============================================================
export interface RunnerStatusInfo {
  capacity: number;
  running_count: number;
  uptime_ms: number;
}
