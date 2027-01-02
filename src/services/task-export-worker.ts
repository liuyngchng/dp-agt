/**
 * task_logs 导出 worker（在独立线程内运行）
 *
 * 把「读主库 + 写导出 db」整套同步 IO 挪出控制面主线程：
 *   - 主库 app.db 用独立只读连接读取（WAL 模式下读不阻塞写者）；
 *   - 导出产物写入独立 SQLite db 文件；
 *   - better-sqlite3 的同步 API 只在 worker 线程里阻塞，不影响主线程的
 *     SDK 流 / HTTP / 队列调度 / 心跳。
 *
 * 主线程通过 workerData 传入 { dbPath, filePath, startTs, endTs }，
 * 完成后 postMessage 回 { ok, rowCount, sizeBytes } 或 { ok:false, error }。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { statSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';

/** 导出列：与主库 task_logs 全字段一致（含 migrations 追加的列）。 */
const COLS = [
  'task_id',
  'session_id',
  'path',
  'interface_id',
  'status',
  'title',
  'session_key',
  'request_body',
  'request_response',
  'prompt',
  'sdk_output',
  'callback_body',
  'callback_response',
  'callback_url',
  'error_message',
  'created_at',
  'started_at',
  'finished_at',
  'created_ts',
  'finished_ts',
  'started_ts',
  'runner_id',
] as const;

const BATCH_SIZE = 500;

interface WorkerInput {
  dbPath: string;    // 主库 app.db 绝对路径
  filePath: string;  // 导出产物绝对路径
  startTs: number;   // created_ts 过滤区间 [startTs, endTs)
  endTs: number;
}

function runExport(input: WorkerInput): { rowCount: number; sizeBytes: number } {
  const { dbPath, filePath, startTs, endTs } = input;

  // 只读连接读主库：WAL 下不阻塞写者，且读快照不影响主线程写事务
  const src = new Database(dbPath, { readonly: true });
  src.pragma('busy_timeout = 5000');

  // 写导出文件：独立连接；残留半成品先清掉
  try { rmSync(filePath, { force: true }); } catch { /* 不存在或删除失败不阻塞 */ }
  const dst = new Database(filePath);
  // 导出文件无需崩溃一致性，关掉 journal/同步以提速（失败时整体作废重来）
  dst.pragma('journal_mode = OFF');
  dst.pragma('synchronous = OFF');

  try {
    dst.exec(`
      CREATE TABLE IF NOT EXISTS task_logs (
        task_id          TEXT PRIMARY KEY,
        session_id       TEXT,
        path             TEXT,
        interface_id     TEXT,
        status           TEXT,
        title            TEXT,
        session_key      TEXT,
        request_body     TEXT,
        request_response TEXT,
        prompt           TEXT,
        sdk_output       TEXT,
        callback_body    TEXT,
        callback_response TEXT,
        callback_url     TEXT,
        error_message    TEXT,
        created_at       TEXT,
        started_at       TEXT,
        finished_at      TEXT,
        created_ts       INTEGER,
        finished_ts      INTEGER,
        started_ts       INTEGER,
        runner_id        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_task_logs_created_ts ON task_logs(created_ts DESC);
    `);

    const colsSql = COLS.join(', ');
    const placeholders = COLS.map(() => '?').join(', ');
    const insertStmt = dst.prepare(`INSERT INTO task_logs (${colsSql}) VALUES (${placeholders})`);
    const insertBatch = dst.transaction((rows: Array<Record<string, unknown>>) => {
      for (const row of rows) insertStmt.run(...bindRow(row));
    });

    const selectStmt = src.prepare(
      `SELECT ${colsSql} FROM task_logs
       WHERE created_ts >= ? AND created_ts < ?
         AND (created_ts > ? OR (created_ts = ? AND task_id > ?))
       ORDER BY created_ts ASC, task_id ASC LIMIT ?`
    );

    let afterTs = Number.NEGATIVE_INFINITY;
    let afterTaskId = '';
    let rowCount = 0;

    for (;;) {
      const rows = selectStmt.all(startTs, endTs, afterTs, afterTs, afterTaskId, BATCH_SIZE) as Array<Record<string, unknown>>;
      if (rows.length === 0) break;

      insertBatch(rows);
      rowCount += rows.length;

      const last = rows[rows.length - 1];
      afterTs = (last.created_ts as number | undefined) ?? Number.NEGATIVE_INFINITY;
      afterTaskId = String(last.task_id ?? '');

      if (rows.length < BATCH_SIZE) break;
    }

    dst.close();
    src.close();

    const sizeBytes = statSync(filePath).size;
    return { rowCount, sizeBytes };
  } catch (err) {
    try { dst.close(); } catch { /* 忽略二次错误 */ }
    try { src.close(); } catch { /* 忽略二次错误 */ }
    throw err;
  }
}

/** 把一行 SELECT 结果映射为插入参数（undefined/null → null，其余按原类型/字符串）。 */
function bindRow(row: Record<string, unknown>): (string | number | null)[] {
  return COLS.map((c) => {
    const v = row[c];
    if (v === undefined || v === null) return null;
    if (typeof v === 'number') return v;
    return String(v);
  });
}

// ── worker 入口 ──
try {
  const result = runExport(workerData as WorkerInput);
  parentPort?.postMessage({ ok: true, ...result });
  // 让消息可靠送出后再退出（postMessage 后立即 process.exit 可能丢消息）
  setImmediate(() => process.exit(0));
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  parentPort?.postMessage({ ok: false, error: msg });
  setImmediate(() => process.exit(1));
}
