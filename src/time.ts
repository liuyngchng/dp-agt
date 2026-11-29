// ============================================================
// 时间工具
//
// 约定：
//   - 数据库 *_at 列存人可直接读的本地时间字符串：YYYY-MM-DD HH:MM:ss.SSS
//   - 数据库 *_ts 列存 Unix 毫秒时间戳（整数），用于范围检索
// ============================================================

/** 把 Date / 毫秒时间戳 格式化为本地可读字符串 YYYY-MM-DD HH:MM:ss.SSS */
export function fmtLocalTs(d: Date | number): string {
  const date = typeof d === 'number' ? new Date(d) : d;
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    date.getFullYear() + '-' +
    p(date.getMonth() + 1) + '-' +
    p(date.getDate()) + ' ' +
    p(date.getHours()) + ':' +
    p(date.getMinutes()) + ':' +
    p(date.getSeconds()) + '.' +
    String(date.getMilliseconds()).padStart(3, '0')
  );
}

/** 当前时间：本地可读字符串 */
export function nowReadable(): string {
  return fmtLocalTs(Date.now());
}

/** 当前时间：Unix 毫秒时间戳 */
export function nowTs(): number {
  return Date.now();
}

/**
 * 把本地可读时间字符串解析为 Unix 毫秒时间戳。
 * 接受 `YYYY-MM-DD HH:MM:ss` 与 `YYYY-MM-DD HH:MM:ss.SSS`（也兼容 `T` 分隔的 ISO 形式）。
 * 解析失败返回 NaN。
 */
export function parseLocalTs(s: string): number {
  if (!s) return NaN;
  const t = s.trim().replace('T', ' ');
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!m) return NaN;
  const [, y, mo, d, h, mi, sec, ms] = m;
  const date = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(sec),
    ms ? Number(ms.padEnd(3, '0')) : 0
  );
  return date.getTime();
}
