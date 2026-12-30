/**
 * 记忆库存储 — Claude Agent SDK 按需业务知识库
 *
 * 记忆文件存放于 data/memory/（运行时数据，不进 git）。
 * 支持 .md（业务知识 Markdown）与 .db（如历史拟办意见 SQLite 库）。
 * 通过 CLAUDE.md 中的索引注入，Claude 处理任务时按需 Read 读取完整内容。
 */
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { join, basename, extname } from 'node:path';

export interface MemoryItem {
  filename: string;      // 文件名，如 xxx.md / historical_opinions.db
  title: string;         // .md：从文件第一行 # 提取；.db：用文件名
  description: string;   // .md：标题后第一个非空段落；.db：标注文件类型
  size: number;          // 文件字节数
  updated_at: string;    // 文件修改时间（ISO 字符串）
  kind: 'md' | 'db';     // 文件类型
}

/** 解析单个记忆文件的标题与说明 */
function parseMemory(filePath: string, filename: string): MemoryItem {
  const ext = extname(filename).toLowerCase();
  const st = statSync(filePath);
  const size = st.size;
  const updated_at = st.mtime.toISOString();

  if (ext === '.db') {
    return {
      filename,
      title: filename.replace(/\.db$/i, ''),
      description: 'SQLite 数据库文件',
      size,
      updated_at,
      kind: 'db',
    };
  }

  let title = filename.replace(/\.md$/i, '');
  let description = '';
  try {
    const content = readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^#\s+(.+)/);
      if (m) {
        title = m[1].trim();
        break;
      }
    }
    // 说明：标题行之后第一个非空、非纯标题段落
    let afterTitle = false;
    for (const line of lines) {
      if (afterTitle && line.trim() && !line.startsWith('#')) {
        description = line.trim().replace(/[>\-*|#`]/g, '').trim();
        break;
      }
      if (line.startsWith('#')) afterTitle = true;
    }
  } catch { /* ignore */ }
  return { filename, title, description, size, updated_at, kind: 'md' };
}

export function getMemoryDir(dataDir: string): string {
  return join(dataDir, 'memory');
}

export function ensureMemoryDir(dataDir: string): string {
  const dir = getMemoryDir(dataDir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 列出所有记忆文件（.md + .db） */
export function listMemories(dataDir: string): MemoryItem[] {
  const dir = getMemoryDir(dataDir);
  if (!exists(dir)) return [];
  const items: MemoryItem[] = [];
  for (const entry of readdirSync(dir)) {
    const ext = extname(entry).toLowerCase();
    if (ext !== '.md' && ext !== '.db') continue;
    const full = join(dir, entry);
    if (!statSync(full).isFile()) continue;
    items.push(parseMemory(full, entry));
  }
  items.sort((a, b) => a.filename.localeCompare(b.filename));
  return items;
}

/** 取出单个记忆文件的绝对路径（只读用） */
export function getMemoryPath(dataDir: string, filename: string): string | null {
  const safe = sanitizeFilename(filename);
  if (!safe) return null;
  const full = join(getMemoryDir(dataDir), safe);
  if (!exists(full)) return null;
  return full;
}

/** 读取全部记忆文件内容（用于控制面 → runner 全量同步），返回 文件名 → 内容。
 *  `.md` 用 utf8 文本；`.db`（如历史拟办意见库）用 base64 编码，runner 侧据此解码写回二进制。
 */
export function readAllMemories(dataDir: string): Record<string, string> {
  const dir = getMemoryDir(dataDir);
  const out: Record<string, string> = {};
  if (!exists(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const ext = extname(entry).toLowerCase();
    if (ext !== '.md' && ext !== '.db') continue;
    const full = join(dir, entry);
    if (!statSync(full).isFile()) continue;
    try {
      if (ext === '.db') {
        out[entry] = readFileSync(full).toString('base64');
      } else {
        out[entry] = readFileSync(full, 'utf8');
      }
    } catch { /* skip */ }
  }
  return out;
}

/** 读取单个记忆文件内容。`.md` 返回 utf8 文本；`.db` 返回 base64 字符串。不存在或非法返回 null。 */
export function getMemory(dataDir: string, filename: string): { content: string; kind: 'md' | 'db' } | null {
  const safe = sanitizeFilename(filename);
  if (!safe) return null;
  const full = join(getMemoryDir(dataDir), safe);
  if (!exists(full)) return null;
  try {
    const ext = extname(safe).toLowerCase();
    if (ext === '.db') {
      return { content: readFileSync(full).toString('base64'), kind: 'db' };
    }
    return { content: readFileSync(full, 'utf8'), kind: 'md' };
  } catch {
    return null;
  }
}

/** 写入记忆文件（同名覆盖）。`.md` 按 utf8 文本写；`.db` 按 base64 解码后写二进制。
 *  mtimeMs 可选：传入时写盘后用 utimesSync 还原归档内原始修改时间。 */
export function saveMemory(dataDir: string, filename: string, content: string, mtimeMs?: number): string {
  ensureMemoryDir(dataDir);
  const safe = sanitizeFilename(filename);
  if (!safe) throw new Error('非法文件名: ' + filename);
  const full = join(getMemoryDir(dataDir), safe);
  const ext = extname(safe).toLowerCase();
  if (ext === '.db') {
    writeFileSync(full, Buffer.from(content, 'base64'));
  } else {
    writeFileSync(full, content, 'utf8');
  }
  if (mtimeMs) {
    try { utimesSync(full, new Date(mtimeMs), new Date(mtimeMs)); } catch { /* 无效则保留写盘时间 */ }
  }
  return safe;
}

/** 删除记忆文件 */
export function deleteMemory(dataDir: string, filename: string): boolean {
  const safe = sanitizeFilename(filename);
  if (!safe) return false;
  const full = join(getMemoryDir(dataDir), safe);
  if (!exists(full)) return false;
  rmSync(full, { force: true });
  return true;
}

/** 清空全部记忆文件，返回删除的文件数 */
export function clearAllMemories(dataDir: string): number {
  const items = listMemories(dataDir);
  let deleted = 0;
  for (const item of items) {
    if (deleteMemory(dataDir, item.filename)) deleted++;
  }
  return deleted;
}

/** 文件名安全校验：仅保留 basename，拒绝路径穿越；只允许 .md 和 .db */
function sanitizeFilename(filename: string): string {
  const b = basename(filename.replace(/\\/g, '/'));
  if (!b || b === '.' || b === '..') return '';
  const ext = extname(b).toLowerCase();
  if (ext !== '.md' && ext !== '.db') return '';
  return b;
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

// ── DB 只读预览 ──

export interface DbTableInfo {
  name: string;
  columns: Array<{ name: string; type: string }>;
  rowCount: number;
}

export interface DbPreviewPage {
  tables: DbTableInfo[];
  currentTable: string;
  columns: Array<{ name: string; type: string }>;
  rows: Record<string, unknown>[];
  total: number;
  page: number;
  pageSize: number;
}

/** 以只读模式打开记忆库 .db 文件，返回表清单 + 当前表的分页数据。
 *  每次请求独立打开/关闭，用完即释放，不保持长连接。
 *  tableName 必须与实际表名白名单匹配，防止 SQL 注入。 */
export async function previewDbPage(
  dataDir: string,
  filename: string,
  tableName?: string,
  page = 1,
  pageSize = 10,
): Promise<DbPreviewPage | null> {
  const safe = sanitizeFilename(filename);
  if (!safe) return null;
  const full = join(getMemoryDir(dataDir), safe);
  if (!exists(full)) return null;

  // dynamic import 避免控制面冷启动时加载 better-sqlite3
  const { default: Database } = await import('better-sqlite3');

  const db = new Database(full, { readonly: true, fileMustExist: true });
  try {
    // 1. 获取所有用户表（白名单，同时用于 tableName 校验）
    const userTables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;

    const tables: DbTableInfo[] = [];
    for (const t of userTables) {
      const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(t.name)})`).all() as Array<{ name: string; type: string }>;
      const cnt = db.prepare(`SELECT COUNT(*) AS c FROM ${JSON.stringify(t.name)}`).get() as { c: number };
      tables.push({ name: t.name, columns: cols.map(c => ({ name: c.name, type: c.type })), rowCount: cnt.c });
    }

    // 2. 当前表：必须命中白名单，否则默认第一个表
    const effectiveTable = (userTables.some(t => t.name === tableName) && tableName)
      || (tables.length > 0 ? tables[0].name : '');

    let columns: Array<{ name: string; type: string }> = [];
    let rows: Record<string, unknown>[] = [];
    let total = 0;

    if (effectiveTable) {
      const colInfo = db.prepare(`PRAGMA table_info(${JSON.stringify(effectiveTable)})`).all() as Array<{ name: string; type: string }>;
      columns = colInfo.map(c => ({ name: c.name, type: c.type }));
      total = (db.prepare(`SELECT COUNT(*) AS c FROM ${JSON.stringify(effectiveTable)}`).get() as { c: number }).c;

      const safePageSize = Math.max(1, Math.min(pageSize, 100));
      const safePage = Math.max(1, page);
      const offset = (safePage - 1) * safePageSize;

      const selectCols = colInfo.map(c => JSON.stringify(c.name)).join(', ');
      rows = db.prepare(
        `SELECT ${selectCols} FROM ${JSON.stringify(effectiveTable)} LIMIT ? OFFSET ?`,
      ).all(safePageSize, offset) as Record<string, unknown>[];
    }

    return {
      tables,
      currentTable: effectiveTable,
      columns,
      rows,
      total,
      page: Math.max(1, page),
      pageSize: Math.max(1, Math.min(pageSize, 100)),
    };
  } finally {
    db.close();
  }
}