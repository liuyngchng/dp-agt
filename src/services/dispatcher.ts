/**
 * Runner 调度器（控制面）
 *
 * - 启动时按 cfg.runner.addresses 同步 runners 表
 * - 心跳轮询 /status，更新 up/down 与 running_count
 * - selectRunner(preferredRunnerId)：优先 session 亲和，否则选负载最低的 up runner
 * - 内存 assigned 计数（派发 +1 / 收尾 -1）
 */
import { getLogger } from '../logger.js';
import { runnersStore } from '../store.js';
import { getRunnerStatus, type RunnerHttpConfig } from './runner-client.js';
import type { Config } from '../config.js';
import type { Runner } from '../types.js';

const log = getLogger();

let cfg: Config;
let httpCfg: RunnerHttpConfig;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

/** runnerId → 已派发但未收尾的任务数（内存态，单控制面内权威） */
const assigned = new Map<string, number>();
/** runnerId → 最近一次 /status 上报的 running_count */
const runningCount = new Map<string, number>();
/** runnerId → 最近一次 /status 上报的 uptime_ms */
const uptimeMs = new Map<string, number>();
/** runnerId → 最近一次 /status 上报的 capacity（runner 实际 RUNNER_MAX_CONCURRENT） */
const reportedCapacity = new Map<string, number>();

export function initDispatcher(c: Config): void {
  cfg = c;
  httpCfg = {
    token: c.runner.token,
    connect_timeout_ms: c.runner.connect_timeout_ms,
    request_timeout_ms: c.runner.request_timeout_ms,
  };

  // 静态列表同步进 runners 表
  const runners = runnersStore.sync(c.runner.addresses);
  for (const r of runners) {
    assigned.set(r.id, 0);
    runningCount.set(r.id, 0);
    uptimeMs.set(r.id, 0);
  }
  log.info({ count: runners.length, names: runners.map((r) => r.name) }, 'dispatcher_initialized');

  // 单实例回退：没有配置任何 runner 时不启动心跳
  if (runners.length === 0) return;

  startHeartbeat();
}

function startHeartbeat(): void {
  if (heartbeatTimer) return;

  // 防止上一次心跳还没跑完就重入（下个周期到来时若上一轮仍在途，跳过本轮）。
  let inFlight = false;

  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      // 并行轮询所有 runner：某台连接慢/超时不应拖慢其它节点的心跳，
      // 否则「up 但心跳过期」的假象会持续存在。
      await Promise.all(
        runnersStore.list().map(async (r) => {
          try {
            const st = await getRunnerStatus(r.addr, httpCfg);
            runningCount.set(r.id, st.running_count);
            uptimeMs.set(r.id, st.uptime_ms);
            reportedCapacity.set(r.id, st.capacity);
            runnersStore.heartbeat(r.id);
          } catch (err) {
            log.warn({ runner: r.name, error: String(err) }, 'runner_heartbeat_failed');
            runnersStore.markDown(r.id);
          }
        }),
      );
    } finally {
      inFlight = false;
    }
  };

  heartbeatTimer = setInterval(() => {
    void tick();
  }, cfg.runner.heartbeat_ms);
  heartbeatTimer.unref();
}

/** 当前有多少 runner（含 down） */
export function runnerCount(): number {
  return runnersStore.list().length;
}

/** 是否有可用的远端 runner（无则回退本进程执行） */
export function hasRemoteRunners(): boolean {
  return runnersStore.listUp().length > 0;
}

/** 内存占用计数 */
function assignedCount(runnerId: string): number {
  return assigned.get(runnerId) ?? 0;
}

function availableSlots(r: Runner): number {
  const real = runningCount.get(r.id) ?? 0;
  // 用「控制面派发中的计数」与「runner 真实运行数」取较大者，避免刚派发还没被心跳统计时超额
  const busy = Math.max(real, assignedCount(r.id));
  return Math.max(0, r.capacity - busy);
}

/** 同负载并列时的轮询游标：多个 runner 空闲槽位相同（如都空载）时打散分配，避免总压在同一台 */
let rrCursor = 0;

/**
 * 选择 runner。
 * @param preferredRunnerId 期望的 runner（session 亲和，可能已 down/满，返回 null 表示需重选）
 */
export function selectRunner(preferredRunnerId?: string): Runner | null {
  const up = runnersStore.listUp();

  // 1) 亲和：优先回原 runner（只要它还 up 且有槽）
  if (preferredRunnerId) {
    const preferred = up.find((r) => r.id === preferredRunnerId);
    if (preferred && availableSlots(preferred) > 0) {
      return preferred;
    }
    // 原 runner down 或满：交给调用方决定是「降级新建 session」还是换一台
  }

  // 2) 负载最低的 up runner；并列最优时轮询，避免首次/空载时总落在同一台
  const candidates: Runner[] = [];
  let bestSlots = -1;
  for (const r of up) {
    const slots = availableSlots(r);
    if (slots > bestSlots) {
      candidates.length = 0;
      candidates.push(r);
      bestSlots = slots;
    } else if (slots === bestSlots) {
      candidates.push(r);
    }
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  // up 已按 name 字典序排列，此处 round-robin 会在并列者之间轮流选择
  const pick = candidates[rrCursor % candidates.length];
  rrCursor = (rrCursor + 1) % candidates.length;
  return pick;
}

/** 派发成功后调用：占用 +1 */
export function markDispatched(runnerId: string): void {
  assigned.set(runnerId, assignedCount(runnerId) + 1);
}

/** 收尾（成功/失败/取消/连接断开）后调用：占用 -1 */
export function markFinished(runnerId: string): void {
  const c = Math.max(0, assignedCount(runnerId) - 1);
  assigned.set(runnerId, c);
}

/** 通过 runner name 找 runner（供 admin 会话代理用） */
export function getRunnerByName(name: string): Runner | undefined {
  return runnersStore.getByName(name);
}

/** 通过 runner id 找 runner（sessions.runner_id 存的是 id） */
export function getRunnerById(id: string): Runner | undefined {
  return runnersStore.get(id);
}

export function getRunnerHttpConfig(): RunnerHttpConfig {
  return httpCfg;
}

/** 单个 runner 的观测快照（供 admin 监控页使用） */
export interface RunnerOverview {
  id: string;
  name: string;
  addr: string;
  capacity: number;
  status: string;
  running_count: number;      // 最近一次心跳上报的 runner 真实运行数
  assigned: number;           // 控制面已派发未收尾的计数（内存态）
  busy: number;               // max(running_count, assigned)
  free_slots: number;         // max(0, capacity - busy)
  reported_capacity: number | null; // runner 上报的真实 capacity（未心跳过为 null）
  last_heartbeat_ts: number | null;
  heartbeat_age_ms: number | null;  // 服务端自算：Date.now() - last_heartbeat_ts（单机自比，无钟差）
  stale: boolean;                   // 服务端判定：心跳是否过期（仅 up 且有过心跳时可能为 true）
  uptime_ms: number;          // runner 上报的启动时长
}

/** 心跳过期阈值：heartbeat_ms 的 3 倍。心跳 5s、监控页也 5s 轮询，2 倍太紧易闪。 */
function isStale(lastHeartbeatTs: number | null, heartbeatMs: number): boolean {
  if (!lastHeartbeatTs) return false;
  return Date.now() - lastHeartbeatTs > heartbeatMs * 3;
}

/** 汇总所有 runner（含 down）的观测状态，供 admin 监控页一次性拉取 */
export function getRunnersOverview(): RunnerOverview[] {
  const heartbeatMs = cfg.runner.heartbeat_ms;
  return runnersStore.list().map((r) => {
    const running = runningCount.get(r.id) ?? 0;
    const assignedCountValue = assignedCount(r.id);
    const busy = Math.max(running, assignedCountValue);
    const heartbeatAgeMs = r.last_heartbeat_ts == null ? null : Math.max(0, Date.now() - r.last_heartbeat_ts);
    return {
      id: r.id,
      name: r.name,
      addr: r.addr,
      capacity: r.capacity,
      status: r.status,
      running_count: running,
      assigned: assignedCountValue,
      busy,
      free_slots: Math.max(0, r.capacity - busy),
      reported_capacity: reportedCapacity.get(r.id) ?? null,
      last_heartbeat_ts: r.last_heartbeat_ts,
      heartbeat_age_ms: heartbeatAgeMs,
      stale: r.status === 'up' && isStale(r.last_heartbeat_ts, heartbeatMs),
      uptime_ms: uptimeMs.get(r.id) ?? 0,
    };
  });
}
