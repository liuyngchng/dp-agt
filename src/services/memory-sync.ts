/**
 * 记忆库同步（控制面 → runner）
 *
 * 控制面是记忆库的唯一权威源（data/memory/）。runner 侧不挂整个 data 卷（无 SQLite/secrets），
 * 仅挂 data/memory 单目录。CLAUDE.md 里注入的记忆索引用的是 data_dir + '/memory' 的绝对路径
 * （/app/data/memory/...），因此必须把记忆文件推送到每个 runner 的本地 /app/data/memory/，
 * 否则 runner 里的 Agent 按索引 Read 时会 File does not exist（见会话记录 f66037e3 选错领导的故障）。
 *
 * 触发时机：
 *   - 上传/删除记忆文件后自动全量推送到所有已配置的 runner（含 down，逐个尝试）；
 *   - 管理后台提供「同步到 runner」按钮作为强制重同步兜底。
 *
 * 注意：CLAUDE.md 是 session 建立时固化的，同步只对「新 session」生效；
 * 已复用的 session 不会重新读取记忆索引（与 prompts 热更语义一致）。
 */
import { getLogger } from '../logger.js';
import { join } from 'node:path';
import { runnersStore } from '../store.js';
import { readAllMemories } from './memory-store.js';
import { syncRunnerMemory, type RunnerHttpConfig } from './runner-client.js';

const log = getLogger();

/**
 * runner 本地记忆库目录。必须与控制面 CLAUDE.md 注入的索引路径一致：
 * 索引路径 = data_dir + '/memory'（见 sdk-runner.ts buildClaudeMd）。
 * 控制面用自己的 data_dir 拼出绝对路径，runner 按同一路径落盘。
 * 两侧容器默认都用 /app/data，因此默认即为 /app/data/memory。
 */
export function runnerMemoryDir(dataDir: string): string {
  return join(dataDir, 'memory');
}

export interface MemorySyncResult {
  total: number;      // 全部已配置的 runner（含 down）
  ok: number;         // 同步成功的 runner 数量
  failed: number;     // 同步失败的 runner 数量
  down: number;       // 尝试同步时 status='down' 的 runner 数（仍会尝试，成功与否见 ok/failed）
  details: Array<{ runner: string; status: string; ok: boolean; error?: string }>;
}

/** 把控制面记忆库全量推送到所有已配置的 runner（含 down，逐个尝试逐个报告） */
export async function syncMemoryToRunners(
  dataDir: string,
  httpCfg: RunnerHttpConfig,
): Promise<MemorySyncResult> {
  const files = readAllMemories(dataDir);
  // 取「全部已配置」的 runner，而不是 listUp()：down 只是上次心跳的滞后快照，
  // 可能实际已恢复；即便真连不上，也应逐个给出失败结果，而不是被静默跳过。
  const runners = runnersStore.list();
  const result: MemorySyncResult = {
    total: runners.length,
    ok: 0,
    failed: 0,
    down: runners.filter((r) => r.status === 'down').length,
    details: [],
  };

  const targetDir = runnerMemoryDir(dataDir);

  // 逐台串行推送。runner 数量通常很少（1~N 台），串行足够；单台失败不阻塞其余。
  for (const r of runners) {
    try {
      await syncRunnerMemory(r.addr, targetDir, files, httpCfg);
      result.ok++;
      result.details.push({ runner: r.name, status: r.status, ok: true });
      log.info({ runner: r.name, files: Object.keys(files).length, targetDir }, 'memory_sync_runner_ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result.failed++;
      result.details.push({ runner: r.name, status: r.status, ok: false, error: msg });
      log.warn({ runner: r.name, status: r.status, error: msg }, 'memory_sync_runner_failed');
    }
  }

  log.info({ total: result.total, ok: result.ok, failed: result.failed, down: result.down }, 'memory_sync_done');
  return result;
}
