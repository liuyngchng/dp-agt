/**
 * task_logs 异步导出（CSV）
 *
 * - 控制面单实例，SQLite 是唯一写者（见 memory：dp-agt-single-instance）
 * - better-sqlite3 是同步 API，一次性 SELECT 大表会阻塞事件循环，卡住正在执行的 SDK 任务；
 *   这里用 keyset 分页 + 每批 setImmediate 让出事件循环，避免影响在线任务。
 */
import { join } from 'node:path';
import { createWriteStream, statSync } from 'node:fs';
import { v4 as uuid } from 'uuid';
import { getLogger } from '../logger.js';
import { nowReadable, nowTs, fmtLocalTs, parseLocalTs } from '../time.js';
import { taskLogsStore, exportJobsStore } from '../store.js';
import type { TaskLog, ExportJob } from '../types.js';

const log = getLogger();

export const TASK_LOG_EXPORT_COLS = [
  'task_id',
  'linkid',
  'session_id',
  'path',
  'interface_id',
  'status',
  'runner_id',
  'created_at',
  'started_at',
  'finished_at',
  'error_message',
  'request_body',
  'sdk_output',
] as const;

export const TASK_LOG_EXPORT_COL_HEADERS: Record<string, string> = {
  task_id: '任务ID',
  linkid: '关联ID',
  session_id: '会话ID',
  path: '访问路径',
  interface_id: '接口ID',
  status: '状态',
  runner_id: '执行节点',
  created_at: '创建时间',
  started_at: '开始处理时间',
  finished_at: '完成时间',
  error_message: '错误信息',
  request_body: '请求体',
  sdk_output: 'SDK输出',
};

const BATCH_SIZE = 500;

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
 * 校验时间跨度（≤48h）与数据量（≤2000 条），通过后返回毫秒时间戳区间与预估行数。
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

  const MAX_SPAN_MS = 48 * 3600 * 1000;
  if (endTs - startTs > MAX_SPAN_MS) {
    return { ok: false, code: 1001, message: '时间跨度不能超过 48 小时，请缩小范围' };
  }

  const MAX_ROWS = 2000;
  const count = taskLogsStore.countByCreatedRange(startTs, endTs);
  if (count === 0) {
    return { ok: false, code: 1001, message: '该时间范围内没有任务记录' };
  }
  if (count > MAX_ROWS) {
    return { ok: false, code: 1001, message: `该时间范围内有 ${count} 条记录，超过 2000 条上限，请缩小时间范围` };
  }

  return { ok: true, startTs, endTs, count };
}

/** 创建一条 running 状态的导出任务并异步执行，立即返回 job id。 */
export function createExportJob(input: CreateExportInput, exportsDir: string): string {
  const id = uuid();
  const now = nowReadable();
  const ts = nowTs();
  const fileName = `task_logs_${input.startTs}_${input.endTs}.csv`;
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
  void runExport(id).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    exportJobsStore.update(id, {
      status: 'failed',
      error: msg,
      finished_at: nowReadable(),
    });
    log.error({ jobId: id, error: msg }, 'task_logs_export_failed');
  });

  return id;
}

async function runExport(jobId: string): Promise<void> {
  const job = exportJobsStore.get(jobId);
  if (!job) return;

  const stream = createWriteStream(job.file_path, { flags: 'w', encoding: 'utf8' });

  // 捕获写入流错误（磁盘满 / 权限等）：没有监听器时会冒泡成 uncaughtException 导致进程退出。
  // 有监听器后，错误会通过 end(cb) 的 err 参数抛给下方 catch。
  let streamErr: Error | null = null;
  stream.on('error', (err) => {
    streamErr = err instanceof Error ? err : new Error(String(err));
  });

  try {
    // UTF-8 BOM：让 Excel/WPS 正确识别中文
    stream.write('﻿');
    stream.write(csvLine(TASK_LOG_EXPORT_COLS.map((c) => TASK_LOG_EXPORT_COL_HEADERS[c])));
    stream.write('\r\n');

    let afterTs = Number.NEGATIVE_INFINITY;
    let afterTaskId = '';
    let rowCount = 0;

    for (;;) {
      const rows = taskLogsStore.listByCreatedRange(
        job.start_ts,
        job.end_ts,
        afterTs,
        afterTaskId,
        BATCH_SIZE
      );
      if (rows.length === 0) break;

      for (const row of rows) {
        stream.write(csvLine(serializeRow(row)));
        stream.write('\r\n');
        rowCount++;
      }

      const last = rows[rows.length - 1];
      afterTs = last.created_ts ?? Number.NEGATIVE_INFINITY;
      afterTaskId = last.task_id;

      if (rows.length < BATCH_SIZE) break;

      // 让出事件循环：避免长时间同步读写阻塞 SDK 流 / HTTP / 心跳
      await new Promise((r) => setImmediate(r));
    }

    // end(cb) 会在所有已缓冲数据 flush 完成后才回调；若有错误，err 参数带出
    await new Promise<void>((resolve, reject) => {
      stream.end((err?: Error | null) => (err || streamErr ? reject(err ?? streamErr) : resolve()));
    });

    const size = statSync(job.file_path).size;
    exportJobsStore.update(jobId, {
      status: 'done',
      row_count: rowCount,
      size_bytes: size,
      finished_at: nowReadable(),
    });
    log.info({ jobId, rowCount, sizeBytes: size, file: job.file_name }, 'task_logs_export_done');
  } catch (err) {
    // 出错时关掉写入流，避免残留半截文件；状态交由调用方标记 failed
    stream.destroy();
    throw err;
  }
}

function serializeRow(t: TaskLog): string[] {
  return TASK_LOG_EXPORT_COLS.map((c) => {
    switch (c) {
      case 'task_id': return t.task_id ?? '';
      case 'linkid': return t.linkid ?? '';
      case 'session_id': return t.session_id ?? '';
      case 'path': return t.path ?? '';
      case 'interface_id': return t.interface_id ?? '';
      case 'status': return t.status ?? '';
      case 'runner_id': return t.runner_id ?? '';
      case 'created_at': return t.created_at ?? '';
      case 'started_at': return t.started_at ?? (t.started_ts ? fmtLocalTs(t.started_ts) : '');
      case 'finished_at': return t.finished_at ?? '';
      case 'error_message': return t.error_message ?? '';
      case 'request_body': return t.request_body ?? '';
      case 'sdk_output': return t.sdk_output ?? '';
      default: return '';
    }
  });
}

/** RFC4180 CSV 字段转义：含逗号/引号/换行/回车时用双引号包裹，内部双引号翻倍。 */
function csvLine(fields: string[]): string {
  return fields.map((f) => {
    const s = f == null ? '' : String(f);
    if (/[",\r\n]/.test(s)) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }).join(',');
}
