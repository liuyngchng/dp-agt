import { Router, Request, Response } from 'express';
import { join } from 'node:path';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { taskLogsStore, sdkTracesStore, sessionsStore } from '../store.js';
import { cancelTask } from '../services/task-queue.js';
import { getRunnerById, getRunnerHttpConfig } from '../services/dispatcher.js';
import { proxyGet } from '../services/runner-client.js';
import { subscribe, unsubscribe, sendSSE } from '../services/sse-bus.js';
import { sanitizeDirName } from '../services/sdk-core.js';
import { getLogger } from '../logger.js';
import { nowReadable } from '../time.js';
import { buildTimelineEvents } from '../services/timeline.js';
import type { TimelineEvent } from '../services/timeline.js';
import type { TaskLog, Session } from '../types.js';
import type { Config } from '../config.js';

const log = getLogger();

// ============================================================
// 会话消息读取（与 admin.ts 的会话记录路由同源：本机 SDK transcript / 远端 runner 代理）
// ============================================================

/** 会话工作目录根路径 */
function sessionWorkDir(cfg: Config, sessionId: string): string {
  return join(cfg.sys.runtime_dir, 'tasks', sanitizeDirName(sessionId));
}

/** 若该 session 归属某个在线远端 runner，返回其 addr；否则返回 null（本机处理） */
function resolveSessionRunnerAddr(session: Session | undefined): string | null {
  if (!session?.runner_id) return null;
  const runner = getRunnerById(session.runner_id);
  if (!runner || runner.status !== 'up') return null;
  return runner.addr;
}

/** 读取某个 session 的会话消息（本机或远端 runner 代理） */
async function readSessionMessages(cfg: Config, sessionId: string): Promise<unknown[]> {
  const session = sessionsStore.get(sessionId);
  const runnerAddr = resolveSessionRunnerAddr(session);
  if (runnerAddr) {
    try {
      const httpCfg = getRunnerHttpConfig();
      const r = await proxyGet(runnerAddr, `/session/${encodeURIComponent(sessionId)}/messages?session_id=${encodeURIComponent(sessionId)}`, httpCfg);
      const data = (r.body as Record<string, unknown>)?.data as Record<string, unknown> | undefined;
      return Array.isArray(data?.messages) ? (data.messages as unknown[]) : [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ sessionId, runnerAddr, error: msg }, 'api_trace_stream_proxy_messages_error');
      return [];
    }
  }
  const workDir = sessionWorkDir(cfg, sessionId);
  try {
    return await getSessionMessages(sessionId, { dir: workDir, includeSystemMessages: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ sessionId, error: msg }, 'api_trace_stream_messages_error');
    return [];
  }
}

/** 读取任务当前可获得的全部会话消息（进行中=部分历史；已结束=完整历史；无 session_id 时回退 sdk_traces） */
async function readTaskMessages(cfg: Config, task: TaskLog): Promise<unknown[]> {
  if (task.session_id) return readSessionMessages(cfg, task.session_id);
  return parseTraceMessages(sdkTracesStore.getTraceByTaskId(task.task_id));
}

export function createTasksRouter(cfg: Config): Router {
  const router = Router();

  // GET /api/v1/tasks — 查询进行中任务
  router.get('/api/v1/tasks', (req: Request, res: Response) => {
    const tasks = taskLogsStore.listActive();
    log.info({ from_ip: req.ip || '', count: tasks.length }, 'api_list_tasks');
    res.json({
      code: 0,
      timestamp: now(),
      message: 'success',
      task_id: '',
      data: {
        total: tasks.length,
        tasks: tasks.map((t) => ({
          task_id: t.task_id,
          session_id: t.session_id,
          interface_path: t.path,
          status: t.status,
          created_at: t.created_at,
        })),
      },
    });
  });

  // DELETE /api/v1/tasks/:task_id — 取消任务（支持 pending 和 processing）
  router.delete('/api/v1/tasks/:task_id', (req: Request, res: Response) => {
    const { task_id } = req.params;
    const fromIp = req.ip || '';
    const task = taskLogsStore.get(task_id);

    if (!task) {
      log.warn({ from_ip: fromIp, task_id }, 'api_cancel_task_not_found');
      res.status(404).json({ code: 1001, message: '任务不存在或已结束', task_id: '' });
      return;
    }

    // 已结束的任务不可取消
    if (task.status !== 'pending' && task.status !== 'processing') {
      log.warn({ from_ip: fromIp, task_id, status: task.status }, 'api_cancel_task_rejected');
      res.json({ code: 1001, message: '任务已结束，无法取消', task_id });
      return;
    }

    // pending → 从队列移除并置 cancelled；processing → 中断 SDK 执行
    const cancelled = cancelTask(task_id, 'api');

    if (cancelled?.cancelled === 'processing') {
      // 处理中：置为 cancelled，但让 runAgent 收尾后最终覆盖 finished 信息；
      // 这里先标记，避免其它并发请求重复取消。
      taskLogsStore.updateStatus(task_id, 'cancelled');
      log.info({ from_ip: fromIp, task_id, mode: 'processing', source: 'api' }, 'api_cancel_task_ok');
      res.json({ code: 0, message: '任务停止中', task_id });
      return;
    }

    if (cancelled?.cancelled === 'pending') {
      // cancelTask 内部已对 pending 任务落库 cancelled + error_message
      log.info({ from_ip: fromIp, task_id, mode: 'pending', source: 'api' }, 'api_cancel_task_ok');
      res.json({ code: 0, message: '任务已取消', task_id });
      return;
    }

    // 理论上不会走到这里：状态是 pending/processing 但队列里找不到
    log.warn({ from_ip: fromIp, task_id, status: task.status }, 'api_cancel_task_noop');
    res.json({ code: 1001, message: '未找到可取消的任务', task_id });
  });

  // GET /api/v1/task/log?taskid=xxx — 任务日志快照（task_logs 单表）
  router.get('/api/v1/task/log', (req: Request, res: Response) => {
    const taskId = typeof req.query.taskid === 'string' ? req.query.taskid : '';
    const fromIp = req.ip || '';
    if (!taskId) {
      log.warn({ from_ip: fromIp }, 'api_task_log_missing_taskid');
      res.status(400).json({ code: 1001, message: '缺少 taskid 参数', task_id: '' });
      return;
    }

    const task = taskLogsStore.get(taskId);
    if (!task) {
      log.warn({ from_ip: fromIp, task_id: taskId }, 'api_task_log_not_found');
      res.status(404).json({ code: 1001, message: '任务不存在', task_id: '' });
      return;
    }

    log.info({ from_ip: fromIp, task_id: taskId, status: task.status }, 'api_task_log');
    res.json({
      code: 0,
      timestamp: now(),
      message: 'success',
      task_id: task.task_id,
      data: {
        task_id: task.task_id,
        session_id: task.session_id,
        path: task.path,
        status: task.status,
        request_body: safeParse(task.request_body),
        prompt: task.prompt,
        sdk_output: task.sdk_output,
        error_message: task.error_message,
        created_at: task.created_at,
        finished_at: task.finished_at,
      },
    });
  });

  // GET /api/v1/task/status?taskid=xxx — 仅查询任务状态（轻量，只返回 status）
  router.get('/api/v1/task/status', (req: Request, res: Response) => {
    const taskId = typeof req.query.taskid === 'string' ? req.query.taskid : '';
    const fromIp = req.ip || '';
    if (!taskId) {
      log.warn({ from_ip: fromIp }, 'api_task_status_missing_taskid');
      res.status(400).json({ code: 1001, message: '缺少 taskid 参数', task_id: '' });
      return;
    }

    const task = taskLogsStore.get(taskId);
    if (!task) {
      log.warn({ from_ip: fromIp, task_id: taskId }, 'api_task_status_not_found');
      res.status(404).json({ code: 1001, message: '任务不存在', task_id: '' });
      return;
    }

    log.info({ from_ip: fromIp, task_id: taskId, status: task.status }, 'api_task_status');
    res.json({
      code: 0,
      timestamp: now(),
      message: 'success',
      task_id: task.task_id,
      data: {
        status: task.status,
      },
    });
  });

  // GET /api/v1/task/audit/:task_id?format=json|html — 任务审计日志时间线
  router.get('/api/v1/task/audit/:task_id', (req: Request, res: Response) => {
    const { task_id } = req.params;
    const fromIp = req.ip || '';
    const format = typeof req.query.format === 'string' ? req.query.format.toLowerCase() : 'html';

    const task = taskLogsStore.get(task_id);
    if (!task) {
      log.warn({ from_ip: fromIp, task_id }, 'api_task_audit_not_found');
      if (format === 'html') {
        res.status(404).contentType('text/html; charset=utf-8').send(`<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>任务不存在</title>
<style>${TIMELINE_CSS}</style></head>
<body><div class="wrap"><div class="page-head"><h1>任务不存在</h1></div></div></body></html>`);
        return;
      }
      res.status(404).json({ code: 1001, message: '任务不存在', task_id: '' });
      return;
    }

    const sdkTrace = sdkTracesStore.getTraceByTaskId(task_id);
    const events = buildTimelineEvents(task, sdkTrace);

    log.info({ from_ip: fromIp, task_id, status: task.status, format, events: events.length }, 'api_task_audit');

    if (format === 'html') {
      res.contentType('text/html; charset=utf-8').send(
        renderTimelineHtml(task, events)
      );
      return;
    }

    res.json({
      code: 0,
      timestamp: now(),
      message: 'success',
      task_id: task.task_id,
      data: {
        task_id: task.task_id,
        session_id: task.session_id,
        path: task.path,
        status: task.status,
        error_message: task.error_message,
        created_at: task.created_at,
        finished_at: task.finished_at,
        timeline: events,
      },
    });
  });

  // GET /api/v1/task/trace/stream?taskid=xxx — 实时 SSE 会话记录流（处理中/已结束均可用）
  router.get('/api/v1/task/trace/stream', async (req: Request, res: Response) => {
    const taskId = typeof req.query.taskid === 'string' ? req.query.taskid : '';
    const fromIp = req.ip || '';
    if (!taskId) {
      log.warn({ from_ip: fromIp }, 'api_task_trace_stream_missing_taskid');
      res.status(400).json({ code: 1001, message: '缺少 taskid 参数', task_id: '' });
      return;
    }

    const task = taskLogsStore.get(taskId);
    if (!task) {
      log.warn({ from_ip: fromIp, task_id: taskId }, 'api_task_trace_stream_not_found');
      res.status(404).json({ code: 1001, message: '任务不存在', task_id: '' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const sessionId = task.session_id || '';
    const active = task.status === 'pending' || task.status === 'processing';

    // 1) 先推快照：已产生的全部消息（进行中=部分历史；无 session_id 回退 sdk_traces，通常为空）
    try {
      const messages = await readTaskMessages(cfg, task);
      sendSSE(res, { type: 'snapshot', session_id: sessionId, messages });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ from_ip: fromIp, task_id: taskId, error: msg }, 'api_trace_stream_snapshot_error');
      sendSSE(res, { type: 'snapshot', session_id: sessionId, messages: [] });
    }

    // 2) 任务已结束：推 end 并关流
    if (!active) {
      sendSSE(res, { type: 'end', session_id: sessionId, status: task.status });
      res.end();
      return;
    }

    // 3) 处理中：订阅 sse-bus，转发增量消息，收到 end 或任务结束后关流
    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      unsubscribe(sessionId, onMessage);
      sendSSE(res, { type: 'end', session_id: sessionId, status: taskLogsStore.get(taskId)?.status ?? task.status });
      res.end();
    };

    const onMessage = (msg: unknown) => {
      const m = msg as Record<string, unknown>;
      sendSSE(res, msg);
      if (m.type === 'end') finish();
    };

    if (sessionId) {
      if (!subscribe(sessionId, onMessage)) {
        sendSSE(res, { type: 'error', message: '会话订阅数已达上限，请稍后重试' });
        finish();
        return;
      }
    }

    // 处理中但尚未拿到 session_id（排队阶段）：轮询 task_logs，等 session_id 写入后订阅。
    // 无 session_id 时总线没有可订阅的 key，此时静默等快照重连也可；这里主动补订阅。
    let waitTimer: ReturnType<typeof setInterval> | undefined;
    if (!sessionId) {
      waitTimer = setInterval(async () => {
        if (ended) { if (waitTimer) clearInterval(waitTimer); return; }
        const fresh = taskLogsStore.get(taskId);
        const sid = fresh?.session_id || '';
        if (sid) {
          if (waitTimer) clearInterval(waitTimer);
          // 补发一次快照（拿到 session_id 后按增量 transcript 读取，避免遗漏等待期消息）
          try {
            const messages = await readTaskMessages(cfg, fresh!);
            sendSSE(res, { type: 'snapshot', session_id: sid, messages });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn({ from_ip: fromIp, task_id: taskId, error: msg }, 'api_trace_stream_snapshot_retry_error');
            sendSSE(res, { type: 'snapshot', session_id: sid, messages: [] });
          }
          if (!subscribe(sid, onMessage)) {
            sendSSE(res, { type: 'error', message: '会话订阅数已达上限，请稍后重试' });
            finish();
            return;
          }
        } else if (!fresh || (fresh.status !== 'pending' && fresh.status !== 'processing')) {
          // 任务已结束但始终无 session_id，直接收尾
          if (waitTimer) clearInterval(waitTimer);
          finish();
        }
      }, 500);
    }

    req.on('close', () => {
      ended = true;
      if (sessionId) unsubscribe(sessionId, onMessage);
      if (waitTimer) clearInterval(waitTimer);
    });
  });

  // GET /api/v1/task/trace?taskid=xxx[&format=json|html|md] — 完整会话对话记录（sdk_traces 消息流）
  router.get('/api/v1/task/trace', (req: Request, res: Response) => {
    const taskId = typeof req.query.taskid === 'string' ? req.query.taskid : '';
    const fromIp = req.ip || '';
    const format = typeof req.query.format === 'string' ? req.query.format.toLowerCase() : 'json';
    if (!taskId) {
      log.warn({ from_ip: fromIp }, 'api_task_trace_missing_taskid');
      res.status(400).json({ code: 1001, message: '缺少 taskid 参数', task_id: '' });
      return;
    }

    const task = taskLogsStore.get(taskId);
    if (!task) {
      log.warn({ from_ip: fromIp, task_id: taskId }, 'api_task_trace_not_found');
      res.status(404).json({ code: 1001, message: '任务不存在', task_id: '' });
      return;
    }

    const rawTrace = sdkTracesStore.getTraceByTaskId(taskId);
    const messages = parseTraceMessages(rawTrace);

    log.info({ from_ip: fromIp, task_id: taskId, status: task.status, format, msgCount: messages.length }, 'api_task_trace');

    if (format === 'html') {
      res.contentType('text/html; charset=utf-8').send(renderTraceHtml(task, messages));
      return;
    }
    if (format === 'md') {
      res.contentType('text/markdown; charset=utf-8').send(renderTraceMd(task, messages));
      return;
    }

    res.json({
      code: 0,
      timestamp: now(),
      message: 'success',
      task_id: task.task_id,
      data: {
        task_id: task.task_id,
        session_id: task.session_id,
        path: task.path,
        status: task.status,
        messages,
      },
    });
  });

  return router;
}


// ============================================================
// HTML 时间线页面渲染
// ============================================================

const TIMELINE_CSS = `*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f5f6fa;color:#333;padding:40px 20px}
.wrap{max-width:960px;margin:0 auto;background:#fff;border-radius:12px;box-shadow:0 2px 16px rgba(0,0,0,.08);overflow:hidden}
.page-head{padding:28px 36px;background:linear-gradient(to right,#4b6cb7,#182848);color:#fff}
.page-head h1{font-size:1.4rem;display:flex;align-items:center;gap:10px}
.page-head .meta{margin-top:10px;font-size:.85rem;opacity:.85;display:flex;flex-direction:column;gap:6px}
.meta-line{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.meta-label{font-weight:600;opacity:.9}
.tl{padding:28px 36px}
.item{display:flex;gap:14px;padding:14px 0;border-left:2px solid #e0e0e0;margin-left:8px;position:relative}
.item:last-child{border-left-color:transparent}
.dot{width:16px;height:16px;border-radius:50%;background:#4b6cb7;flex-shrink:0;margin-left:-9px;margin-top:2px;position:relative;z-index:1}
.item.error .dot{background:#e53e3e}
.item.done .dot{background:#2e7d32}
.body{flex:1;min-width:0}
.ihead{display:flex;flex-wrap:wrap;align-items:center;gap:10px;font-size:.92rem}
.time{font-family:monospace;font-size:.78rem;color:#888;white-space:nowrap}
.detail{background:#f7f8fa;border-radius:6px;padding:12px 16px;margin-top:8px;font-size:.82rem;line-height:1.6;white-space:pre-wrap;word-break:break-word;max-height:400px;overflow:auto;border:1px solid #edf2f7}
.foot{padding:16px 36px;border-top:1px solid #edf2f7;font-size:.78rem;color:#999;text-align:center}`;

function renderTimelineHtml(task: TaskLog, events: TimelineEvent[]): string {
  const itemsHtml = events.map((ev, i) => {
    const timeStr = ev.time ? fmtTs(ev.time) : '';
    const detailBlock = ev.detail
      ? `<pre class="detail">${escHtml(ev.detail)}</pre>`
      : '';
    return `<div class="item ${ev.type}">
        <div class="dot"></div>
        <div class="body">
          <div class="ihead"><span class="time">${escHtml(timeStr)}</span><strong>${i + 1}. ${escHtml(ev.title)}</strong></div>
          ${detailBlock}
        </div>
      </div>`;
  }).join('\n');

  const startStr = fmtTs(task.created_at);
  const endStr = task.finished_at ? fmtTs(task.finished_at) : '处理中';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>任务执行时间线 — ${escHtml(task.task_id)}</title>
<style>${TIMELINE_CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="page-head">
    <h1>&#129302; 任务执行时间线</h1>
    <div class="meta">
      <div class="meta-line"><span class="meta-label">执行周期:</span> ${escHtml(startStr)} ~ ${escHtml(endStr)}</div>
      <div class="meta-line"><span class="meta-label">Task ID:</span> ${escHtml(task.task_id)}</div>
    </div>
  </div>
  <div class="tl">${itemsHtml}</div>
  <div class="foot">Powered by AI 数字员工</div>
</div>
</body>
</html>`;
}

// ============================================================
// helpers
// ============================================================

function safeParse(s: string | null): unknown {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return s; }
}

function now(): string {
  return nowReadable();
}

function escHtml(s: string | null): string {
  if (!s) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtTs(s: string | null): string {
  if (!s) return '-';
  if (/^\d{2}:\d{2}:\d{2}/.test(s) || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) return s;
  try {
    const d = new Date(s);
    if (isNaN(d.getTime())) return s;
    const p = (n: number) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  } catch {
    return s;
  }
}

// ============================================================
// trace 渲染 helpers（format=html|md）
// ============================================================

type TraceMsg = Record<string, unknown>;

/** 解析 sdk_trace 字符串为消息数组，过滤 system 类型（SDK 内部记账，无业务价值） */
function parseTraceMessages(rawTrace: string | null): TraceMsg[] {
  if (!rawTrace) return [];
  try {
    const arr = JSON.parse(rawTrace);
    if (!Array.isArray(arr)) return [];
    return arr.filter((m: Record<string, unknown>) => m.type !== 'system');
  } catch {
    return [];
  }
}

/** 提取消息时间戳，格式化为 YYYY-MM-DD HH:MM:ss.SSS */
function traceMsgTime(msg: TraceMsg): string {
  const m = msg.message as Record<string, unknown> | undefined;
  const ts = (m?.timestamp as string) || (msg.timestamp as string) || '';
  return ts ? fmtTs(ts) : '';
}

/** 提取 user/assistant 消息 content 里的文本（string 或 block 数组） */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let t = '';
    for (const b of content) {
      const block = b as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string') t += block.text + '\n';
    }
    return t;
  }
  return '';
}

/** 提取 tool_result 的文本（content 可能是 string 或 block 数组） */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let t = '';
    for (const c of content) {
      const block = c as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string') t += block.text;
    }
    return t;
  }
  return '';
}

/** 提取 tool_use 的可读摘要（与前端 toolSummary 对齐，无着色） */
function toolSummary(name: string | undefined, input: unknown): string {
  const inp = input as Record<string, unknown> | undefined;
  if (!inp) return name || '?';
  const desc = typeof inp.description === 'string' ? inp.description.trim() : '';
  if (desc) {
    const d = desc.length > 100 ? desc.slice(0, 100) + '…' : desc;
    return (name || '?') + ': ' + d;
  }
  switch (name) {
    case 'Bash': {
      const cmd = typeof inp.command === 'string' ? inp.command : '';
      const oneLine = cmd.replace(/\n/g, ' ↵ ').trim();
      return oneLine.length > 120 ? 'Bash: ' + oneLine.slice(0, 120) + '…' : 'Bash: ' + oneLine;
    }
    case 'Read': return 'Read: ' + (typeof inp.file_path === 'string' ? inp.file_path : '(?)');
    case 'Write': return 'Write: ' + (typeof inp.file_path === 'string' ? inp.file_path : '(?)');
    case 'Edit': return 'Edit: ' + (typeof inp.file_path === 'string' ? inp.file_path : '(?)');
    case 'Grep': return 'Grep: ' + (typeof inp.pattern === 'string' ? inp.pattern : '?');
    case 'Glob': return 'Glob: ' + (typeof inp.pattern === 'string' ? inp.pattern : '?');
    case 'TodoWrite': return '☑ TodoWrite';
    case 'WebFetch': return 'WebFetch: ' + (typeof inp.url === 'string' ? inp.url : '?');
    case 'WebSearch': return 'WebSearch: ' + (typeof inp.query === 'string' ? inp.query : '?');
    case 'Task': return 'Task: ' + (typeof inp.description === 'string' ? inp.description : '?');
    case 'Agent': return 'Agent: ' + (typeof inp.description === 'string' ? inp.description : (typeof inp.prompt === 'string' ? inp.prompt : '?'));
    case 'Skill': return 'Skill: ' + (typeof inp.skill === 'string' ? inp.skill : '?');
    default: return name || '?';
  }
}

/** 动态 markdown 代码围栏（避免内容里连续反引号提前闭合） */
function mdFence(text: string, lang = ''): string {
  let maxRun = 0;
  let run = 0;
  for (const ch of text) {
    if (ch === '`') { run++; if (run > maxRun) maxRun = run; }
    else run = 0;
  }
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return fence + lang + '\n' + text + '\n' + fence + '\n\n';
}

/** 将消息 content 渲染为 markdown 片段（text/tool_use/tool_result/thinking） */
function traceMdContent(content: unknown): string {
  let out = '';
  if (typeof content === 'string') {
    out += mdFence(content);
  } else if (Array.isArray(content)) {
    for (const b of content) {
      const block = b as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string') {
        out += mdFence(block.text);
      } else if (block.type === 'tool_use') {
        out += '> **工具调用**: ' + (block.name || '?');
        if (block.id) out += '  (' + block.id + ')';
        out += '\n>\n';
        if (block.input) out += mdFence(JSON.stringify(block.input, null, 2), 'json');
      } else if (block.type === 'tool_result') {
        out += '> [工具返回]';
        if (block.tool_use_id) out += '  (' + block.tool_use_id + ')';
        out += '\n>\n';
        const toolText = toolResultText(block.content);
        if (toolText) out += mdFence(toolText);
        else out += '\n';
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        out += '> 🤔 思考:\n>\n' + mdFence(block.thinking);
      } else if (block.type === 'redacted_thinking') {
        out += '> 🤔 思考 (已过滤): 内容不可见\n\n';
      }
    }
  }
  return out;
}

/** 将消息 content 渲染为 HTML 片段（text/tool_use/tool_result/thinking），无折叠无着色 */
function traceHtmlContent(content: unknown): string {
  const esc = escHtml;
  let out = '';
  if (typeof content === 'string') {
    out += '<pre class="trace-pre">' + esc(content) + '</pre>';
  } else if (Array.isArray(content)) {
    for (const b of content) {
      const block = b as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string') {
        out += '<pre class="trace-pre">' + esc(block.text) + '</pre>';
      } else if (block.type === 'tool_use') {
        out += '<div class="trace-head trace-head-tool">工具调用: ' + esc(toolSummary(block.name as string | undefined, block.input));
        if (block.id) out += ' <span class="trace-id">(' + esc(String(block.id)) + ')</span>';
        out += '</div>';
        if (block.input) out += '<pre class="trace-pre">' + esc(JSON.stringify(block.input, null, 2)) + '</pre>';
      } else if (block.type === 'tool_result') {
        out += '<div class="trace-head trace-head-result">[工具返回]';
        if (block.tool_use_id) out += ' <span class="trace-id">(' + esc(String(block.tool_use_id)) + ')</span>';
        out += '</div>';
        const toolText = toolResultText(block.content);
        if (toolText) out += '<pre class="trace-pre">' + esc(toolText) + '</pre>';
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        out += '<div class="trace-head trace-head-think">🤔 思考</div><pre class="trace-pre">' + esc(block.thinking) + '</pre>';
      } else if (block.type === 'redacted_thinking') {
        out += '<div class="trace-head trace-head-think">🤔 思考 (已过滤)</div>';
      }
    }
  }
  return out;
}

const TRACE_CSS = `*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f5f6fa;color:#333;padding:40px 20px}
.wrap{max-width:960px;margin:0 auto;background:#fff;border-radius:12px;box-shadow:0 2px 16px rgba(0,0,0,.08);overflow:hidden}
.page-head{padding:28px 36px;background:linear-gradient(to right,#4b6cb7,#182848);color:#fff}
.page-head h1{font-size:1.4rem;display:flex;align-items:center;gap:10px}
.page-head .meta{margin-top:10px;font-size:.85rem;opacity:.85;display:flex;flex-direction:column;gap:6px}
.tl{padding:28px 36px}
.msg{margin-bottom:20px}
.msg-head{font-weight:600;margin-bottom:6px}
.msg-head-user{color:#4b6cb7}
.msg-head-ai{color:#182848}
.trace-head{font-weight:600;margin:10px 0 4px;font-size:.9rem}
.trace-head-tool{color:#7b5e00}
.trace-head-result{color:#6b46c1}
.trace-head-think{color:#888}
.trace-pre{background:#f7f8fa;border:1px solid #edf2f7;border-radius:6px;padding:12px 16px;font-family:monospace;font-size:.82rem;line-height:1.6;white-space:pre-wrap;word-break:break-word;overflow:auto}
.trace-id{font-weight:400;color:#999;font-size:.82rem}`;

function renderTraceHtml(task: TaskLog, messages: TraceMsg[]): string {
  let items = '';
  let seq = 0;
  for (const msg of messages) {
    const type = msg.type as string;
    if (type !== 'user' && type !== 'assistant' && type !== 'result') continue;
    seq++;
    const ts = traceMsgTime(msg);
    const roleLabel = type === 'user' ? '用户' : type === 'assistant' ? '助手' : '结果';
    const headCls = type === 'user' ? 'msg-head-user' : 'msg-head-ai';
    let body = '';
    if (type === 'result') {
      body = '<pre class="trace-pre">' + escHtml(JSON.stringify(msg, null, 2)) + '</pre>';
    } else {
      body = traceHtmlContent(msg.message as Record<string, unknown> | undefined ? (msg.message as Record<string, unknown>).content : undefined);
    }
    items += '<div class="msg">' +
      '<div class="msg-head ' + headCls + '">[' + seq + '] ' + escHtml(ts) + ' [' + roleLabel + ']</div>' +
      body +
      '</div>';
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>任务对话记录 — ${escHtml(task.task_id)}</title>
<style>${TRACE_CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="page-head">
    <h1>&#128172; 任务对话记录</h1>
    <div class="meta">
      <div class="meta-line">Task ID: ${escHtml(task.task_id)}</div>
      <div class="meta-line">Session ID: ${escHtml(task.session_id || '-')}</div>
      <div class="meta-line">服务路径: ${escHtml(task.path || '-')}</div>
    </div>
  </div>
  <div class="tl">${items || '<div style="color:#999;text-align:center;">(无对话记录)</div>'}</div>
</div>
</body>
</html>`;
}

function renderTraceMd(task: TaskLog, messages: TraceMsg[]): string {
  const lines: string[] = [];
  lines.push('# 任务对话记录 ' + task.task_id);
  lines.push('');
  lines.push('- Session ID: `' + (task.session_id || '-') + '`');
  lines.push('- 服务路径: `' + (task.path || '-') + '`');
  lines.push('- 状态: `' + task.status + '`');
  lines.push('- 消息总数: ' + messages.length);
  lines.push('');

  let seq = 0;
  for (const msg of messages) {
    const type = msg.type as string;
    if (type !== 'user' && type !== 'assistant' && type !== 'result') continue;
    seq++;
    const ts = traceMsgTime(msg);
    const roleLabel = type === 'user' ? '用户' : type === 'assistant' ? '助手' : '结果';
    lines.push('## [' + seq + '] ' + ts + ' [' + roleLabel + ']');
    lines.push('');
    if (type === 'result') {
      lines.push(mdFence(JSON.stringify(msg, null, 2), 'json'));
      continue;
    }
    const m = msg.message as Record<string, unknown> | undefined;
    lines.push(traceMdContent(m?.content));
  }
  return lines.join('\n');
}
