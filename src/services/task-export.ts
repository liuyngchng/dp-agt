/**
 * task_logs 异步导出（SQLite db）
 *
 * - 控制面单实例，主库 SQLite 是唯一写者（见 memory：dp-agt-single-instance）
 * - 校验（时间跨度 ≤7 天）在主线程同步完成，只做 COUNT，不读大字段；
 * - 真正读全字段、写导出 db 的重活交给 worker thread，独立只读连接读主库，
 *   主线程事件循环零占用，不影响在线任务。
 * - 导出产物是独立 SQLite db 文件（不含 sdk_traces），保留 task_logs 全字段与类型，
 *   便于用任意 SQLite 工具查阅或回导主库。
 */
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { v4 as uuid } from 'uuid';
import { getLogger } from '../logger.js';
import { nowReadable, nowTs, parseLocalTs } from '../time.js';
import { taskLogsStore, exportJobsStore } from '../store.js';
import type { ExportJob } from '../types.js';

const log = getLogger();

/** 时间跨度上限：7 天（168 小时）。 */
const MAX_SPAN_MS = 7 * 24 * 3600 * 1000;

// 生产环境 worker 是 esbuild 单独打包的 dist/task-export-worker.js；
// dev（tsx）下 .js 会被解析回 src/services/task-export-worker.ts。
const WORKER_ENTRY = new URL('./task-export-worker.js', import.meta.url);

export interface CreateExportInput {
  startAt: string;
  endAt: string;
  startTs: number;
  endTs: number;
  format: string;
}

export interface ValidateRangeResult {
  ok: boolean;
  code?: number;
  message?: string;
  startTs?: number;
  endTs?: number;
  count?: number;
}

/**
 * 校验时间跨度（≤7 天），通过后返回毫秒时间戳区间与预估行数。
 * 区间语义：created_ts ∈ [startTs, endTs)（半开区间，与界面「>= start, < end」一致）。
 */
export function validateExportRange(startAt: string, endAt: string): ValidateRangeResult {
  const startTs = parseLocalTs(startAt);
  const endTs = parseLocalTs(endAt);
  if (Number.isNaN(startTs) || Number.isNaN(endTs)) {
    return { ok: false, code: 1001, message: '时间格式不正确，请使用 YYYY-MM-DD HH:MM:ss' };
  }
  if (startTs >= endTs) {
    return { ok: false, code: 1001, message: '开始时间必须早于结束时间' };
  }

  if (endTs - startTs > MAX_SPAN_MS) {
    return { ok: false, code: 1001, message: '时间跨度不能超过 7 天，请缩小范围' };
  }

  const count = taskLogsStore.countByCreatedRange(startTs, endTs);
  if (count === 0) {
    return { ok: false, code: 1001, message: '该时间范围内没有任务记录' };
  }

  return { ok: true, startTs, endTs, count };
}

/** 创建一条 running 状态的导出任务并异步执行，立即返回 job id。 */
export function createExportJob(input: CreateExportInput, exportsDir: string, dbPath: string): string {
  const id = uuid();
  const now = nowReadable();
  const ts = nowTs();
  // 文件名带 job id 片段，避免相同时间范围重复导出时互相覆盖产物文件
  const fileName = `task_logs_${input.startTs}_${input.endTs}_${id.slice(0, 8)}.db`;
  const filePath = join(exportsDir, fileName);

  const job: ExportJob = {
    id,
    type: 'task_logs',
    status: 'running',
    format: input.format,
    start_at: input.startAt,
    end_at: input.endAt,
    start_ts: input.startTs,
    end_ts: input.endTs,
    file_name: fileName,
    file_path: filePath,
    size_bytes: 0,
    row_count: 0,
    error: '',
    created_at: now,
    created_ts: ts,
    finished_at: null,
  };
  exportJobsStore.create(job);

  // 后台执行，不阻塞当前 HTTP 响应
  void runExportInWorker(id, filePath, input.startTs, input.endTs, dbPath);

  return id;
}

/** 在 worker 线程里执行导出，结束后回写 job 状态。 */
function runExportInWorker(jobId: string, filePath: string, startTs: number, endTs: number, dbPath: string): void {
  const worker = new Worker(WORKER_ENTRY, {
    workerData: { dbPath, filePath, startTs, endTs },
  });

  let settled = false;
  const finish = (update: Partial<ExportJob>) => {
    if (settled) return;
    settled = true;
    exportJobsStore.update(jobId, { ...update, finished_at: nowReadable() });
  };

  worker.once('message', (msg: unknown) => {
    const m = (msg ?? {}) as { ok?: boolean; rowCount?: number; sizeBytes?: number; error?: string };
    if (m.ok) {
      finish({ status: 'done', row_count: m.rowCount ?? 0, size_bytes: m.sizeBytes ?? 0 });
      log.info({ jobId, rowCount: m.rowCount ?? 0, sizeBytes: m.sizeBytes ?? 0, file: filePath }, 'task_logs_export_done');
    } else {
      finish({ status: 'failed', error: m.error || '导出失败' });
      log.error({ jobId, error: m.error }, 'task_logs_export_failed');
    }
  });

  worker.once('error', (err: Error) => {
    finish({ status: 'failed', error: err.message });
    log.error({ jobId, error: err.message }, 'task_logs_export_worker_error');
  });

  worker.once('exit', (code) => {
    if (!settled && code !== 0) {
      finish({ status: 'failed', error: `导出 worker 异常退出（code ${code}）` });
      log.error({ jobId, code }, 'task_logs_export_worker_exit');
    }
  });
}
