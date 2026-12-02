/**
 * 登录防爆破中间件（单实例内存态）
 *
 * 三档防护，全部基于进程内 Map（符合 dp-agt 单实例部署，见 memory：dp-agt-single-instance）：
 *
 *   第一档 — 账号/IP 双维度失败计数 + 阶梯锁定：
 *           连续失败达 MAX_FAILS 次后锁定，锁定时长按连续触发次数逐级上升
 *           （15min / 30min / 60min / 2h / 4h，封顶 4h）。
 *           距上次失败超过 DECAY_MS 无攻击 → 锁定档位降回第 1 档。
 *           锁定期间直接 429，不再做 bcrypt 比较（省算力，防 CPU 耗尽型 DoS）。
 *
 *   第二档 — 登录接口 IP 级全局限流：
 *           同一 IP 每 RATE_WINDOW_MS 内最多 RATE_MAX 次登录请求，超出即 429。
 *
 *   第三档 — 指数退避（锁定前的软拒绝）：
 *           失败后，下一次对该账号/IP 的尝试在退避期内直接 429 + Retry-After，
 *           退避时长 2^failCount 秒、上限 BACKOFF_MAX_MS，拖慢自动化爆破。
 *
 * 阈值均为常量（非可配置），按需改这里即可。
 * 注意：计数是内存态，容器重启即清零；对这套内网单实例部署可接受。
 */
import type { Request, Response, NextFunction } from 'express';
import { getLogger } from '../logger.js';

const log = getLogger();

// ── 阈值常量 ──────────────────────────────────────────────
const MAX_FAILS = 5;                              // 连续失败多少次后触发锁定
const FAIL_WINDOW_MS = 10 * 60 * 1000;            // 失败计数滑动窗口（10 分钟）
// 阶梯锁定时长：第 1~5 档，连续触发锁定逐级上升，封顶 4h。
const LOCK_STEPS_MS = [
  15 * 60 * 1000,     // 第 1 档：15 分钟
  30 * 60 * 1000,     // 第 2 档：30 分钟
  60 * 60 * 1000,     // 第 3 档：60 分钟
  2 * 60 * 60 * 1000, // 第 4 档：2 小时
  4 * 60 * 60 * 1000, // 第 5 档：4 小时
];
// 无攻击降级窗口：距上次失败超过该时长，锁定档位降回第 1 档。
// 24h 意味着「几天后再错」不算连续（已降回），而持续攻击（锁定结束即继续）不会降级。
const DECAY_MS = 24 * 60 * 60 * 1000;
const RATE_MAX = 10;                              // 每 IP 每分钟最大登录请求数
const RATE_WINDOW_MS = 60 * 1000;                 // 限流窗口（1 分钟）
const BACKOFF_BASE_MS = 1000;                     // 退避基数（1 秒）
const BACKOFF_MAX_MS = 30 * 1000;                 // 退避上限（30 秒）

// ── 内存态 ──────────────────────────────────────────────
interface FailEntry {
  count: number;        // 窗口内累计失败次数
  windowStart: number;  // 当前失败计数窗口起点（Unix 毫秒）
  lastFailTs: number;   // 最近一次失败时间
  lockedUntil: number;  // 锁定截止时间，0 表示未锁定
  lockLevel: number;    // 锁定档位 0..5（0 = 未锁定过/已降级）
}

interface RateEntry {
  windowStart: number;  // 限流窗口起点
  count: number;        // 窗口内请求数
}

const accountFails = new Map<string, FailEntry>();
const ipFails = new Map<string, FailEntry>();
const ipRate = new Map<string, RateEntry>();

/** 客户端 IP
 *
 * 当前部署拓扑（用户 → 内网 IP / VPN → 内网服务器 → dp-agt）下，dp-agt 前面
 * 没有任何 nginx 之类的反向代理，socket 对端地址就是真实客户端：
 *   - 内网直连用户 → 其内网 IP；
 *   - VPN 用户     → VPN 分配的私网 IP（仍能区分不同用户）。
 *
 * 因此这里只取 socket 对端地址，**不信任 X-Forwarded-For**——没有代理在合法地
 * 填充该头，客户端自行携带的 XFF 只能用于伪造来源，采信反而会被绕过按 IP 的限流/锁定。
 *
 * 若将来在 dp-agt 前增加反向代理，需在此处改为「仅采信来自可信代理的 XFF 最左项」。
 */
export function clientIp(req: Request): string {
  return normalizeIp(req.socket?.remoteAddress || '') || 'unknown';
}

/** 规范化 IP：剥离 IPv4-mapped IPv6 前缀（::ffff:1.2.3.4 → 1.2.3.4），统一小写 */
function normalizeIp(ip: string): string {
  const s = ip.trim().toLowerCase();
  if (s.startsWith('::ffff:')) return s.slice(7);
  return s;
}

/** 退避时长：2^failCount 秒，上限 BACKOFF_MAX_MS */
function backoffMs(failCount: number): number {
  if (failCount <= 0) return 0;
  return Math.min(BACKOFF_BASE_MS * Math.pow(2, failCount - 1), BACKOFF_MAX_MS);
}

/** 判定并清理滑动窗口内的失败计数；同时按 DECAY_MS 衰减锁定档位 */
function touchFail(entry: FailEntry | undefined, now: number): FailEntry | null {
  if (!entry) return null;
  if (now - entry.windowStart >= FAIL_WINDOW_MS) return null; // 窗口过期，重置
  // 无攻击衰减：距上次失败超过 DECAY_MS，锁定档位降回第 1 档
  if (entry.lockLevel > 0 && now - entry.lastFailTs >= DECAY_MS) {
    entry.lockLevel = 0;
  }
  return entry;
}

/** 按锁定档位取锁定时长（封顶 LOCK_STEPS_MS 最后一级） */
function lockDuration(level: number): number {
  const idx = Math.max(0, Math.min(level, LOCK_STEPS_MS.length - 1));
  return LOCK_STEPS_MS[idx];
}

/** 判定并清理限流窗口 */
function touchRate(entry: RateEntry | undefined, now: number): RateEntry | null {
  if (!entry) return null;
  if (now - entry.windowStart >= RATE_WINDOW_MS) return null;
  return entry;
}

/** 记录一次登录失败（账号 + IP 双维度），达到阈值则按阶梯档位锁定 */
export function recordLoginFailure(username: string | undefined, ip: string): void {
  const now = Date.now();

  if (username) {
    let e = touchFail(accountFails.get(username), now);
    if (!e) e = { count: 0, windowStart: now, lastFailTs: 0, lockedUntil: 0, lockLevel: 0 };
    e.count++;
    e.lastFailTs = now;
    if (e.count >= MAX_FAILS) {
      // 连续触发锁定 → 档位 +1（封顶），锁定本次时长为该档位
      e.lockLevel = Math.min(e.lockLevel + 1, LOCK_STEPS_MS.length);
      e.lockedUntil = now + lockDuration(e.lockLevel - 1);
      log.warn({ username, ip, fails: e.count, lockLevel: e.lockLevel }, 'auth_login_account_locked');
    }
    accountFails.set(username, e);
  }

  let ie = touchFail(ipFails.get(ip), now);
  if (!ie) ie = { count: 0, windowStart: now, lastFailTs: 0, lockedUntil: 0, lockLevel: 0 };
  ie.count++;
  ie.lastFailTs = now;
  if (ie.count >= MAX_FAILS) {
    ie.lockLevel = Math.min(ie.lockLevel + 1, LOCK_STEPS_MS.length);
    ie.lockedUntil = now + lockDuration(ie.lockLevel - 1);
    log.warn({ ip, fails: ie.count, lockLevel: ie.lockLevel }, 'auth_login_ip_locked');
  }
  ipFails.set(ip, ie);
}

/** 登录成功后清除对应账号与 IP 的失败计数 */
export function recordLoginSuccess(username: string | undefined, ip: string): void {
  if (username) accountFails.delete(username);
  ipFails.delete(ip);
}

/**
 * 登录预检中间件（挂在 POST /api/login 路由上）。
 * 依次检查：账号/IP 锁定 → 指数退避 → IP 全局限流；通过则放行并计数。
 */
export function loginGuard(req: Request, res: Response, next: NextFunction): void {
  const now = Date.now();
  const ip = clientIp(req);
  const username = (req.body as Record<string, unknown> | undefined)?.user_name as string | undefined;

  // 1) 账号/IP 锁定（第一档）
  if (username) {
    const ae = touchFail(accountFails.get(username), now);
    if (ae && ae.lockedUntil > now) {
      const sec = Math.ceil((ae.lockedUntil - now) / 1000);
      sendBlocked(res, sec, '账号已锁定，请稍后再试');
      return;
    }
  }
  const ie = touchFail(ipFails.get(ip), now);
  if (ie && ie.lockedUntil > now) {
    const sec = Math.ceil((ie.lockedUntil - now) / 1000);
    sendBlocked(res, sec, '尝试次数过多，IP 已锁定，请稍后再试');
    return;
  }

  // 2) 指数退避（第三档）：锁定前，距上次失败不足退避期则软拒绝
  const backoffA = username ? touchFail(accountFails.get(username), now) : null;
  const backoffB = touchFail(ipFails.get(ip), now);
  const lastFail = Math.max(
    backoffA?.lastFailTs ?? 0,
    backoffB?.lastFailTs ?? 0,
  );
  const maxFails = Math.max(backoffA?.count ?? 0, backoffB?.count ?? 0);
  const wait = backoffMs(maxFails);
  if (lastFail > 0 && wait > 0 && now - lastFail < wait) {
    const sec = Math.ceil((wait - (now - lastFail)) / 1000);
    sendBlocked(res, sec, '尝试过于频繁，请稍后再试');
    return;
  }

  // 3) IP 全局限流（第二档）
  let rate = touchRate(ipRate.get(ip), now);
  if (!rate) rate = { windowStart: now, count: 0 };
  rate.count++;
  ipRate.set(ip, rate);
  if (rate.count > RATE_MAX) {
    const sec = Math.ceil((rate.windowStart + RATE_WINDOW_MS - now) / 1000);
    sendBlocked(res, sec, '登录请求过于频繁，请稍后再试');
    return;
  }

  next();
}

function sendBlocked(res: Response, retryAfterSec: number, message: string): void {
  res.setHeader('Retry-After', String(Math.max(1, retryAfterSec)));
  res.status(429).json({ error: message });
}

// ── 定期清理过期条目，避免 Map 无限增长（unref 不阻止进程退出） ──
const CLEANUP_MS = 5 * 60 * 1000;
// 最长锁定时长（第 5 档）用于清理判定
const MAX_LOCK_MS = LOCK_STEPS_MS[LOCK_STEPS_MS.length - 1];
function cleanup(): void {
  const now = Date.now();
  for (const [k, e] of accountFails) {
    if (now - e.lastFailTs >= MAX_LOCK_MS + FAIL_WINDOW_MS + DECAY_MS) accountFails.delete(k);
  }
  for (const [k, e] of ipFails) {
    if (now - e.lastFailTs >= MAX_LOCK_MS + FAIL_WINDOW_MS + DECAY_MS) ipFails.delete(k);
  }
  for (const [k, e] of ipRate) {
    if (now - e.windowStart >= RATE_WINDOW_MS) ipRate.delete(k);
  }
}
const cleanupTimer = setInterval(cleanup, CLEANUP_MS);
cleanupTimer.unref();
