import Database from 'better-sqlite3';
import { join } from 'node:path';
import { readdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { v4 as uuid } from 'uuid';
import bcrypt from 'bcryptjs';
import { createHash } from 'node:crypto';
import { nowReadable, nowTs, fmtLocalTs } from './time.js';
import {
  encryptValue,
  decryptValue,
  initCrypto,
} from './crypto.js';
import type { AgentInterface, TaskLog, TaskStatus, User, Session, SdkTrace, Runner, RunnerStatus, ExportJob, PromptVersion } from './types.js';
import type { EncryptedValue } from './crypto.js';

let db: Database.Database;

export function initStore(dataDir: string): Database.Database {
  db = new Database(join(dataDir, 'app.db'));
  db.pragma('journal_mode = WAL');

  // ── crypto ──
  initCrypto(dataDir);

  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_interfaces (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      path        TEXT NOT NULL UNIQUE,
      prompt      TEXT NOT NULL DEFAULT '',
      created_at  TEXT,
      updated_at  TEXT,
      created_ts  INTEGER,
      updated_ts  INTEGER
    );

    CREATE TABLE IF NOT EXISTS prompt_config (
      key         TEXT PRIMARY KEY,
      value_enc   TEXT NOT NULL DEFAULT '',
      iv          TEXT NOT NULL DEFAULT '',
      tag         TEXT NOT NULL DEFAULT '',
      is_secret   INTEGER NOT NULL DEFAULT 0,
      note        TEXT DEFAULT '',
      updated_at  TEXT
    );

    CREATE TABLE IF NOT EXISTS task_logs (
      task_id       TEXT PRIMARY KEY,
      session_id    TEXT,
      path          TEXT,
      interface_id  TEXT,
      status        TEXT,
      title         TEXT,
      session_key   TEXT,
      request_body  TEXT,
      request_response TEXT,
      prompt        TEXT,
      sdk_output    TEXT,
      callback_body TEXT,
      callback_response TEXT,
      callback_url  TEXT,
      error_message TEXT,
      created_at    TEXT,
      started_at    TEXT,
      finished_at   TEXT,
      created_ts    INTEGER,
      finished_ts   INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
      session_id  TEXT PRIMARY KEY,
      session_key TEXT,
      status      TEXT NOT NULL DEFAULT 'active',
      resume_count INTEGER NOT NULL DEFAULT 0,
      runner_id   TEXT,
      created_at  TEXT,
      updated_at  TEXT,
      created_ts  INTEGER,
      updated_ts  INTEGER
    );

    CREATE TABLE IF NOT EXISTS users (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      username        TEXT UNIQUE NOT NULL,
      password_hash   TEXT NOT NULL,
      role            INTEGER DEFAULT 0,
      note            TEXT DEFAULT '',
      must_change_pwd INTEGER DEFAULT 0,
      created_at      TEXT,
      created_ts      INTEGER
    );

    CREATE TABLE IF NOT EXISTS config (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      note  TEXT
    );

    CREATE TABLE IF NOT EXISTS sdk_traces (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id   TEXT NOT NULL,
      sdk_trace TEXT NOT NULL,
      UNIQUE(task_id)
    );

    CREATE TABLE IF NOT EXISTS runners (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL UNIQUE,
      addr              TEXT NOT NULL,
      capacity          INTEGER NOT NULL DEFAULT 5,
      status            TEXT NOT NULL DEFAULT 'up',
      last_heartbeat_ts INTEGER,
      created_at        TEXT,
      updated_at        TEXT
    );

    CREATE TABLE IF NOT EXISTS export_jobs (
      id            TEXT PRIMARY KEY,
      type          TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'running',
      format        TEXT NOT NULL,
      start_at      TEXT,
      end_at        TEXT,
      start_ts      INTEGER,
      end_ts        INTEGER,
      file_name     TEXT,
      file_path     TEXT,
      size_bytes    INTEGER NOT NULL DEFAULT 0,
      row_count     INTEGER NOT NULL DEFAULT 0,
      error         TEXT NOT NULL DEFAULT '',
      created_at    TEXT,
      created_ts    INTEGER,
      finished_at   TEXT
    );

    CREATE TABLE IF NOT EXISTS prompt_versions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      file         TEXT NOT NULL,
      version      INTEGER NOT NULL,
      content      TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      prev_hash    TEXT,
      batch_id     TEXT,
      batch_label  TEXT,
      source       TEXT NOT NULL DEFAULT 'edit',
      stage        TEXT,
      by           TEXT,
      from_ip      TEXT,
      created_ts   INTEGER NOT NULL,
      created_at   TEXT
    );

    `);

  // ── migrations ──
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN session_id TEXT`); } catch { /* */ }
  // 迁移：将 task_logs 中已有的 sdk_trace 数据搬到独立表
  try {
    const sdkTraceRows = db.prepare(
      `SELECT task_id, sdk_trace FROM task_logs WHERE sdk_trace IS NOT NULL AND sdk_trace != ''`
    ).all() as Array<{ task_id: string; sdk_trace: string }>;
    if (sdkTraceRows.length > 0) {
      const insert = db.prepare(
        `INSERT OR IGNORE INTO sdk_traces (task_id, sdk_trace) VALUES (?, ?)`
      );
      for (const row of sdkTraceRows) {
        try { insert.run(row.task_id, row.sdk_trace); } catch { /* 已存在则跳过 */ }
      }
      // 迁移完成（数据量 = sdkTraceRows.length）
    }
  } catch { /* sdk_trace 列可能不存在 */ }
  try { db.exec(`ALTER TABLE task_logs DROP COLUMN sdk_trace`); } catch { /* 旧列已删除 */ }
  try { db.exec(`ALTER TABLE task_logs DROP COLUMN sdk_stream`); } catch { /* 旧列已删除 */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN request_response TEXT`); } catch { /* */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN callback_response TEXT`); } catch { /* */ }
  try { db.exec(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role INTEGER DEFAULT 0, note TEXT DEFAULT '', must_change_pwd INTEGER DEFAULT 0, created_at TEXT)`); } catch { /* */ }
  try { db.exec(`CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL, note TEXT)`); } catch { /* */ }
  try { db.exec(`ALTER TABLE users ADD COLUMN must_change_pwd INTEGER DEFAULT 0`); } catch { /* */ }
  try { db.exec(`ALTER TABLE users ADD COLUMN user_version INTEGER DEFAULT 1`); } catch { /* */ }
  try { db.exec(`ALTER TABLE agent_interfaces ADD COLUMN created_ts INTEGER`); } catch { /* */ }
  try { db.exec(`ALTER TABLE agent_interfaces ADD COLUMN updated_ts INTEGER`); } catch { /* */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN created_ts INTEGER`); } catch { /* */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN finished_ts INTEGER`); } catch { /* */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN started_ts INTEGER`); } catch { /* */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN started_at TEXT`); } catch { /* */ }
  try { db.exec(`ALTER TABLE users ADD COLUMN created_ts INTEGER`); } catch { /* */ }
  try { db.exec(`ALTER TABLE sessions ADD COLUMN created_at TEXT`); } catch { /* */ }
  try { db.exec(`ALTER TABLE sessions ADD COLUMN updated_at TEXT`); } catch { /* */ }
  try { db.exec(`ALTER TABLE sessions ADD COLUMN created_ts INTEGER`); } catch { /* */ }
  try { db.exec(`ALTER TABLE sessions ADD COLUMN updated_ts INTEGER`); } catch { /* */ }
  try { db.exec(`CREATE TABLE IF NOT EXISTS prompt_config (key TEXT PRIMARY KEY, value_enc TEXT NOT NULL DEFAULT '', iv TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL DEFAULT '', is_secret INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`); } catch { /* */ }
  try { db.exec(`ALTER TABLE prompt_config ADD COLUMN note TEXT DEFAULT ''`); } catch { /* */ }
  try { db.exec(`ALTER TABLE sessions ADD COLUMN runner_id TEXT`); } catch { /* */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN runner_id TEXT`); } catch { /* */ }
  try { db.exec(`ALTER TABLE sessions ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0`); } catch { /* */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN title TEXT`); } catch { /* */ }
  try { db.exec(`ALTER TABLE task_logs ADD COLUMN session_key TEXT`); } catch { /* */ }

  // ── 性能索引 ──
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_task_logs_created_ts ON task_logs(created_ts DESC)`); } catch { /* */ }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_task_logs_created_ts_task_id ON task_logs(created_ts, task_id)`); } catch { /* */ }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_updated_ts ON sessions(updated_ts DESC)`); } catch { /* */ }
  // 按标题 / 会话分组精确检索
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_task_logs_title ON task_logs(title)`); } catch { /* */ }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_task_logs_session_key ON task_logs(session_key)`); } catch { /* */ }
  // 提示词历史版本：按文件查历史、按批次整批回溯
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_prompt_versions_file ON prompt_versions(file, version DESC)`); } catch { /* */ }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_prompt_versions_batch ON prompt_versions(batch_id)`); } catch { /* */ }
  // 同一 session_key 至多一条 active 会话（NULL 不参与互斥，表示不复用、每次新建）
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_active_key ON sessions(session_key) WHERE status = 'active' AND session_key IS NOT NULL`); } catch { /* */ }

  backfillTsColumns(db);
  seedDefaults(db);
  return db;
}

function backfillTsColumns(db: Database.Database): void {
  const rows = [
    { table: 'agent_interfaces', ts: 'created_ts', at: 'created_at' },
    { table: 'agent_interfaces', ts: 'updated_ts', at: 'updated_at' },
    { table: 'task_logs', ts: 'created_ts', at: 'created_at' },
    { table: 'task_logs', ts: 'finished_ts', at: 'finished_at' },
    { table: 'users', ts: 'created_ts', at: 'created_at' },
    { table: 'sessions', ts: 'created_ts', at: 'created_at' },
  ];
  for (const { table, ts, at } of rows) {
    const stale = db.prepare(
      `SELECT rowid, ${at} AS at_val FROM ${table} WHERE ${ts} IS NULL AND ${at} IS NOT NULL`
    ).all() as Array<{ rowid: number; at_val: string }>;
    const update = db.prepare(`UPDATE ${table} SET ${ts} = ?, ${at} = ? WHERE rowid = ?`);
    for (const r of stale) {
      const ms = Date.parse(r.at_val);
      if (Number.isNaN(ms)) continue;
      update.run(ms, fmtLocalTs(ms), r.rowid);
    }
  }

  // task_logs.started_at 是「人读时间」，由 started_ts（毫秒时间戳）派生；
  // 老数据 / 中断任务可能 started_ts 有值而 started_at 为空，此处回填保持一致。
  try {
    const rows2 = db.prepare(
      `SELECT rowid, started_ts FROM task_logs WHERE started_at IS NULL AND started_ts IS NOT NULL`
    ).all() as Array<{ rowid: number; started_ts: number }>;
    const update = db.prepare(`UPDATE task_logs SET started_at = ? WHERE rowid = ?`);
    for (const r of rows2) {
      if (!Number.isFinite(r.started_ts)) continue;
      update.run(fmtLocalTs(r.started_ts), r.rowid);
    }
  } catch { /* started_ts 列可能不存在 */ }
}

export function getDb(): Database.Database {
  return db;
}

// ── seed: 从 prompts/ 目录自动发现 agent_interfaces ──
export function syncInterfacesFromPrompts(promptFiles: Array<{ filename: string; path: string; name: string; mtimeMs: number }>): void {
  const existingRows = db.prepare('SELECT path, name, updated_ts FROM agent_interfaces').all() as Array<{ path: string; name: string; updated_ts: number | null }>;
  const existingByName = new Map(existingRows.map(r => [r.path, r]));

  for (const pf of promptFiles) {
    const prev = existingByName.get(pf.path);
    if (prev !== undefined) {
      // 「更新时间」以文件系统 mtime 为准（与用户下载后在电脑上看到的一致）。
      // 只有 mtime 或 name 真正变化才更新，避免每次启动/扫描误刷所有路径。
      const mtimeChanged = prev.updated_ts !== pf.mtimeMs;
      if (prev.name !== pf.name || mtimeChanged) {
        db.prepare('UPDATE agent_interfaces SET name = ?, updated_at = ?, updated_ts = ? WHERE path = ?')
          .run(pf.name, fmtLocalTs(pf.mtimeMs), pf.mtimeMs, pf.path);
      }
    } else {
      db.prepare(
        'INSERT INTO agent_interfaces (id, name, path, prompt, created_at, updated_at, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(uuid(), pf.name, pf.path, '', fmtLocalTs(pf.mtimeMs), fmtLocalTs(pf.mtimeMs), pf.mtimeMs, pf.mtimeMs);
    }
  }

  // 删除磁盘上已经不存在的路径
  const diskPaths = new Set(promptFiles.map(pf => pf.path));
  for (const ep of existingByName.keys()) {
    if (!diskPaths.has(ep)) {
      db.prepare('DELETE FROM agent_interfaces WHERE path = ?').run(ep);
    }
  }
}

// ── seed: 初始 admin 用户 ──
function seedDefaults(db: Database.Database) {
  const userCount = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
  if (userCount === 0) {
    db.prepare(
      'INSERT INTO users (username, password_hash, role, note, must_change_pwd, created_at, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run('admin', hashPasswordSync('admin'), 1, '默认管理员', 1, nowReadable(), nowTs());
  }

  // 系统级默认值：仅在 key 不存在时写入，不覆盖管理员已保存的值。
  // task_max_duration_ms：任务自进入 processing 起的最大执行时长（毫秒），1800000 = 30 分钟；取值 10~60 分钟。
  const sysDefaults: Array<{ key: string; value: string; note: string }> = [
    { key: 'sys.task_max_duration_ms', value: '1800000', note: '任务最大执行时长（毫秒，10~60 分钟）' },
  ];
  const insertDefault = db.prepare(
    'INSERT OR IGNORE INTO config (key, value, note) VALUES (?, ?, ?)'
  );
  for (const d of sysDefaults) {
    insertDefault.run(d.key, d.value, d.note);
  }
}

// ═══════════════════════════════════════════════════════════════════
// Prompt Config — 加密 KV（上传 CSV 落盘）
// ═══════════════════════════════════════════════════════════════════

export const promptConfigStore = {
  /** 批量导入 CSV 行。key 以 .token/.key/.secret/.password 或 _token/_key/_secret/_password 结尾的视为敏感。 */
  importRows(rows: Array<{ key: string; value: string; is_secret: boolean; note?: string }>): number {
    let count = 0;
    const stmt = db.prepare(
      'INSERT INTO prompt_config (key, value_enc, iv, tag, is_secret, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, iv = excluded.iv, tag = excluded.tag, is_secret = excluded.is_secret, note = excluded.note, updated_at = excluded.updated_at'
    );
    const now = nowReadable();
    for (const row of rows) {
      let enc: EncryptedValue;
      try {
        enc = encryptValue(row.value);
      } catch { continue; }
      stmt.run(row.key, enc.enc, enc.iv, enc.tag, row.is_secret ? 1 : 0, row.note ?? '', now);
      count++;
    }
    return count;
  },

  /** 获取单个 key 的明文 */
  getPlain(key: string): string | null {
    const row = db.prepare('SELECT value_enc, iv, tag FROM prompt_config WHERE key = ?').get(key) as { value_enc: string; iv: string; tag: string } | undefined;
    if (!row || !row.value_enc) return null;
    return decryptValue(row.value_enc, row.iv, row.tag);
  },

  /** 列出所有 key。敏感项默认脱敏，公开项直接明文；reveal=true 时敏感项也明文 */
  list(reveal = false): Array<{ key: string; value: string; is_secret: boolean; note: string; updated_at: string }> {
    const rows = db.prepare('SELECT key, value_enc, iv, tag, is_secret, note, updated_at FROM prompt_config ORDER BY key').all() as Array<{
      key: string; value_enc: string; iv: string; tag: string; is_secret: number; note: string; updated_at: string;
    }>;
    return rows.map((r) => {
      const plain = r.value_enc ? decryptValue(r.value_enc, r.iv, r.tag) : '';
      const isSecret = r.is_secret === 1;
      // 公开项直接返回明文；敏感项默认脱敏，reveal 时返回明文
      const value = isSecret
        ? (reveal ? (plain ?? '<解密失败>') : maskValue(plain))
        : (plain ?? '');
      return {
        key: r.key,
        value,
        is_secret: isSecret,
        note: r.note ?? '',
        updated_at: r.updated_at,
      };
    });
  },

  /** 获取所有 key→明文映射（内部渲染用） */
  getAllPlain(): Map<string, string> {
    const m = new Map<string, string>();
    const rows = db.prepare('SELECT key, value_enc, iv, tag FROM prompt_config').all() as Array<{ key: string; value_enc: string; iv: string; tag: string }>;
    for (const r of rows) {
      if (!r.value_enc) continue;
      const plain = decryptValue(r.value_enc, r.iv, r.tag);
      if (plain !== null) m.set(r.key, plain);
    }
    return m;
  },

  /** 单条 upsert。key 以 .token/.key/.secret/.password 或 _token/_key/_secret/_password 结尾的视为敏感。 */
  upsertItem(key: string, value: string, note?: string): void {
    const isSecret = /[._](token|secret|password|key)$/i.test(key);
    let enc: EncryptedValue;
    try {
      enc = encryptValue(value);
    } catch {
      return;
    }
    db.prepare(
      'INSERT INTO prompt_config (key, value_enc, iv, tag, is_secret, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, iv = excluded.iv, tag = excluded.tag, is_secret = excluded.is_secret, note = excluded.note, updated_at = excluded.updated_at'
    ).run(key, enc.enc, enc.iv, enc.tag, isSecret ? 1 : 0, note ?? '', nowReadable());
  },

  /** 删除单个 key */
  deleteItem(key: string): boolean {
    const info = db.prepare('DELETE FROM prompt_config WHERE key = ?').run(key);
    return info.changes > 0;
  },

  /** 清空所有配置（重新上传 CSV 前用） */
  clearAll(): void {
    db.prepare('DELETE FROM prompt_config').run();
  },

  /** key 数量 */
  count(): number {
    return (db.prepare('SELECT COUNT(*) AS c FROM prompt_config').get() as { c: number }).c;
  },

  /** 获取所有 key 名，用于模板中的系统变量引用校验 */
  listKeys(): string[] {
    return (db.prepare('SELECT key FROM prompt_config ORDER BY key').all() as Array<{ key: string }>).map(r => r.key);
  },
};

function maskValue(plain: string | null): string {
  if (!plain) return '';
  if (plain.length <= 4) return '****';
  return plain.substring(0, 2) + '****' + plain.substring(plain.length - 2);
}

// ═══════════════════════════════════════════════════════════════════
// Agent Interfaces — 保留路径映射，prompt 列废弃（改走磁盘文件）
// ═══════════════════════════════════════════════════════════════════

export const interfacesStore = {
  list(): AgentInterface[] {
    return db.prepare('SELECT * FROM agent_interfaces ORDER BY created_at DESC').all() as AgentInterface[];
  },
  get(id: string): AgentInterface | undefined {
    return db.prepare('SELECT * FROM agent_interfaces WHERE id = ?').get(id) as AgentInterface | undefined;
  },
  getByPath(path: string): AgentInterface | undefined {
    return db.prepare('SELECT * FROM agent_interfaces WHERE path = ?').get(path) as AgentInterface | undefined;
  },
  create(name: string, path: string, prompt: string): AgentInterface {
    const id = uuid();
    const now = nowReadable();
    const ts = nowTs();
    db.prepare(
      'INSERT INTO agent_interfaces (id, name, path, prompt, created_at, updated_at, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, name, path, prompt, now, now, ts, ts);
    return this.get(id)!;
  },
  update(id: string, name: string, path: string, prompt: string): AgentInterface | undefined {
    const now = nowReadable();
    const ts = nowTs();
    db.prepare(
      'UPDATE agent_interfaces SET name = ?, path = ?, prompt = ?, updated_at = ?, updated_ts = ? WHERE id = ?'
    ).run(name, path, prompt, now, ts, id);
    return this.get(id);
  },
  remove(id: string): boolean {
    return db.prepare('DELETE FROM agent_interfaces WHERE id = ?').run(id).changes > 0;
  },
};

// ═══════════════════════════════════════════════════════════════════
// Prompt Versions — prompts/ 下 .md 的改动快照（回溯用）
// 策略：内容去重 + 单文件 100 版 + 批次 50 批 + 180 天时间窗兜底
// ═══════════════════════════════════════════════════════════════════

const PROMPT_VERSION_MAX_PER_FILE = 100;   // 每文件最多保留版本数
const PROMPT_VERSION_MAX_BATCHES = 50;      // 最多保留上传批次数
const PROMPT_VERSION_MAX_AGE_MS = 180 * 24 * 3600 * 1000; // 180 天

export const promptVersionStore = {
  /** 记录一个版本快照。内容与上一版一致时跳过（去重）；force=true 时强制写入（如上传前 before 快照）。 */
  add(p: {
    file: string;
    content: string;
    source: PromptVersion['source'];
    batch_id?: string | null;
    batch_label?: string | null;
    stage?: PromptVersion['stage'];
    by?: string | null;
    from_ip?: string | null;
    force?: boolean;
  }): PromptVersion | null {
    const hash = createHash('sha256').update(p.content, 'utf8').digest('hex');
    const last = db.prepare(
      'SELECT content_hash FROM prompt_versions WHERE file = ? ORDER BY version DESC LIMIT 1'
    ).get(p.file) as { content_hash: string } | undefined;

    // 内容没变就不产生新版本（before 快照需保留上传前状态，不受此限制）
    if (!p.force && last && last.content_hash === hash) return null;

    const nextVersion = last
      ? (db.prepare('SELECT MAX(version) AS v FROM prompt_versions WHERE file = ?').get(p.file) as { v: number }).v + 1
      : 1;
    const now = nowTs();
    const nowStr = nowReadable();
    db.prepare(
      `INSERT INTO prompt_versions
       (file, version, content, content_hash, prev_hash, batch_id, batch_label, source, stage, by, from_ip, created_ts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      p.file, nextVersion, p.content, hash, last?.content_hash ?? null,
      p.batch_id ?? null, p.batch_label ?? null, p.source,
      p.stage ?? null,
      p.by ?? null, p.from_ip ?? null, now, nowStr
    );

    const created = db.prepare('SELECT * FROM prompt_versions WHERE id = last_insert_rowid()').get() as PromptVersion;
    this.prune(p.file, p.batch_id ?? null);
    return created;
  },

  /** 裁剪：单文件按版本数裁、上传批次按批次数裁、全表按时间窗裁。 */
  prune(file: string, batchId: string | null): void {
    // 单文件超过上限 → 裁最旧（保留最新 N 版）
    db.prepare(
      `DELETE FROM prompt_versions WHERE file = ? AND id NOT IN (
         SELECT id FROM prompt_versions WHERE file = ? ORDER BY version DESC LIMIT ?
       )`
    ).run(file, file, PROMPT_VERSION_MAX_PER_FILE);

    // 上传批次超过上限 → 整批裁最旧（按批次首条时间排序）
    if (batchId) {
      const batchRows = db.prepare(
        'SELECT batch_id FROM prompt_versions WHERE batch_id IS NOT NULL GROUP BY batch_id ORDER BY MIN(created_ts) DESC'
      ).all() as Array<{ batch_id: string }>;
      if (batchRows.length > PROMPT_VERSION_MAX_BATCHES) {
        const toDelete = batchRows.slice(PROMPT_VERSION_MAX_BATCHES).map(r => r.batch_id);
        const stmt = db.prepare('DELETE FROM prompt_versions WHERE batch_id = ?');
        for (const b of toDelete) stmt.run(b);
      }
    }

    // 全表时间窗兜底：仅裁非最新版本（避免把某文件唯一版本裁掉后无历史可回溯）
    const cutoff = nowTs() - PROMPT_VERSION_MAX_AGE_MS;
    db.prepare(
      `DELETE FROM prompt_versions WHERE created_ts < ? AND id NOT IN (
         SELECT id FROM prompt_versions pv
         WHERE pv.id = (SELECT pv2.id FROM prompt_versions pv2 WHERE pv2.file = pv.file ORDER BY pv2.version DESC LIMIT 1)
       )`
    ).run(cutoff);
  },

  /** 某文件的历史版本列表（含内容，用于预览）。 */
  listForFile(file: string): Array<PromptVersion & { content: string }> {
    return db.prepare('SELECT * FROM prompt_versions WHERE file = ? ORDER BY version DESC').all(file) as Array<PromptVersion & { content: string }>;
  },

  /** 某文件的历史版本列表（不含 content，用于列表页轻量加载）。 */
  listForFileMeta(file: string): Array<Omit<PromptVersion, 'content'>> {
    return db.prepare(
      'SELECT id, file, version, content_hash, prev_hash, batch_id, batch_label, source, stage, by, from_ip, created_ts, created_at FROM prompt_versions WHERE file = ? ORDER BY version DESC'
    ).all(file) as Array<Omit<PromptVersion, 'content'>>;
  },

  /** 按版本 id 取单条（含内容）。 */
  get(id: number): PromptVersion | undefined {
    return db.prepare('SELECT * FROM prompt_versions WHERE id = ?').get(id) as PromptVersion | undefined;
  },

  /** 某上传批次的所有版本（含内容），用于整批回滚。 */
  listForBatch(batchId: string): Array<PromptVersion & { content: string }> {
    return db.prepare('SELECT * FROM prompt_versions WHERE batch_id = ? ORDER BY file, version DESC').all(batchId) as Array<PromptVersion & { content: string }>;
  },

  /** 列出所有上传批次（去重，含该批文件数/时间/标签），供整批回滚选择。 */
  listBatches(): Array<{ batch_id: string; batch_label: string | null; file_count: number; created_ts: number; created_at: string }> {
    return db.prepare(
      `SELECT batch_id, MAX(batch_label) AS batch_label, COUNT(*) AS file_count, MIN(created_ts) AS created_ts, MIN(created_at) AS created_at
       FROM prompt_versions WHERE batch_id IS NOT NULL
       GROUP BY batch_id ORDER BY created_ts DESC`
    ).all() as Array<{ batch_id: string; batch_label: string | null; file_count: number; created_ts: number; created_at: string }>;
  },
};

// ═══════════════════════════════════════════════════════════════════
// Task logs / sessions / users / config — unchanged below
// ═══════════════════════════════════════════════════════════════════

// 列表查询专用列：不包含 sdk_output / prompt / request_body 等大字段（sdk_trace 已独立存储）
const TASK_LOG_LIGHT_COLS = `task_id, session_id, path, interface_id, status, title, session_key, request_body, request_response, error_message, runner_id, created_at, started_at, finished_at, created_ts, finished_ts, started_ts`;
// 单条详情用列：全量（timeline 需通过 sdkTracesStore 单独取 sdk_trace）
const TASK_LOG_FULL_COLS = `*`;

export const taskLogsStore = {
  create(log: TaskLog): void {
    db.prepare(
      `INSERT INTO task_logs
       (task_id, session_id, path, interface_id, status, title, session_key, request_body, request_response, prompt, sdk_output, error_message, created_at, started_at, finished_at, created_ts, finished_ts)
       VALUES (@task_id, @session_id, @path, @interface_id, @status, @title, @session_key, @request_body, @request_response, @prompt, @sdk_output, @error_message, @created_at, @started_at, @finished_at, @created_ts, @finished_ts)`
    ).run(log);
  },
  updateStatus(taskId: string, status: TaskStatus): void {
    db.prepare('UPDATE task_logs SET status = ? WHERE task_id = ?').run(status, taskId);
  },
  updateResult(taskId: string, fields: Partial<TaskLog>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (fields.finished_at !== undefined && fields.finished_ts === undefined) {
      fields = { ...fields, finished_ts: nowTs() };
    }
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (sets.length === 0) return;
    vals.push(taskId);
    db.prepare(`UPDATE task_logs SET ${sets.join(', ')} WHERE task_id = ?`).run(...vals);
  },
  // ── 单条详情（全量列） ──
  get(taskId: string): TaskLog | undefined {
    return db.prepare(`SELECT ${TASK_LOG_FULL_COLS} FROM task_logs WHERE task_id = ?`).get(taskId) as TaskLog | undefined;
  },
  // ── 轻量精确查询（数据管理用） ──
  /** 按 task_id 精确查询（limit 1，不含大字段） */
  getLightByTaskId(taskId: string): TaskLog | undefined {
    return db.prepare(
      `SELECT ${TASK_LOG_LIGHT_COLS} FROM task_logs WHERE task_id = ? LIMIT 1`
    ).get(taskId) as TaskLog | undefined;
  },
  // ── 列表分页（轻量列） ──
  listPaged(offset: number, limit: number): { items: TaskLog[]; total: number } {
    const total = (db.prepare('SELECT COUNT(*) AS c FROM task_logs').get() as { c: number }).c;
    const items = db.prepare(
      `SELECT ${TASK_LOG_LIGHT_COLS} FROM task_logs ORDER BY created_ts DESC LIMIT ? OFFSET ?`
    ).all(limit, offset) as TaskLog[];
    return { items, total };
  },
  // ── 最新 N 条已完成任务（轻量列，SDK Trace 默认列表用；处理中任务尚无 sdk_trace） ──
  listLatestCompleted(limit: number): TaskLog[] {
    return db.prepare(
      `SELECT ${TASK_LOG_LIGHT_COLS} FROM task_logs WHERE status = 'completed' ORDER BY created_ts DESC LIMIT ?`
    ).all(limit) as TaskLog[];
  },
  // ── 活跃任务（轻量列） ──
  countActive(): number {
    const row = db.prepare(
      `SELECT COUNT(*) AS c FROM task_logs WHERE status IN ('pending', 'processing')`
    ).get() as { c: number };
    return row.c;
  },
  listActive(): TaskLog[] {
    return db.prepare(
      `SELECT ${TASK_LOG_LIGHT_COLS} FROM task_logs WHERE status IN ('pending', 'processing') ORDER BY created_ts ASC`
    ).all() as TaskLog[];
  },
  deleteExpired(retentionDays: number): number {
    const cutoffMs = nowTs() - retentionDays * 24 * 3600 * 1000;
    const result = db.prepare(
      `DELETE FROM task_logs
       WHERE created_ts < ?
         AND status NOT IN ('pending', 'processing')`
    ).run(cutoffMs);
    return result.changes;
  },
  // ── 数据管理（全量，仅导出/清空用） ──
  countAll(): number {
    return (db.prepare('SELECT COUNT(*) AS c FROM task_logs').get() as { c: number }).c;
  },
  listAll(): TaskLog[] {
    return db.prepare(`SELECT ${TASK_LOG_FULL_COLS} FROM task_logs ORDER BY created_ts ASC`).all() as TaskLog[];
  },
  // ── 按标题精确查询（title 为入队时提取的 display_field 快照，建索引） ──
  listByTitlePaged(title: string, offset: number, limit: number): { items: TaskLog[]; total: number } {
    const total = (db.prepare('SELECT COUNT(*) AS c FROM task_logs WHERE title = ?').get(title) as { c: number }).c;
    const items = db.prepare(
      `SELECT ${TASK_LOG_LIGHT_COLS} FROM task_logs WHERE title = ? ORDER BY created_ts DESC LIMIT ? OFFSET ?`
    ).all(title, limit, offset) as TaskLog[];
    return { items, total };
  },
  // ── 按会话分组精确查询（session_key 为入队时提取的快照，建索引） ──
  listBySessionKeyPaged(sessionKey: string, offset: number, limit: number): { items: TaskLog[]; total: number } {
    const total = (db.prepare('SELECT COUNT(*) AS c FROM task_logs WHERE session_key = ?').get(sessionKey) as { c: number }).c;
    const items = db.prepare(
      `SELECT ${TASK_LOG_LIGHT_COLS} FROM task_logs WHERE session_key = ? ORDER BY created_ts DESC LIMIT ? OFFSET ?`
    ).all(sessionKey, limit, offset) as TaskLog[];
    return { items, total };
  },
  // ── 列表查询用：按 created_ts 半开区间 [startTs, endTs) 分页（轻量列，倒序） ──
  listPagedByCreatedRange(startTs: number, endTs: number, offset: number, limit: number): { items: TaskLog[]; total: number } {
    const total = (db.prepare(
      `SELECT COUNT(*) AS c FROM task_logs WHERE created_ts >= ? AND created_ts < ?`
    ).get(startTs, endTs) as { c: number }).c;
    const items = db.prepare(
      `SELECT ${TASK_LOG_LIGHT_COLS} FROM task_logs
       WHERE created_ts >= ? AND created_ts < ?
       ORDER BY created_ts DESC LIMIT ? OFFSET ?`
    ).all(startTs, endTs, limit, offset) as TaskLog[];
    return { items, total };
  },
  // ── 导出用：按 created_ts 半开区间 [startTs, endTs) 计数 / keyset 分页 ──
  countByCreatedRange(startTs: number, endTs: number): number {
    const row = db.prepare(
      `SELECT COUNT(*) AS c FROM task_logs WHERE created_ts >= ? AND created_ts < ?`
    ).get(startTs, endTs) as { c: number };
    return row.c;
  },
  listByCreatedRange(startTs: number, endTs: number, afterTs: number, afterTaskId: string, limit: number): TaskLog[] {
    return db.prepare(
      `SELECT ${TASK_LOG_FULL_COLS} FROM task_logs
       WHERE created_ts >= ? AND created_ts < ?
         AND (created_ts > ? OR (created_ts = ? AND task_id > ?))
       ORDER BY created_ts ASC, task_id ASC LIMIT ?`
    ).all(startTs, endTs, afterTs, afterTs, afterTaskId, limit) as TaskLog[];
  },
  clearAll(): number {
    return db.prepare('DELETE FROM task_logs').run().changes;
  },
};

export const sdkTracesStore = {
  upsert(taskId: string, sdkTrace: string): void {
    db.prepare(
      `INSERT INTO sdk_traces (task_id, sdk_trace) VALUES (?, ?)
       ON CONFLICT(task_id) DO UPDATE SET sdk_trace = excluded.sdk_trace`
    ).run(taskId, sdkTrace);
  },
  get(taskId: string): SdkTrace | undefined {
    return db.prepare('SELECT * FROM sdk_traces WHERE task_id = ?').get(taskId) as SdkTrace | undefined;
  },
  getTraceByTaskId(taskId: string): string | null {
    const row = db.prepare('SELECT sdk_trace FROM sdk_traces WHERE task_id = ?').get(taskId) as { sdk_trace: string } | undefined;
    return row?.sdk_trace ?? null;
  },
  removeByTaskId(taskId: string): boolean {
    return db.prepare('DELETE FROM sdk_traces WHERE task_id = ?').run(taskId).changes > 0;
  },
  /** 删除 task_logs 中已不存在的孤儿 trace（task_logs 到期清理后同步回收） */
  deleteOrphans(): number {
    return db.prepare(
      `DELETE FROM sdk_traces WHERE task_id NOT IN (SELECT task_id FROM task_logs)`
    ).run().changes;
  },
  countAll(): number {
    return (db.prepare('SELECT COUNT(*) AS c FROM sdk_traces').get() as { c: number }).c;
  },
  clearAll(): number {
    return db.prepare('DELETE FROM sdk_traces').run().changes;
  },
};

// ═══════════════════════════════════════════════════════════════
// Export Jobs — 异步导出任务（task_logs → SQLite db）
// ═══════════════════════════════════════════════════════════════
export const exportJobsStore = {
  create(job: ExportJob): void {
    db.prepare(
      `INSERT INTO export_jobs
       (id, type, status, format, start_at, end_at, start_ts, end_ts, file_name, file_path, size_bytes, row_count, error, created_at, created_ts, finished_at)
       VALUES (@id, @type, @status, @format, @start_at, @end_at, @start_ts, @end_ts, @file_name, @file_path, @size_bytes, @row_count, @error, @created_at, @created_ts, @finished_at)`
    ).run(job);
  },
  get(id: string): ExportJob | undefined {
    return db.prepare('SELECT * FROM export_jobs WHERE id = ?').get(id) as ExportJob | undefined;
  },
  update(id: string, fields: Partial<ExportJob>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (sets.length === 0) return;
    vals.push(id);
    db.prepare(`UPDATE export_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  },
  listRecent(limit = 20): ExportJob[] {
    return db.prepare('SELECT * FROM export_jobs ORDER BY created_ts DESC LIMIT ?').all(limit) as ExportJob[];
  },
  remove(id: string): boolean {
    return db.prepare('DELETE FROM export_jobs WHERE id = ?').run(id).changes > 0;
  },
  deleteExpired(cutoffMs: number): ExportJob[] {
    const expired = db.prepare('SELECT * FROM export_jobs WHERE created_ts < ?').all(cutoffMs) as ExportJob[];
    db.prepare('DELETE FROM export_jobs WHERE created_ts < ?').run(cutoffMs);
    return expired;
  },
};

export const sessionsStore = {
  upsert(sessionId: string, sessionKey: string | null, runnerId?: string): Session {
    const now = nowReadable();
    const ts = nowTs();
    const existing = this.get(sessionId);

    // 同 session 续跑（resume 命中）：刷新活跃时间与 runner 归属，保留 resume_count。
    if (existing && existing.status === 'active') {
      db.prepare(
        `UPDATE sessions SET status = 'active', runner_id = COALESCE(?, runner_id), updated_at = ?, updated_ts = ? WHERE session_id = ?`
      ).run(runnerId ?? null, now, ts, sessionId);
      return this.get(sessionId)!;
    }

    // 新 session（或把已 close 的旧 session 重新激活为全新会话）：
    // 先关闭该 session_key 下仍 active 的旧会话，让其进入 retention 回收队列，再写新行。
    if (sessionKey !== null) {
      db.prepare(
        `UPDATE sessions SET status = 'closed', updated_at = ?, updated_ts = ? WHERE session_key = ? AND status = 'active'`
      ).run(now, ts, sessionKey);
    }
    db.prepare(
      `INSERT INTO sessions (session_id, session_key, status, resume_count, runner_id, created_at, updated_at, created_ts, updated_ts)
       VALUES (?, ?, 'active', 0, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         status = 'active',
         resume_count = 0,
         session_key = excluded.session_key,
         runner_id = COALESCE(excluded.runner_id, sessions.runner_id),
         created_at = excluded.created_at,
         created_ts = excluded.created_ts,
         updated_at = excluded.updated_at,
         updated_ts = excluded.updated_ts`
    ).run(sessionId, sessionKey, runnerId ?? null, now, now, ts, ts);
    return this.get(sessionId)!;
  },
  get(sessionId: string): Session | undefined {
    return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as Session | undefined;
  },
  getBySessionKey(sessionKey: string): Session | undefined {
    return db.prepare(
      'SELECT * FROM sessions WHERE session_key = ? AND status = ?'
    ).get(sessionKey, 'active') as Session | undefined;
  },
  listAll(): Session[] {
    return db.prepare('SELECT * FROM sessions ORDER BY updated_ts DESC').all() as Session[];
  },
  listPaged(offset: number, limit: number): { items: Session[]; total: number } {
    const total = (db.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number }).c;
    const items = db.prepare(
      'SELECT * FROM sessions ORDER BY updated_ts DESC LIMIT ? OFFSET ?'
    ).all(limit, offset) as Session[];
    return { items, total };
  },
  close(sessionId: string): boolean {
    const now = nowReadable();
    const ts = nowTs();
    return db.prepare(
      "UPDATE sessions SET status = 'closed', updated_at = ?, updated_ts = ? WHERE session_id = ?"
    ).run(now, ts, sessionId).changes > 0;
  },
  /** 关闭已闲置超过 idleDays 天（自 updated_ts 起算）仍为 active 的会话。返回关闭的会话列表。
   *  注意：仅改 status，不动 updated_at/updated_ts，避免重置 retention 时钟（保留到 retention_days 再按最后活动时间清理）。 */
  closeIdle(idleDays: number): Session[] {
    const cutoffMs = nowTs() - idleDays * 24 * 3600 * 1000;
    const expired = db.prepare(
      "SELECT * FROM sessions WHERE status = 'active' AND updated_ts < ?"
    ).all(cutoffMs) as Session[];
    if (expired.length > 0) {
      db.prepare("UPDATE sessions SET status = 'closed' WHERE status = 'active' AND updated_ts < ?").run(cutoffMs);
    }
    return expired;
  },
  // 有新任务命中该 session 时刷新「更新时间」（保持 status 为 active），并累计复用次数
  touch(sessionId: string): boolean {
    const now = nowReadable();
    const ts = nowTs();
    return db.prepare(
      "UPDATE sessions SET status = 'active', resume_count = resume_count + 1, updated_at = ?, updated_ts = ? WHERE session_id = ?"
    ).run(now, ts, sessionId).changes > 0;
  },
  // 把 session 归属到某个 runner（新建 session 拿到 runner_id 时调用）
  setRunnerId(sessionId: string, runnerId: string): boolean {
    return db.prepare(
      'UPDATE sessions SET runner_id = ? WHERE session_id = ?'
    ).run(runnerId, sessionId).changes > 0;
  },
  remove(sessionId: string): boolean {
    return db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId).changes > 0;
  },
  /** 查出过期（超过 retentionDays 未更新）的 session 列表，不删除。 */
  findExpired(retentionDays: number): Session[] {
    const cutoffMs = nowTs() - retentionDays * 24 * 3600 * 1000;
    return db.prepare(
      'SELECT * FROM sessions WHERE updated_ts < ?'
    ).all(cutoffMs) as Session[];
  },
  /** 按 session_id 列表删除记录（须先清理 workdir，再调用本函数删 DB）。 */
  deleteByIds(sessionIds: string[]): number {
    if (sessionIds.length === 0) return 0;
    const placeholders = sessionIds.map(() => '?').join(',');
    const info = db.prepare(`DELETE FROM sessions WHERE session_id IN (${placeholders})`).run(...sessionIds);
    return info.changes;
  },
  deleteExpired(retentionDays: number): Session[] {
    const cutoffMs = nowTs() - retentionDays * 24 * 3600 * 1000;
    const expired = db.prepare(
      'SELECT * FROM sessions WHERE updated_ts < ?'
    ).all(cutoffMs) as Session[];
    db.prepare('DELETE FROM sessions WHERE updated_ts < ?').run(cutoffMs);
    return expired;
  },
  countAll(): number {
    return (db.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number }).c;
  },
  clearAll(): number {
    return db.prepare('DELETE FROM sessions').run().changes;
  },
};

// ═══════════════════════════════════════════════════════════════
// Runners — 控制面维护的执行节点注册表
// ═══════════════════════════════════════════════════════════════
export const runnersStore = {
  /** 控制面启动时按静态列表同步，返回同步后的 runner 列表 */
  sync(addresses: Array<{ name: string; addr: string; capacity: number }>): Runner[] {
    const now = nowReadable();
    const ts = nowTs();

    // 标记磁盘上不再存在的 runner 为 down（不删除，保留历史 task_logs.runner_id 可追溯）
    const seen = new Set(addresses.map((a) => a.name));
    const existing = db.prepare('SELECT name FROM runners').all() as Array<{ name: string }>;
    for (const e of existing) {
      if (!seen.has(e.name)) {
        db.prepare("UPDATE runners SET status = 'down', updated_at = ? WHERE name = ?").run(now, e.name);
      }
    }

    for (const a of addresses) {
      db.prepare(
        `INSERT INTO runners (id, name, addr, capacity, status, last_heartbeat_ts, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'up', NULL, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           addr = excluded.addr,
           capacity = excluded.capacity,
           status = 'up',
           updated_at = excluded.updated_at`
      ).run(uuid(), a.name, a.addr, a.capacity, now, now);
    }

    return this.list();
  },

  list(): Runner[] {
    return db.prepare('SELECT * FROM runners ORDER BY name').all() as Runner[];
  },

  get(id: string): Runner | undefined {
    return db.prepare('SELECT * FROM runners WHERE id = ?').get(id) as Runner | undefined;
  },

  getByName(name: string): Runner | undefined {
    return db.prepare('SELECT * FROM runners WHERE name = ?').get(name) as Runner | undefined;
  },

  listUp(): Runner[] {
    return db.prepare("SELECT * FROM runners WHERE status = 'up' ORDER BY name").all() as Runner[];
  },

  setStatus(id: string, status: RunnerStatus): void {
    db.prepare('UPDATE runners SET status = ?, updated_at = ? WHERE id = ?').run(status, nowReadable(), id);
  },

  heartbeat(id: string): void {
    db.prepare('UPDATE runners SET status = ?, last_heartbeat_ts = ?, updated_at = ? WHERE id = ?')
      .run('up', nowTs(), nowReadable(), id);
  },

  markDown(id: string): void {
    db.prepare('UPDATE runners SET status = ?, updated_at = ? WHERE id = ?').run('down', nowReadable(), id);
  },
};

export function hashPasswordSync(password: string): string {
  return bcrypt.hashSync(password, 10);
}

export function comparePasswordSync(password: string, hash: string): boolean {
  return bcrypt.compareSync(password, hash);
}

export const usersStore = {
  get(username: string): User | undefined {
    return db.prepare(
      'SELECT id, username, password_hash, role, note, COALESCE(must_change_pwd,0) AS must_change_pwd, COALESCE(user_version,1) AS user_version, COALESCE(created_at,\'\') AS created_at, created_ts FROM users WHERE username = ?'
    ).get(username) as User | undefined;
  },
  list(): User[] {
    return db.prepare(
      'SELECT id, username, password_hash, role, note, COALESCE(must_change_pwd,0) AS must_change_pwd, COALESCE(user_version,1) AS user_version, COALESCE(created_at,\'\') AS created_at, created_ts FROM users ORDER BY id'
    ).all() as User[];
  },
  updatePassword(username: string, hash: string): boolean {
    return db.prepare('UPDATE users SET password_hash = ?, user_version = user_version + 1 WHERE username = ?').run(hash, username).changes > 0;
  },
  clearMustChangePwd(username: string): boolean {
    return db.prepare('UPDATE users SET must_change_pwd = 0 WHERE username = ?').run(username).changes > 0;
  },
  incrementUserVersion(username: string): void {
    db.prepare('UPDATE users SET user_version = user_version + 1 WHERE username = ?').run(username);
  },
  getAllVersions(): Map<string, number> {
    const rows = db.prepare('SELECT username, COALESCE(user_version,1) AS user_version FROM users').all() as Array<{ username: string; user_version: number }>;
    const m = new Map<string, number>();
    for (const r of rows) m.set(r.username, r.user_version);
    return m;
  },
  create(username: string, hash: string, role: number, note: string): boolean {
    try {
      db.prepare(
        'INSERT INTO users (username, password_hash, role, note, must_change_pwd, user_version, created_at, created_ts) VALUES (?, ?, ?, ?, 0, 1, ?, ?)'
      ).run(username, hash, role, note, nowReadable(), nowTs());
      return true;
    } catch {
      return false;
    }
  },
  remove(username: string): boolean {
    return db.prepare('DELETE FROM users WHERE username = ?').run(username).changes > 0;
  },
};

export const configStore = {
  get(key: string): string | undefined {
    const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  },
  set(key: string, value: string, note?: string): void {
    db.prepare('INSERT INTO config (key, value, note) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, note = excluded.note').run(key, value, note ?? '');
  },
  del(key: string): void {
    db.prepare('DELETE FROM config WHERE key = ?').run(key);
  },
};