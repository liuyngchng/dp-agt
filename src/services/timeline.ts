// ============================================================
// 任务时间线构建 — 后端共享逻辑（admin.ts / tasks.ts 共用）
// ============================================================

import type { TaskLog } from '../types.js';

export interface TimelineEvent {
  time: string | null;
  type: string;
  title: string;
  detail: string;
}

interface SdkMessage {
  type?: string;
  message?: {
    content?: Array<{
      type?: string;
      name?: string;
      id?: string;
      input?: Record<string, unknown>;
      tool_use_id?: string;
      content?: unknown;
    }>;
  };
}

export function statusText(s: string): string {
  const map: Record<string, string> = {
    pending: '排队中',
    processing: '处理中',
    failed: '失败',
    completed: '已完成',
    cancelled: '已取消',
  };
  return map[s] || s || '-';
}

export function buildTimelineEvents(task: TaskLog, sdkTrace?: string | null): TimelineEvent[] {
  const events: TimelineEvent[] = [];

  // 1. 任务创建
  events.push({
    time: task.created_at,
    type: 'create',
    title: '任务创建',
    detail: '访问路径: ' + (task.path || '-'),
  });

  // 2. 收到请求数据
  if (task.request_body) {
    events.push({
      time: task.created_at,
      type: 'input',
      title: '收到请求数据',
      detail: jsonFmt(task.request_body),
    });
  }

  // 3. 我方响应
  if (task.request_response) {
    events.push({
      time: task.created_at,
      type: 'output',
      title: '返回同步响应',
      detail: jsonFmt(task.request_response),
    });
  }

  // 4. 渲染提示词
  if (task.prompt) {
    events.push({
      time: task.created_at,
      type: 'prompt',
      title: '渲染提示词',
      detail: task.prompt,
    });
  }

  // 5. Agent 输出结果
  if (task.sdk_output) {
    events.push({
      time: task.finished_at,
      type: 'output',
      title: 'Agent 输出结果',
      detail: task.sdk_output,
    });
  }

  // 6. 结果回调（从 SDK trace 中提取 Bash curl 记录）
  const cbEvent = tryExtractCallbackFromTrace(sdkTrace ?? null, task.finished_at);
  if (cbEvent) events.push(cbEvent);

  // 7. 完成 / 失败
  const finalTitle = statusText(task.status);
  const finalType =
    task.status === 'completed' ? 'done' :
    task.status === 'failed' ? 'error' :
    'info';
  events.push({
    time: task.finished_at,
    type: finalType,
    title: finalTitle,
    detail: task.error_message || '',
  });

  return events;
}

export function tryExtractCallbackFromTrace(
  sdkTrace: string | null,
  fallbackTime: string | null,
): TimelineEvent | null {
  if (!sdkTrace) return null;
  let messages: SdkMessage[];
  try { messages = JSON.parse(sdkTrace); } catch { return null; }
  if (!Array.isArray(messages) || messages.length === 0) return null;

  // Step 1: Find actual callback Bash commands (those using /tmp/callback_payload)
  // and extract the request body from the heredoc.
  // Key insight: the prompt tells the agent to use "/tmp/callback_payload" —
  // this is the reliable marker.  Do NOT match every command that mentions
  // "callback" (e.g. "getent hosts callback.test.me" is a DNS probe, not a callback).
  const callbackMap = new Map<string, { payload: string; response: string }>();
  for (const msg of messages) {
    if (msg.type !== 'assistant') continue;
    for (const block of msg.message?.content ?? []) {
      if (block.type !== 'tool_use' || block.name !== 'Bash') continue;
      const cmd = typeof block.input?.command === 'string' ? block.input.command : '';
      if (!cmd.includes('/tmp/callback_payload')) continue;
      if (!block.id) continue;
      callbackMap.set(block.id, { payload: extractCallbackPayload(cmd), response: '' });
    }
  }

  if (callbackMap.size === 0) return null;

  // Step 2: Collect the tool_result (response) for each callback command
  for (const msg of messages) {
    if (msg.type !== 'user') continue;
    for (const block of msg.message?.content ?? []) {
      if (block.type !== 'tool_result') continue;
      if (!block.tool_use_id || !callbackMap.has(block.tool_use_id)) continue;
      const raw = block.content;
      const text = typeof raw === 'string'
        ? raw
        : Array.isArray(raw)
          ? raw.map((c) => (typeof (c as Record<string, unknown>).text === 'string' ? (c as Record<string, unknown>).text : JSON.stringify(c))).join('')
          : '';
      callbackMap.get(block.tool_use_id)!.response = text.trim();
    }
  }

  const entries = [...callbackMap.entries()];
  const allOk = entries.every(([, e]) => {
    const resp = e.response;
    return !resp.includes('curl: (') && !resp.includes('command failed') && !resp.includes('Error');
  });

  // Build detail: for each callback, show the request body first, then the response
  const parts = entries.map(([, e], i) => {
    const prefix = entries.length > 1 ? `[回调 ${i + 1}]\n` : '';
    const payloadBlock = e.payload ? `请求体:\n${e.payload}` : '(无法提取请求体)';
    const responseBlock = `响应:\n${e.response || '(无响应)'}`;
    return `${prefix}${payloadBlock}\n\n${responseBlock}`;
  });
  const detail = parts.join('\n\n---\n\n');

  return {
    time: fallbackTime,
    type: allOk ? 'done' : 'error',
    title: allOk ? '回调成功' : '回调失败',
    detail,
  };
}

/** Extract the JSON payload from a Bash heredoc that writes to /tmp/callback_payload.json */
function extractCallbackPayload(cmd: string): string {
  // Match: cat > /tmp/callback_payload.json << 'PAYLOAD_EOF'  (or "PAYLOAD_EOF" or PAYLOAD_EOF)
  //        <content>
  //        PAYLOAD_EOF
  const m = cmd.match(/<<\s*['"]?PAYLOAD_EOF['"]?\s*\n([\s\S]*?)\nPAYLOAD_EOF/);
  if (m && m[1]) return m[1].trim();
  return '';
}

function jsonFmt(v: unknown): string {
  if (typeof v === 'string') {
    try { return JSON.stringify(JSON.parse(v), null, 2); } catch { return v; }
  }
  return JSON.stringify(v, null, 2);
}

