/**
 * Agent 数据共享路由（/api/store/*）— 供 Agent 在任务中通过 curl 读写的跨任务持久化 KV
 *
 * 控制面是唯一权威源，多 runner 天然一致。Agent 实际跑在 runner 上，
 * 通过对外的 curl 读写本接口；鉴权走独立 Bearer token。
 *
 * 接口：
 *   POST   /api/store/set         body: { ns, key, value }
 *   GET    /api/store/get?ns=...&key=...
 *   GET    /api/store/list?ns=...  （仅返回 key 列表，不含 value）
 *   DELETE /api/store/delete?ns=...&key=...
 *
 * ns 采用"接口路径"命名（如 doc1.auto），由提示词作者约定；
 * Agent 的默认 ns 已注入为环境变量 $DP_AGENT_STORE_NS。
 */
import { Router, Request, Response } from 'express';
import { agentStore, setRetentionDays } from '../services/agent-store.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { promptConfigStore } from '../store.js';
import { getLogger } from '../logger.js';
import type { Config } from '../config.js';

const log = getLogger();

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 从 X-Api-Key 或 Authorization: Bearer 中提取 token */
function extractToken(req: Request): string | null {
  const apiKey = req.headers['x-api-key'] as string | undefined;
  if (apiKey) return apiKey;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) return authHeader.slice(7);
  return null;
}

/** 验证请求 token 是否匹配 prompt_config 中存储的 store_token */
function verifyStoreToken(req: Request): boolean {
  const tokenPlain = promptConfigStore.getPlain('agent_store.api_token');
  if (!tokenPlain) return false;
  const token = extractToken(req);
  if (!token) return false;
  const providedHash = hashToken(token);
  const expectedHash = hashToken(tokenPlain);
  try {
    return timingSafeEqual(Buffer.from(providedHash, 'hex'), Buffer.from(expectedHash, 'hex'));
  } catch {
    return false;
  }
}

/** 校验并规范化 value：支持纯文本字符串，或 JSON（对象/数组直接传，字符串可显式声明 value_type=json）。
 *  返回 { value, valueType } 或错误信息字符串。 */
function normalizeValue(rawValue: unknown, rawType: unknown): { value: string; valueType: 'text' | 'json' } | string {
  // 对象/数组 → 直接按 JSON 存
  if (rawValue !== null && typeof rawValue === 'object') {
    const json = JSON.stringify(rawValue);
    if (Buffer.byteLength(json, 'utf8') > 100 * 1024) return 'value 超过 100KB 上限';
    return { value: json, valueType: 'json' };
  }

  // 字符串
  if (typeof rawValue !== 'string') return 'value 必须是字符串或 JSON 对象';
  if (Buffer.byteLength(rawValue, 'utf8') > 100 * 1024) return 'value 超过 100KB 上限';

  const type = rawType === 'json' ? 'json' : 'text';
  if (type === 'json') {
    try {
      JSON.parse(rawValue);
    } catch {
      return 'value_type=json 时 value 必须是合法 JSON 字符串';
    }
  }
  return { value: rawValue, valueType: type };
}

/** 验证 ns / key 是合法标识符（防止路径穿越、SQL 注入） */
function validateIdentifier(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return '参数不能为空';
  if (v.length > 256) return '参数超过 256 字符上限';
  if (!/^[\w.\-/]+$/.test(v)) return '参数包含非法字符，仅允许字母、数字、下划线、点号、连字符、斜线';
  return null;
}

export function createAgentStoreRouter(cfg: Config): Router {
  const router = Router();
  setRetentionDays(cfg.sys.agent_store_retention_days);

  // 鉴权中间件
  router.use((req: Request, res: Response, next: () => void) => {
    if (!verifyStoreToken(req)) {
      res.status(401).json({ code: 1003, message: 'Unauthorized' });
      return;
    }
    next();
  });

  // POST /api/store/set
  router.post('/set', (req: Request, res: Response) => {
    const { ns: rawNs, key: rawKey, value, value_type: rawType } = (req.body ?? {}) as Record<string, unknown>;

    const nsErr = validateIdentifier(rawNs);
    if (nsErr) { res.status(400).json({ code: 1001, message: 'ns: ' + nsErr }); return; }
    const keyErr = validateIdentifier(rawKey);
    if (keyErr) { res.status(400).json({ code: 1001, message: 'key: ' + keyErr }); return; }
    const norm = normalizeValue(value, rawType);
    if (typeof norm === 'string') { res.status(400).json({ code: 1001, message: 'value: ' + norm }); return; }

    const ns = rawNs as string;
    const k = rawKey as string;
    const entry = agentStore.set(cfg.sys.data_dir, ns, k, norm.value, norm.valueType);

    log.info({ ns, key: k, valueType: norm.valueType, valueLen: Buffer.byteLength(norm.value, 'utf8') }, 'agent_store_set');
    res.json({ code: 0, data: { ns: entry.ns, key: entry.key, value_type: entry.value_type, updated_at: entry.updated_at } });
  });

  // GET /api/store/get?ns=...&key=...
  router.get('/get', (req: Request, res: Response) => {
    const rawNs = req.query.ns;
    const rawKey = req.query.key;
    const nsErr = validateIdentifier(rawNs);
    if (nsErr) { res.status(400).json({ code: 1001, message: 'ns: ' + nsErr }); return; }
    const keyErr = validateIdentifier(rawKey);
    if (keyErr) { res.status(400).json({ code: 1001, message: 'key: ' + keyErr }); return; }

    const entry = agentStore.get(cfg.sys.data_dir, rawNs as string, rawKey as string);
    if (!entry) {
      res.status(404).json({ code: 1001, message: '数据不存在: ' + rawNs + '/' + rawKey });
      return;
    }
    res.json({ code: 0, data: { ns: entry.ns, key: entry.key, value: entry.value, value_type: entry.value_type, updated_at: entry.updated_at } });
  });

  // GET /api/store/list?ns=...
  router.get('/list', (req: Request, res: Response) => {
    const rawNs = req.query.ns;
    const nsErr = validateIdentifier(rawNs);
    if (nsErr) { res.status(400).json({ code: 1001, message: 'ns: ' + nsErr }); return; }

    const items = agentStore.list(cfg.sys.data_dir, rawNs as string);
    res.json({ code: 0, data: { ns: rawNs, items, count: items.length } });
  });

  // DELETE /api/store/delete?ns=...&key=...
  router.delete('/delete', (req: Request, res: Response) => {
    const rawNs = req.query.ns;
    const rawKey = req.query.key;
    const nsErr = validateIdentifier(rawNs);
    if (nsErr) { res.status(400).json({ code: 1001, message: 'ns: ' + nsErr }); return; }
    const keyErr = validateIdentifier(rawKey);
    if (keyErr) { res.status(400).json({ code: 1001, message: 'key: ' + keyErr }); return; }

    const ok = agentStore.delete(cfg.sys.data_dir, rawNs as string, rawKey as string);
    log.info({ ns: rawNs, key: rawKey, deleted: ok }, 'agent_store_delete');
    res.json({ code: 0, data: { deleted: ok } });
  });

  return router;
}