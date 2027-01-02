import { gunzipSync } from 'node:zlib';
import AdmZip from 'adm-zip';
import { Router, Request, Response } from 'express';
import { readFileSync, existsSync, readdirSync, statSync, lstatSync, createReadStream, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { join, resolve, sep, relative } from 'node:path';
import { networkInterfaces } from 'node:os';
import { request as httpRequest, type IncomingMessage as HttpIncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { encryptValue, decryptValue } from '../crypto.js';
import { getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk';
import type { RunSdkOptions, RunRequest } from '../types.js';
import { interfacesStore, taskLogsStore, configStore, usersStore, sessionsStore, hashPasswordSync, promptConfigStore, getDb, sdkTracesStore, exportJobsStore, promptVersionStore } from '../store.js';
import { subscribe, unsubscribe, sendSSE } from '../services/sse-bus.js';
import { cancelTask, cancelBySessionKeyInQueue, getRunningCount, getPendingCount, TASK_MAX_DURATION_MIN_MS, TASK_MAX_DURATION_MAX_MS, TASK_MAX_DURATION_DEFAULT_MS } from '../services/task-queue.js';
import { getRunnerByName, getRunnerById, getRunnerHttpConfig, getRunnersOverview, markDispatched, markFinished, selectRunner } from '../services/dispatcher.js';
import { proxyGet, proxyDelete, streamRun, cancelRunnerTask } from '../services/runner-client.js';
import { getLogger } from '../logger.js';
import { nowReadable, fmtLocalTs, parseLocalTs } from '../time.js';
import { getCurrentUser, adminOnlyMiddleware, validatePasswordStrength } from './auth.js';
import { clientIp } from './login-guard.js';
import { submitTask } from './process.js';

import multer from 'multer';
import { createGzip } from 'node:zlib';
import tarFs from 'tar-fs';
import tarStream from 'tar-stream';
import { loadPromptFromDisk, rescanPromptsDir, listAllPromptFiles, extractDisplayField } from '../services/prompt-engine.js';
import { buildEnv, buildClaudeMd, sanitizeDirName } from '../services/sdk-runner.js';
import { listMemories, getMemory, saveMemory, deleteMemory, clearAllMemories, ensureMemoryDir, previewDbPage } from '../services/memory-store.js';
import { agentStore } from '../services/agent-store.js';
import { syncMemoryToRunners } from '../services/memory-sync.js';
import { xmindToMarkdown } from '../services/xmind.js';
import { previewKindForName, IMAGE_MIME, PREVIEW_MAX_BYTES, extOf, detectWordRealFormat } from '../services/file-preview.js';
import { validateExportRange, createExportJob } from '../services/task-export.js';
import { syncInterfacesFromPrompts } from '../store.js';
import { buildOnlyOfficeConfig, buildOnlyOfficeHtml, signOnlyOfficeJwt, signDownloadToken, getOnlyOfficeDownloadSecret, isOnlyOfficePreviewable, sha256Hex, onlyOfficeCacheDir, onlyOfficeCacheRelPath } from '../services/onlyoffice-helper.js';
import type { Config } from '../config.js';
import type { Session, TaskLog } from '../types.js';

const log = getLogger();

/**
 * 解析列表查询的时间范围（start/end 必须成对出现）。
 * 成功返回 { ok: true, startTs, endTs }（都为空时 startTs/endTs 为 null，表示不过滤）；
 * 失败返回 { ok: false, message }。
 * 区间语义：created_ts ∈ [startTs, endTs)，与导出 SQLite db 一致。
 */
function parseQueryRange(startRaw: unknown, endRaw: unknown):
  { ok: true; startTs: number | null; endTs: number | null } | { ok: false; message: string } {
  const hasStart = typeof startRaw === 'string' && startRaw.trim() !== '';
  const hasEnd = typeof endRaw === 'string' && endRaw.trim() !== '';
  if (!hasStart && !hasEnd) return { ok: true, startTs: null, endTs: null };
  if (!hasStart || !hasEnd) {
    return { ok: false, message: '开始时间和结束时间需同时填写' };
  }
  const startTs = parseLocalTs(startRaw as string);
  const endTs = parseLocalTs(endRaw as string);
  if (Number.isNaN(startTs) || Number.isNaN(endTs)) {
    return { ok: false, message: '时间格式不正确，请使用 YYYY-MM-DD HH:mm:ss' };
  }
  if (startTs >= endTs) {
    return { ok: false, message: '开始时间必须早于结束时间' };
  }
  return { ok: true, startTs, endTs };
}

/** 会话工作目录根路径（与下方各 session 路由保持一致） */
function sessionWorkDir(cfg: Config, sessionId: string): string {
  return join(cfg.sys.runtime_dir, 'tasks', sanitizeDirName(sessionId));
}

/** 若该 session 归属某个远端 runner，返回其 addr；否则返回 null（本机处理） */
function resolveSessionRunnerAddr(session: { runner_id: string | null } | undefined): string | null {
  if (!session?.runner_id) return null;
  // sessions.runner_id 存的是 runners.id，不是 name
  const runner = getRunnerById(session.runner_id);
  if (!runner || runner.status !== 'up') return null;
  return runner.addr;
}

/** 进行中的聊天执行句柄（session_id → 控制句柄），供「停止执行」使用 */
const chatAborts = new Map<string, { taskId: string; runnerId: string; runnerAddr: string; abort: () => void; cancelled: boolean; finished: boolean }>();

/** 把 runner addr 解析为可直连的 URL 目标（供流式代理下载用） */
function buildRunnerProxyTarget(addr: string, path: string): { protocol: 'http:' | 'https:'; hostname: string; port: number; path: string } {
  const url = new URL(addr + path);
  return {
    protocol: url.protocol as 'http:' | 'https:',
    hostname: url.hostname,
    port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
    path: url.pathname + url.search,
  };
}

/** 解密对外 API 认证 token（仅管理员回显用）。旧数据无密文时返回 null。 */

/** 调 doc-util 的通用 multipart 文件转换接口，返回二进制结果字节。
 *  docUtilUrl 即 doc.doc_util_url 配置值，如 https://doc-util:20002。
 *  convertPath 如 /convert/pdf 或 /convert/doc。 */
async function convertViaDocUtil(fileBuf: Buffer, filename: string, docUtilUrl: string, convertPath: string, acceptType: string): Promise<Buffer> {
  const target = new URL(convertPath, docUtilUrl.replace(/\/+$/, ''));
  const doReq = target.protocol === 'https:' ? httpsRequest : httpRequest;

  // 构造 multipart/form-data
  const boundary = '----DocUtilBoundary' + Date.now();
  const header = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([header, fileBuf, footer]);

  return new Promise<Buffer>((resolve, reject) => {
    const req = doReq({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'POST',
      ...(target.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
      headers: {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': String(body.length),
        Accept: acceptType,
      },
      timeout: 60000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const data = Buffer.concat(chunks);
        if (res.statusCode === 200) {
          resolve(data);
        } else {
          const msg = data.toString('utf8').slice(0, 200);
          reject(new Error(`doc-util 返回 ${res.statusCode}: ${msg}`));
        }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('doc-util 请求超时')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/** 从远端 runner 下载文件原始字节（不走 JSON 解析，直接 pipe） */
function downloadFromRunner(runnerAddr: string, path: string): Promise<Buffer> {
  const { protocol, hostname, port } = buildRunnerProxyTarget(runnerAddr, path);
  const doReq = protocol === 'https:' ? httpsRequest : httpRequest;
  const httpCfg = getRunnerHttpConfig();

  return new Promise<Buffer>((resolve, reject) => {
    const headers: Record<string, string> = { Accept: 'application/octet-stream' };
    if (httpCfg.token) headers['Authorization'] = 'Bearer ' + httpCfg.token;

    const req = doReq({
      protocol,
      hostname,
      port,
      path,
      method: 'GET',
      headers,
      ...(protocol === 'https:' ? { rejectUnauthorized: false } : {}),
      timeout: 30000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode === 200) resolve(Buffer.concat(chunks));
        else reject(new Error(`runner 返回 ${res.statusCode}`));
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('下载超时')); });
    req.on('error', reject);
    req.end();
  });
}

function decryptToken(): string | null {
  const raw = configStore.get('api_auth_token_enc');
  if (!raw) return null;
  try {
    const enc = JSON.parse(raw) as { enc: string; iv: string; tag: string };
    return decryptValue(enc.enc, enc.iv, enc.tag);
  } catch {
    return null;
  }
}

/** ONLYOFFICE 反向代理：把浏览器同源请求流式转发到内部 DS（HTTP，容器名访问）。
 *  用管道直转，不缓存不解析，避免大文件/二进制被破坏。任何失败只回 502，不影响主系统。
 *  stripPrefix 指定要从 URL 去掉的代理前缀，如 /admin/onlyoffice-proxy；空串表示不去前缀（如 /cache/*）。 */
function proxyOnlyOffice(targetBase: string, req: Request, res: Response, stripPrefix = '/admin/onlyoffice-proxy'): void {
  // targetBase 如 http://onlyoffice-document-server:80
  let upstreamPath = req.originalUrl;
  if (stripPrefix) {
    const idx = upstreamPath.indexOf(stripPrefix);
    if (idx >= 0) upstreamPath = upstreamPath.slice(idx + stripPrefix.length);
  }
  if (!upstreamPath || upstreamPath === '/') upstreamPath = '/';

  let targetUrl: URL;
  try {
    targetUrl = new URL(targetBase.replace(/\/+$/, '') + upstreamPath);
  } catch (err) {
    log.warn({ error: String(err), targetBase }, 'onlyoffice_proxy_invalid_target');
    res.status(502).json({ code: 1001, message: 'ONLYOFFICE 代理地址非法' });
    return;
  }

  const doReq = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers: Record<string, string> = {};

  // 关键：把浏览器的原始 Host（如 10.31.194.64:20001）作为 Host 头传给 DS，
  // DS 会基于这个 Host 生成 cache/files/ 等回传 URL。
  // 不设的话 Node 会用容器名 onlyoffice-document-server，浏览器无法解析。
  const browserHost = req.headers['host'] || '';
  if (browserHost) headers['Host'] = String(browserHost);

  const browserProto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
  headers['X-Forwarded-Host'] = String(browserHost);
  headers['X-Forwarded-Proto'] = String(browserProto);

  // 仅透传安全头，避免把原始 Host / cookie 等带给上游
  for (const [k, v] of Object.entries(req.headers)) {
    if (k === 'host' || k === 'connection' || k === 'content-length' || k === 'x-forwarded-host' || k === 'x-forwarded-proto') continue;
    if (typeof v === 'string') headers[k] = v;
  }

  let settled = false;
  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    log.warn({ error: err.message, target: targetBase, path: upstreamPath }, 'onlyoffice_proxy_failed');
    if (!res.headersSent) {
      res.status(502).json({ code: 1001, message: 'ONLYOFFICE 代理请求失败' });
    } else {
      try { res.destroy(); } catch { /* 忽略二次错误 */ }
    }
  };

  // 浏览器/客户端断开：静默清理，避免 unhandled error
  res.on('error', (err) => {
    log.warn({ error: err.message }, 'onlyoffice_proxy_client_aborted');
    settled = true;
  });

  let proxyReq: ReturnType<typeof doReq>;
  try {
    proxyReq = doReq({
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      path: targetUrl.pathname + targetUrl.search,
      method: req.method,
      headers,
      ...(targetUrl.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
    }, (proxyRes: HttpIncomingMessage) => {
      // 上游响应头已到
      res.status(proxyRes.statusCode || 500);
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (k === 'connection' || k === 'transfer-encoding' || k === 'content-length') continue;
        if (Array.isArray(v)) res.setHeader(k, v);
        else if (typeof v === 'string') res.setHeader(k, v);
      }
      res.setHeader('Access-Control-Allow-Origin', '*');

      // 上游中途断开：销毁客户端连接，避免挂死或 unhandled error
      proxyRes.on('error', (err) => {
        log.warn({ error: err.message }, 'onlyoffice_proxy_upstream_aborted');
        if (!res.headersSent) fail(err);
        else { try { res.destroy(); } catch { /* 忽略 */ } }
      });

      proxyRes.pipe(res);
    });
  } catch (err) {
    fail(err instanceof Error ? err : new Error(String(err)));
    return;
  }

  proxyReq.on('error', (err) => fail(err));

  // 有请求体（如 POST）时透传；GET 无 body 时立即结束
  try {
    req.pipe(proxyReq);
  } catch (err) {
    fail(err instanceof Error ? err : new Error(String(err)));
  }
}

export function createAdminRouter(cfg: Config): Router {
  const router = Router();

  // === 导航信息（所有登录用户可访问） ===
  router.get('/admin/nav', (req: Request, res: Response) => {
    const cu = getCurrentUser(req);
    const isAdmin = cu?.role === 1;
    const tabs = isAdmin
      ? [
          { id: 'paths', icon: 'fa-list', label: '服务目录' },
          { id: 'interfaces', icon: 'fa-briefcase', label: '岗位配置' },
          { id: 'memory', icon: 'fa-memory', label: '记忆管理' },
          { id: 'agent-store', icon: 'fa-share-nodes', label: '数据共享' },
          { id: 'simulate', icon: 'fa-flask', label: '服务试用' },
          { id: 'tasks', icon: 'fa-list-alt', label: '过程跟踪' },
          { id: 'audit', icon: 'fa-search', label: '结果审查' },
          { id: 'sessions', icon: 'fa-comments', label: '会话管理' },
          { id: 'monitor', icon: 'fa-heartbeat', label: '运行状态' },
          { id: 'sys', icon: 'fa-sliders-h', label: '系统管理' },
          { id: 'users', icon: 'fa-users', label: '用户管理' },
        ]
      : [
          { id: 'paths', icon: 'fa-list', label: '服务目录' },
          { id: 'tasks', icon: 'fa-list-alt', label: '过程跟踪' },
          { id: 'audit', icon: 'fa-search', label: '结果审查' },
        ];
    const defaultTab = 'paths';
    res.json({ code: 0, data: { role: isAdmin ? 1 : 0, default_tab: defaultTab, tabs } });
  });

  // === 服务器信息（所有登录用户可访问） ===
  router.get('/admin/server-info', (_req: Request, res: Response) => {
    const protocol = 'https';
    const host = cfg.server.self_ip || detectPrimaryIp();
    res.json({ code: 0, data: { protocol, host, port: cfg.server.port } });
  });

  // ============================================================
  // 以下仅管理员
  // ============================================================

  // ---- 服务目录管理 ----
  router.use('/admin/mock', adminOnlyMiddleware);
  router.use('/admin/simulate', adminOnlyMiddleware);
  router.use('/admin/sys-config', adminOnlyMiddleware);
  router.use('/admin/prompt-config', adminOnlyMiddleware);
  router.use('/admin/prompt-tar', adminOnlyMiddleware);
  router.use('/admin/prompt-preview', adminOnlyMiddleware);
  router.use('/admin/prompt-file', adminOnlyMiddleware);
  router.use('/admin/prompt-version', adminOnlyMiddleware);
  router.use('/admin/memory', adminOnlyMiddleware);
  router.use('/admin/data-tables', adminOnlyMiddleware);
  router.use('/admin/cache', adminOnlyMiddleware);

  // ---- 运行状态（集群节点 / 队列 / 控制面快照） ----
  router.get('/admin/monitor', adminOnlyMiddleware, (_req: Request, res: Response) => {
    const runners = getRunnersOverview();
    const hasRemote = runners.length > 0;

    res.json({
      code: 0,
      data: {
        mode: hasRemote ? 'cluster' : 'local',
        control_uptime_ms: Math.floor(process.uptime() * 1000),
        queue: {
          running: getRunningCount(),
          pending: getPendingCount(),
          max_concurrent: cfg.sys.max_concurrent_tasks,
          max_pending: cfg.sys.max_pending_tasks,
        },
        runner: {
          heartbeat_ms: cfg.runner.heartbeat_ms,
        },
        runners,
      },
    });
  });

  // ---- Interfaces 列表 — 从 prompts/ 自动发现，DB 同步 ----
  router.get('/admin/interfaces', (_req: Request, res: Response) => {
    const allFiles = listAllPromptFiles();
    const list = allFiles.map(pf => {
      const iface = interfacesStore.getByPath(pf.path);
      return {
        id: iface?.id || '',
        name: pf.name,
        path: pf.path,
        prompt: pf.content || '',
        created_at: iface?.created_at || '',
        updated_at: iface?.updated_at || '',
      };
    });
    res.json({ code: 0, data: list });
  });

  // Interfaces 获取单个
  router.get('/admin/interfaces/:id', (req: Request, res: Response) => {
    const iface = interfacesStore.get(req.params.id);
    if (!iface) {
      res.status(404).json({ code: 1001, message: '服务不存在' });
      return;
    }
    const prompt = loadPromptFromDisk(iface.path) || iface.prompt;
    res.json({ code: 0, data: { ...iface, prompt } });
  });

  // 创建
  router.post('/admin/interfaces', adminOnlyMiddleware, (req: Request, res: Response) => {
    const { name, path, prompt } = req.body as { name?: string; path?: string; prompt?: string };
    if (!name || !path || !prompt) {
      res.status(400).json({ code: 1001, message: '缺少 name / path / prompt' });
      return;
    }

    const existing = interfacesStore.getByPath(path);
    if (existing) {
      res.status(400).json({ code: 1001, message: '服务路径 path 已存在: ' + path });
      return;
    }

    const created = interfacesStore.create(name, path, prompt);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), name, path }, 'interface_created');
    res.json({ code: 0, data: created });
  });

  // 更新
  router.put('/admin/interfaces/:id', adminOnlyMiddleware, (req: Request, res: Response) => {
    const { name, path, prompt } = req.body as { name?: string; path?: string; prompt?: string };
    if (!name || !path || !prompt) {
      res.status(400).json({ code: 1001, message: '缺少 name / path / prompt' });
      return;
    }

    const updated = interfacesStore.update(req.params.id, name, path, prompt);
    if (!updated) {
      res.status(404).json({ code: 1001, message: '服务不存在' });
      return;
    }

    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), name, path }, 'interface_updated');
    res.json({ code: 0, data: updated });
  });

  // 删除
  router.delete('/admin/interfaces/:id', adminOnlyMiddleware, (req: Request, res: Response) => {
    const ok = interfacesStore.remove(req.params.id);
    if (!ok) {
      res.status(404).json({ code: 1001, message: '服务不存在' });
      return;
    }
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), id: req.params.id }, 'interface_deleted');
    res.json({ code: 0, message: '已删除' });
  });

  // ---- 模拟操作 ----

  router.get('/admin/mock', (_req: Request, res: Response) => {
    const mockPaths = [
      resolve(process.cwd(), 'assets', 'mock.json'),          // Docker 镜像（第2类资源）
      join(cfg.sys.data_dir, 'mock.json'),                    // 开发模式兼容
    ];
    const mockFile = mockPaths.find(p => existsSync(p));
    if (!mockFile) {
      res.status(404).json({ code: 1001, message: 'mock.json 不存在' });
      return;
    }
    try {
      const raw = readFileSync(mockFile, 'utf8');
      const parsed = JSON.parse(raw);
      res.json({ code: 0, data: parsed });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ code: 1001, message: 'mock.json 解析失败: ' + msg });
    }
  });

  router.post('/admin/simulate', (req: Request, res: Response) => {
    const { interface_path, request_body } = req.body as {
      interface_path?: string;
      request_body?: Record<string, unknown>;
    };

    const cu = getCurrentUser(req);
    const fromIp = clientIp(req);

    log.debug({ by: cu?.uname, from_ip: fromIp, path: interface_path, body: request_body }, 'simulate_request_received');

    // 对外接口完全一致的逻辑：校验接口、队列上限、入队
    const result = submitTask(interface_path || '', request_body || {}, cfg);

    if (result.status >= 400) {
      log.warn({ by: cu?.uname, from_ip: fromIp, path: interface_path, request: request_body, response: result.body }, 'simulate_request_rejected');
    } else {
      log.info({ by: cu?.uname, from_ip: fromIp, task_id: result.body.task_id, path: interface_path, response: result.body }, 'simulate_task_enqueued');
    }

    res.status(result.status).json(result.body);
  });

  // ---- 过程跟踪 ----

  router.get('/admin/tasks', (req: Request, res: Response) => {
    const taskIdQ = typeof req.query.task_id === 'string' ? req.query.task_id.trim() : '';
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    const pageSize = Math.min(parseInt(String(req.query.page_size), 10) || 10, 100);

    let items: TaskLog[] = [];
    let total = 0;
    if (taskIdQ) {
      // task_id 全局唯一，精确查询，只取一条
      const task = taskLogsStore.getLightByTaskId(taskIdQ);
      if (task) {
        items = [task];
        total = 1;
      }
    } else {
      const paged = taskLogsStore.listPaged((page - 1) * pageSize, pageSize);
      items = paged.items;
      total = paged.total;
    }

    const displayField = configStore.get('sys.display_field') ?? cfg.sys.display_field ?? '';
    res.json({ code: 0, data: {
      total,
      page,
      page_size: pageSize,
      display_field: displayField,
      items: items.map((t) => ({
        task_id: t.task_id,
        session_id: t.session_id,
        session_status: t.session_id ? (sessionsStore.get(t.session_id)?.status ?? 'closed') : null,
        title: t.title ?? extractDisplayValue(cfg, t.request_body),
        path: t.path,
        status: t.status,
        error_message: t.error_message,
        created_at: t.created_at,
        finished_at: t.finished_at,
        started_at: t.started_ts ? fmtLocalTs(t.started_ts) : null,
        runner_name: t.runner_id ? (getRunnerById(t.runner_id)?.name ?? t.runner_id) : '本机',
      })),
    } });
  });

  router.get('/admin/tasks/:task_id', (req: Request, res: Response) => {
    const task = taskLogsStore.get(req.params.task_id);
    if (!task) {
      res.status(404).json({ code: 1001, message: '任务不存在' });
      return;
    }
    res.json({ code: 0, data: {
      ...task,
      title: task.title ?? extractDisplayValue(cfg, task.request_body),
      request_body: safeParse(task.request_body),
      request_response: safeParse(task.request_response),
    }});
  });

  // 取消任务（支持 pending 和 processing）—— 仅管理员
  router.delete('/admin/tasks/:task_id', adminOnlyMiddleware, (req: Request, res: Response) => {
    const { task_id } = req.params;
    const from_ip = clientIp(req);
    const cu = getCurrentUser(req);
    const task = taskLogsStore.get(task_id);

    if (!task) {
      log.warn({ by: cu?.uname, from_ip: from_ip, task_id }, 'admin_cancel_task_not_found');
      res.status(404).json({ code: 1001, message: '任务不存在或已结束' });
      return;
    }

    if (task.status !== 'pending' && task.status !== 'processing') {
      log.warn({ by: cu?.uname, from_ip: from_ip, task_id, status: task.status }, 'admin_cancel_task_rejected');
      res.json({ code: 1001, message: '任务已结束，无法取消' });
      return;
    }

    const cancelled = cancelTask(task_id, 'admin');

    if (cancelled?.cancelled === 'processing') {
      taskLogsStore.updateStatus(task_id, 'cancelled');
      log.info({ by: cu?.uname, from_ip: from_ip, task_id, mode: 'processing', source: 'admin' }, 'admin_cancel_task_ok');
      res.json({ code: 0, message: '任务停止中' });
      return;
    }

    if (cancelled?.cancelled === 'pending') {
      // cancelTask 内部已对 pending 任务落库 cancelled + error_message
      log.info({ by: cu?.uname, from_ip: from_ip, task_id, mode: 'pending', source: 'admin' }, 'admin_cancel_task_ok');
      res.json({ code: 0, message: '任务已取消' });
      return;
    }

    log.warn({ by: cu?.uname, from_ip: from_ip, task_id, status: task.status }, 'admin_cancel_task_noop');
    res.json({ code: 1001, message: '未找到可取消的任务' });
  });

  // 重跑任务（复用原 path + request_body，会话策略可选）—— 仅管理员
  router.post('/admin/tasks/:task_id/rerun', adminOnlyMiddleware, (req: Request, res: Response) => {
    const { task_id } = req.params;
    const from_ip = clientIp(req);
    const cu = getCurrentUser(req);
    const task = taskLogsStore.get(task_id);

    // reuse_session 为 true 时沿用原会话（复用上下文）；false（默认）时强制新建会话
    const reuseSession = (req.body as { reuse_session?: boolean } | undefined)?.reuse_session === true;

    if (!task) {
      log.warn({ by: cu?.uname, from_ip: from_ip, task_id }, 'admin_rerun_task_not_found');
      res.status(404).json({ code: 1001, message: '任务不存在' });
      return;
    }

    if (!task.request_body) {
      log.warn({ by: cu?.uname, from_ip: from_ip, task_id }, 'admin_rerun_task_no_body');
      res.status(400).json({ code: 1001, message: '原任务缺少请求体，无法重跑' });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(task.request_body) as Record<string, unknown>;
    } catch {
      log.warn({ by: cu?.uname, from_ip: from_ip, task_id }, 'admin_rerun_task_bad_body');
      res.status(400).json({ code: 1001, message: '原任务请求体解析失败，无法重跑' });
      return;
    }

    // forceNewSession 仅在「不复用会话」时启用；复用则走正常 session_key 提取，若原会话仍 active 会续接
    const result = submitTask(task.path || '', body, cfg, { forceNewSession: !reuseSession });

    if (result.status >= 400) {
      log.warn({ by: cu?.uname, from_ip: from_ip, task_id, path: task.path, reuseSession, response: result.body }, 'admin_rerun_task_rejected');
    } else {
      log.info({ by: cu?.uname, from_ip: from_ip, task_id, new_task_id: result.body.task_id, path: task.path, reuseSession }, 'admin_rerun_task_enqueued');
    }

    res.status(result.status).json(result.body);
  });

  // ---- 会话记录（SDK 原生对话） ----

  // GET 一次性拉取（兼容已结束的任务）
  router.get('/admin/sessions/:session_id/messages', async (req: Request, res: Response) => {
    const { session_id } = req.params;
    if (!session_id) {
      res.status(400).json({ code: 1001, message: '缺少 session_id' });
      return;
    }

    const session = sessionsStore.get(session_id);

    // 远端 runner：代理转发
    const runnerAddr = resolveSessionRunnerAddr(session);
    if (runnerAddr) {
      try {
        const httpCfg = getRunnerHttpConfig();
        const r = await proxyGet(runnerAddr, `/session/${encodeURIComponent(session_id)}/messages?session_id=${encodeURIComponent(session_id)}`, httpCfg);
        log.info({ session_id, runnerAddr, proxied: true }, 'session_messages_proxied');
        res.status(r.statusCode).json(r.body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ session_id, runnerAddr, error: msg }, 'session_proxy_messages_error');
        res.status(502).json({ code: 1001, message: '代理读取会话记录失败: ' + msg });
      }
      return;
    }

    // 本机读取
    const workDir = sessionWorkDir(cfg, session_id);
    log.info({ session_id, workDir, dirExists: existsSync(workDir), sessionFound: !!session }, 'session_messages_request');
    try {
      const messages = await getSessionMessages(session_id, { dir: workDir, includeSystemMessages: false });
      log.info({ session_id, messageCount: messages.length }, 'session_messages_result');
      res.json({ code: 0, data: { session_id, messages } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error({ session_id, workDir, error: msg }, 'session_messages_error');
      res.status(500).json({ code: 1001, message: '读取会话记录失败: ' + msg });
    }
  });

  // SSE 实时推送（任务处理中时前端订阅；远端 runner 下实时流由 sse-bus 承载，snapshot 从 runner 拉取）
  router.get('/admin/sessions/:session_id/stream', async (req: Request, res: Response) => {
    const { session_id } = req.params;
    if (!session_id) {
      res.status(400).json({ code: 1001, message: '缺少 session_id' });
      return;
    }

    const session = sessionsStore.get(session_id);
    const runnerAddr = resolveSessionRunnerAddr(session);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // 先推全量快照，前端据此渲染已有历史
    if (runnerAddr) {
      // 远端 session：从 runner 代理拉取 snapshot
      try {
        const httpCfg = getRunnerHttpConfig();
        const r = await proxyGet(runnerAddr, `/session/${encodeURIComponent(session_id)}/messages?session_id=${encodeURIComponent(session_id)}`, httpCfg);
        const data = (r.body as Record<string, unknown>)?.data as Record<string, unknown> | undefined;
        sendSSE(res, { type: 'snapshot', messages: data?.messages ?? [] });
      } catch {
        sendSSE(res, { type: 'snapshot', messages: [] });
      }
    } else {
      // 本机
      const workDir = sessionWorkDir(cfg, session_id);
      try {
        const messages = await getSessionMessages(session_id, { dir: workDir, includeSystemMessages: false });
        log.info({ session_id, workDir, dirExists: existsSync(workDir), sessionFound: !!session, messageCount: messages.length }, 'session_stream_snapshot');
        sendSSE(res, { type: 'snapshot', messages });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ session_id, workDir, error: msg }, 'session_stream_snapshot_error');
        sendSSE(res, { type: 'error', message: msg });
      }
    }

    const onMessage = (msg: unknown) => {
      // 任务结束信号：通知前端后关闭连接
      const m = msg as Record<string, unknown>;
      sendSSE(res, msg);
      if (m.type === 'end') {
        unsubscribe(session_id, onMessage);
        res.end();
      }
    };

    if (!subscribe(session_id, onMessage)) {
      sendSSE(res, { type: 'error', message: '会话订阅数已达上限，请稍后重试' });
      res.end();
      return;
    }

    // 连接断开时清理
    req.on('close', () => {
      unsubscribe(session_id, onMessage);
    });
  });

  // ---- 会话管理（管理员） ----
  router.use('/admin/sessions', adminOnlyMiddleware);

  router.get('/admin/sessions', (req: Request, res: Response) => {
    const taskIdQ = typeof req.query.task_id === 'string' ? req.query.task_id.trim() : '';
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    const pageSize = Math.min(parseInt(String(req.query.page_size), 10) || 10, 100);

    let items: Session[] = [];
    let total = 0;
    if (taskIdQ) {
      // 会话表无 task_id，需经 task_logs 中转：task_id → session_id → session。
      // 排队中的任务 session_id 尚未写入，查不到属正常（返回空）。
      const task = taskLogsStore.getLightByTaskId(taskIdQ);
      const session = task?.session_id ? sessionsStore.get(task.session_id) : undefined;
      if (session) {
        items = [session];
        total = 1;
      }
    } else {
      const paged = sessionsStore.listPaged((page - 1) * pageSize, pageSize);
      items = paged.items;
      total = paged.total;
    }

    res.json({ code: 0, data: { total, page, page_size: pageSize, items } });
  });

  router.delete('/admin/sessions/:session_id', async (req: Request, res: Response) => {
    const { session_id } = req.params;
    const session = sessionsStore.get(session_id);
    if (!session) {
      res.status(404).json({ code: 1001, message: '会话不存在' });
      return;
    }

    // 先中断该 session 下还在队列中的任务（处理中 / 链上等待 / 排队）——控制面内存队列
    const aborted = cancelBySessionKeyInQueue(session.session_key);

    // 远端 runner：委托其删 workdir + 中断该 session 的 SDK（runner 本地）
    const runnerAddr = resolveSessionRunnerAddr(session);
    if (runnerAddr) {
      try {
        const httpCfg = getRunnerHttpConfig();
        await proxyDelete(runnerAddr, `/session/${encodeURIComponent(session.session_id)}`, httpCfg);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn({ session_id, runnerAddr, error: msg }, 'session_proxy_delete_error');
        // runner 已 down 时，本地删不了远端 workdir，仍继续做逻辑删除
      }
    } else {
      const workDir = sessionWorkDir(cfg, session.session_id);
      if (existsSync(workDir)) {
        try { rmSync(workDir, { recursive: true, force: true }); } catch { /* 删除失败不阻塞 */ }
      }
    }

    // 逻辑删除：session 标记为 closed
    sessionsStore.close(session_id);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), session_id, abortedTasks: aborted }, 'session_deleted');
    res.json({ code: 0, message: '已删除' });
  });

  // ---- 会话工作目录文件浏览 ----

  /** 递归列出工作目录下的所有文件，返回扁平数组 */
  router.get('/admin/sessions/:session_id/files', adminOnlyMiddleware, async (req: Request, res: Response) => {
    const { session_id } = req.params;
    const session = sessionsStore.get(session_id);
    if (!session) {
      res.status(404).json({ code: 1001, message: '会话不存在' });
      return;
    }

    const runnerAddr = resolveSessionRunnerAddr(session);
    if (runnerAddr) {
      try {
        const httpCfg = getRunnerHttpConfig();
        const r = await proxyGet(runnerAddr, `/session/${encodeURIComponent(session.session_id)}/files`, httpCfg);
        res.status(r.statusCode).json(r.body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(502).json({ code: 1001, message: '代理浏览会话文件失败: ' + msg });
      }
      return;
    }

    const workDir = sessionWorkDir(cfg, session.session_id);
    if (!existsSync(workDir)) {
      res.json({ code: 0, data: { workDir, files: [] } });
      return;
    }

    const entries: Array<{ path: string; size: number; isDir: boolean; modifiedAt: string }> = [];
    const walkDir = (dir: string, prefix: string) => {
      let items: string[];
      try { items = readdirSync(dir); } catch { return; }
      for (const name of items) {
        if (name.startsWith('.')) continue; // skip hidden
        const full = join(dir, name);
        const rel = prefix + name;
        let st;
        try { st = lstatSync(full); } catch { continue; }
        if (st.isDirectory()) {
          entries.push({ path: rel + sep, size: 0, isDir: true, modifiedAt: st.mtime.toISOString() });
          walkDir(full, rel + sep);
        } else {
          entries.push({ path: rel, size: st.size, isDir: false, modifiedAt: st.mtime.toISOString() });
        }
      }
    };
    walkDir(workDir, '');

    // 排序：目录在前，文件在后；同类按名称排序
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

    res.json({ code: 0, data: { workDir, files: entries } });
  });

  /** 读取工作目录下的文件内容（图片以 data URL 返回，文本返回 JSON）。PDF/Word 预览请用 /file-raw。 */
  router.get('/admin/sessions/:session_id/file-content', adminOnlyMiddleware, async (req: Request, res: Response) => {
    const { session_id } = req.params;
    const relPath = req.query.path as string | undefined;
    if (!relPath) {
      res.status(400).json({ code: 1001, message: '缺少 path 参数' });
      return;
    }

    const session = sessionsStore.get(session_id);
    if (!session) {
      res.status(404).json({ code: 1001, message: '会话不存在' });
      return;
    }

    const base = relPath.split('/').pop() || relPath;
    const kind = previewKindForName(base);
    if (!kind) {
      res.status(415).json({ code: 1001, message: '该文件类型不支持预览' });
      return;
    }
    // PDF 和 Word 文档现统一走 /file-raw，此处不再处理
    if (kind === 'pdf' || kind === 'docx') {
      res.status(415).json({ code: 1001, message: '该文件类型不支持预览' });
      return;
    }

    // ── 图片 / 文本：本机直读，远端代理给 runner ──
    const runnerAddr = resolveSessionRunnerAddr(session);
    if (runnerAddr) {
      try {
        const httpCfg = getRunnerHttpConfig();
        const r = await proxyGet(runnerAddr, `/session/${encodeURIComponent(session.session_id)}/file-content?path=${encodeURIComponent(relPath)}`, httpCfg);
        res.status(r.statusCode).json(r.body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(502).json({ code: 1001, message: '代理读取会话文件失败: ' + msg });
      }
      return;
    }

    const workDir = sessionWorkDir(cfg, session.session_id);
    const fullPath = join(workDir, relPath);

    // 防止路径穿越
    if (!fullPath.startsWith(workDir + sep) && fullPath !== workDir) {
      res.status(403).json({ code: 1001, message: '路径非法' });
      return;
    }
    if (!existsSync(fullPath) || lstatSync(fullPath).isDirectory()) {
      res.status(404).json({ code: 1001, message: '文件不存在' });
      return;
    }

    // 大小限制：超过 PREVIEW_MAX_BYTES 拒绝预览，提示下载
    const st = lstatSync(fullPath);
    if (st.size > PREVIEW_MAX_BYTES) {
      res.status(413).json({ code: 1001, message: '文件过大，请使用下载' });
      return;
    }

    if (kind === 'image') {
      const ext = extOf(base);
      const mime = IMAGE_MIME[ext] || 'application/octet-stream';
      const buf = readFileSync(fullPath);
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
      res.json({ code: 0, data: { path: relPath, size: st.size, kind, mime, content: dataUrl } });
      return;
    }

    // 文本：按 utf8 读取
    try {
      const content = readFileSync(fullPath, 'utf8');
      res.json({ code: 0, data: { path: relPath, size: st.size, kind, content } });
    } catch {
      res.status(415).json({ code: 1001, message: '无法读取为文本文件' });
    }
  });

  /** 以原始二进制流返回可预览 PDF（原生 .pdf 或 .doc/.docx 经 doc-util 转 PDF）。
   *  供前端 iframe 直接内嵌渲染，避免把 PDF base64 化后塞进 JSON 造成的体积膨胀与 data URL 限制。 */
  router.get('/admin/sessions/:session_id/file-raw', adminOnlyMiddleware, async (req: Request, res: Response) => {
    try {
      const { session_id } = req.params;
      const relPath = req.query.path as string | undefined;
      if (!relPath) {
        res.status(400).json({ code: 1001, message: '缺少 path 参数' });
        return;
      }

      const session = sessionsStore.get(session_id);
      if (!session) {
        res.status(404).json({ code: 1001, message: '会话不存在' });
        return;
      }

      const base = relPath.split('/').pop() || relPath;
      const ext = extOf(base);
      const kind = previewKindForName(base);

      // 仅处理可渲染为 PDF 的类型：原生 .pdf，或 .doc/.docx（经 doc-util 转换）
      const isWord = ext === 'doc' || ext === 'docx';
      const isPdf = kind === 'pdf';
      if (!isWord && !isPdf) {
        res.status(415).json({ code: 1001, message: '该文件类型不支持原始 PDF 预览' });
        return;
      }

      // 拉取原始文件字节（本机直读，远端经 runner file-download）
      let fileBuf: Buffer;
      const runnerAddr = resolveSessionRunnerAddr(session);
      if (runnerAddr) {
        fileBuf = await downloadFromRunner(
          runnerAddr,
          `/session/${encodeURIComponent(session.session_id)}/file-download?path=${encodeURIComponent(relPath)}`,
        );
      } else {
        const workDir = sessionWorkDir(cfg, session.session_id);
        const fullPath = join(workDir, relPath);
        if (!fullPath.startsWith(workDir + sep) && fullPath !== workDir) {
          res.status(403).json({ code: 1001, message: '路径非法' });
          return;
        }
        if (!existsSync(fullPath) || lstatSync(fullPath).isDirectory()) {
          res.status(404).json({ code: 1001, message: '文件不存在' });
          return;
        }
        const st = lstatSync(fullPath);
        if (st.size > PREVIEW_MAX_BYTES) {
          res.status(413).json({ code: 1001, message: '文件过大，请使用下载' });
          return;
        }
        fileBuf = readFileSync(fullPath);
      }

      // Word 文档 → 转 PDF；原生 PDF 直接下发
      let pdfBuf: Buffer;
      let engine: string;
      if (isWord) {
        const docUtilUrl = promptConfigStore.getPlain('doc.doc_util_url');
        if (!docUtilUrl) {
          res.status(400).json({ code: 1001, message: '未配置 doc.doc_util_url，无法在线预览 Word 文档' });
          return;
        }
        pdfBuf = await convertViaDocUtil(fileBuf, base, docUtilUrl, '/convert/pdf', 'application/pdf');
        engine = 'libreoffice';
      } else {
        pdfBuf = fileBuf;
        engine = 'direct';
      }

      log.info({ engine, session_id: session.session_id, path: relPath, src_size: fileBuf.length, pdf_size: pdfBuf.length }, 'file_preview_engine');

      const asAttachment = req.query.download === '1' || req.query.download === 'true';
      const pdfName = base.replace(/\.(doc|docx)$/i, '.pdf');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `${asAttachment ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(pdfName)}`);
      res.setHeader('Content-Length', pdfBuf.length);
      res.setHeader('Cache-Control', 'no-store');
      res.end(pdfBuf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ error: msg, session_id: req.params.session_id, path: req.query.path }, 'file_raw_preview_failed');
      if (!res.headersSent) res.status(502).json({ code: 1001, message: '预览失败: ' + msg });
      else res.end();
    }
  });

  /** 返回 ONLYOFFICE 功能是否已启用（供前端判断 docx/xlsx/pptx 预览策略） */
  router.get('/admin/onlyoffice-status', adminOnlyMiddleware, (_req: Request, res: Response) => {
    const jwtSecret = process.env.ONLYOFFICE_JWT_SECRET || '';
    const enabled = !!jwtSecret;
    res.json({ code: 0, data: { enabled } });
  });

  /** 探测 Word 文档真实格式（magic number）：返回 doc / docx / unknown。
   *  只读前 8 字节，本机直读，远端经 runner file-download 拉取后取头。
   *  供前端决定走 doc-util→PDF 还是 ONLYOFFICE。 */
  router.get('/admin/sessions/:session_id/word-format', adminOnlyMiddleware, async (req: Request, res: Response) => {
    try {
      const { session_id } = req.params;
      const relPath = req.query.path as string | undefined;
      if (!relPath) {
        res.status(400).json({ code: 1001, message: '缺少 path 参数' });
        return;
      }

      const session = sessionsStore.get(session_id);
      if (!session) {
        res.status(404).json({ code: 1001, message: '会话不存在' });
        return;
      }

      let head: Buffer;
      const runnerAddr = resolveSessionRunnerAddr(session);
      if (runnerAddr) {
        const full = await downloadFromRunner(runnerAddr,
          `/session/${encodeURIComponent(session.session_id)}/file-download?path=${encodeURIComponent(relPath)}`);
        head = full.subarray(0, 8);
      } else {
        const workDir = sessionWorkDir(cfg, session.session_id);
        const fullPath = join(workDir, relPath);
        if (!fullPath.startsWith(workDir + sep) && fullPath !== workDir) {
          res.status(403).json({ code: 1001, message: '路径非法' });
          return;
        }
        if (!existsSync(fullPath) || lstatSync(fullPath).isDirectory()) {
          res.status(404).json({ code: 1001, message: '文件不存在' });
          return;
        }
        const fd = readFileSync(fullPath);
        head = fd.subarray(0, 8);
      }

      const format = detectWordRealFormat(head);
      const base = relPath.split('/').pop() || relPath;
      const ext = extOf(base);
      log.info({ engine: format === 'docx' ? 'onlyoffice' : 'libreoffice', session_id, path: relPath, display_ext: ext, magic_format: format }, 'word_real_format_detected');
      res.json({ code: 0, data: { format } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ error: msg, session_id: req.params.session_id, path: req.query.path }, 'word_format_detect_failed');
      res.json({ code: 0, data: { format: 'unknown' } });
    }
  });

  /** 生成 ONLYOFFICE 在线预览页面（docx/doc/xlsx/pptx 等）。
   *  真实 .doc（OLE2）先经 doc-util /convert/doc 转 docx 并缓存到控制面本地，
   *  真实 .docx 直接用原始文件；其余 ONLYOFFICE 支持的格式直接渲染。 */
  router.get('/admin/sessions/:session_id/onlyoffice-preview', adminOnlyMiddleware, async (req: Request, res: Response) => {
    try {
    const { session_id } = req.params;
    const relPath = req.query.path as string | undefined;
    if (!relPath) {
      res.status(400).json({ code: 1001, message: '缺少 path 参数' });
      return;
    }

    const session = sessionsStore.get(session_id);
    if (!session) {
      res.status(404).json({ code: 1001, message: '会话不存在' });
      return;
    }

    const base = relPath.split('/').pop() || relPath;
    const ext = extOf(base);
    if (!isOnlyOfficePreviewable(ext)) {
      res.status(415).json({ code: 1001, message: '该文件类型不支持 ONLYOFFICE 在线预览' });
      return;
    }

    // 读取配置
    const internalBase = (process.env.ONLYOFFICE_INTERNAL_BASE_URL || 'http://dp-agt-control:22001').replace(/\/+$/, '');
    const jwtSecret = process.env.ONLYOFFICE_JWT_SECRET || '';

    if (!jwtSecret) {
      res.status(400).json({ code: 1001, message: '未配置 ONLYOFFICE_JWT_SECRET' });
      return;
    }

    // 拉取原始文件字节（本机直读，远端经 runner file-download）
    let fileBuf: Buffer;
    const runnerAddr = resolveSessionRunnerAddr(session);
    if (runnerAddr) {
      fileBuf = await downloadFromRunner(runnerAddr,
        `/session/${encodeURIComponent(session.session_id)}/file-download?path=${encodeURIComponent(relPath)}`);
    } else {
      const workDir = sessionWorkDir(cfg, session.session_id);
      const fullPath = join(workDir, relPath);
      if (!fullPath.startsWith(workDir + sep) && fullPath !== workDir) {
        res.status(403).json({ code: 1001, message: '路径非法' });
        return;
      }
      if (!existsSync(fullPath) || lstatSync(fullPath).isDirectory()) {
        res.status(404).json({ code: 1001, message: '文件不存在' });
        return;
      }
      fileBuf = readFileSync(fullPath);
    }

    // ── Word 文档：按真实格式（magic number）决定 fileType ──
    let finalName = base;            // 最终交给 ONLYOFFICE 的文件名
    let downloadRelPath = relPath;   // 下载服务器定位文件的相对路径
    let cacheFile = false;           // 是否从 ONLYOFFICE 缓存目录读
    let finalExt = ext;              // 最终交给 ONLYOFFICE 的格式（决定 fileType/documentType）

    const wordReal = detectWordRealFormat(fileBuf.subarray(0, 8));
    const isWord = ext === 'doc' || ext === 'docx';
    // [实验] 暂不把 .doc 转 docx，直接交给 ONLYOFFICE（其内部 converter 支持 .doc）。
    // 若 .doc 预览仍失败，再恢复下方被注释的转换逻辑。
    /*
    if (isWord && wordReal === 'doc') {
      // 真实老 .doc：调 doc-util /convert/doc 转 docx（doc-util 内部有内容哈希缓存）
      const docUtilUrl = promptConfigStore.getPlain('doc.doc_util_url');
      if (!docUtilUrl) {
        res.status(400).json({ code: 1001, message: '未配置 doc.doc_util_url，无法转换 .doc 文档' });
        return;
      }
      let docxBuf: Buffer;
      try {
        docxBuf = await convertViaDocUtil(fileBuf, base, docUtilUrl, '/convert/doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn({ error: msg, session_id: session.session_id, path: relPath }, 'doc_to_docx_convert_failed');
        res.status(502).json({ code: 1001, message: 'doc 转 docx 失败: ' + msg });
        return;
      }

      // 缓存到控制面本地 onlyoffice-cache/{sessionId}/{hash}.docx（覆盖写，doc-util 已保证内容缓存）
      const cacheRoot = onlyOfficeCacheDir(cfg.sys.runtime_dir);
      const cacheRel = onlyOfficeCacheRelPath(session.session_id, `${sha256Hex(docxBuf)}.docx`);
      const cacheAbs = join(cacheRoot, cacheRel);
      try {
        mkdirSync(join(cacheAbs, '..'), { recursive: true });
        writeFileSync(cacheAbs, docxBuf);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn({ error: msg, session_id: session.session_id }, 'onlyoffice_cache_write_failed');
        res.status(500).json({ code: 1001, message: '缓存转换结果失败' });
        return;
      }

      finalName = base.replace(/\.doc$/i, '') + '.docx';
      downloadRelPath = cacheRel;
      cacheFile = true;
      finalExt = 'docx';
      log.info({ session_id: session.session_id, path: relPath, output: cacheRel, size: docxBuf.length }, 'doc_to_docx_converted');
    } else */if (isWord && wordReal === 'docx') {
      // 真实是 docx（无论扩展名是 .doc 还是 .docx）：直接用原始文件，但 fileType 必须按 docx 解析
      finalExt = 'docx';
      finalName = base.replace(/\.doc$/i, '') + '.docx';
    }

    // 签发短期下载 token（cache=true 时下载服务器从缓存目录读）
    const downloadToken = signDownloadToken(
      { session_id: session.session_id, path: downloadRelPath, cache: cacheFile },
      getOnlyOfficeDownloadSecret(),
    );
    const downloadUrl = `${internalBase}/onlyoffice-download?token=${encodeURIComponent(downloadToken)}`;

    // 文档 key：内容哈希保证同内容缓存、变内容刷新
    const key = sha256Hex(fileBuf);

    // 构建 config 并签名（finalExt 已在上面的 Word 分支中确定，其他格式保持原始 ext）
    const config = buildOnlyOfficeConfig(downloadUrl, finalName, finalExt, key);
    const configToken = signOnlyOfficeJwt(config, jwtSecret);
    config.token = configToken;

    // 生成 HTML 页面。api.js 走同源代理路径 /admin/onlyoffice-proxy，浏览器不直连 DS。
    const html = buildOnlyOfficeHtml({ proxyBase: '/admin/onlyoffice-proxy', config, title: finalName });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);

    log.info({ engine: 'onlyoffice', session_id: session.session_id, path: relPath, ext, real_format: wordReal }, 'file_preview_engine');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ error: msg, session_id: req.params.session_id, path: req.query.path }, 'onlyoffice_preview_failed');
      res.status(500).json({ code: 1001, message: 'ONLYOFFICE 预览失败' });
    }
  });

  /** ONLYOFFICE 同源反向代理：把 /admin/onlyoffice-proxy/* 转发到内部 DS。
   *  浏览器只与 dp-agt 同源交互，消除混合内容/跨域/证书问题。 */
  router.all('/admin/onlyoffice-proxy/*', adminOnlyMiddleware, (req: Request, res: Response) => {
    const dsUrl = process.env.ONLYOFFICE_DS_URL || 'http://onlyoffice-document-server:80';
    if (!dsUrl) {
      log.warn({}, 'onlyoffice_proxy_disabled_no_ds_url');
      res.status(503).json({ code: 1001, message: 'ONLYOFFICE 未配置' });
      return;
    }
    proxyOnlyOffice(dsUrl, req, res, '/admin/onlyoffice-proxy');
  });

  /** ONLYOFFICE 缓存文件代理：DS 生成的 cache/files/... 等 URL 不带代理前缀，
   *  单独加一条 /cache/* 路由转发到 DS 的 /cache/*，让缓存文件能同源访问。 */
  router.all('/cache/*', adminOnlyMiddleware, (req: Request, res: Response) => {
    const dsUrl = process.env.ONLYOFFICE_DS_URL || 'http://onlyoffice-document-server:80';
    if (!dsUrl) {
      log.warn({}, 'onlyoffice_proxy_disabled_no_ds_url');
      res.status(503).json({ code: 1001, message: 'ONLYOFFICE 未配置' });
      return;
    }
    proxyOnlyOffice(dsUrl, req, res, '');
  });

  /** 下载工作目录下的任意文件 */
  router.get('/admin/sessions/:session_id/file-download', adminOnlyMiddleware, async (req: Request, res: Response) => {
    const { session_id } = req.params;
    const relPath = req.query.path as string | undefined;
    if (!relPath) {
      res.status(400).json({ code: 1001, message: '缺少 path 参数' });
      return;
    }

    const session = sessionsStore.get(session_id);
    if (!session) {
      res.status(404).json({ code: 1001, message: '会话不存在' });
      return;
    }

    const runnerAddr = resolveSessionRunnerAddr(session);
    if (runnerAddr) {
      // 代理下载：直接 pipe runner 的响应流到客户端
      const { protocol, hostname, port, path } = buildRunnerProxyTarget(runnerAddr, `/session/${encodeURIComponent(session.session_id)}/file-download?path=${encodeURIComponent(relPath)}`);
      const doReq = protocol === 'https:' ? httpsRequest : httpRequest;
      const httpCfg = getRunnerHttpConfig();
      const proxyReq = doReq({
        protocol,
        hostname,
        port,
        path,
        method: 'GET',
        headers: {
          Accept: 'application/octet-stream',
          ...(httpCfg.token ? { Authorization: 'Bearer ' + httpCfg.token } : {}),
        },
        ...(protocol === 'https:' ? { rejectUnauthorized: false } : {}),
      }, (proxyRes) => {
        res.status(proxyRes.statusCode || 200);
        if (proxyRes.headers['content-type']) res.setHeader('Content-Type', proxyRes.headers['content-type']);
        if (proxyRes.headers['content-length']) res.setHeader('Content-Length', proxyRes.headers['content-length']);
        if (proxyRes.headers['content-disposition']) res.setHeader('Content-Disposition', proxyRes.headers['content-disposition']);
        proxyRes.pipe(res);
      });
      proxyReq.on('error', (err) => {
        if (!res.headersSent) res.status(502).json({ code: 1001, message: '代理下载会话文件失败: ' + err.message });
      });
      proxyReq.end();
      return;
    }

    const workDir = sessionWorkDir(cfg, session.session_id);
    const fullPath = join(workDir, relPath);

    // 防止路径穿越
    if (!fullPath.startsWith(workDir + sep) && fullPath !== workDir) {
      res.status(403).json({ code: 1001, message: '路径非法' });
      return;
    }
    if (!existsSync(fullPath) || lstatSync(fullPath).isDirectory()) {
      res.status(404).json({ code: 1001, message: '文件不存在' });
      return;
    }

    const basename = fullPath.split(sep).pop() || 'download';
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(basename)}"`);

    const st = lstatSync(fullPath);
    res.setHeader('Content-Length', st.size);

    const readStream = createReadStream(fullPath);
    readStream.on('error', () => {
      if (!res.headersSent) res.status(500).json({ code: 1001, message: '读取文件失败' });
    });
    readStream.pipe(res);
  });

  // ---- 新建聊天：不绑定公文，发送首条消息并流式返回，session 由 runner 上的 SDK 真实创建 ----
  router.post('/admin/chat/new', async (req: Request, res: Response) => {
    const { message } = req.body as { message?: string };
    if (!message || !message.trim()) {
      res.status(400).json({ code: 1001, message: '缺少 message' });
      return;
    }
    const cu = getCurrentUser(req);
    const fromIp = clientIp(req);

    // 控制面不再本地执行 SDK，聊天也走远端 runner：选一台负载最低的在线 runner。
    const runner = selectRunner(undefined);
    if (!runner) {
      res.status(503).json({ code: 1001, message: '无可用的远端 runner（所有 runner 已下线或容量已满）' });
      return;
    }
    const runnerId = runner.id;
    const sessionId = uuidv4(); // 作为 workdir 名 + pinned session id，runner 侧据此新建会话

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const sdkOptions: RunSdkOptions = {
      model: cfg.llm.model,
      max_turns: cfg.llm.max_turns,
      effort_level: cfg.llm.effort_level,
      disable_nonessential_traffic: cfg.llm.disable_nonessential_traffic,
      attribution_header: cfg.llm.attribution_header,
      auto_mode_server: cfg.llm.auto_mode_server,
    };
    const runReq: RunRequest = {
      task_id: 'chat-' + uuidv4(),
      session_id: sessionId,
      mode: 'chat',
      prompt: message,
      claude_md: await buildClaudeMd(cfg.sys.data_dir), // 新建会话：下发 CLAUDE.md
      resume_session_id: null,
      sdk_options: sdkOptions,
      env: buildEnv(cfg, true) as Record<string, string>,
    };

    const httpCfg = getRunnerHttpConfig();
    markDispatched(runnerId);
    let finished = false;
    let capturedSessionId = '';
    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      markFinished(runnerId);
      if (err) sendSSE(res, { type: 'error', message: err.message });
      else sendSSE(res, { type: 'end', session_id: capturedSessionId });
      res.end();
    };

    log.info({ by: cu?.uname, from_ip: fromIp, sessionId, runnerId, runnerAddr: runner.addr }, 'chat_new_dispatch_runner');

    streamRun(runner.addr, runReq, httpCfg, (frame) => {
      switch (frame.type) {
        case 'session':
          capturedSessionId = frame.session_id;
          sessionsStore.upsert(frame.session_id, null, runnerId);
          log.info({ by: cu?.uname, from_ip: fromIp, sessionId: capturedSessionId }, 'chat_new_session_created');
          break;
        case 'resume_gone':
          sessionsStore.close(frame.session_id);
          break;
        case 'msg':
          sendSSE(res, frame.message);
          break;
        case 'result':
          if (finished) break;
          finished = true;
          markFinished(runnerId);
          if (frame.result.sessionId) capturedSessionId = frame.result.sessionId;
          sendSSE(res, { type: 'end', session_id: capturedSessionId });
          res.end();
          break;
      }
    }, finish);
  });

  // ---- 会话续聊（debug 用）：复用原 session 上下文发送消息 ----
  router.post('/admin/sessions/:session_id/chat', async (req: Request, res: Response) => {
    const { session_id } = req.params;
    const { message } = req.body as { message?: string };
    if (!session_id || !message || !message.trim()) {
      res.status(400).json({ code: 1001, message: '缺少 session_id 或 message' });
      return;
    }
    const cu = getCurrentUser(req);
    const fromIp = clientIp(req);
    const session = sessionsStore.get(session_id);
    if (!session) {
      log.warn({ by: cu?.uname, from_ip: fromIp, session_id }, 'chat_session_not_found');
      res.status(404).json({ code: 1001, message: '会话不存在' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // 远端 runner 上的 session：续聊必须派回持有该 session 的 runner 执行，
    // 否则控制面本地没有对应 transcript 与 workdir，resume 拿不到上下文。
    const runnerAddr = resolveSessionRunnerAddr(session);
    if (runnerAddr) {
      const runner = getRunnerById(session.runner_id!);
      const runnerId = runner!.id;
      const sdkOptions: RunSdkOptions = {
        model: cfg.llm.model,
        max_turns: cfg.llm.max_turns,
        effort_level: cfg.llm.effort_level,
        disable_nonessential_traffic: cfg.llm.disable_nonessential_traffic,
        attribution_header: cfg.llm.attribution_header,
        auto_mode_server: cfg.llm.auto_mode_server,
      };
      const runReq: RunRequest = {
        task_id: 'chat-' + uuidv4(),
        session_id,
        mode: 'chat',
        prompt: message,
        claude_md: null,            // resume：不覆盖既有 CLAUDE.md
        resume_session_id: session_id,
        sdk_options: sdkOptions,
        env: buildEnv(cfg, true) as Record<string, string>,
      };

      log.info({ by: cu?.uname, from_ip: fromIp, session_id, runnerId, runnerAddr }, 'session_chat_dispatch_runner');

      const httpCfg = getRunnerHttpConfig();
      markDispatched(runnerId);
      let finished = false;
      const taskId = runReq.task_id;
      const { abort } = streamRun(runnerAddr, runReq, httpCfg, (frame) => {
        switch (frame.type) {
          case 'session':
            // resume 命中时 frame.session_id 与原 session 一致；若 runner 降级新建则为新 id
            sessionsStore.upsert(frame.session_id, session.session_key, runnerId);
            break;
          case 'resume_gone':
            sessionsStore.close(frame.session_id);
            break;
          case 'msg':
            sendSSE(res, frame.message);
            break;
          case 'result':
            if (finished) break;
            finished = true;
            markFinished(runnerId);
            res.write(`data: ${JSON.stringify({ type: 'end', session_id: frame.result.sessionId })}\n\n`);
            res.end();
            break;
        }
      }, (err) => {
        if (finished) return;
        finished = true;
        markFinished(runnerId);
        if (err) sendSSE(res, { type: 'error', message: err.message });
        else sendSSE(res, { type: 'error', message: 'runner 连接中断' });
        res.end();
      });

      // 注册中止句柄，供「停止执行」使用
      const handle = { taskId, runnerId, runnerAddr, abort, cancelled: false, finished: false };
      chatAborts.set(session_id, handle);
      // 响应断开时自动清理
      res.on('close', () => {
        handle.finished = true;
        chatAborts.delete(session_id);
      });

      return;
    }

    // 控制面不再本地执行 SDK。session 无 runner 归属（runner_id 为空或该 runner 已下线），
    // 说明其 transcript/workdir 不在任何在线 runner 上，无法 resume，直接报错。
    log.warn({ by: cu?.uname, from_ip: fromIp, session_id, runnerId: session.runner_id }, 'session_chat_no_runner');
    sendSSE(res, { type: 'error', message: '该会话不归属任何在线 runner，无法续聊（请新建聊天）' });
    res.end();
  });

  // 停止聊天执行（取消 runner 上正在运行的任务）
  router.post('/admin/sessions/:session_id/chat/stop', async (req: Request, res: Response) => {
    const { session_id } = req.params;
    const cu = getCurrentUser(req);
    const fromIp = clientIp(req);

    const handle = chatAborts.get(session_id);
    if (!handle || handle.finished || handle.cancelled) {
      res.json({ code: 0, message: '没有正在执行的聊天' });
      return;
    }

    handle.cancelled = true;
    log.info({ by: cu?.uname, from_ip: fromIp, session_id, taskId: handle.taskId, runnerId: handle.runnerId }, 'chat_stop_requested');

    try {
      const httpCfg = getRunnerHttpConfig();
      const ok = await cancelRunnerTask(handle.runnerAddr, handle.taskId, httpCfg);
      log.info({ by: cu?.uname, from_ip: fromIp, session_id, taskId: handle.taskId, runnerCancelled: ok }, 'chat_stop_done');
    } catch (err) {
      log.warn({ by: cu?.uname, from_ip: fromIp, session_id, taskId: handle.taskId, error: String(err) }, 'chat_stop_runner_cancel_failed');
    }

    // 同时切断控制面到 runner 的 SSE 代理连接，让前端 SSE 收到 close
    handle.abort();
    res.json({ code: 0, message: '已发送停止信号' });
  });

  // ============================================================
  // 以下所有登录用户可访问
  // ============================================================

  // ---- 结果审查 ----

  // 结果审查列表：默认最近 N 条；支持按 task_id 精确查询（limit 1）
  router.get('/admin/audit', (req: Request, res: Response) => {
    const taskId = typeof req.query.task_id === 'string' ? req.query.task_id.trim() : '';
    const titleQ = typeof req.query.title === 'string' ? req.query.title.trim() : '';
    const sessionKeyQ = typeof req.query.session_key === 'string' ? req.query.session_key.trim() : '';
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    const pageSize = Math.min(parseInt(String(req.query.page_size), 10) || 10, 100);

    const displayField = configStore.get('sys.display_field') ?? cfg.sys.display_field ?? '';
    const sessionKeyField = configStore.get('sys.session_key') ?? cfg.sys.session_key ?? '';

    const range = parseQueryRange(req.query.start, req.query.end);
    if (!range.ok) {
      res.status(400).json({ code: 1001, message: range.message });
      return;
    }

    let items: TaskLog[] = [];
    let total = 0;
    if (taskId) {
      // task_id 全局唯一，精确查询，只取一条
      const task = taskLogsStore.getLightByTaskId(taskId);
      if (task) {
        items = [task];
        total = 1;
      }
    } else if (titleQ) {
      // 按标题精确查询（title 列为入队时提取的 display_field 快照）
      if (!displayField) {
        res.status(400).json({ code: 1002, message: '未配置任务展示字段，无法按标题查询' });
        return;
      }
      const paged = taskLogsStore.listByTitlePaged(titleQ, (page - 1) * pageSize, pageSize);
      items = paged.items;
      total = paged.total;
    } else if (sessionKeyQ) {
      // 按会话分组精确查询（session_key 列为入队时提取的快照）
      if (!sessionKeyField) {
        res.status(400).json({ code: 1002, message: '未配置会话分组字段，无法按会话分组查询' });
        return;
      }
      const paged = taskLogsStore.listBySessionKeyPaged(sessionKeyQ, (page - 1) * pageSize, pageSize);
      items = paged.items;
      total = paged.total;
    } else if (range.startTs !== null && range.endTs !== null) {
      const paged = taskLogsStore.listPagedByCreatedRange(range.startTs, range.endTs, (page - 1) * pageSize, pageSize);
      items = paged.items;
      total = paged.total;
    } else {
      // 最近 N 条（轻量列）
      const paged = taskLogsStore.listPaged((page - 1) * pageSize, pageSize);
      items = paged.items;
      total = paged.total;
    }

    res.json({
      code: 0,
      data: {
        total,
        page,
        page_size: pageSize,
        display_field: displayField,
        session_key_field: sessionKeyField,
        items: items.map((t) => ({
          task_id: t.task_id,
          session_id: t.session_id,
          title: t.title ?? extractDisplayValue(cfg, t.request_body),
          session_key: t.session_key,
          path: t.path,
          status: t.status,
          created_at: t.created_at,
          finished_at: t.finished_at,
        })),
      },
    });
  });

  router.get('/admin/audit/:task_id', (req: Request, res: Response) => {
    const task = taskLogsStore.get(req.params.task_id);
    if (!task) {
      res.status(404).json({ code: 1001, message: '任务不存在' });
      return;
    }
    res.json({
      code: 0,
      data: {
        task_id: task.task_id,
        session_id: task.session_id,
        title: task.title ?? extractDisplayValue(cfg, task.request_body),
        session_key: task.session_key,
        path: task.path,
        status: task.status,
        error_message: task.error_message,
        created_at: task.created_at,
        finished_at: task.finished_at,
        started_at: task.started_ts ? fmtLocalTs(task.started_ts) : null,
        runner_name: task.runner_id ? (getRunnerById(task.runner_id)?.name ?? task.runner_id) : '本机',
        request_body: safeParse(task.request_body),
        request_response: safeParse(task.request_response),
        prompt: task.prompt,
        sdk_output: task.sdk_output,
        sdk_trace: sdkTracesStore.getTraceByTaskId(task.task_id),
      },
    });
  });

  // ---- 系统设置（仅管理员） ----

  router.get('/admin/sys-config', (req: Request, res: Response) => {
    const name = configStore.get('sys.name') || '';
    const sessionKey = configStore.get('sys.session_key') ?? cfg.sys.session_key ?? '';
    const displayField = configStore.get('sys.display_field') ?? cfg.sys.display_field ?? '';
    const taskMaxDurationMs = configStore.get('sys.task_max_duration_ms') ?? String(TASK_MAX_DURATION_DEFAULT_MS);
    const apiAuthEnabled = configStore.get('api_auth_enabled');
    // token 已哈希存储（用于校验），同时存 AES-GCM 密文（用于回显）；
    // 回显仅对管理员可见，密文无法通过 secrets.key 之外的方式解密
    const apiAuthTokenSet = !!configStore.get('api_auth_token');
    const apiAuthToken = decryptToken();
    res.json({
      code: 0,
      data: {
        sys: { name, session_key: sessionKey, display_field: displayField, task_max_duration_ms: taskMaxDurationMs },
        api: {
          auth_enabled: apiAuthEnabled === '1',
          auth_token: apiAuthToken ?? '', // 明文回显（仅管理员）
          has_token: apiAuthTokenSet,
        },
      },
    });
  });

  router.put('/admin/sys-config', (req: Request, res: Response) => {
    const { sys, api } = req.body as {
      sys?: { name?: string; session_key?: string; display_field?: string; task_max_duration_ms?: number | string };
      api?: { auth_enabled?: boolean; auth_token?: string };
    };
    if (sys && typeof sys.name === 'string' && sys.name.trim()) {
      configStore.set('sys.name', sys.name.trim(), '系统名称');
    }
    if (sys && typeof sys.session_key === 'string') {
      // 会话分组字段：空 = 不复用，每次新建；支持点号嵌套（如 user.id）
      configStore.set('sys.session_key', sys.session_key.trim(), '会话分组依据字段（JSON 根路径）');
    }
    if (sys && typeof sys.display_field === 'string') {
      // 列表/详情展示字段：空 = 不显示标题列；支持点号嵌套（如 form_data.标题）
      configStore.set('sys.display_field', sys.display_field.trim(), '任务展示字段（JSON 根路径）');
    }
    if (sys && sys.task_max_duration_ms !== undefined) {
      // 任务最大执行时长（毫秒）：取值钳制在 [10, 60] 分钟之间（TASK_MAX_DURATION_MIN_MS ~ MAX_MS），
      // 非法值回默认；防止误配成 0/极短导致任务被频繁误杀，或过长导致任务长时间占住资源。
      const n = Number(sys.task_max_duration_ms);
      const v = Number.isFinite(n)
        ? Math.min(TASK_MAX_DURATION_MAX_MS, Math.max(TASK_MAX_DURATION_MIN_MS, Math.round(n)))
        : TASK_MAX_DURATION_DEFAULT_MS;
      configStore.set('sys.task_max_duration_ms', String(v), '任务最大执行时长（毫秒，10~60 分钟）');
    }
    if (api) {
      configStore.set(
        'api_auth_enabled',
        api.auth_enabled ? '1' : '0',
        '对外 API 是否启用 X-Api-Key 认证'
      );
      if (typeof api.auth_token === 'string' && api.auth_token.trim()) {
        // 校验用：仅存 SHA-256 哈希，不落明文
        const hash = createHash('sha256').update(api.auth_token.trim(), 'utf8').digest('hex');
        configStore.set('api_auth_token', hash, '对外 API 认证 Token（SHA-256 哈希）');
        // 回显用：AES-256-GCM 加密副本（密钥在 data/secrets.key）
        const enc = encryptValue(api.auth_token.trim());
        configStore.set('api_auth_token_enc', JSON.stringify(enc), '对外 API 认证 Token（AES-GCM 密文，用于回显）');
      }
    }
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), sys_name: sys?.name, session_key: sys?.session_key, display_field: sys?.display_field, task_max_duration_ms: sys?.task_max_duration_ms, api_auth_enabled: api?.auth_enabled }, 'admin_update_sys_config');
    res.json({ code: 0, message: '保存成功' });
  });

  // ---- 用户管理（仅管理员） ----

  router.get('/admin/users', adminOnlyMiddleware, (_req: Request, res: Response) => {
    const users = usersStore.list().map((u) => ({
      id: u.id,
      user_name: u.username,
      role: u.role,
      note: u.note,
      created_at: u.created_at,
    }));
    res.json({ code: 0, data: users });
  });

  router.post('/admin/users', adminOnlyMiddleware, (req: Request, res: Response) => {
    const { user_name, user_pwd, role, note } = req.body as {
      user_name?: string;
      user_pwd?: string;
      role?: number;
      note?: string;
    };
    if (!user_name || !user_pwd) {
      res.status(400).json({ code: 1001, message: '用户名和密码不能为空' });
      return;
    }

    const strengthErr = validatePasswordStrength(user_pwd);
    if (strengthErr) {
      res.status(400).json({ code: 1001, message: strengthErr });
      return;
    }

    if (usersStore.get(user_name)) {
      res.status(409).json({ code: 1001, message: '用户名已存在' });
      return;
    }

    const hash = hashPasswordSync(user_pwd);
    const ok = usersStore.create(user_name, hash, role === 1 ? 1 : 0, note || '');
    if (!ok) {
      res.status(500).json({ code: 1001, message: '创建失败' });
      return;
    }

    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), target: user_name, role }, 'admin_create_user');
    res.json({ code: 0, message: '添加成功' });
  });

  router.delete('/admin/users/:username', adminOnlyMiddleware, (req: Request, res: Response) => {
    const username = req.params.username;
    if (username === 'admin') {
      res.status(400).json({ code: 1001, message: '不能删除 admin 用户' });
      return;
    }
    const ok = usersStore.remove(username);
    if (!ok) {
      res.status(404).json({ code: 1001, message: '用户不存在' });
      return;
    }
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), target: username }, 'admin_delete_user');
    res.json({ code: 0, message: '已删除' });
  });


  // ═══════════════════════════════════════════════════════════════
  // Prompt Config — CSV 上传（单向，加密入库，不可下载）
  // ═══════════════════════════════════════════════════════════════

  const uploadCsv = multer({ storage: multer.memoryStorage(), limits: { fileSize: 64 * 1024 } });

  // 上传 CSV 文件（三列：key, value, 说明）
  router.post('/admin/prompt-config/upload-csv', uploadCsv.single('file'), (req: Request, res: Response) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ code: 1001, message: '请选择 CSV 文件' });
      return;
    }

    const text = file.buffer.toString('utf8').trim();
    if (!text) {
      res.status(400).json({ code: 1001, message: 'CSV 文件为空' });
      return;
    }

    const rows: Array<{ key: string; value: string; is_secret: boolean; note?: string }> = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const parts = parseCsvLine(line);
      if (parts.length < 2) {
        res.status(400).json({ code: 1001, message: `第 ${i + 1} 行格式错误，需要至少 key,value 两列: ${line}` });
        return;
      }
      const key = parts[0].trim();
      const value = parts[1].trim();
      const note = (parts[2] || '').trim();
      // 跳过 CSV 表头行
      if (key === 'key' && value === 'value') continue;
      if (!key || !value) {
        res.status(400).json({ code: 1001, message: `第 ${i + 1} 行 key 或 value 为空: ${line}` });
        return;
      }
      const keyErr = validatePromptConfigKey(key);
      if (keyErr) {
        res.status(400).json({ code: 1001, message: `第 ${i + 1} 行 ${keyErr}: ${line}` });
        return;
      }
      // 敏感检测：key 以 .token /.key /.secret /.password 或 _token/_key/_secret/_password 结尾
      const isSecret = /[._](token|secret|password|key)$/i.test(key);
      rows.push({ key, value, is_secret: isSecret, note });
    }

    if (rows.length === 0) {
      res.status(400).json({ code: 1001, message: 'CSV 文件中没有有效数据行' });
      return;
    }

    // 替换模式：先清空再批量导入
    promptConfigStore.clearAll();
    const count = promptConfigStore.importRows(rows);

    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), count, keys: rows.map(r => r.key) }, 'prompt_config_csv_uploaded');
    res.json({ code: 0, data: { imported: count, keys: rows.map(r => r.key) } });
  });

  // 下载 CSV 模板
  router.get('/admin/prompt-config/template', (_req: Request, res: Response) => {
    let csv = '';
    const templatePaths = [
      resolve(process.cwd(), 'assets', 'cfg.csv.template'),  // Docker 镜像（第2类资源）
      join(cfg.sys.data_dir, 'cfg.csv.template'),            // 开发模式兼容
    ];
    const templatePath = templatePaths.find(p => existsSync(p));
    if (templatePath) {
      try {
        csv = readFileSync(templatePath, 'utf8');
      } catch { csv = ''; }
    }
    if (!csv) {
      // 兜底：文件缺失时返回最小模板
      csv = 'key,value,说明\n';
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="prompt-config-template.csv"');
    // Add BOM for Excel UTF-8 compatibility
    res.write('﻿');
    res.end(csv);
  });

  // 获取配置列表（value 默认脱敏）
  router.get('/admin/prompt-config', (_req: Request, res: Response) => {
    const reveal = _req.query.reveal === '1';
    const rows = promptConfigStore.list(reveal);
    res.json({ code: 0, data: { rows, count: rows.length } });
  });

  // 清空配置
  router.delete('/admin/prompt-config', (_req: Request, res: Response) => {
    promptConfigStore.clearAll();
    const cu = getCurrentUser(_req);
    log.info({ by: cu?.uname, from_ip: clientIp(_req) }, 'prompt_config_cleared');
    res.json({ code: 0, message: '已清空' });
  });

  // 新增/更新单个配置项（页面直接添加环境变量，无需编辑 CSV）
  router.post('/admin/prompt-config/item', (req: Request, res: Response) => {
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    const value = typeof req.body?.value === 'string' ? req.body.value : '';
    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';

    const keyErr = validatePromptConfigKey(key);
    if (keyErr) {
      res.status(400).json({ code: 1001, message: keyErr });
      return;
    }
    if (!value) {
      res.status(400).json({ code: 1001, message: 'value 不能为空' });
      return;
    }

    promptConfigStore.upsertItem(key, value, note);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), key }, 'prompt_config_item_upserted');
    res.json({ code: 0, data: { key } });
  });

  // 删除单个配置项
  router.delete('/admin/prompt-config/item/:key', (req: Request, res: Response) => {
    const key = req.params.key;
    const ok = promptConfigStore.deleteItem(key);
    if (!ok) {
      res.status(404).json({ code: 1001, message: '配置项不存在' });
      return;
    }
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), key }, 'prompt_config_item_deleted');
    res.json({ code: 0, message: '已删除' });
  });

  // ═══════════════════════════════════════════════════════════════
  // Prompt Tar — 上传 / 下载 / 校验
  // 支持 .tar / .tar.gz / .tgz / .zip
  // ═══════════════════════════════════════════════════════════════

  const uploadTar = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
  });

  /** 按要求剥离包内固定的顶级目录，topDir 为 null 时不剥离。默认 'prompts/' */
  function stripTopDir(names: string[], topDir?: string | null): string[] | { error: string } {
    if (names.length === 0) return names;
    if (topDir === null) return names;
    const PREFIX = topDir || 'prompts/';
    if (names.every(n => n.startsWith(PREFIX))) {
      return names.map(n => n.slice(PREFIX.length));
    }
    // 有些文件不在 PREFIX 下 → 格式错误
    // 从任意带 / 的 name 提取顶级目录名报告给用户
    const actual = names.map(n => n.split('/')[0]).filter(Boolean);
    const unique = [...new Set(actual)];
    return { error: '压缩包顶层目录必须为 ' + PREFIX + '，当前为: ' + unique.join(', ') };
  }

  /** 检测格式并解压 → { [filename]: { content, mtimeMs } } | { error: string } | null。topDir 传 null 不剥离顶级目录 */
  async function extractArchive(buf: Buffer, origName: string, topDir?: string | null): Promise<Record<string, { content: string; mtimeMs: number | null }> | { error: string } | null> {
    // ── Zip ──
    if (origName.endsWith('.zip') || (buf[0] === 0x50 && buf[1] === 0x4b)) {
      const zip = new AdmZip(buf);
      const files: Record<string, { content: string; mtimeMs: number | null }> = {};
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const name = entry.entryName.replace(/^\.?\/?/, '');
        const isMd = name.endsWith('.md');
        const isDb = name.endsWith('.db');
        if (!isMd && !isDb) continue;
        const data = entry.getData();
        // zip 的修改时间精度仅到 2 秒（DOS 格式），读取条目自身携带的 time
        let mtimeMs: number | null = null;
        try {
          const t = entry.header?.time ?? null;
          if (t instanceof Date && !isNaN(t.getTime())) mtimeMs = t.getTime();
        } catch { /* 无有效时间则用当前写盘时间兜底 */ }
        files[name] = {
          content: isDb ? data.toString('base64') : data.toString('utf8'),
          mtimeMs,
        };
      }
      const stripped = stripTopDir(Object.keys(files), topDir);
      if ('error' in stripped) {
        return { error: stripped.error };
      }
      const result: Record<string, { content: string; mtimeMs: number | null }> = {};
      const keys = Object.keys(files);
      for (let i = 0; i < stripped.length; i++) {
        result[stripped[i]] = files[keys[i]];
      }
      return result;
    }

    // ── Tar / Tar.gz ──
    let raw = buf;
    if (origName.endsWith('.gz') || origName.endsWith('.tgz')
        || (buf[0] === 0x1f && buf[1] === 0x8b)) {
      try { raw = gunzipSync(buf); } catch { return null; }
    }

    const files: Record<string, { content: string; mtimeMs: number | null }> = {};
    const extract = tarStream.extract();

    extract.on('entry', (header: any, stream: any, next: () => void) => {
      const name = header.name.replace(/^\.?\/?/, '');
      const isMd = name.endsWith('.md');
      const isDb = name.endsWith('.db');
      if (header.type === 'directory' || (!isMd && !isDb)) {
        stream.resume(); next(); return;
      }
      const chunks: Buffer[] = [];
      // tar 的 mtime 为秒级时间戳，保留归档内原始修改时间
      const mtimeMs = (header.mtime instanceof Date && !isNaN(header.mtime.getTime()))
        ? header.mtime.getTime()
        : null;
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const data = Buffer.concat(chunks);
        files[name] = {
          content: isDb ? data.toString('base64') : data.toString('utf8'),
          mtimeMs,
        };
        next();
      });
    });

    return new Promise<Record<string, { content: string; mtimeMs: number | null }> | { error: string } | null>((resolve) => {
      extract.on('finish', () => {
        const keys = Object.keys(files);
        const stripped = stripTopDir(keys, topDir);
        if ('error' in stripped) {
          resolve({ error: stripped.error });
          return;
        }
        const result: Record<string, { content: string; mtimeMs: number | null }> = {};
        for (let i = 0; i < stripped.length; i++) {
          result[stripped[i]] = files[keys[i]];
        }
        resolve(result);
      });
      extract.on('error', () => resolve(null));
      extract.end(raw);
    });
  }

  /** 枚举 prompts/ 目录下所有 .md 文件（相对路径，含 sections/ 与 claude-md.md），用于快照与回滚写盘。 */
  function listPromptMdFiles(): Record<string, string> {
    const promptsDir = resolve(process.cwd(), 'prompts');
    const out: Record<string, string> = {};
    if (!existsSync(promptsDir)) return out;
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const rel = prefix + entry;
        const st = statSync(full);
        if (st.isDirectory()) walk(full, rel + '/');
        else if (st.isFile() && entry.endsWith('.md')) {
          try { out[rel] = readFileSync(full, 'utf8'); } catch { /* skip */ }
        }
      }
    };
    walk(promptsDir, '');
    return out;
  }

  /** 回滚后刷新内存缓存与 DB 路径映射，并记录版本快照。 */
  function afterPromptWrite(changedFiles: string[], source: 'upload' | 'rollback', batchId: string | null, batchLabel: string | null, cu: { uname?: string | null } | undefined, ip: string): void {
    const pfs = rescanPromptsDir();
    syncInterfacesFromPrompts(pfs.map(pf => ({ filename: pf.filename, path: pf.path, name: pf.name, mtimeMs: pf.mtimeMs })));
    for (const rel of changedFiles) {
      const cur = (() => {
        const promptsDir = resolve(process.cwd(), 'prompts');
        try { return readFileSync(join(promptsDir, rel), 'utf8'); } catch { return null; }
      })();
      if (cur === null) continue;
      promptVersionStore.add({
        file: rel,
        content: cur,
        source,
        batch_id: batchId,
        batch_label: batchLabel,
        stage: 'after',
        by: cu?.uname ?? null,
        from_ip: ip,
      });
    }
  }

  // Upload
  router.post('/admin/prompt-tar/upload', uploadTar.single('file'), async (req: Request, res: Response) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ code: 1001, message: '请选择 .tar / .tar.gz / .tgz / .zip 文件' });
      return;
    }

    // 先校验 CSV 已上传
    if (promptConfigStore.count() === 0) {
      res.status(400).json({ code: 1001, message: '请先上传 CSV 配置文件（步骤 1），再进行步骤 2' });
      return;
    }

    const validKeys = new Set(promptConfigStore.listKeys());
    const builtinKeys = new Set(['request.body', 'request.files',
      'request.form_data', 'request.approval_history']);
    for (const k of builtinKeys) validKeys.add(k);

    const files = await extractArchive(file.buffer, file.originalname);
    if (!files) {
      res.status(400).json({ code: 1001, message: '无法解压文件。支持的格式：.tar / .tar.gz / .tgz / .zip' });
      return;
    }
    if ('error' in files) {
      res.status(400).json({ code: 1001, message: files.error });
      return;
    }
    if (Object.keys(files).length === 0) {
      res.status(400).json({ code: 1001, message: '无法解压文件，或包内没有 .md 文件。支持的格式：.tar / .tar.gz / .tgz / .zip' });
      return;
    }

    // 校验模板中引用的系统变量是否已配置（仅提示，不阻断上传）
    const warnings: string[] = [];
    for (const [name, entry] of Object.entries(files)) {
      const content = entry.content;
      const placeholders = content.match(/\{\{([^}]+)\}\}/g) || [];
      for (const ph of placeholders) {
        const inner = ph.slice(2, -2).trim();
        if (inner.startsWith('section:') || inner.startsWith('request.')) continue;
        if (!validKeys.has(inner)) {
          warnings.push(name + ': 系统变量 {{' + inner + '}} 未在系统变量配置中配置');
        }
      }
    }

    // 替换 prompts/ 目录
    const promptsDir = resolve(process.cwd(), 'prompts');
    const cu = getCurrentUser(req);
    const ip = clientIp(req);
    // 批次 ID + 标签（整批回滚用）
    const batchId = uuidv4();
    const batchLabel = new Date().toLocaleString('zh-CN', { hour12: false });

    // 上传前：对「将被修改或删除」的文件做 before 快照（整目录覆盖）。
    // 只快照实际会变的文件，避免噪声；force=true 保证即使内容等于 DB 最新版也保留 before 供回滚。
    const beforeSnapshot = listPromptMdFiles();
    for (const [rel, content] of Object.entries(beforeSnapshot)) {
      const inArchive = Object.prototype.hasOwnProperty.call(files, rel);
      if (inArchive && files[rel].content === content) continue; // 未变化
      promptVersionStore.add({
        file: rel, content, source: 'upload', batch_id: batchId, batch_label: batchLabel, stage: 'before', by: cu?.uname ?? null, from_ip: ip, force: true,
      });
    }

    try {
      // /app/prompts 是 bind mount 挂载点，不能对目录本身 rmSync（rmdir 会 EBUSY 且内容已删）。
      // 只能逐个删除目录内条目后保留目录本身，与 runner 清空 memory 目录的做法一致。
      if (existsSync(promptsDir)) {
        let entries: string[] = [];
        try { entries = readdirSync(promptsDir); } catch { /* 目录尚不存在 */ }
        for (const e of entries) {
          try { rmSync(join(promptsDir, e), { recursive: true, force: true }); } catch { /* 删除失败不阻塞 */ }
        }
      }
      mkdirSync(promptsDir, { recursive: true });
      for (const [name, entry] of Object.entries(files)) {
        const dest = join(promptsDir, name);
        mkdirSync(join(dest, '..'), { recursive: true });
        writeFileSync(dest, entry.content);
        // 还原归档内文件的原始修改时间，避免解压后统一变成「上传时间」
        if (entry.mtimeMs) {
          try { utimesSync(dest, new Date(entry.mtimeMs), new Date(entry.mtimeMs)); } catch { /* 无效 mtime 则保留写盘时间 */ }
        }
      }
    } catch (err) {
      log.error({ by: cu?.uname, from_ip: ip, err }, 'prompt_archive_write_failed');
      res.status(500).json({ code: 1001, message: '写入提示词目录失败，请检查服务端目录权限' });
      return;
    }

    // 上传后：对本次包内文件做 after 快照（去重：内容与上一版一致会自动跳过）
    afterPromptWrite(Object.keys(files), 'upload', batchId, batchLabel, cu, ip);

    const fileList = Object.keys(files);
    log.info({ by: cu?.uname, from_ip: ip, files: fileList, warnings }, 'prompt_archive_uploaded');
    res.json({ code: 0, data: { files: fileList, total: fileList.length, warnings } });
  });

  // 下载当前 prompts/ 为 tar.gz
  router.get('/admin/prompt-tar/download', (_req: Request, res: Response) => {
    const promptsDir = resolve(process.cwd(), 'prompts');
    if (!existsSync(promptsDir)) {
      res.status(404).json({ code: 1001, message: 'prompts/ 目录不存在' });
      return;
    }

    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', 'attachment; filename="prompts.tar.gz"');
    // 打包 → gzip → response
    // 包内文件名统一加 prompts/ 前缀，与上传侧的 stripTopDir 约定对齐，
    // 否则下载的包无法原样再上传（stripTopDir 会报「顶层目录必须为 prompts/」）。
    const pack = tarFs.pack(promptsDir, {
      map(header) {
        header.name = 'prompts/' + header.name;
        return header;
      },
    });
    const gzip = createGzip();
    pack.pipe(gzip).pipe(res);
  });

  // 预览模板（渲染后的内容）
  router.get('/admin/prompt-preview', (_req: Request, res: Response) => {
    const promptsDir = resolve(process.cwd(), 'prompts');
    const previews: Array<{ file: string; raw: string; variables: Array<{ type: string; label: string; hint: string }>; mtime?: string }> = [];

    // 环境变量名 → { key, note } 反向映射（与 sdk-runner 的 keyToEnvName 保持一致）
    const envMap = new Map<string, { key: string; note: string }>();
    for (const row of promptConfigStore.list()) {
      envMap.set('DP_' + row.key.replace(/\./g, '_').toUpperCase(), { key: row.key, note: row.note });
    }
    // 兼容旧名称（与 sdk-runner.buildEnv 保持一致）
    envMap.set('FILE_URL_TOKEN', { key: 'doc.file_url_token', note: '文件下载 Bearer Token' });
    envMap.set('DOC_AUDIT_TOKEN', { key: 'doc_audit.token', note: '文档审核服务 Token' });
    envMap.set('CALLBACK_TOKEN', { key: 'callback.token', note: '回调 Token' });

    // 从模板文本中提取 {{...}} 占位符与 $ENV / ${ENV} 环境变量引用，归类为变量清单
    const extractVariables = (content: string) => {
      const map = new Map<string, { type: string; label: string; hint: string }>();

      // 1) {{...}} 占位符
      const placeholders = content.match(/\{\{([^}]+)\}\}/g) || [];
      for (const ph of placeholders) {
        const inner = ph.slice(2, -2).trim();
        const sectionMatch = inner.match(/^section:([\w-]+):([\w.]+)$/);
        if (sectionMatch) {
          map.set(inner, { type: 'section', label: inner, hint: `片段 ${sectionMatch[1]}，由变量 ${sectionMatch[2]} 触发` });
        } else if (inner.startsWith('request.')) {
          map.set(inner, { type: 'request', label: inner, hint: '请求变量' });
        } else if (inner === 'task_id') {
          map.set(inner, { type: 'task', label: inner, hint: '任务编号' });
        } else {
          map.set(inner, { type: 'config', label: inner, hint: '系统变量' });
        }
      }

      // 2) shell 环境变量引用 $ENV / ${ENV}
      const envRefs = content.match(/\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g) || [];
      for (const ref of envRefs) {
        const name = ref.startsWith('${') ? ref.slice(2, -1) : ref.slice(1);
        // 跳过 SDK 网关自身变量，仅保留业务相关环境变量
        if (name.startsWith('ANTHROPIC_') || name === 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC' || name === 'CLAUDE_CODE_ATTRIBUTION_HEADER' || name === 'CLAUDE_CODE_AUTO_MODE_SERVER') continue;
        const info = envMap.get(name);
        const hint = info ? `${info.key}${info.note ? ' — ' + info.note : ''}` : '环境变量';
        map.set(name, { type: 'env', label: '${' + name + '}', hint });
      }

      return Array.from(map.values());
    };

    if (existsSync(promptsDir)) {
      const walk = (dir: string, prefix: string) => {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry);
          const rel = prefix + entry;
          if (statSync(full).isDirectory()) {
            walk(full, rel + '/');
          } else if (entry.endsWith('.md')) {
            try {
              const st = statSync(full);
              const raw = readFileSync(full, 'utf8');
              previews.push({
                file: rel,
                raw,
                variables: extractVariables(raw),
                mtime: st.mtime.toISOString(),
              });
            } catch { /* skip */ }
          }
        }
      };
      walk(promptsDir, '');
    }

    res.json({ code: 0, data: { previews } });
  });

  // ═══════════════════════════════════════════════════════════════════
  // Prompt File — 在线编辑单个 .md（乐观锁：内容哈希做版本校验）
  // 仅允许编辑「服务目录」对应的 .md；排除 claude-md.md / sections/ / _ 前缀。
  // ═══════════════════════════════════════════════════════════════════

  /** 校验在线编辑的文件路径是否合法，并返回磁盘绝对路径；非法时返回 null。 */
  function resolveEditablePromptFile(file: string): string | null {
    if (typeof file !== 'string' || !file.endsWith('.md')) return null;
    const promptsDir = resolve(process.cwd(), 'prompts');
    const fullPath = resolve(promptsDir, file);
    // 路径穿越防护：必须落在 prompts/ 内
    if (fullPath !== promptsDir && !fullPath.startsWith(promptsDir + sep)) return null;

    // 仅允许「服务路径」文件：排除 claude-md.md、sections/ 目录、以及 _ 前缀文件/目录
    const rel = relative(promptsDir, fullPath).split(sep);
    if (rel.length === 0) return null;
    if (rel.some(seg => seg.startsWith('_') || seg === 'sections')) return null;
    if (rel[rel.length - 1] === 'claude-md.md') return null;
    return fullPath;
  }

  /** 读取单个 .md：返回原文 + 内容哈希 + 修改时间（供编辑前拉取最新版） */
  router.get('/admin/prompt-file', (req: Request, res: Response) => {
    const file = req.query.file as string | undefined;
    const fullPath = file ? resolveEditablePromptFile(file) : null;
    if (!fullPath || !existsSync(fullPath)) {
      res.status(404).json({ code: 1001, message: '文件不存在或不可编辑' });
      return;
    }
    const st = statSync(fullPath);
    const content = readFileSync(fullPath, 'utf8');
    res.json({
      code: 0,
      data: { file, content, hash: createHash('sha256').update(content, 'utf8').digest('hex'), updated_at: st.mtime.toISOString() },
    });
  });

  /** 在线保存单个 .md（新建或更新）。base_hash 用于并发冲突检测；force=true 时跳过校验强制覆盖。 */
  router.put('/admin/prompt-file', (req: Request, res: Response) => {
    const { file, content, base_hash, force } = req.body as {
      file?: string; content?: string; base_hash?: string; force?: boolean;
    };
    const fullPath = file ? resolveEditablePromptFile(file) : null;
    if (!fullPath) {
      res.status(400).json({ code: 1001, message: '仅支持编辑服务路径下的 .md 文件' });
      return;
    }
    if (typeof content !== 'string') {
      res.status(400).json({ code: 1001, message: '缺少 content' });
      return;
    }

    const isNew = !existsSync(fullPath);
    let currentContent = '';

    // 已存在文件：必须带 base_hash（编辑流程）才能更新，避免「新建」静默覆盖
    if (!isNew && !force && !base_hash) {
      res.status(400).json({ code: 1001, message: '文件已存在: ' + file });
      return;
    }

    // 已存在文件：乐观锁冲突检测
    if (!isNew) {
      currentContent = readFileSync(fullPath, 'utf8');
      const currentHash = createHash('sha256').update(currentContent, 'utf8').digest('hex');

      if (!force && base_hash && base_hash !== currentHash) {
        res.status(409).json({
          code: 1001,
          message: '文件已被他人修改，保存失败',
          data: { file, content: currentContent, hash: currentHash },
        });
        return;
      }
    }

    // 新建文件：确保父目录存在
    if (isNew) {
      try {
        mkdirSync(join(fullPath, '..'), { recursive: true });
      } catch (err) {
        log.error({ file, err }, 'prompt_file_mkdir_failed');
        res.status(500).json({ code: 1001, message: '无法创建目录，请检查服务端权限' });
        return;
      }
    }

    try {
      writeFileSync(fullPath, content, 'utf8');
    } catch (err) {
      log.error({ file, err }, 'prompt_file_write_failed');
      res.status(500).json({ code: 1001, message: '写入失败，请检查服务端目录权限' });
      return;
    }

    // 刷新内存缓存 + 同步 DB 标题
    const pfs = rescanPromptsDir();
    syncInterfacesFromPrompts(pfs.map(pf => ({ filename: pf.filename, path: pf.path, name: pf.name, mtimeMs: pf.mtimeMs })));

    const cu = getCurrentUser(req);
    const ip = clientIp(req);
    if (!isNew) {
      // 更新：记录「改动前」旧内容（首次改动即形成基线，可回滚到修改前）
      promptVersionStore.add({
        file: file!, content: currentContent, source: 'edit', by: cu?.uname ?? null, from_ip: ip,
      });
    }
    // 记录「改动后」新内容（内容与上一版一致会自动去重跳过）
    promptVersionStore.add({
      file: file!, content, source: 'edit', by: cu?.uname ?? null, from_ip: ip,
    });
    log.info({ by: cu?.uname, from_ip: ip, file, isNew, force: !!force }, isNew ? 'prompt_file_created' : 'prompt_file_updated');
    res.json({
      code: 0,
      message: isNew ? '创建成功，下一个新任务生效' : '保存成功',
      data: { file, hash: createHash('sha256').update(content, 'utf8').digest('hex') },
    });
  });

  // ═══════════════════════════════════════════════════════════════════
  // Prompt Version — 提示词历史版本（回溯）
  // ═══════════════════════════════════════════════════════════════════

  /** 历史版本列表（不含 content，轻量）。 */
  router.get('/admin/prompt-version', (req: Request, res: Response) => {
    const file = req.query.file as string | undefined;
    if (!file) {
      res.status(400).json({ code: 1001, message: '缺少 file 参数' });
      return;
    }
    // 校验文件路径合法性（复用在线编辑的路径规则）
    const fullPath = resolveEditablePromptFile(file);
    if (!fullPath) {
      res.status(400).json({ code: 1001, message: '仅支持查询服务路径下的 .md 文件' });
      return;
    }
    res.json({ code: 0, data: { versions: promptVersionStore.listForFileMeta(file) } });
  });

  /** 单个版本详情（含 content）。 */
  router.get('/admin/prompt-version/:id', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ code: 1001, message: '无效的版本 ID' });
      return;
    }
    const v = promptVersionStore.get(id);
    if (!v) {
      res.status(404).json({ code: 1001, message: '版本不存在' });
      return;
    }
    res.json({ code: 0, data: { version: v } });
  });

  /** 上传批次列表（整批回滚选择）。 */
  router.get('/admin/prompt-version/batches', (_req: Request, res: Response) => {
    res.json({ code: 0, data: { batches: promptVersionStore.listBatches() } });
  });

  /** 回滚单个文件到指定版本。 */
  router.post('/admin/prompt-version/rollback', (req: Request, res: Response) => {
    const { file, version_id } = req.body as { file?: string; version_id?: number };
    if (!file || !version_id) {
      res.status(400).json({ code: 1001, message: '缺少 file / version_id' });
      return;
    }
    const fullPath = resolveEditablePromptFile(file);
    if (!fullPath) {
      res.status(400).json({ code: 1001, message: '仅支持回滚服务路径下的 .md 文件' });
      return;
    }
    const target = promptVersionStore.get(Number(version_id));
    if (!target || target.file !== file) {
      res.status(404).json({ code: 1001, message: '版本不存在或与文件不匹配' });
      return;
    }
    const cu = getCurrentUser(req);
    const ip = clientIp(req);
    try {
      writeFileSync(fullPath, target.content, 'utf8');
    } catch (err) {
      log.error({ file, err }, 'prompt_version_rollback_write_failed');
      res.status(500).json({ code: 1001, message: '回滚写入失败，请检查服务端目录权限' });
      return;
    }
    // 回滚本身作为新版本追加（source=rollback），刷新缓存/DB
    afterPromptWrite([file], 'rollback', null, null, cu, ip);
    log.info({ by: cu?.uname, from_ip: ip, file, version_id, to_hash: target.content_hash }, 'prompt_version_rollback');
    res.json({ code: 0, message: '回滚成功', data: { file, version_id } });
  });

  /** 回滚整个上传批次（回到该批次上传前的状态）。 */
  router.post('/admin/prompt-version/rollback-batch', (req: Request, res: Response) => {
    const { batch_id } = req.body as { batch_id?: string };
    if (!batch_id) {
      res.status(400).json({ code: 1001, message: '缺少 batch_id' });
      return;
    }
    const versions = promptVersionStore.listForBatch(batch_id);
    if (versions.length === 0) {
      res.status(404).json({ code: 1001, message: '批次不存在或已过期' });
      return;
    }
    // 仅取该批次每个文件的 before 快照
    const beforeByFile = new Map<string, string>();
    for (const v of versions) {
      if (v.stage === 'before') beforeByFile.set(v.file, v.content);
    }
    if (beforeByFile.size === 0) {
      res.status(400).json({ code: 1001, message: '该批次无 before 快照，无法回滚' });
      return;
    }
    const cu = getCurrentUser(req);
    const ip = clientIp(req);
    const changedFiles: string[] = [];
    try {
      // 回滚 = 恢复 before 内容；对上传前不存在（本次新增）的文件删除
      const promptsDir = resolve(process.cwd(), 'prompts');
      for (const [file, content] of beforeByFile.entries()) {
        const dest = join(promptsDir, file);
        mkdirSync(join(dest, '..'), { recursive: true });
        writeFileSync(dest, content, 'utf8');
        changedFiles.push(file);
      }
      // 该批次内 after 存在但 before 不存在的文件 = 本次新增，回滚时应删除
      const afterFiles = versions.filter(v => v.stage === 'after').map(v => v.file);
      for (const f of afterFiles) {
        if (!beforeByFile.has(f)) {
          const dest = join(promptsDir, f);
          try { rmSync(dest, { force: true }); changedFiles.push(f); } catch { /* 删除失败不影响回滚 */ }
        }
      }
    } catch (err) {
      log.error({ batch_id, err }, 'prompt_version_batch_rollback_failed');
      res.status(500).json({ code: 1001, message: '批次回滚失败，请检查服务端目录权限' });
      return;
    }
    afterPromptWrite(changedFiles, 'rollback', null, null, cu, ip);
    log.info({ by: cu?.uname, from_ip: ip, batch_id, files: changedFiles }, 'prompt_version_batch_rollback');
    res.json({ code: 0, message: '批次回滚成功', data: { batch_id, files: changedFiles } });
  });

  // ═══════════════════════════════════════════════════════════════
  // 记忆管理 — 上传 .md / .tar.gz / .zip，写入 data/memory/
  // ═══════════════════════════════════════════════════════════════

  const uploadMemory = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
  });

  // 列出所有记忆文件
  router.get('/admin/memory', (_req: Request, res: Response) => {
    const items = listMemories(cfg.sys.data_dir);
    res.json({ code: 0, data: { items, count: items.length } });
  });

  // 获取单个记忆文件内容
  router.get('/admin/memory/:filename/content', (req: Request, res: Response) => {
    const mem = getMemory(cfg.sys.data_dir, req.params.filename);
    if (mem === null) {
      res.status(404).json({ code: 1001, message: '记忆文件不存在' });
      return;
    }
    res.json({
      code: 0,
      data: {
        filename: req.params.filename,
        content: mem.content,
        kind: mem.kind,
        hash: createHash('sha256').update(mem.content, 'utf8').digest('hex'),
      },
    });
  });

  // 只读预览 .db 记忆文件（表清单 + 分页数据）。每次请求独立 readonly 打开/关闭，不与 Agent 的 sqlite3 查询冲突。
  router.get('/admin/memory/:filename/db-preview', async (req: Request, res: Response) => {
    const filename = req.params.filename;
    if (!filename.toLowerCase().endsWith('.db')) {
      res.status(400).json({ code: 1001, message: '仅支持预览 .db 文件' });
      return;
    }
    const table = typeof req.query.table === 'string' ? req.query.table : undefined;
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    const pageSize = Math.min(parseInt(String(req.query.page_size), 10) || 10, 100);

    try {
      const data = await previewDbPage(cfg.sys.data_dir, filename, table, page, pageSize);
      if (data === null) {
        res.status(404).json({ code: 1001, message: '记忆文件不存在' });
        return;
      }
      res.json({ code: 0, data });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ filename, table, error: msg }, 'memory_db_preview_failed');
      res.status(400).json({ code: 1001, message: '无法预览数据库: ' + msg });
    }
  });

  // 在线保存单个记忆 .md 文件（新建或更新；乐观锁：基于内容哈希的冲突检测，同提示词编辑）
  // 仅支持 .md 文本编辑；.db 为二进制，不支持在线编辑。
  router.put('/admin/memory/:filename', async (req: Request, res: Response) => {
    const filename = req.params.filename;
    if (!filename.toLowerCase().endsWith('.md')) {
      res.status(400).json({ code: 1001, message: '仅支持编辑 .md 记忆文件' });
      return;
    }
    const { content, base_hash, force } = req.body as {
      content?: string; base_hash?: string; force?: boolean;
    };
    if (typeof content !== 'string') {
      res.status(400).json({ code: 1001, message: '缺少 content' });
      return;
    }

    const current = getMemory(cfg.sys.data_dir, filename);
    const isNew = current === null;

    // 已存在文件：乐观锁冲突检测
    if (!isNew && current!.kind !== 'md') {
      res.status(400).json({ code: 1001, message: '仅支持编辑 .md 记忆文件' });
      return;
    }

    // 已存在文件：必须带 base_hash（编辑流程）才能更新，避免「新建」静默覆盖
    if (!isNew && !force && !base_hash) {
      res.status(400).json({ code: 1001, message: '文件已存在: ' + filename });
      return;
    }

    if (!isNew) {
      const currentHash = createHash('sha256').update(current!.content, 'utf8').digest('hex');
      if (!force && base_hash && base_hash !== currentHash) {
        res.status(409).json({
          code: 1001,
          message: '文件已被他人修改，保存失败',
          data: { filename, content: current!.content, hash: currentHash },
        });
        return;
      }
    }

    // 规模校验：与上传保持一致（单文件 ≤ 100KB，总量 ≤ 2MB）
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > 100 * 1024) {
      res.status(400).json({
        code: 1001,
        message: `文件超过单文件上限 100KB（当前 ${(bytes / 1024).toFixed(1)}KB），请精简内容后重试`,
      });
      return;
    }
    const othersTotal = listMemories(cfg.sys.data_dir)
      .filter((m) => m.filename !== filename)
      .reduce((sum, m) => sum + m.size, 0);
    if (othersTotal + bytes > 2 * 1024 * 1024) {
      res.status(400).json({ code: 1001, message: '记忆库总量将超过上限 2MB，请精简内容' });
      return;
    }

    const safe = saveMemory(cfg.sys.data_dir, filename, content);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), filename: safe, isNew, force: !!force }, isNew ? 'memory_created' : 'memory_updated');

    // 保存后自动全量推送到所有已配置的 runner（新 session 才生效；失败不阻塞保存结果）
    try {
      await syncMemoryToRunners(cfg.sys.data_dir, getRunnerHttpConfig());
    } catch (err) {
      log.warn({ by: cu?.uname, from_ip: clientIp(req), error: String(err) }, 'memory_sync_after_save_failed');
    }

    res.json({
      code: 0,
      message: isNew ? '创建成功，下一个新任务生效' : '保存成功',
      data: { filename: safe, hash: createHash('sha256').update(content, 'utf8').digest('hex') },
    });
  });

  // 上传记忆文件（单 .md / .db / .xmind，或 .tar / .tar.gz / .tgz / .zip 包）
  router.post('/admin/memory/upload', uploadMemory.single('file'), async (req: Request, res: Response) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ code: 1001, message: '请选择 .md / .db / .xmind / .tar / .tar.gz / .tgz / .zip 文件' });
      return;
    }

    // 记忆库规模限制：.md 单文件 ≤ 100KB（会注入提示词），.db 单文件 ≤ 1MB（独立查询库，
    // 不进提示词）；文件数 ≤ 20；总量 ≤ 2MB。
    const MAX_SINGLE_MD_BYTES = 100 * 1024;
    const MAX_SINGLE_DB_BYTES = 1024 * 1024;
    const MAX_FILES = 20;
    const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

    ensureMemoryDir(cfg.sys.data_dir);
    const existing = listMemories(cfg.sys.data_dir);
    const existingTotal = existing.reduce((sum, m) => sum + m.size, 0);

    let uploaded: string[] = [];

    // 浏览器上传中文文件名时 multipart 头未带 charset，multer 按 latin1 解码，
    // 需还原为 UTF-8。纯 ASCII 文件名该转换是恒等，无副作用。
    const origName = decodeUploadFilename(file.originalname || '');

    // 收集待写入的文件内容（.md 为 utf8 文本；.db 为 base64 编码二进制）
    const pending: Array<{ name: string; content: string; bytes: number; mtimeMs?: number }> = [];
    const pushFile = (name: string, content: string, bytes: number, mtimeMs?: number) => {
      pending.push({ name, content, bytes, mtimeMs });
    };

    const isArchive = /\.tar\.gz$|\.tgz$|\.tar$|\.zip$/i.test(origName);

    if (!isArchive && /\.db$/i.test(origName)) {
      // 单 .db 文件：base64 编码后交给 saveMemory 写回二进制
      pushFile(origName, file.buffer.toString('base64'), file.buffer.length);
    } else if (!isArchive && /\.(md|xmind)$/i.test(origName)) {
      if (/\.xmind$/i.test(origName)) {
        // 将 .xmind 脑图转为 Markdown，存为同名 .md
        try {
          const md = xmindToMarkdown(file.buffer);
          pushFile(origName.replace(/\.xmind$/i, '.md'), md, Buffer.byteLength(md, 'utf8'));
        } catch (err) {
          res.status(400).json({ code: 1001, message: err instanceof Error ? err.message : 'xmind 解析失败' });
          return;
        }
      } else {
        pushFile(origName, file.buffer.toString('utf8'), file.buffer.length);
      }
    } else if (isArchive) {
      // 复用 extractArchive 解压，topDir=null 表示不剥离顶级目录
      const files = await extractArchive(file.buffer, origName, null);
      if (!files) {
        res.status(400).json({ code: 1001, message: '无法解压文件。支持 .md / .db / .xmind / .tar.gz / .tgz / .zip' });
        return;
      }
      if ('error' in files) {
        res.status(400).json({ code: 1001, message: files.error });
        return;
      }
      for (const [name, entry] of Object.entries(files)) {
        // extractArchive 已按扩展名：.db → base64，.md → utf8；同时返回归档内原始 mtime
        const bytes = name.endsWith('.db')
          ? Buffer.from(entry.content, 'base64').length
          : Buffer.byteLength(entry.content, 'utf8');
        pushFile(name, entry.content, bytes, entry.mtimeMs ?? undefined);
      }
    } else {
      res.status(400).json({ code: 1001, message: '不支持的文件类型。支持 .md / .db / .xmind / .tar / .tar.gz / .tgz / .zip' });
      return;
    }

    if (pending.length === 0) {
      res.status(400).json({ code: 1001, message: '没有有效的 .md / .db 文件' });
      return;
    }

    // 校验：单文件大小（.md ≤ 100KB，.db ≤ 1MB）
    for (const p of pending) {
      const limit = p.name.endsWith('.db') ? MAX_SINGLE_DB_BYTES : MAX_SINGLE_MD_BYTES;
      if (p.bytes > limit) {
        const limitLabel = p.name.endsWith('.db') ? '1MB' : '100KB';
        res.status(400).json({
          code: 1001,
          message: `文件「${p.name}」超过单文件上限 ${limitLabel}（当前 ${(p.bytes / 1024).toFixed(1)}KB），请精简内容后重试`,
        });
        return;
      }
    }

    // 校验：文件数量（按文件名去重后的增量）
    const existingNames = new Set(existing.map(m => m.filename));
    const newNames = pending.map(p => p.name).filter(n => !existingNames.has(n));
    if (existing.length + newNames.length > MAX_FILES) {
      res.status(400).json({
        code: 1001,
        message: `记忆文件数将超过上限 ${MAX_FILES} 个（当前 ${existing.length} 个，本次新增 ${newNames.length} 个），请合并或删除部分文件`,
      });
      return;
    }

    // 校验：总字节数
    const incomingTotal = pending.reduce((sum, p) => sum + p.bytes, 0);
    const existingKeptTotal = existing
      .filter(m => !pending.some(p => p.name === m.filename))
      .reduce((sum, m) => sum + m.size, 0);
    if (existingKeptTotal + incomingTotal > MAX_TOTAL_BYTES) {
      res.status(400).json({
        code: 1001,
        message: `记忆库总量将超过上限 2MB（当前 ${(existingKeptTotal / 1024).toFixed(1)}KB，本次新增 ${(incomingTotal / 1024).toFixed(1)}KB），请精简内容`,
      });
      return;
    }

    for (const p of pending) {
      try {
        const safe = saveMemory(cfg.sys.data_dir, p.name, p.content, p.mtimeMs);
        uploaded.push(safe);
      } catch { /* skip invalid */ }
    }

    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), uploaded }, 'memory_uploaded');

    // 上传后自动全量推送到所有已配置的 runner（新 session 才生效；失败不阻塞上传结果）。
    let sync = null;
    try {
      sync = await syncMemoryToRunners(cfg.sys.data_dir, getRunnerHttpConfig());
    } catch (err) {
      log.warn({ by: cu?.uname, from_ip: clientIp(req), error: String(err) }, 'memory_sync_after_upload_failed');
    }

    res.json({ code: 0, data: { files: uploaded, total: uploaded.length, sync } });
  });

  // 删除记忆文件
  router.delete('/admin/memory/:filename', (req: Request, res: Response) => {
    const ok = deleteMemory(cfg.sys.data_dir, req.params.filename);
    if (!ok) {
      res.status(404).json({ code: 1001, message: '记忆文件不存在' });
      return;
    }
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), filename: req.params.filename }, 'memory_deleted');

    // 删除后自动全量推送到所有已配置的 runner（保持两侧一致）
    syncMemoryToRunners(cfg.sys.data_dir, getRunnerHttpConfig())
      .catch((err) => log.warn({ by: cu?.uname, from_ip: clientIp(req), error: String(err) }, 'memory_sync_after_delete_failed'));

    res.json({ code: 0, message: '已删除' });
  });

  // 清空全部记忆文件
  router.delete('/admin/memory', (req: Request, res: Response) => {
    const deleted = clearAllMemories(cfg.sys.data_dir);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), deleted }, 'memory_cleared_all');

    // 清空后自动全量推送到所有已配置的 runner（保持两侧一致）
    syncMemoryToRunners(cfg.sys.data_dir, getRunnerHttpConfig())
      .catch((err) => log.warn({ by: cu?.uname, from_ip: clientIp(req), error: String(err) }, 'memory_sync_after_clear_failed'));

    res.json({ code: 0, message: `已清空 ${deleted} 个记忆文件`, deleted });
  });

  // 手动强制同步：把控制面记忆库推送到所有已配置的 runner（逐个尝试）
  router.post('/admin/memory/sync', async (_req: Request, res: Response) => {
    const result = await syncMemoryToRunners(cfg.sys.data_dir, getRunnerHttpConfig());
    const cu = getCurrentUser(_req);
    log.info({ by: cu?.uname, from_ip: clientIp(_req), ...result }, 'memory_sync_manual');
    res.json({ code: 0, data: result });
  });

  // 打包下载整个记忆库（data/memory/）为 tar.gz，包内文件名加 memory/ 前缀
  router.get('/admin/memory/download', (_req: Request, res: Response) => {
    const memoryDir = ensureMemoryDir(cfg.sys.data_dir);
    const ts = nowReadable().replace(/[-: ]/g, '').replace(/\./g, '');
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="memory-${ts}.tar.gz"`);
    const pack = tarFs.pack(memoryDir, {
      map(header) {
        header.name = 'memory/' + header.name;
        return header;
      },
    });
    const gzip = createGzip();
    pack.pipe(gzip).pipe(res);
    pack.on('error', () => { if (!res.headersSent) res.status(500).end(); });
  });

  // ═══════════════════════════════════════════════════════════════
  // 数据共享 — Agent 跨任务共享数据（agent-store.db）浏览
  // ═══════════════════════════════════════════════════════════════
  router.use('/admin/agent-store', adminOnlyMiddleware);

  // 概览：所有命名空间 + key 数 + 总大小
  router.get('/admin/agent-store', (_req: Request, res: Response) => {
    const overview = agentStore.overview(cfg.sys.data_dir);
    res.json({ code: 0, data: { overview, retention_days: cfg.sys.agent_store_retention_days } });
  });

  // 使用说明（静态 markdown，供页面「使用说明」子 Tab 渲染）
  router.get('/admin/agent-store/help', (_req: Request, res: Response) => {
    try {
      const content = readFileSync(resolve(process.cwd(), 'web', 'agent-store-help.md'), 'utf8');
      res.json({ code: 0, data: { content } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(404).json({ code: 1001, message: '使用说明文件不存在: ' + msg });
    }
  });

  // 数据预览：按命名空间过滤（ns 为空则全部），复用记忆库同款只读分页
  router.get('/admin/agent-store/preview', (req: Request, res: Response) => {
    const ns = typeof req.query.ns === 'string' && req.query.ns ? req.query.ns : '';
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    const pageSize = Math.min(parseInt(String(req.query.page_size), 10) || 10, 100);
    try {
      const data = agentStore.previewPage(cfg.sys.data_dir, ns, page, pageSize);
      res.json({ code: 0, data });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ ns, error: msg }, 'agent_store_preview_failed');
      res.status(400).json({ code: 1001, message: '无法预览数据共享库: ' + msg });
    }
  });

  // 删除单条共享数据
  router.delete('/admin/agent-store', (req: Request, res: Response) => {
    const { ns, key } = (req.body ?? {}) as { ns?: string; key?: string };
    if (!ns || !key) {
      res.status(400).json({ code: 1001, message: '缺少 ns 或 key' });
      return;
    }
    const ok = agentStore.delete(cfg.sys.data_dir, ns, key);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), ns, key, deleted: ok }, 'agent_store_entry_deleted');
    res.json({ code: 0, data: { deleted: ok } });
  });

  // ---- 数据管理（仅管理员） ----

  // 可管理的表清单
  const DATA_TABLES = [
    { id: 'sessions', label: '会话表（sessions）', note: '会话与 session_key 的映射，删除后同一 session_key 再提交会新建会话' },
    { id: 'task_logs', label: '任务日志表（task_logs）', note: '任务执行审计数据' },
    { id: 'sdk_traces', label: 'SDK Trace 表（sdk_traces）', note: 'Agent SDK 全量消息流 JSON，体积大，独立存储' },
  ];

  // 表信息 + 行数
  router.get('/admin/data-tables', (_req: Request, res: Response) => {
    const countOf = (id: string): number => {
      if (id === 'sessions') return sessionsStore.countAll();
      if (id === 'task_logs') return taskLogsStore.countAll();
      if (id === 'sdk_traces') return sdkTracesStore.countAll();
      return 0;
    };
    const tables = DATA_TABLES.map((t) => ({
      id: t.id,
      label: t.label,
      note: t.note,
      count: countOf(t.id),
    }));

    // 数据库文件大小（含 WAL，VACUUM 前展示，供运维判断是否需要压缩）
    const dbPath = join(cfg.sys.data_dir, 'app.db');
    let dbSizeBytes = 0;
    try { dbSizeBytes = statSync(dbPath).size; } catch { /* 文件不存在则保持 0 */ }

    res.json({ code: 0, data: { tables, db_size_bytes: dbSizeBytes } });
  });

  // 获取最新 N 条已完成任务（SDK Trace tab 默认展示，处理中任务尚无 sdk_trace，无需先检索）
  router.get('/admin/data-tables/task_logs/latest', (_req: Request, res: Response) => {
    const limit = Math.min(parseInt(String(_req.query.limit), 10) || 5, 50);
    const items = taskLogsStore.listLatestCompleted(limit);
    res.json({
      code: 0,
      data: {
        total: items.length,
        items: items.map((task) => ({
          task_id: task.task_id,
          session_id: task.session_id,
          title: task.title ?? extractDisplayValue(cfg, task.request_body),
          path: task.path,
          status: task.status,
          created_at: task.created_at,
          finished_at: task.finished_at,
        })),
      },
    });
  });

  // 按 task_id 查询任务（用于数据管理：先查再导出 sdk_trace）
  // 精确匹配，只返回轻量列（不含 sdk_trace 大字段）；task_id limit 1
  router.get('/admin/data-tables/task_logs/query', (req: Request, res: Response) => {
    const taskId = typeof req.query.task_id === 'string' ? req.query.task_id.trim() : '';
    if (!taskId) {
      res.status(400).json({ code: 1001, message: '必须指定 task_id' });
      return;
    }

    let tasks: TaskLog[] = [];
    const task = taskLogsStore.getLightByTaskId(taskId);
    if (task) tasks = [task];

    if (tasks.length === 0) {
      res.status(404).json({ code: 1001, message: '未找到匹配的任务' });
      return;
    }

    res.json({
      code: 0,
      data: {
        total: tasks.length,
        items: tasks.map((task) => ({
          task_id: task.task_id,
          session_id: task.session_id,
          title: task.title ?? extractDisplayValue(cfg, task.request_body),
          path: task.path,
          status: task.status,
          created_at: task.created_at,
          finished_at: task.finished_at,
        })),
      },
    });
  });

  // 导出单条任务的 sdk_trace 为 <taskid>.json
  router.get('/admin/data-tables/task_logs/:task_id/sdk-trace', (req: Request, res: Response) => {
    const { task_id } = req.params;
    const task = taskLogsStore.get(task_id);
    if (!task) {
      res.status(404).json({ code: 1001, message: '任务不存在' });
      return;
    }
    const sdkTrace = sdkTracesStore.getTraceByTaskId(task_id);
    if (!sdkTrace) {
      res.status(404).json({ code: 1001, message: '该任务无 sdk_trace 数据' });
      return;
    }

    // 过滤 system 类型消息（SDK 内部记账，无业务价值），与前端展示/导出保持一致
    let exportTrace = sdkTrace;
    try {
      const arr = JSON.parse(sdkTrace);
      if (Array.isArray(arr)) {
        const filtered = arr.filter((m) => (m as Record<string, unknown>).type !== 'system');
        if (filtered.length !== arr.length) exportTrace = JSON.stringify(filtered);
      }
    } catch { /* 非 JSON 保持原样导出 */ }

    const filename = `${task_id}.json`;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': Buffer.byteLength(exportTrace),
    });
    res.end(exportTrace);
    log.info({ task_id, traceLen: exportTrace.length }, 'data_task_sdk_trace_exported');
  });

  // ---- 异步导出 task_logs → SQLite db ----

  // 创建导出任务：校验时间范围 → 入库 running → 立即返回 job_id，后台写文件
  router.post('/admin/data-tables/task_logs/export', (req: Request, res: Response) => {
    const { start, end } = (req.body ?? {}) as { start?: string; end?: string };
    if (!start || !end) {
      res.status(400).json({ code: 1001, message: '缺少 start / end 时间参数' });
      return;
    }

    const v = validateExportRange(start, end);
    if (!v.ok || v.startTs === undefined || v.endTs === undefined) {
      res.status(400).json({ code: v.code ?? 1001, message: v.message ?? '参数校验失败' });
      return;
    }

    const exportsDir = join(cfg.sys.data_dir, 'exports');
    try { mkdirSync(exportsDir, { recursive: true }); } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ code: 1001, message: '创建导出目录失败: ' + msg });
      return;
    }

    const dbPath = join(cfg.sys.data_dir, 'app.db');
    const jobId = createExportJob({ startAt: start, endAt: end, startTs: v.startTs, endTs: v.endTs, format: 'sqlite' }, exportsDir, dbPath);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), jobId, start, end, rows: v.count }, 'task_logs_export_created');
    res.json({ code: 0, data: { job_id: jobId, status: 'running', row_count: v.count } });
  });

  // 导出任务列表（手动刷新）
  router.get('/admin/data-tables/task_logs/export/jobs', (_req: Request, res: Response) => {
    const limit = Math.min(parseInt(String(_req.query.limit), 10) || 20, 100);
    const jobs = exportJobsStore.listRecent(limit);
    res.json({
      code: 0,
      data: {
        total: jobs.length,
        items: jobs.map((j) => ({
          job_id: j.id,
          status: j.status,
          format: j.format,
          start_at: j.start_at,
          end_at: j.end_at,
          file_name: j.file_name,
          size_bytes: j.size_bytes,
          row_count: j.row_count,
          error: j.error,
          created_at: j.created_at,
          finished_at: j.finished_at,
        })),
      },
    });
  });

  // 下载导出产物
  router.get('/admin/data-tables/task_logs/export/:job_id/download', (req: Request, res: Response) => {
    const job = exportJobsStore.get(req.params.job_id);
    if (!job) {
      res.status(404).json({ code: 1001, message: '导出任务不存在' });
      return;
    }
    if (job.status !== 'done') {
      res.status(409).json({ code: 1001, message: '导出尚未完成，请刷新后重试' });
      return;
    }
    if (!job.file_path || !existsSync(job.file_path)) {
      res.status(404).json({ code: 1001, message: '导出文件不存在，可能已被清理' });
      return;
    }

    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(job.file_name || 'task_logs.db')}"`);
    const st = statSync(job.file_path);
    res.setHeader('Content-Length', st.size);

    const readStream = createReadStream(job.file_path);
    readStream.on('error', () => {
      if (!res.headersSent) res.status(500).json({ code: 1001, message: '读取导出文件失败' });
    });
    readStream.pipe(res);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), job_id: job.id, file: job.file_name }, 'task_logs_export_downloaded');
  });

  // 删除导出任务（含产物文件）
  router.delete('/admin/data-tables/task_logs/export/:job_id', (req: Request, res: Response) => {
    const job = exportJobsStore.get(req.params.job_id);
    if (!job) {
      res.status(404).json({ code: 1001, message: '导出任务不存在' });
      return;
    }
    if (job.file_path && existsSync(job.file_path)) {
      try { rmSync(job.file_path, { force: true }); } catch { /* 删除失败不阻塞 */ }
    }
    exportJobsStore.remove(job.id);
    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), job_id: job.id }, 'task_logs_export_job_deleted');
    res.json({ code: 0, message: '已删除' });
  });

  // 清空整表数据
  router.delete('/admin/data-tables/:id', (req: Request, res: Response) => {
    const { id } = req.params;
    const table = DATA_TABLES.find((t) => t.id === id);
    if (!table) {
      res.status(404).json({ code: 1001, message: '不支持的表' });
      return;
    }

    const countOf = (tid: string): number => {
      if (tid === 'sessions') return sessionsStore.countAll();
      if (tid === 'task_logs') return taskLogsStore.countAll();
      if (tid === 'sdk_traces') return sdkTracesStore.countAll();
      return 0;
    };

    const before = countOf(id);
    if (before === 0) {
      res.json({ code: 0, message: '表已是空的', deleted: 0 });
      return;
    }

    // sessions 表与 task_logs 表之间存在「会话记录」关联；清空 sessions 时，
    // 其对应的 SDK 工作目录（上下文快照）一并清理，避免残留脏数据。
    let deleted = 0;
    if (id === 'sessions') {
      const sessions = sessionsStore.listAll();
      for (const s of sessions) {
        const workDir = sessionWorkDir(cfg, s.session_id);
        if (existsSync(workDir)) {
          try { rmSync(workDir, { recursive: true, force: true }); } catch { /* 删除失败不阻塞 */ }
        }
      }
      deleted = sessionsStore.clearAll();
    } else if (id === 'task_logs') {
      deleted = taskLogsStore.clearAll();
    } else if (id === 'sdk_traces') {
      deleted = sdkTracesStore.clearAll();
    }

    // 清空后重建 SQLite 自增序列，避免 sqlite_sequence 无限增长
    try {
      const db = getDb();
      db.prepare(`DELETE FROM sqlite_sequence WHERE name = ?`).run(id);
    } catch { /* 无该序列则忽略 */ }

    const cu = getCurrentUser(req);
    log.info({ by: cu?.uname, from_ip: clientIp(req), table: id, deleted }, 'data_table_cleared');
    res.json({ code: 0, message: `已清空 ${deleted} 条记录`, deleted });
  });

  // 压缩数据库（VACUUM）
  router.post('/admin/data-tables/vacuum', (_req: Request, res: Response) => {
    const dbPath = join(cfg.sys.data_dir, 'app.db');
    let beforeSize = 0;
    try { beforeSize = statSync(dbPath).size; } catch { /* */ }

    try {
      const db = getDb();
      db.pragma('journal_mode = DELETE'); // VACUUM 要求 journal_mode 非 WAL
      db.exec('VACUUM');
      db.pragma('journal_mode = WAL');   // 切回 WAL
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error({ by: getCurrentUser(_req)?.uname, from_ip: clientIp(_req), error: msg }, 'vacuum_failed');
      res.status(500).json({ code: 1001, message: '压缩失败: ' + msg });
      return;
    }

    let afterSize = 0;
    try { afterSize = statSync(dbPath).size; } catch { /* */ }

    const shrunk = beforeSize - afterSize;
    const pct = beforeSize > 0 ? ((shrunk / beforeSize) * 100).toFixed(1) : '0';
    const cu = getCurrentUser(_req);
    log.info({ by: cu?.uname, from_ip: clientIp(_req), beforeSize, afterSize, shrunk, pct }, 'vacuum_ok');
    res.json({ code: 0, message: `压缩完成：${fmtSize(beforeSize)} → ${fmtSize(afterSize)}，回收 ${fmtSize(Math.max(0, shrunk))}（${pct}%）` });
  });

  // ---- 缓存管理（仅管理员，前端 tab「缓存管理」） ----

  // 刷新提示词内存缓存：重新扫描 prompts/ 并同步服务目录表，用于异常情况下的兜底
  router.post('/admin/cache/prompt-refresh', (_req: Request, res: Response) => {
    const pfs = rescanPromptsDir();
    syncInterfacesFromPrompts(pfs.map(pf => ({ filename: pf.filename, path: pf.path, name: pf.name, mtimeMs: pf.mtimeMs })));
    const cu = getCurrentUser(_req);
    log.info({ by: cu?.uname, from_ip: clientIp(_req), count: pfs.length }, 'prompt_cache_refreshed');
    res.json({ code: 0, data: { count: pfs.length }, message: '提示词缓存已刷新' });
  });

  // 清空 doc-util 文档解析服务缓存（后端代理转发，避免浏览器直连自签名 HTTPS 跨域）
  router.delete('/admin/cache/doc-util-cache', (req: Request, res: Response) => {
    const baseUrl = promptConfigStore.getPlain('doc.doc_util_url');
    if (!baseUrl) {
      res.status(400).json({ code: 1001, message: '未配置 doc.doc_util_url，无法清空缓存' });
      return;
    }

    let target: URL;
    try {
      target = new URL('/cache/clear', baseUrl.replace(/\/+$/, ''));
    } catch {
      res.status(400).json({ code: 1001, message: 'doc.doc_util_url 配置非法: ' + baseUrl });
      return;
    }

    // doc-util 使用自签名 HTTPS 证书，禁用证书校验（与 Agent 侧 curl -k 一致）
    // Node 原生 http(s).request 默认直连、不读 HTTP_PROXY/HTTPS_PROXY，天然绕过代理
    const doReq = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const fromIp = clientIp(req);
    const cu = getCurrentUser(req);

    const proxyReq = doReq({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'DELETE',
      timeout: 10000,
      ...(target.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
      headers: { Accept: 'application/json' },
    }, (proxyRes) => {
      const chunks: Buffer[] = [];
      proxyRes.on('data', (chunk: Buffer) => chunks.push(chunk));
      proxyRes.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (proxyRes.statusCode === 200) {
          log.info({ by: cu?.uname, from_ip: fromIp, baseUrl, status: proxyRes.statusCode }, 'doc_util_cache_cleared');
          res.json({ code: 0, message: '缓存已清空', upstream: safeParse(body) });
        } else {
          log.warn({ by: cu?.uname, from_ip: fromIp, baseUrl, status: proxyRes.statusCode, body }, 'doc_util_cache_clear_failed');
          res.status(502).json({ code: 1001, message: 'doc-util 返回错误: ' + (proxyRes.statusCode || '未知') });
        }
      });
    });

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('请求 doc-util 超时'));
    });
    proxyReq.on('error', (err) => {
      log.warn({ by: cu?.uname, from_ip: fromIp, baseUrl, error: err.message }, 'doc_util_cache_clear_error');
      res.status(502).json({ code: 1001, message: '请求 doc-util 失败: ' + err.message });
    });
    proxyReq.end();
  });

  return router;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

/** 还原 multer 对中文文件名的 latin1→UTF-8 解码问题。
   *  multer（busboy）解析 multipart 文件名时固定按 latin1 解码，中文等
   *  非 ASCII 字符会变成乱码。此处将 latin1 字节重新按 UTF-8 解码还原。
   *  纯 ASCII 文件名该转换是恒等，无副作用。 */
function decodeUploadFilename(name: string): string {
  if (!name) return name;
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

function safeParse(s: string | null): unknown {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return s; }
}

function extractDisplayValue(cfg: Config, requestBody: string | null): string | null {
  const field = configStore.get('sys.display_field') ?? cfg.sys.display_field ?? '';
  return extractDisplayField(requestBody, field);
}

function detectPrimaryIp(): string {
  const ifaces = networkInterfaces();
  const candidates: string[] = [];
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      if (addr.startsWith('172.') || addr.startsWith('10.') || addr.startsWith('192.168.')) {
        candidates.push(addr);
      } else {
        candidates.unshift(addr);
      }
    }
  }
  return candidates[0] || '127.0.0.1';
}

/** 简单 CSV 行解析，处理引号包裹的列（支持列内逗号） */
function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        result.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
  }
  result.push(current);
  return result;
}

/** 校验 prompt_config key 格式，返回错误信息字符串，合法时返回 null */
function validatePromptConfigKey(key: string): string | null {
  if (!key) return 'key 不能为空';
  if (key.length > 128) return 'key 长度不能超过 128 个字符';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(key)) {
    return 'key 只能包含字母、数字、下划线、点号和连字符，且必须以字母或数字开头';
  }
  if (/^dp_/i.test(key)) return 'key 不能以 DP_ 开头（前缀由系统自动添加）';
  if (/\{\{|\}\}/.test(key)) return 'key 不能包含 {{ 或 }} 占位符标记';
  return null;
}