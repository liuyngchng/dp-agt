/**
 * 轻量 SSE 事件总线 —— 连接 SDK 流式消息与前端 EventSource
 *
 * sdk-runner 每收到一条消息就 publish，admin.ts 的 SSE 路由 subscribe 消费。
 *
 * 背压保护：sendSSE 在 res.write() 返回 false（内核发送缓冲已满）时，
 * 对后续非终态消息直接丢弃，避免慢消费者把消息在服务端内存里无限堆积。
 * 终态消息（end / error）不受丢弃影响，始终尝试写出；调用方随后 res.end() 兜底关闭。
 *
 * 订阅上限：同一 session_id 最多 MAX_SUBSCRIBERS_PER_SESSION 个订阅者，
 * 超出时 subscribe 返回 false 并打印告警日志，防止单一会话被扇出打爆。
 */
import type { Response } from 'express';
import { getLogger } from '../logger.js';

const log = getLogger();

type Subscriber = (message: unknown) => void;

/** 同一 session_id 允许的最大订阅者数，超出即拒绝 */
const MAX_SUBSCRIBERS_PER_SESSION = 4;

const channels = new Map<string, Set<Subscriber>>();

/** 每个 SSE 连接（Response）的背压状态；Response 关闭后由 WeakMap 自动回收 */
interface ConnState {
  overflow: boolean;        // 内核发送缓冲已满，正在丢弃非终态消息
  overflowLogged: boolean;  // 仅打印一次进入背压的告警，避免刷屏
}

const conns = new WeakMap<Response, ConnState>();

/** 订阅某个 session 的消息流。返回 false 表示已达上限被拒绝（此时未订阅）。 */
export function subscribe(sessionId: string, sub: Subscriber): boolean {
  let set = channels.get(sessionId);
  if (!set) {
    set = new Set();
    channels.set(sessionId, set);
  }
  if (set.size >= MAX_SUBSCRIBERS_PER_SESSION) {
    log.warn(
      { sessionId, current: set.size, limit: MAX_SUBSCRIBERS_PER_SESSION },
      'sse_subscribe_rejected_over_limit',
    );
    return false;
  }
  set.add(sub);
  return true;
}

export function unsubscribe(sessionId: string, sub: Subscriber): void {
  channels.get(sessionId)?.delete(sub);
}

export function publish(sessionId: string, message: unknown): void {
  const set = channels.get(sessionId);
  if (!set) return;
  for (const sub of set) {
    try { sub(message); } catch { /* 单个订阅者异常不影响其他 */ }
  }
}

/** 终态消息（end / error）：背压时也不丢弃，保证订阅方能可靠收尾 */
function isTerminal(message: unknown): boolean {
  const m = message as Record<string, unknown> | null;
  return !!m && (m.type === 'end' || m.type === 'error');
}

/** 向单个 SSE 连接推送 SessionMessage（JSON-lines 格式）。返回是否成功写入缓冲。 */
export function sendSSE(res: Response, message: unknown): boolean {
  let c = conns.get(res);
  if (!c) {
    c = { overflow: false, overflowLogged: false };
    conns.set(res, c);
    res.on('drain', () => {
      const cc = conns.get(res);
      if (cc) cc.overflow = false;
    });
  }

  // 背压：缓冲已满，丢弃非终态消息。慢消费者重连后可借快照补齐。
  if (c.overflow && !isTerminal(message)) {
    return false;
  }

  const ok = res.write(`data: ${JSON.stringify(message)}\n\n`);
  if (!ok) {
    if (!c.overflow) {
      c.overflow = true;
      if (!c.overflowLogged) {
        c.overflowLogged = true;
        log.warn({}, 'sse_backpressure_enter_overflow');
      }
    }
  }
  return ok;
}
