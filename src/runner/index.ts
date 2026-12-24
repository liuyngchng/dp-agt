/**
 * Runner 入口 — 无状态 SDK 执行节点
 *
 * 只暴露内网接口，供控制面派发任务：
 *   POST /run              长连接，NDJSON 回传 SDK 消息流 + 结果
 *   POST /cancel           取消某个任务
 *   GET  /status           心跳/容量上报
 *   GET  /session/:sid/*   会话读取 / 文件浏览 / 下载 / 删除（代理给控制面）
 *
 * 不读 SQLite、不读 prompts/、不读 prompt_config、不读 secrets.key；
 * 所有执行所需输入由控制面在 RunRequest 里一次性下发。
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpsServer, Server as HttpsServer } from 'node:https';
import { createServer as createHttpServer, Server as HttpServer } from 'node:http';
import { resolve, join, sep } from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';
import { timingSafeEqual, createHash } from 'node:crypto';
import { getLogger } from '../logger.js';
import { initLogger } from '../logger.js';
import { runnerExecute, runnerCancelTask, runnerRunningCount, runnerCancelBySessionId, runnerActiveSessionIds } from '../services/runner-executor.js';
import { mkdir } from 'node:fs/promises';
import { existsSync as exists, readdirSync, statSync, lstatSync, createReadStream, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { sanitizeDirName } from '../services/sdk-core.js';
import { previewKindForName, IMAGE_MIME, PREVIEW_MAX_BYTES } from '../services/file-preview.js';
import { nowReadable } from '../time.js';
import type { RunRequest, RunnerStatusInfo } from '../types.js';

const log = getLogger();

// ── 运行时配置（环境变量，无 cfg.yml / SQLite） ──
const RUNTIME_DIR = process.env.RUNTIME_DIR || resolve(process.cwd(), 'runtime');
// 记忆库落地目录的父目录（runner 无 data 卷，仅 memory 子目录挂载于此）。
// CLAUDE.md 里注入的记忆索引路径由控制面的 data_dir 决定（默认 /app/data/memory），
// 控制面同步时会把该绝对路径作为 target_dir 下发，这里用同一父目录做白名单校验。
const MEMORY_BASE = process.env.RUNNER_MEMORY_BASE || '/app/data';
const PORT = parseInt(process.env.RUNNER_PORT || '21001', 10);
const CAPACITY = parseInt(process.env.RUNNER_MAX_CONCURRENT || '8', 10);
const TIMEOUT_MS = parseInt(process.env.RUNNER_TIMEOUT_MS || '600000', 10);
const GRACE_MS = parseInt(process.env.RUNNER_GRACE_MS || '60000', 10);
const RUNNER_TOKEN = process.env.RUNNER_TOKEN || '';
const DEBUG = process.env.DEBUG === '1' || process.env.DEBUG === 'true';
const USE_HTTPS = process.env.RUNNER_USE_HTTPS !== '0';

// 任务工作目录保留天数：超过后清理（runner 自治，不依赖控制面 DB 状态）。
// 默认 180 天，与控制面 retention_days 对齐；设 0 或负数表示不清理（保留旧行为）。
const TASK_RETENTION_DAYS = parseInt(process.env.RUNNER_TASK_RETENTION_DAYS || '180', 10);
const TASK_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // 每日清理一次

const startedAt = Date.now();

// 确保目录存在
mkdir(join(RUNTIME_DIR, 'tasks'), { recursive: true }).catch(() => {});
mkdir(join(RUNTIME_DIR, 'claude-config'), { recursive: true }).catch(() => {});
process.env.CLAUDE_CONFIG_DIR = join(RUNTIME_DIR, 'claude-config');

// ── 认证中间件 ──
function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function authRunner(req: Request, res: Response, next: () => void): void {
  if (!RUNNER_TOKEN) {
    // 未配置 token 时不鉴权（开发环境）
    next();
    return;
  }
  const header = req.headers.authorization;
  const token = header && header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) {
    res.status(401).json({ error: 'missing token' });
    return;
  }
  const a = Buffer.from(hashToken(token), 'hex');
  const b = Buffer.from(hashToken(RUNNER_TOKEN), 'hex');
  let ok = false;
  try { ok = timingSafeEqual(a, b); } catch { ok = false; }
  if (!ok) {
    res.status(401).json({ error: 'invalid token' });
    return;
  }
  next();
}

// ── 会话读取 / 文件浏览（与 admin.ts 逻辑一致，仅换 runtime_dir） ──
function sessionWorkDir(sessionId: string): string {
  return join(RUNTIME_DIR, 'tasks', sanitizeDirName(sessionId));
}

// 控制面已从 sessions 表拿到 session_id，这里再按 session_id 定位 workdir；
// runner 侧无 sessions 表，接口按 session_id 组织（session_id 即 workdir 名）。
function sessionDirFromReq(req: Request): string {
  const sessionId = req.params.session_id as string;
  return sessionWorkDir(sessionId);
}

const app = express();
app.use(express.json({ limit: '10mb' }));

// 健康检查（不鉴权，供容器探活）
app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: nowReadable() });
});

// ── 以下需要 Bearer token ──
app.use(authRunner);

// 状态上报
app.get('/status', (_req: Request, res: Response) => {
  const info: RunnerStatusInfo = {
    capacity: CAPACITY,
    running_count: runnerRunningCount(),
    uptime_ms: Date.now() - startedAt,
  };
  res.json(info);
});

// 主派发接口（长连接）
app.post('/run', (req: Request, res: Response) => {
  const runReq = req.body as RunRequest;
  if (!runReq || !runReq.task_id || !runReq.session_id) {
    res.status(400).json({ error: '缺少 task_id 或 session_id' });
    return;
  }

  if (runnerRunningCount() >= CAPACITY) {
    log.warn({ taskId: runReq.task_id, sessionId: runReq.session_id, capacity: CAPACITY }, 'runner_capacity_full');
    res.status(503).json({ error: 'runner 容量已满' });
    return;
  }

  log.info({ taskId: runReq.task_id, sessionId: runReq.session_id, resume: runReq.resume_session_id || '(new)' }, 'runner_run_start');

  // 长连接：立即写头，之后逐帧 NDJSON
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  void runnerExecute(runReq, res, { timeoutMs: TIMEOUT_MS, graceMs: GRACE_MS, capacity: CAPACITY });
});

// 取消任务
app.post('/cancel', (req: Request, res: Response) => {
  const { task_id } = req.body as { task_id?: string };
  if (!task_id) {
    res.status(400).json({ error: '缺少 task_id' });
    return;
  }
  const ok = runnerCancelTask(task_id);
  log.info({ task_id, ok }, 'runner_cancel_task');
  res.json({ ok });
});

// 同步记忆库：控制面把 data/memory/ 全量推送到 runner 本地，供 Agent 按 CLAUDE.md 索引 Read。
// 全量替换语义：先清空 runner 本地记忆目录，再把控制面的文件逐个写入，
// 确保 runner 侧与控制面完全一致（不残留已删除文件或非 .md 杂物）。
app.post('/sync-memory', (req: Request, res: Response) => {
  const { target_dir, files } = req.body as { target_dir?: string; files?: Record<string, string> };
  if (!target_dir || typeof target_dir !== 'string' || !files || typeof files !== 'object') {
    res.status(400).json({ error: '缺少 target_dir 或 files' });
    return;
  }

  // 目标目录必须严格落在 MEMORY_BASE 之内（子目录，而非 MEMORY_BASE 本身）。
  // 因为下面会清空目录内容，必须禁止 target_dir 指向 MEMORY_BASE（如 /app/data），
  // 否则会误删同级的 app.db 等数据。控制面下发的固定是 /app/data/memory。
  const resolvedTarget = resolve(target_dir);
  const resolvedBase = resolve(MEMORY_BASE);
  if (!resolvedTarget.startsWith(resolvedBase + sep)) {
    res.status(403).json({ error: 'target_dir 非法' });
    return;
  }

  // 记忆文件都是小体积 .md，采用原地全量替换：先清空目标目录内容，再逐个写入。
  // 注意必须保留目录本身（bind mount 挂载点不能 rmdir，否则会 EBUSY/EACCES 且内容已删），
  // 所以这里只递归删除目录内的每个子项，再 mkdir 兜底。
  try {
    let entries: string[] = [];
    try { entries = readdirSync(resolvedTarget); } catch { /* 目录尚不存在 */ }
    for (const e of entries) {
      try { rmSync(join(resolvedTarget, e), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    mkdirSync(resolvedTarget, { recursive: true });

    // 写入/覆盖每个文件
    let written = 0;
    for (const [name, content] of Object.entries(files)) {
      // 只接受 .md（utf8 文本）与 .db（base64 编码二进制），且拒绝路径穿越（name 只能是纯文件名）
      const isMd = name.endsWith('.md');
      const isDb = name.endsWith('.db');
      if (!isMd && !isDb) continue;
      const safe = name.replace(/\\/g, '/').split('/').pop() || '';
      if (!safe || safe === '.' || safe === '..' || safe !== name) continue;
      const target = join(resolvedTarget, safe);
      if (isDb) {
        const buf = Buffer.from(String(content), 'base64');
        writeFileSync(target, buf);
        // 特殊标记：方便排查「runner 是否已加载支持 .db 的新代码」。
        // grep 关键字 MEMORY_DB_SYNCED 即可确认 db 真的被 runner 写盘。
        log.info({ dbFile: safe, bytes: buf.length, target: target }, 'MEMORY_DB_SYNCED');
      } else {
        writeFileSync(target, String(content), 'utf8');
      }
      written++;
    }

    log.info({ target_dir: resolvedTarget, files: written, hasDbSupport: true }, 'runner_memory_synced');
    res.json({ code: 0, message: '已同步', count: written });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ target_dir: resolvedTarget, error: msg }, 'runner_memory_sync_failed');
    res.status(500).json({ error: '同步失败: ' + msg });
  }
});

// 会话消息（一次性拉取）—— runner 无 sessions 表，用 session_id 定位 workdir、query 传 session_id
app.get('/session/:session_id/messages', async (req: Request, res: Response) => {
  const workDir = sessionDirFromReq(req);
  const sessionId = (req.query.session_id as string) || req.params.session_id;
  try {
    const messages = await getSessionMessages(sessionId, { dir: workDir, includeSystemMessages: false });
    res.json({ code: 0, data: { session_id: sessionId, messages } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ code: 1001, message: '读取会话记录失败: ' + msg });
  }
});

// 会话文件列表
app.get('/session/:session_id/files', (req: Request, res: Response) => {
  const workDir = sessionDirFromReq(req);
  if (!exists(workDir)) {
    res.json({ code: 0, data: { workDir, files: [] } });
    return;
  }
  const entries: Array<{ path: string; size: number; isDir: boolean; modifiedAt: string }> = [];
  const walkDir = (dir: string, prefix: string) => {
    let items: string[];
    try { items = readdirSync(dir); } catch { return; }
    for (const name of items) {
      if (name.startsWith('.')) continue;
      const full = join(dir, name);
      const rel = prefix + name;
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isDirectory()) {
        entries.push({ path: rel + '/', size: 0, isDir: true, modifiedAt: st.mtime.toISOString() });
        walkDir(full, rel + '/');
      } else {
        entries.push({ path: rel, size: st.size, isDir: false, modifiedAt: st.mtime.toISOString() });
      }
    }
  };
  walkDir(workDir, '');
  entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.path.localeCompare(b.path)));
  res.json({ code: 0, data: { workDir, files: entries } });
});

// 文件内容预览
app.get('/session/:session_id/file-content', (req: Request, res: Response) => {
  const workDir = sessionDirFromReq(req);
  const relPath = req.query.path as string | undefined;
  if (!relPath) {
    res.status(400).json({ code: 1001, message: '缺少 path 参数' });
    return;
  }
  const fullPath = join(workDir, relPath);
  if (!fullPath.startsWith(workDir + '/') && fullPath !== workDir) {
    res.status(403).json({ code: 1001, message: '路径非法' });
    return;
  }
  if (!exists(fullPath) || lstatSync(fullPath).isDirectory()) {
    res.status(404).json({ code: 1001, message: '文件不存在' });
    return;
  }
  const st = lstatSync(fullPath);
  if (st.size > PREVIEW_MAX_BYTES) {
    res.status(413).json({ code: 1001, message: '文件过大，请使用下载' });
    return;
  }
  const base = fullPath.split('/').pop() || '';
  const kind = previewKindForName(base);
  if (!kind) {
    res.status(415).json({ code: 1001, message: '该文件类型不支持预览' });
    return;
  }
  // docx/doc：runner 无 doc-util 调用能力，由控制面拉回字节后统一转换
  if (kind === 'docx') {
    res.status(415).json({ code: 1001, message: '该文件类型不支持预览' });
    return;
  }
  if (kind === 'image' || kind === 'pdf') {
    const ext = base.slice(base.lastIndexOf('.') + 1).toLowerCase();
    const mime = kind === 'pdf' ? 'application/pdf' : (IMAGE_MIME[ext] || 'application/octet-stream');
    const buf = readFileSync(fullPath);
    res.json({ code: 0, data: { path: relPath, size: st.size, kind, mime, content: `data:${mime};base64,${buf.toString('base64')}` } });
    return;
  }
  try {
    const content = readFileSync(fullPath, 'utf8');
    res.json({ code: 0, data: { path: relPath, size: st.size, kind, content } });
  } catch {
    res.status(415).json({ code: 1001, message: '无法读取为文本文件' });
  }
});

// 文件下载
app.get('/session/:session_id/file-download', (req: Request, res: Response) => {
  const workDir = sessionDirFromReq(req);
  const relPath = req.query.path as string | undefined;
  if (!relPath) {
    res.status(400).json({ code: 1001, message: '缺少 path 参数' });
    return;
  }
  const fullPath = join(workDir, relPath);
  if (!fullPath.startsWith(workDir + '/') && fullPath !== workDir) {
    res.status(403).json({ code: 1001, message: '路径非法' });
    return;
  }
  if (!exists(fullPath) || lstatSync(fullPath).isDirectory()) {
    res.status(404).json({ code: 1001, message: '文件不存在' });
    return;
  }
  const basename = fullPath.split('/').pop() || 'download';
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(basename)}"`);
  const st = lstatSync(fullPath);
  res.setHeader('Content-Length', st.size);
  const readStream = createReadStream(fullPath);
  readStream.on('error', () => {
    if (!res.headersSent) res.status(500).json({ code: 1001, message: '读取文件失败' });
  });
  readStream.pipe(res);
});

// 删除会话（取消该 session 任务 + 删 workdir）
app.delete('/session/:session_id', (req: Request, res: Response) => {
  const sessionId = req.params.session_id as string;
  const aborted = runnerCancelBySessionId(sessionId);
  const workDir = sessionWorkDir(sessionId);
  if (exists(workDir)) {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* 删除失败不阻塞 */ }
  }
  log.info({ sessionId, abortedTasks: aborted }, 'runner_session_deleted');
  res.json({ code: 0, message: '已删除', aborted });
});

// ── 任务工作目录定期清理（防止 data/tasks/ 持久化后无限膨胀） ──
function cleanupExpiredTaskDirs(): void {
  if (TASK_RETENTION_DAYS <= 0) return;
  const tasksDir = join(RUNTIME_DIR, 'tasks');
  if (!exists(tasksDir)) return;

  const now = Date.now();
  const cutoffMs = now - TASK_RETENTION_DAYS * 24 * 3600 * 1000;

  // 跳过正在运行的任务
  const activeSids = runnerActiveSessionIds();

  let entryNames: string[];
  try { entryNames = readdirSync(tasksDir); } catch { return; }

  let cleaned = 0;
  for (const name of entryNames) {
    if (activeSids.has(name)) continue;
    const full = join(tasksDir, name);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (!st.isDirectory()) continue;

    // 用目录树内「文件最大 mtime」而非目录 mtime：agent 覆盖写同名文件时
    // 目录 mtime 通常不更新（只改 inode 内容不改目录项），会导致误判提前清理。
    let maxMtimeMs = 0;
    try {
      const walk = (dir: string) => {
        let entries: string[];
        try { entries = readdirSync(dir); } catch { return; }
        for (const e of entries) {
          const fp = join(dir, e);
          let sd;
          try { sd = lstatSync(fp); } catch { continue; }
          if (sd.isDirectory()) { walk(fp); }
          else { maxMtimeMs = Math.max(maxMtimeMs, sd.mtimeMs); }
        }
      };
      walk(full);
    } catch { /* 权限等原因无法遍历，跳过 */ }
    if (maxMtimeMs === 0) maxMtimeMs = st.mtimeMs; // 空目录回退到目录 mtime

    if (maxMtimeMs < cutoffMs) {
      try { rmSync(full, { recursive: true, force: true }); cleaned++; }
      catch { /* 权限/占用无法删，下次再试 */ }
    }
  }
  if (cleaned > 0) {
    log.info({ cleaned, retentionDays: TASK_RETENTION_DAYS }, 'runner_tasks_cleanup_done');
  }
}

// 启动时立即清理一次，之后每日清理一次
setTimeout(cleanupExpiredTaskDirs, 30 * 1000);
setInterval(cleanupExpiredTaskDirs, TASK_CLEANUP_INTERVAL_MS).unref();

// 启动
function startServer() {
  if (USE_HTTPS) {
    const CERT_FILE = resolve(process.cwd(), 'deploy/certs/cert.pem');
    const KEY_FILE = resolve(process.cwd(), 'deploy/certs/key.pem');
    if (existsSync(CERT_FILE) && existsSync(KEY_FILE)) {
      const httpsServer: HttpsServer = createHttpsServer(
        { cert: readFileSync(CERT_FILE), key: readFileSync(KEY_FILE) },
        app,
      );
      httpsServer.listen(PORT, () => {
        log.info({ port: PORT, protocol: 'https' }, 'runner_started');
      });
      return;
    }
    log.warn('runner_https_cert_missing_fallback_http');
  }
  const httpServer: HttpServer = createHttpServer(app);
  httpServer.listen(PORT, () => {
    log.info({ port: PORT, protocol: 'http' }, 'runner_started');
  });
}

// 初始化 logger（runner 无 data_dir，日志仅 stdout 之外的本地文件滚动。
// 传 RUNTIME_DIR，logger 内部会拼 logs/ 子目录：<RUNTIME_DIR>/logs/app.*.log）
initLogger(RUNTIME_DIR, DEBUG, 7);
startServer();
