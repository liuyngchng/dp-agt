/**
 * Runner 本地任务执行器
 *
 * 接收 RunRequest → 本地跑 SDK → 通过 NDJSON 帧回传给控制面。
 * 负责滑动看门狗（hard kill SDK 进程树）与连接断开时的清理。
 */
import { mkdir } from 'node:fs/promises';
import { rmSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import { getLogger } from '../logger.js';
import { runAgentCore, sanitizeDirName } from './sdk-core.js';
import { killTaskProcessTree } from './process-tree.js';
import { encodeFrame } from './runner-protocol.js';
import { nowTs } from '../time.js';
import type { RunRequest } from '../types.js';
import type { RunAgentInput, RunAgentHooks } from './sdk-core.js';

const log = getLogger();

/** 递归统计目录总大小（字节）。目录不存在或无法读取时返回 0。 */
function dirSizeSync(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    let entries: string[];
    try { entries = readdirSync(d); } catch { return; }
    for (const name of entries) {
      const fp = join(d, name);
      let st;
      try { st = lstatSync(fp); } catch { continue; }
      if (st.isDirectory()) walk(fp);
      else total += st.size;
    }
  };
  walk(dir);
  return total;
}

export interface RunnerActiveTask {
  taskId: string;
  sessionId: string;
  abortController: AbortController;
  lastActivity: number;        // 最后收到 SDK 消息的 Unix 毫秒
  watchdogKilled: boolean;
}

const active = new Map<string, RunnerActiveTask>();

const WATCHDOG_SWEEP_MS = 30_000;
let watchdogTimer: ReturnType<typeof setInterval> | undefined;

function startWatchdog(timeoutMs: number, graceMs: number): void {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    sweepStuckTasks(timeoutMs, graceMs);
  }, WATCHDOG_SWEEP_MS);
  watchdogTimer.unref();
}

function sweepStuckTasks(timeoutMs: number, graceMs: number): void {
  if (!timeoutMs || timeoutMs <= 0) return;
  const cutoff = nowTs() - timeoutMs - graceMs;

  for (const [taskId, item] of active) {
    if (item.watchdogKilled) continue;
    if (item.lastActivity <= 0) continue;
    if (item.lastActivity > cutoff) continue;

    log.warn({ taskId, sessionId: item.sessionId, timeoutMs, graceMs }, 'runner_watchdog_task_stuck');

    const workDir = join(process.env.RUNTIME_DIR ?? './runtime', 'tasks', sanitizeDirName(item.sessionId));
    const killed = killTaskProcessTree(workDir);
    log.warn({ taskId, sessionId: item.sessionId, killed }, 'runner_watchdog_killed_process_tree');

    item.watchdogKilled = true;
    item.abortController.abort();
  }
}

export function runnerRunningCount(): number {
  return active.size;
}

/** 返回当前正在运行任务的 session_id 集合（供 tasks 目录清理时跳过在途任务） */
export function runnerActiveSessionIds(): Set<string> {
  const ids = new Set<string>();
  for (const item of active.values()) ids.add(item.sessionId);
  return ids;
}

export function runnerCancelTask(taskId: string): boolean {
  const item = active.get(taskId);
  if (!item) return false;
  item.abortController.abort();
  return true;
}

/** 清理指定 session_id 的任务（连接断开/主动取消时调用） */
export function runnerCancelBySessionId(sessionId: string): number {
  let count = 0;
  for (const [taskId, item] of active) {
    if (item.sessionId === sessionId) {
      item.abortController.abort();
      count++;
    }
  }
  return count;
}

/**
 * 接收 RunRequest，执行 SDK 并通过 res（长连接）逐帧回传。
 * capacity 由调用方（runner 路由）在进入前校验；此函数不再检查。
 */
export async function runnerExecute(
  req: RunRequest,
  res: ServerResponse,
  execCfg: { timeoutMs: number; graceMs: number; capacity: number },
): Promise<void> {
  const { task_id, session_id, resume_session_id, prompt, claude_md, sdk_options, env } = req;
  const runtimeDir = process.env.RUNTIME_DIR ?? './runtime';
  const workDir = join(runtimeDir, 'tasks', sanitizeDirName(session_id));
  // 会话 transcript 的读写必须指向同一个目录：
  // - 读：runner 启动时已设置 process.env.CLAUDE_CONFIG_DIR（见 runner/index.ts）
  // - 写：SDK 子进程的 env 由控制面下发且已剔除 CLAUDE_CONFIG_DIR，若不补回，
  //   子进程会退回 $HOME/.claude 写入，导致「会话记录」历史读到空。
  // 这里强制与 runner 读取端一致，保证两者落在同一个 projects/ 目录。
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(runtimeDir, 'claude-config');

  const abortController = new AbortController();
  const activeItem: RunnerActiveTask = {
    taskId: task_id,
    sessionId: session_id,
    abortController,
    lastActivity: 0,
    watchdogKilled: false,
  };
  active.set(task_id, activeItem);

  // 确保看门狗已启动（lazy init，每个 runner 进程只需要启动一次）
  if (!watchdogTimer) startWatchdog(execCfg.timeoutMs, execCfg.graceMs);

  // 连接断开：取消 SDK + 清理
  res.on('close', () => {
    if (!abortController.signal.aborted) {
      log.info({ taskId: task_id, sessionId: session_id }, 'runner_connection_closed_aborting');
      abortController.abort();
    }
    active.delete(task_id);
  });

  try {
    const input: RunAgentInput = {
      workDir,
      prompt,
      claudeMd: claude_md,
      resumeSessionId: resume_session_id || undefined,
      newSessionId: session_id,
      sdkOptions: sdk_options,
      env: { ...env, CLAUDE_CONFIG_DIR: configDir },
    };

    const hooks: RunAgentHooks = {
      onSessionId: (sessionId) => {
        // 首帧：告诉控制面 session_id，供后续写入 sessions 表
        res.write(encodeFrame({ type: 'session', session_id: sessionId }) + '\n');
      },
      onResumeGone: (oldSessionId) => {
        res.write(encodeFrame({ type: 'resume_gone', session_id: oldSessionId }) + '\n');
      },
      onMessage: (message) => {
        activeItem.lastActivity = nowTs();
        res.write(encodeFrame({ type: 'msg', message }) + '\n');
      },
      onActivity: () => {
        activeItem.lastActivity = nowTs();
      },
    };

    const result = await runAgentCore(task_id, input, abortController.signal, hooks);

    // 最后帧：结果
    res.write(encodeFrame({
      type: 'result',
      result: {
        ...result,
        watchdog_killed: activeItem.watchdogKilled,
      },
    }) + '\n');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ taskId: task_id, sessionId: session_id, error: msg }, 'runner_execute_unexpected_error');

    try {
      res.write(encodeFrame({
        type: 'result',
        result: {
          success: false,
          rawOutput: '',
          trace: '[]',
          sessionId: undefined,
          errorMessage: '任务执行异常: ' + msg,
          durationMs: 0,
          aborted: abortController.signal.aborted,
          watchdog_killed: activeItem.watchdogKilled,
        },
      }) + '\n');
    } catch { /* 连接已死，忽略 */ }
  } finally {
    // ── 任务彻底结束（正常/异常/abort/cancel/超时/watchdog 强杀都汇聚到这里）后，
    //    清理本任务隔离的临时目录 workDir/tmp。此时 runAgentCore 的 for-await 已结束，
    //    SDK 不会再向 tmp 写入，删除是安全的。 ──
    // 顺序必须「先杀残留进程树、再删目录」：Bash & 后台进程、子 agent 可能仍持有
    // tmp 内文件的 fd，若先删目录，大文件会变成「幽灵文件」继续占盘直到进程退出。
    // 只删 tmp，不碰 workDir 根下的业务产物（如 "$DP_TASK_ID"_extract），后者交给
    // runner 的 180 天按 mtime 自治清理。
    const tmpDir = join(workDir, 'tmp');
    const tmpBytes = dirSizeSync(tmpDir);
    let killed = 0;
    try {
      killed = killTaskProcessTree(workDir);
    } catch (err) {
      log.warn({ taskId: task_id, sessionId: session_id, error: String(err) }, 'runner_cleanup_kill_tree_error');
    }
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch (err) {
      log.warn({ taskId: task_id, sessionId: session_id, error: String(err) }, 'runner_cleanup_tmp_error');
    }
    log.info({ taskId: task_id, sessionId: session_id, tmpBytes, killedProcesses: killed }, 'runner_cleanup_tmp_done');

    // result 帧即为结束信号（控制面在收到 result 后释放 assigned 计数）。
    // 不需要额外的 end 帧——NDJSON 流结束时连接自然关闭。
    active.delete(task_id);
    try { res.end(); } catch { /* 连接已死，忽略 */ }
  }
}