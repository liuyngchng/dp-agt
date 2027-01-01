/**
 * 异步任务队列
 *
 * 基于 Promise 的轻量内存队列，配合 SQLite 持久化状态。
 * - 会话分组（session_key）内串行：同分组任务排队顺序执行，保证 session 不冲突。
 * - 不同分组之间、以及「无分组（不复用）」的任务，仍可并发（受 max_concurrent_tasks 限制）。
 */
import { v4 as uuid } from 'uuid';
import { getLogger } from '../logger.js';
import { taskLogsStore, interfacesStore, sessionsStore, sdkTracesStore, configStore } from '../store.js';
import { renderPrompt, loadPromptFromDisk } from './prompt-engine.js';
import { buildClaudeMd, buildEnv } from './sdk-runner.js';
import { publish } from './sse-bus.js';
import { nowReadable, nowTs } from '../time.js';
import { selectRunner, markDispatched, markFinished, getRunnerHttpConfig } from './dispatcher.js';
import { streamRun, cancelRunnerTask } from './runner-client.js';
import type { RunFrame, RunResult } from './runner-protocol.js';
import type { Config } from '../config.js';
import type { AgentInterface, ProcessRequest, TaskLog, TaskStatus, RunRequest, RunSdkOptions } from '../types.js';
import type { SdkResult } from './sdk-runner.js';

const log = getLogger();

/** 任务最大执行时长（墙钟）的最小允许值：10 分钟。小于该值视为无效，防止误配导致系统频繁误杀任务。 */
export const TASK_MAX_DURATION_MIN_MS = 10 * 60 * 1000;
/** 任务最大执行时长（墙钟）的最大允许值：60 分钟。超过该值视为无效，防止误配导致任务长时间占住资源。 */
export const TASK_MAX_DURATION_MAX_MS = 60 * 60 * 1000;
/** 任务最大执行时长的默认值：30 分钟（系统初始化时写入 config 表）。 */
export const TASK_MAX_DURATION_DEFAULT_MS = 30 * 60 * 1000;

/** 任务被取消的来源，用于在日志与 task_logs.error_message 中区分不同取消入口 */
export type CancelSource =
  | 'admin'             // 管理后台「取消任务」
  | 'api'               // 对外 API DELETE /api/v1/tasks/:id
  | 'session_delete'    // 删除会话连带取消（按 session_key / session_id）
  | 'session_id_delete';

/** 把取消来源映射为落库的中文 error_message */
function cancelErrorMessage(source: CancelSource | undefined): string {
  switch (source) {
    case 'admin': return '任务已被管理员取消';
    case 'api': return '任务已被外部接口取消';
    case 'session_delete':
    case 'session_id_delete': return '关联会话已被删除，任务已取消';
    default: return '任务已被取消';
  }
}

type WorkerItem = {
  task_id: string;
  path: string;
  iface: AgentInterface;
  body: ProcessRequest;
  /** 会话分组键值（提取自请求体，依据 cfg.sys.session_key）；null = 不复用，每次新建 */
  sessionKey: string | null;
  /** 入队即创建，覆盖「排队 → 链上等待 → 处理中」整个生命周期，供取消操作使用 */
  abortController: AbortController;
  /** 最后收到 SDK 消息的时间戳。滑动超时与看门狗按「无活动时长」判定；0 = 尚未进入 SDK 执行阶段 */
  lastActivity: number;
  /** 任务被派发到的 runner id（远端模式；本地模式为 null） */
  runnerId?: string | null;
  /** 本次任务使用的稳定 session_id（workdir 命名 / 看门狗定位子进程用） */
  sessionId?: string;
  /** 任务被取消的来源（管理员 / API / 删除会话），用于落库 error_message 与日志溯源 */
  cancelSource?: CancelSource;
};

let cfg: Config;
let running = 0;
const pending: WorkerItem[] = [];

// ── per-session_key 串行化（null 不串行，任务完全并发） ──
const sessionChains = new Map<string, Promise<void>>();

// ── 已出队、尚未结束的任务（链上等待 + 处理中）：task_id → WorkerItem ──
const active = new Map<string, WorkerItem>();

function nowLocal(): string {
  return nowReadable();
}

// 从对象中按点号路径取值（与 prompt-engine 的 deepGet 语义一致）
function deepGet(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/** 当前生效的会话分组字段：优先管理员在系统设置里保存的，其次 cfg/env */
function currentSessionKeyPath(): string {
  const stored = configStore.get('sys.session_key');
  if (stored !== undefined) return stored;
  return cfg.sys.session_key ?? '';
}

/** 当前生效的任务展示字段（标题）：优先管理员在系统设置里保存的，其次 cfg/env */
function currentDisplayFieldPath(): string {
  const stored = configStore.get('sys.display_field');
  if (stored !== undefined) return stored;
  return cfg.sys.display_field ?? '';
}

/** 当前生效的任务最大执行时长（毫秒）。默认 30 分钟，取值钳制在 [10, 60] 分钟之间；非法值回到默认值。 */
function currentTaskMaxDurationMs(): number {
  const stored = configStore.get('sys.task_max_duration_ms');
  if (stored !== undefined) {
    const n = parseInt(stored, 10);
    if (Number.isFinite(n)) {
      return Math.min(TASK_MAX_DURATION_MAX_MS, Math.max(TASK_MAX_DURATION_MIN_MS, n));
    }
  }
  return TASK_MAX_DURATION_DEFAULT_MS;
}

/** 按点号路径从请求体提取字符串值（缺失/空 → null），用于落库 title / session_key 快照 */
function extractFieldValue(body: Record<string, unknown>, keyPath: string): string | null {
  if (!keyPath) return null;
  const v = deepGet(body, keyPath);
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

async function processItem(item: WorkerItem): Promise<void> {
  const { task_id, path: interfacePath, iface, body, abortController } = item;
  const sessionKey = item.sessionKey;
  let timeoutFired = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let wallClockFired = false;
  let wallClockTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    // 在链上等待期间被取消：直接置为 cancelled，不再启动 SDK
    if (abortController.signal.aborted) {
      taskLogsStore.updateResult(task_id, {
        status: 'cancelled' as TaskStatus,
        error_message: cancelErrorMessage(item.cancelSource),
        finished_at: nowLocal(),
      });
      log.info({ task_id, sessionKey, path: interfacePath, source: item.cancelSource ?? 'unknown' }, 'task_cancelled_before_start');
      return;
    }

    // 状态 → processing（started_ts 供看门狗判定「处理了多久」，用 created_ts 会误算排队时间；started_at 为人读时间）
    taskLogsStore.updateResult(task_id, { status: 'processing', started_ts: nowTs(), started_at: nowLocal() });
    log.info({ task_id, sessionKey, path: interfacePath }, 'task_processing');

    // ── 最后一道防线：任务自进入 processing 起的最大墙钟时长，超过即强制取消 ──
    // 与下面的滑动超时（无活动超时）相互独立：即使任务持续有消息（滑动超时一直续期），
    // 超过该上限也一律中断，防止「假活」或无限循环导致任务永不结束。
    const wallClockMaxMs = currentTaskMaxDurationMs();
    if (wallClockMaxMs > 0) {
      wallClockTimer = setTimeout(() => {
        if (!abortController.signal.aborted) {
          wallClockFired = true;
          log.warn({ task_id, sessionKey, maxMs: wallClockMaxMs }, 'task_max_duration_force_abort');
          abortController.abort();
        }
      }, wallClockMaxMs);
    }

    // 从磁盘读取提示词模板（DB 的 prompt 列已废弃）
    const template = loadPromptFromDisk(interfacePath);
    if (!template) {
      taskLogsStore.updateResult(task_id, {
        status: 'failed' as TaskStatus,
        error_message: '提示词文件不存在: ' + interfacePath,
        finished_at: nowLocal(),
      });
      log.error({ task_id, sessionKey, path: interfacePath }, 'prompt_file_missing');
      return;
    }

    // 渲染提示词
    const rendered = renderPrompt(template, body as unknown as Record<string, unknown>, task_id, item.path);
    taskLogsStore.updateResult(task_id, { prompt: rendered });

    // 查 sessions 表：同一 session_key 是否有已存在的会话
    let existingSession = sessionKey !== null ? sessionsStore.getBySessionKey(sessionKey) : undefined;
    let resumeSessionId = existingSession?.session_id;
    let preferredRunnerId = existingSession?.runner_id; // session 亲和

    if (existingSession) {
      // 复用上限：超过次数/天数则关闭旧会话（等待 retention 回收），本次降级为新建。
      const overResumeLimit =
        cfg.sys.session_max_resume > 0 &&
        existingSession.resume_count >= cfg.sys.session_max_resume;
      const overAgeLimit =
        cfg.sys.session_max_age_days > 0 &&
        typeof existingSession.created_ts === 'number' &&
        nowTs() - existingSession.created_ts >= cfg.sys.session_max_age_days * 24 * 3600 * 1000;
      if (overResumeLimit || overAgeLimit) {
        sessionsStore.close(existingSession.session_id);
        log.info({
          task_id,
          sessionKey,
          sessionId: existingSession.session_id,
          resumeCount: existingSession.resume_count,
          maxResume: cfg.sys.session_max_resume,
          maxAgeDays: cfg.sys.session_max_age_days,
        }, 'session_limit_reached_create_new');
        existingSession = undefined;
        resumeSessionId = undefined;
        preferredRunnerId = undefined;
      } else {
        sessionsStore.touch(existingSession.session_id);
        log.info({ task_id, sessionKey, sessionId: existingSession.session_id }, 'session_resume');
      }
    }

    // 确定本次任务的稳定 session_id：resume 复用旧 ID；新建则预生成 UUID（workdir 以它为名）。
    const sessionId = resumeSessionId ?? uuid();
    item.sessionId = sessionId;
    taskLogsStore.updateResult(task_id, { session_id: sessionId });

    // ── 滑动超时（arm）│ 阈值 = cfg.llm.timeout_ms ──
    const hardTimeoutMs = cfg.llm.timeout_ms;
    const armTimeout = () => {
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
      if (!hardTimeoutMs || hardTimeoutMs <= 0) return;
      if (abortController.signal.aborted) return;
      timeoutTimer = setTimeout(() => {
        if (!abortController.signal.aborted) {
          timeoutFired = true;
          log.warn({ task_id, sessionKey, timeoutMs: hardTimeoutMs }, 'task_sdk_timeout_force_abort');
          abortController.abort();
        }
      }, hardTimeoutMs);
    };
    armTimeout();
    item.lastActivity = nowTs();

    // ═══════════════════════════════════════════════════════════════
    // 选路：控制面只做调度，不再本地执行 SDK。所有任务一律派发到远端 runner。
    // 无可用 runner 时 dispatchToRunner 返回失败（上层据 errorMessage 落库 failed）。
    // ═══════════════════════════════════════════════════════════════
    let capturedSessionId: string | undefined;
    const result = await dispatchToRunner(
      sessionId, sessionKey, task_id, rendered, cfg, existingSession, preferredRunnerId, item,
      (sid) => { capturedSessionId = sid; },
      abortController.signal,
      () => { item.lastActivity = nowTs(); armTimeout(); },
    );

    const wasAborted = abortController.signal.aborted;

    // 兜底：若 onSessionId 未触发（例如异常路径），任务结束后再写一次。
    if (result.sessionId && !wasAborted) {
      sessionsStore.upsert(result.sessionId, sessionKey);
    }

    // 手动取消（管理员 / API / 删除会话）：状态应记为 cancelled，来源写进 error_message
    if (wasAborted && !timeoutFired && !wallClockFired) {
      taskLogsStore.updateResult(task_id, {
        status: 'cancelled' as TaskStatus,
        session_id: result.sessionId || null,
        sdk_output: result.rawOutput,
        error_message: cancelErrorMessage(item.cancelSource),
        finished_at: nowLocal(),
      });
      if (result.trace) sdkTracesStore.upsert(task_id, result.trace);
      log.info({ task_id, sessionKey, status: 'cancelled', source: item.cancelSource ?? 'unknown' }, 'task_cancelled');
      return;
    }

    // 最大墙钟时长：强制中断，记为 failed
    if (wasAborted && wallClockFired) {
      taskLogsStore.updateResult(task_id, {
        status: 'failed' as TaskStatus,
        session_id: result.sessionId || null,
        sdk_output: result.rawOutput,
        error_message: '任务执行超过最大时长（' + wallClockMaxMs + 'ms），已强制取消',
        finished_at: nowLocal(),
      });
      if (result.trace) sdkTracesStore.upsert(task_id, result.trace);
      log.error({ task_id, sessionKey, maxMs: wallClockMaxMs }, 'task_max_duration_failed');
      return;
    }

    // SDK 超时：记为 failed
    if (wasAborted && timeoutFired) {
      taskLogsStore.updateResult(task_id, {
        status: 'failed' as TaskStatus,
        session_id: result.sessionId || null,
        sdk_output: result.rawOutput,
        error_message: 'SDK 无活动超时（连续 ' + hardTimeoutMs + 'ms 未收到任何消息），已强制中断',
        finished_at: nowLocal(),
      });
      if (result.trace) sdkTracesStore.upsert(task_id, result.trace);
      log.error({ task_id, sessionKey, timeoutMs: hardTimeoutMs }, 'task_sdk_timeout_failed');
      return;
    }

    if (!result.success) {
      const errMsg = result.errorMessage || 'Agent 处理失败';
      taskLogsStore.updateResult(task_id, {
        status: 'failed' as TaskStatus,
        session_id: result.sessionId || null,
        sdk_output: result.rawOutput,
        error_message: errMsg,
        finished_at: nowLocal(),
      });
      if (result.trace) sdkTracesStore.upsert(task_id, result.trace);
      log.error({ task_id, sessionKey, error: errMsg }, 'task_failed');
      return;
    }

    // LLM 成功
    taskLogsStore.updateResult(task_id, {
      session_id: result.sessionId || null,
      sdk_output: result.rawOutput,
      status: 'completed' as TaskStatus,
      finished_at: nowLocal(),
    });
    if (result.trace) sdkTracesStore.upsert(task_id, result.trace);
    log.info({ task_id, sessionKey, status: 'completed' }, 'task_done');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    taskLogsStore.updateResult(task_id, {
      status: 'failed' as TaskStatus,
      error_message: '任务执行异常: ' + msg,
      finished_at: nowLocal(),
    });
    log.error({ task_id, sessionKey, path: interfacePath, error: msg }, 'task_unexpected_error');
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (wallClockTimer) clearTimeout(wallClockTimer);
    // 任务收尾（成功/失败/取消/超时/异常）统一向会话总线广播 end，
    // 让「过程跟踪」的 SSE 订阅方（后台弹窗 / 对外 trace stream 接口）可靠关流，
    // 而不是等连接超时或客户端主动断开。
    if (item.sessionId) {
      publish(item.sessionId, { type: 'end', session_id: item.sessionId, status: taskLogsStore.get(task_id)?.status ?? 'completed' });
    }
  }
}

/** 把一次任务派发给远端 runner，解析 NDJSON 帧，收尾返回 SdkResult */
function dispatchToRunner(
  sessionId: string,
  sessionKey: string | null,
  taskId: string,
  renderedPrompt: string,
  cfg: Config,
  existingSession: { session_id: string; runner_id: string | null } | undefined,
  preferredRunnerId: string | undefined | null,
  item: WorkerItem,
  onSessionId: (sessionId: string) => void,
  abortSignal: AbortSignal,
  onActivity: () => void,
): Promise<SdkResult> {
  const httpCfg = getRunnerHttpConfig();
  const sdkOptions: RunSdkOptions = {
    model: cfg.llm.model,
    max_turns: cfg.llm.max_turns,
    effort_level: cfg.llm.effort_level,
    disable_nonessential_traffic: cfg.llm.disable_nonessential_traffic,
    attribution_header: cfg.llm.attribution_header,
    auto_mode_server: cfg.llm.auto_mode_server,
  };

  // 异步构建 claude_md（它读 data/memory/ 和 prompt_config，控制面环境）。
  // resume 时也照常下发：runner 侧在真 resume 时不会覆盖既有 CLAUDE.md，
  // 但 resume-gone 降级为新建时需要用它补写，故这里不再对 resume 返回 null。
  return buildClaudeMdForDispatch(cfg).then((claudeMd) => {
    const runReq: RunRequest = {
      task_id: taskId,
      session_id: sessionId,
      mode: 'task',
      prompt: renderedPrompt,
      claude_md: claudeMd,
      resume_session_id: existingSession?.session_id ?? null,
      sdk_options: sdkOptions,
      env: buildEnv(cfg, true) as Record<string, string>, // skipClaudeConfigDir = true
    };
    return new Promise<SdkResult>((resolve) => {
      let abortHandler: (() => void) | undefined;
      // 首次派发允许在「未收到 session 帧」前换一台重试一次
      attemptDispatch(preferredRunnerId ?? undefined, true);

      function attemptDispatch(affinityRunnerId: string | undefined, allowRetry: boolean): void {
        const runner = selectRunner(affinityRunnerId);
        if (!runner) {
          resolve({
            success: false, rawOutput: '', trace: '[]',
            errorMessage: '无可用的远端 runner（所有 runner 已下线或容量已满）', durationMs: 0,
          });
          return;
        }

        const runnerId = runner.id;
        item.runnerId = runnerId;
        markDispatched(runnerId);
        taskLogsStore.updateResult(taskId, { runner_id: runnerId });
        log.info({ taskId, sessionKey, sessionId, runner: runner.name }, 'runner_dispatch_start');

        let capturedSid: string | undefined;
        let sessionReceived = false;
        let resultReceived = false;

        const stream = streamRun(runner.addr, runReq, httpCfg,
          (frame: RunFrame) => {
            switch (frame.type) {
              case 'session': {
                sessionReceived = true;
                capturedSid = frame.session_id;
                onSessionId(capturedSid);
                sessionsStore.upsert(capturedSid, sessionKey, runnerId);
                taskLogsStore.updateResult(taskId, { session_id: capturedSid });
                break;
              }
              case 'resume_gone': {
                // runner 侧 session 已丢失，关闭 DB 记录；本次由 runner 降级为新建继续
                sessionsStore.close(frame.session_id);
                break;
              }
              case 'msg': {
                onActivity();
                // 只有拿到 session_id 后才推送 SSE（前端按 session 订阅）
                if (capturedSid) publish(capturedSid, frame.message);
                break;
              }
              case 'result': {
                resultReceived = true;
                const r = frame.result as RunResult;
                markFinished(runnerId);
                resolve({
                  success: r.success,
                  rawOutput: r.rawOutput,
                  trace: r.trace,
                  sessionId: r.sessionId,
                  errorMessage: r.errorMessage,
                  durationMs: r.durationMs,
                  aborted: r.aborted,
                });
                break;
              }
            }
          },
          (err?: Error) => {
            // 连接断开 / 出错（result 帧已收到则早已 resolve，此处为防御）
            if (resultReceived) return;
            markFinished(runnerId);

            // 收到 session 帧 → 任务已开跑，不重试，避免同一 session 双跑
            if (sessionReceived) {
              resolve({
                success: false, rawOutput: '', trace: '[]',
                sessionId: capturedSid,
                errorMessage: err ? ('runner 连接中断: ' + err.message) : 'runner 连接中断',
                durationMs: 0,
                aborted: abortSignal.aborted,
              });
              return;
            }

            // 未收到 session 帧 → runner 没开始跑，可换一台重试一次
            if (allowRetry && !abortSignal.aborted) {
              log.warn({ taskId, sessionKey, sessionId, runner: runner.name, error: err?.message }, 'runner_dispatch_pre_session_failed_retry');
              attemptDispatch(undefined, false);
              return;
            }

            resolve({
              success: false, rawOutput: '', trace: '[]',
              errorMessage: err ? ('runner 派发失败: ' + err.message) : 'runner 派发失败',
              durationMs: 0,
              aborted: abortSignal.aborted,
            });
          },
        );

        // 外部取消：先调 runner /cancel，再断本地连接。
        // 超时/取消的语义不在这里标记——timeoutFired 已由 armTimeout 的 setTimeout 回调
        // 在 abort() 之前置位（超时路径）；管理员取消路径则保持 false，由 processItem 据
        // wasAborted && !timeoutFired 正确落为 cancelled。这里调用 markTimeout 会把取消误判成超时。
        abortHandler = () => {
          cancelRunnerTask(runner.addr, taskId, httpCfg).catch(() => {});
          stream.abort();
        };
        if (abortSignal.aborted) {
          abortHandler();
        } else {
          abortSignal.addEventListener('abort', abortHandler, { once: true });
        }
      }

      // Promise resolve 后清理 abort 监听
      const origResolve = resolve;
      resolve = (v) => {
        if (abortHandler) abortSignal.removeEventListener('abort', abortHandler);
        origResolve(v);
      };
    });
  });
}

/** 构建一份完整 CLAUDE.md 下发（resume 也下发，由 runner 侧决定是否写入） */
async function buildClaudeMdForDispatch(cfg: Config): Promise<string> {
  return buildClaudeMd(cfg.sys.data_dir);
}

async function pump(): Promise<void> {
  const maxConcurrent = cfg.sys.max_concurrent_tasks;
  while (running < maxConcurrent && pending.length > 0) {
    const item = pending.shift()!;
    running++;
    active.set(item.task_id, item);

    // per-session_key 串行化：同分组（session_key 相同）的任务排队顺序执行，保护 resume 不冲突；
    // session_key 为 null 的任务完全并发，只受全局 max_concurrent 限制。
    const chainKey = item.sessionKey ?? null;
    const prev = chainKey ? (sessionChains.get(chainKey) ?? Promise.resolve()) : Promise.resolve();
    const next = prev
      .then(() => processItem(item))
      .catch(() => { /* processItem 内部已 catch，不抛到外层 */ })
      .finally(() => {
        running--;
        active.delete(item.task_id);
        // 链头是自己时才清除
        if (chainKey && sessionChains.get(chainKey) === next) {
          sessionChains.delete(chainKey);
        }
        // 队列中还有任务且有空位，继续消费
        if (pending.length > 0 && running < maxConcurrent) {
          pump().catch(() => {});
        }
      });
    if (chainKey) sessionChains.set(chainKey, next);
  }
}

export function initTaskQueue(c: Config): void {
  cfg = c;
  recoverOrphanedTasks();
  // 控制面不再本地执行 SDK，无需本地看门狗（看门狗在 runner 侧运行，见 runner-executor.ts）。
}

/** 启动时恢复上次未完成的任务 */
function recoverOrphanedTasks(): void {
  const activeTasks = taskLogsStore.listActive();
  if (activeTasks.length === 0) return;

  let resumed = 0;
  let killed = 0;

  for (const task of activeTasks) {
    if (task.status === 'pending') {
      // 用 path 查接口：接口删除后以相同 path 重建时 id 会变，按 id 查会误判「模板已删除」
      const iface = interfacesStore.getByPath(task.path);
      if (!iface) {
        taskLogsStore.updateResult(task.task_id, {
          status: 'failed' as TaskStatus,
          error_message: '服务重启：关联的接口模板已被删除',
          finished_at: nowLocal(),
          finished_ts: nowTs(),
        });
        killed++;
        continue;
      }

      let body: ProcessRequest;
      try {
        body = JSON.parse(task.request_body);
      } catch {
        // 请求体损坏：不能静默跳过，否则任务永远 pending
        taskLogsStore.updateResult(task.task_id, {
          status: 'failed' as TaskStatus,
          error_message: '服务重启：任务请求体数据损坏，无法恢复',
          finished_at: nowLocal(),
          finished_ts: nowTs(),
        });
        killed++;
        continue;
      }

      pending.push({
        task_id: task.task_id,
        path: task.path,
        iface,
        body,
        sessionKey: extractFieldValue(body, currentSessionKeyPath()),
        abortController: new AbortController(),
        lastActivity: 0,
      });
      resumed++;
    } else if (task.status === 'processing') {
      taskLogsStore.updateResult(task.task_id, {
        status: 'failed' as TaskStatus,
        error_message: '服务重启：任务被中断（原进程已退出）',
        finished_at: nowLocal(),
        finished_ts: nowTs(),
      });
      killed++;
    }
  }

  log.info({ resumed, killed }, 'task_queue_recovered');

  if (pending.length > 0) pump().catch(() => {});
}

export function enqueue(iface: AgentInterface, body: ProcessRequest, options?: { forceNewSession?: boolean }): { task_id: string } {
  const taskId = uuid();
  const now = nowLocal();
  // forceNewSession：重跑等场景下强制 sessionKey = null，使任务新建会话、不复用旧上下文
  const sessionKey = options?.forceNewSession ? null : extractFieldValue(body, currentSessionKeyPath());
  const title = extractFieldValue(body, currentDisplayFieldPath());

  const logEntry: TaskLog = {
    task_id: taskId,
    session_id: null,
    path: iface.path,
    interface_id: iface.id,
    status: 'pending',
    title,
    session_key: sessionKey,
    request_body: JSON.stringify(body),
    request_response: null,
    prompt: '',
    sdk_output: null,
    error_message: null,
    runner_id: null,
    created_at: now,
    started_at: null,
    finished_at: null,
    created_ts: nowTs(),
    finished_ts: null,
    started_ts: null,
  };
  taskLogsStore.create(logEntry);

  pending.push({
    task_id: taskId,
    path: iface.path,
    iface,
    body,
    sessionKey,
    abortController: new AbortController(),
    lastActivity: 0,
  });
  pump().catch(() => {});

  return { task_id: taskId };
}

export function getRunningCount(): number {
  return running;
}

export function getPendingCount(): number {
  return pending.length;
}

/**
 * 取消一个任务。
 * - pending：直接从队列移除。
 * - 已出队（处理中 / 链上等待）：通过 AbortController 中断；
 *   链上等待的任务会在 processItem 开头检测到 abort 并直接置为 cancelled。
 * source 标记取消来源（管理员 / API），最终写入 task_logs.error_message 便于溯源。
 * 返回被取消的任务 id 对应的状态，或 null 表示未找到可取消的任务。
 */
export function cancelTask(taskId: string, source: CancelSource = 'admin'): { cancelled: 'pending' | 'processing' } | null {
  // 1) 已出队的任务：中断 SDK（或标记链上等待的任务）
  const activeItem = active.get(taskId);
  if (activeItem) {
    activeItem.cancelSource = source;
    activeItem.abortController.abort();
    return { cancelled: 'processing' };
  }

  // 2) 排队中的任务：从 pending 数组移除
  const idx = pending.findIndex((item) => item.task_id === taskId);
  if (idx >= 0) {
    const item = pending[idx];
    item.cancelSource = source;
    pending.splice(idx, 1);
    item.abortController.abort(); // 防御性中断（任务已移除，无副作用）
    // 排队中的任务不会被 processItem 处理，这里直接落库 cancelled 并记录来源
    taskLogsStore.updateResult(taskId, {
      status: 'cancelled' as TaskStatus,
      error_message: cancelErrorMessage(source),
      finished_at: nowLocal(),
    });
    log.info({ task_id: taskId, source }, 'task_cancelled_pending');
    return { cancelled: 'pending' };
  }

  return null;
}

/**
 * 取消某 session 分组（session_key）下所有还在内存队列中的任务（pending / 链上等待 / 处理中）。
 * 管理员删除会话时使用：先中断队列中的任务，再删工作目录，
 * 避免任务在已删除的目录中继续执行，或结束后把 cancelled 状态覆盖掉。
 */
export function cancelBySessionKeyInQueue(sessionKey: string | null): number {
  let count = 0;
  const source: CancelSource = 'session_delete';
  for (const item of active.values()) {
    if (item.sessionKey === sessionKey) {
      item.cancelSource = source;
      item.abortController.abort();
      count++;
    }
  }
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].sessionKey === sessionKey) {
      const item = pending[i];
      item.cancelSource = source;
      item.abortController.abort();
      pending.splice(i, 1);
      taskLogsStore.updateResult(item.task_id, {
        status: 'cancelled' as TaskStatus,
        error_message: cancelErrorMessage(source),
        finished_at: nowLocal(),
      });
      log.info({ task_id: item.task_id, source }, 'task_cancelled_pending');
      count++;
    }
  }
  return count;
}

/**
 * 取消某 session_id 下所有还在内存队列中的任务（pending / 链上等待 / 处理中）。
 * 用于按 session 粒度删除：session 已按 session_id 定位 workdir，需同时中断其任务。
 */
export function cancelBySessionIdInQueue(sessionId: string): number {
  let count = 0;
  const source: CancelSource = 'session_id_delete';
  for (const item of active.values()) {
    if (item.sessionId === sessionId || taskLogsStore.get(item.task_id)?.session_id === sessionId) {
      item.cancelSource = source;
      item.abortController.abort();
      count++;
    }
  }
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].sessionId === sessionId) {
      const item = pending[i];
      item.cancelSource = source;
      item.abortController.abort();
      pending.splice(i, 1);
      taskLogsStore.updateResult(item.task_id, {
        status: 'cancelled' as TaskStatus,
        error_message: cancelErrorMessage(source),
        finished_at: nowLocal(),
      });
      log.info({ task_id: item.task_id, source }, 'task_cancelled_pending');
      count++;
    }
  }
  return count;
}
