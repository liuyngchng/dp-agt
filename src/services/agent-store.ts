/**
 * Agent 共享数据存储（data/agent-store.db）— 独立 SQLite 文件
 *
 * 与 app.db 解耦：Agent 跨任务读写的数据（高变动、可能含敏感内容、7 天滚动过期）
 * 不应污染核心业务库。控制面是唯一权威源，Agent 在 runner 中通过 curl 读写。
 *
 * 表结构：ns | key | value | updated_at | updated_ts（PRIMARY KEY (ns, key)）
 * 清理策略：每次写入/读取时驱动清理 updated_ts 超过 retention_days 天的记录。
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { nowReadable, nowTs } from '../time.js';
import { getLogger } from '../logger.js';

const log = getLogger();

export type AgentStoreValueType = 'text' | 'json';

export interface AgentStoreEntry {
  ns: string;
  key: string;
  value: string;
  value_type: AgentStoreValueType;
  updated_at: string;
  updated_ts: number;
}

/** agent-store.db 的 lazy 单例。首次 getDb() 时打开，后续复用同个连接。 */
let _db: Database.Database | null = null;

function getDb(dataDir: string): Database.Database {
  if (_db) return _db;
  const file = join(dataDir, 'agent-store.db');
  mkdirSync(dataDir, { recursive: true });
  _db = new Database(file);
  _db.pragma('journal_mode = WAL');
  _db.exec(`
    CREATE TABLE IF NOT EXISTS agent_store (
      ns         TEXT NOT NULL,
      key        TEXT NOT NULL,
      value      TEXT NOT NULL,
      value_type TEXT NOT NULL DEFAULT 'text',
      updated_at TEXT,
      updated_ts INTEGER,
      PRIMARY KEY (ns, key)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_store_updated_ts ON agent_store(updated_ts);
  `);
  // 迁移：老库补充 value_type 列
  try { _db.exec(`ALTER TABLE agent_store ADD COLUMN value_type TEXT NOT NULL DEFAULT 'text'`); } catch { /* 已存在 */ }
  log.info({ file }, 'agent_store_db_ready');
  return _db;
}

let _retentionDays = 7;

export function setRetentionDays(days: number) {
  _retentionDays = Math.max(1, days);
}

/** 删除超过 retention_days 天的记录。每次 set() 时顺带执行，不另开定时器。 */
function pruneExpired(db: Database.Database) {
  const cutoff = nowTs() - _retentionDays * 24 * 3600 * 1000;
  const info = db.prepare('DELETE FROM agent_store WHERE updated_ts < ?').run(cutoff);
  if (info.changes > 0) {
    log.info({ deletedRows: info.changes, retentionDays: _retentionDays, cutoff }, 'agent_store_prune');
  }
}

export const agentStore = {
  set(dataDir: string, ns: string, key: string, value: string, valueType: AgentStoreValueType = 'text'): AgentStoreEntry {
    const db = getDb(dataDir);
    const now = nowReadable();
    const ts = nowTs();
    db.prepare(
      `INSERT INTO agent_store (ns, key, value, value_type, updated_at, updated_ts)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(ns, key) DO UPDATE SET value = excluded.value, value_type = excluded.value_type, updated_at = excluded.updated_at, updated_ts = excluded.updated_ts`
    ).run(ns, key, value, valueType, now, ts);
    // 写后顺带清理过期数据
    setImmediate(() => { try { pruneExpired(db); } catch {} });
    return { ns, key, value, value_type: valueType, updated_at: now, updated_ts: ts };
  },

  get(dataDir: string, ns: string, key: string): AgentStoreEntry | undefined {
    const db = getDb(dataDir);
    return db.prepare('SELECT * FROM agent_store WHERE ns = ? AND key = ?').get(ns, key) as AgentStoreEntry | undefined;
  },

  delete(dataDir: string, ns: string, key: string): boolean {
    const db = getDb(dataDir);
    return db.prepare('DELETE FROM agent_store WHERE ns = ? AND key = ?').run(ns, key).changes > 0;
  },

  /** 列出某命名空间下所有 key（不含 value，避免误泄） */
  list(dataDir: string, ns: string): Array<{ ns: string; key: string; value_type: AgentStoreValueType; updated_at: string; updated_ts: number }> {
    const db = getDb(dataDir);
    return db.prepare(
      'SELECT ns, key, value_type, updated_at, updated_ts FROM agent_store WHERE ns = ? ORDER BY key'
    ).all(ns) as Array<{ ns: string; key: string; value_type: AgentStoreValueType; updated_at: string; updated_ts: number }>;
  },

  /** 列出所有命名空间（去重），供管理页面浏览 */
  listNs(dataDir: string): string[] {
    const db = getDb(dataDir);
    const rows = db.prepare('SELECT DISTINCT ns FROM agent_store ORDER BY ns').all() as Array<{ ns: string }>;
    return rows.map(r => r.ns);
  },

  /** 获取所有 ns 及其 key 数（不含 value），供页面概览 */
  overview(dataDir: string): Array<{ ns: string; keyCount: number; totalSize: number }> {
    const db = getDb(dataDir);
    return db.prepare(
      'SELECT ns, COUNT(*) AS keyCount, SUM(LENGTH(value)) AS totalSize FROM agent_store GROUP BY ns ORDER BY ns'
    ).all() as Array<{ ns: string; keyCount: number; totalSize: number }>;
  },

  /** 定时清理过期数据（外部调用，如 cleanupExpiredTasks 里每日一次） */
  prune(dataDir: string): number {
    const db = getDb(dataDir);
    const cutoff = nowTs() - _retentionDays * 24 * 3600 * 1000;
    const info = db.prepare('DELETE FROM agent_store WHERE updated_ts < ?').run(cutoff);
    if (info.changes > 0) {
      log.info({ deletedRows: info.changes, retentionDays: _retentionDays }, 'agent_store_prune_cleanup');
    }
    return info.changes;
  },

  /** DB 只读预览（复用 memory-store 的同款接口）。每次请求独立 readonly 打开/关闭。 */
  previewPage(dataDir: string, ns: string, page = 1, pageSize = 10): {
    columns: Array<{ name: string; type: string }>;
    rows: Record<string, unknown>[];
    total: number;
    page: number;
    pageSize: number;
  } {
    const file = join(dataDir, 'agent-store.db');
    if (!existsSync(file)) return { columns: [], rows: [], total: 0, page: 1, pageSize };
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const safePageSize = Math.max(1, Math.min(pageSize, 100));
      const safePage = Math.max(1, page);
      const offset = (safePage - 1) * safePageSize;
      const total = ns
        ? (db.prepare('SELECT COUNT(*) AS c FROM agent_store WHERE ns = ?').get(ns) as { c: number }).c
        : (db.prepare('SELECT COUNT(*) AS c FROM agent_store').get() as { c: number }).c;
      const rows = ns
        ? db.prepare('SELECT ns, key, value, value_type, updated_at, updated_ts FROM agent_store WHERE ns = ? ORDER BY key LIMIT ? OFFSET ?').all(ns, safePageSize, offset) as Record<string, unknown>[]
        : db.prepare('SELECT ns, key, value, value_type, updated_at, updated_ts FROM agent_store ORDER BY ns, key LIMIT ? OFFSET ?').all(safePageSize, offset) as Record<string, unknown>[];
      return {
        columns: [
          { name: 'ns', type: 'TEXT' },
          { name: 'key', type: 'TEXT' },
          { name: 'value', type: 'TEXT' },
          { name: 'value_type', type: 'TEXT' },
          { name: 'updated_at', type: 'TEXT' },
        ],
        rows,
        total,
        page: safePage,
        pageSize: safePageSize,
      };
    } finally {
      db.close();
    }
  },

  /** 关闭数据库连接（进程退出时调用） */
  close() {
    if (_db) {
      try { _db.close(); } catch {}
      _db = null;
    }
  },
};