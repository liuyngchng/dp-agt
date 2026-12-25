/**
 * ONLYOFFICE 在线预览辅助模块
 *
 * 提供：
 *   1. ONLYOFFICE config 对象构建 + HS256 JWT 签名
 *   2. 编辑器 HTML 页面生成
 *   3. 短期下载 token 的签发与校验（供 Document Server 下载工作目录文件）
 *
 * 仅依赖 Node 内建模块，不引入第三方 JWT 库。
 */
import { createHmac, randomBytes, createHash } from 'node:crypto';
import { join } from 'node:path';
import { sanitizeDirName } from './sdk-runner.js';

// ═══════════════════════════════════════════════════════════════
// base64url 编解码
// ═══════════════════════════════════════════════════════════════

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function b64urlDecode(s: string): Buffer {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

// ═══════════════════════════════════════════════════════════════
// HS256 JWT（用于 ONLYOFFICE config 签名）
// ═══════════════════════════════════════════════════════════════

/**
 * 对 payload 做 HS256 JWT 签名，返回三段式 token 字符串。
 * ONLYOFFICE 要求 payload 就是完整的 config 对象（含 document / editorConfig 等键）。
 */
export function signOnlyOfficeJwt(payload: unknown, secret: string): string {
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const claims = b64url(Buffer.from(JSON.stringify(payload)));
  const unsigned = `${header}.${claims}`;
  const sig = b64url(createHmac('sha256', secret).update(unsigned).digest());
  return `${unsigned}.${sig}`;
}

// ═══════════════════════════════════════════════════════════════
// 短期下载 token（供 ONLYOFFICE DS 容器下载工作目录文件）
// ═══════════════════════════════════════════════════════════════

/** 内存中的 OnlyOffice 下载密钥（进程重启后轮换，旧 token 即时失效） */
let downloadSecret = '';

/** 初始化下载密钥（进程启动时调用一次） */
export function initOnlyOfficeDownloadSecret(): string {
  downloadSecret = randomBytes(32).toString('hex');
  return downloadSecret;
}

/** 获取当前下载密钥 */
export function getOnlyOfficeDownloadSecret(): string {
  return downloadSecret;
}

export interface DownloadTokenPayload {
  session_id: string;
  path: string;
  exp: number; // unix ms
  /** 是否为控制面本地 ONLYOFFICE 缓存文件（doc→docx 转换产物），默认 false */
  cache?: boolean;
}

/** 签发短期下载 token（默认 5 分钟有效）。格式：base64url(JSON) . base64url(HMAC-SHA256) */
export function signDownloadToken(payload: Omit<DownloadTokenPayload, 'exp'>, secret: string, ttlMs = 5 * 60 * 1000): string {
  const p: DownloadTokenPayload = { ...payload, exp: Date.now() + ttlMs };
  const body = b64url(Buffer.from(JSON.stringify(p)));
  const sig = b64url(createHmac('sha256', secret).update(body).digest());
  return `${body}.${sig}`;
}

/** 校验下载 token，成功返回 payload，失败返回 null */
export function verifyDownloadToken(token: string, secret: string): DownloadTokenPayload | null {
  const dotIdx = token.lastIndexOf('.');
  if (dotIdx < 0) return null;
  const body = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const expectedSig = b64url(createHmac('sha256', secret).update(body).digest());
  if (sig !== expectedSig) return null;

  try {
    const p = JSON.parse(b64urlDecode(body).toString('utf8')) as DownloadTokenPayload;
    if (typeof p.session_id !== 'string' || typeof p.path !== 'string' || typeof p.exp !== 'number') return null;
    if (Date.now() > p.exp) return null;
    return p;
  } catch {
    return null;
  }
}

/** 计算内容 SHA-256 哈希（十六进制），用于 ONLYOFFICE 缓存文件名 */
export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** ONLYOFFICE 缓存根目录（控制面本地，存 doc→docx 转换产物，供 DS 拉取） */
export function onlyOfficeCacheDir(runtimeDir: string): string {
  return join(runtimeDir, 'onlyoffice-cache');
}

/** 某个 session 的 ONLYOFFICE 缓存子目录 */
export function onlyOfficeSessionCacheDir(runtimeDir: string, sessionId: string): string {
  return join(onlyOfficeCacheDir(runtimeDir), sanitizeDirName(sessionId));
}

/** 缓存文件的相对路径（相对 onlyoffice-cache 根目录），供 download token 定位 */
export function onlyOfficeCacheRelPath(sessionId: string, filename: string): string {
  return `${sanitizeDirName(sessionId)}/${filename}`;
}

// ═══════════════════════════════════════════════════════════════
// ONLYOFFICE 格式探测 + config 构建
// ═══════════════════════════════════════════════════════════════

const ONLYOFFICE_EXTS = new Set([
  'docx', 'doc', 'odt', 'rtf', 'txt', 'html', 'htm', 'epub',
  'xlsx', 'xls', 'ods', 'csv',
  'pptx', 'ppt', 'odp', 'ppsx',
]);

/** 判断文件是否可用 ONLYOFFICE 在线预览 */
export function isOnlyOfficePreviewable(ext: string): boolean {
  return ONLYOFFICE_EXTS.has(ext.toLowerCase());
}

/** 根据扩展名返回 ONLYOFFICE documentType 和 fileType */
function detectFormat(ext: string): { docType: string; fileType: string } {
  switch (ext) {
    case 'docx': return { docType: 'word', fileType: 'docx' };
    case 'doc':  return { docType: 'word', fileType: 'doc' };
    case 'odt':  return { docType: 'word', fileType: 'odt' };
    case 'rtf':  return { docType: 'word', fileType: 'rtf' };
    case 'txt':  return { docType: 'word', fileType: 'txt' };
    case 'html': case 'htm': return { docType: 'word', fileType: 'html' };
    case 'epub': return { docType: 'word', fileType: 'epub' };
    case 'pdf':  return { docType: 'word', fileType: 'pdf' };
    case 'xlsx': return { docType: 'cell', fileType: 'xlsx' };
    case 'xls':  return { docType: 'cell', fileType: 'xls' };
    case 'ods':  return { docType: 'cell', fileType: 'ods' };
    case 'csv':  return { docType: 'cell', fileType: 'csv' };
    case 'pptx': return { docType: 'slide', fileType: 'pptx' };
    case 'ppt':  return { docType: 'slide', fileType: 'ppt' };
    case 'odp':  return { docType: 'slide', fileType: 'odp' };
    case 'ppsx': return { docType: 'slide', fileType: 'ppsx' };
    default:     return { docType: 'word', fileType: ext };
  }
}

/**
 * 构建 ONLYOFFICE editor config 对象（不含 token）。
 * @param downloadUrl Document Server 下载文件的地址（内部地址）
 * @param title 文件名
 * @param ext 扩展名（无点、小写）
 * @param key 文档唯一 key（相同 key 会命中 DS 缓存，用「文件路径 hash + mtime」保证更新后刷新）
 */
export function buildOnlyOfficeConfig(downloadUrl: string, title: string, ext: string, key: string): Record<string, unknown> {
  const { docType, fileType } = detectFormat(ext);
  return {
    document: {
      fileType,
      key,
      title,
      url: downloadUrl,
      permissions: {
        comment: false,
        download: true,
        edit: false,
        print: true,
        review: false,
      },
    },
    documentType: docType,
    editorConfig: {
      mode: 'view',
      lang: 'zh-CN',
    },
    height: '100%',
    width: '100%',
    type: 'desktop',
  };
}

// ═══════════════════════════════════════════════════════════════
// 编辑器 HTML 页面
// ═══════════════════════════════════════════════════════════════

export interface OnlyOfficeHtmlInput {
  /** 代理路径前缀（浏览器同源访问），如 /admin/onlyoffice-proxy。api.js 会据此自动推断 DS 资源地址。 */
  proxyBase: string;
  /** 已签名的完整 config 对象（含 token 字段） */
  config: Record<string, unknown>;
  /** 文档标题（仅用于 <title>） */
  title: string;
}

/** 生成 ONLYOFFICE 编辑器 HTML 页面（view 模式）。
 *  api.js 通过 dp-agt 同源代理路径加载，ONLYOFFICE 会根据 script 的 src 自动推断
 *  后续所有资源（css/js/iframe/接口）都走同一代理路径，浏览器全程只与 dp-agt 同源交互。 */
export function buildOnlyOfficeHtml(input: OnlyOfficeHtmlInput): string {
  const proxyBase = input.proxyBase.replace(/\/+$/, '');
  const apiJs = `${proxyBase}/web-apps/apps/api/documents/api.js`;
  const configJson = JSON.stringify(input.config);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.title)} — 在线预览</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{height:100%;overflow:hidden;background:#f5f5f5}
  #placeholder{width:100%;height:100%}
  #loading{position:absolute;inset:0;z-index:10;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#f5f5f5}
  .spinner{width:42px;height:42px;border:4px solid #d9d9d9;border-top-color:#3b82f6;border-radius:50%;animation:spin .8s linear infinite}
  .loading-text{margin-top:16px;color:#666;font:14px/1.5 sans-serif}
  @keyframes spin{to{transform:rotate(360deg)}}
  #fallback{display:none;padding:48px 24px;text-align:center;color:#999;font-family:sans-serif}
</style>
</head>
<body>
<div id="placeholder"></div>
<div id="loading"><div class="spinner"></div><div class="loading-text">正在加载文档…</div></div>
<div id="fallback">无法加载 ONLYOFFICE 编辑器。请检查 Document Server 是否已启动，或稍后重试。</div>
<script src="${apiJs}"></script>
<script>
(function(){
  var loading = document.getElementById("loading");
  var fallback = document.getElementById("fallback");
  function hideLoading(){
    if (loading) loading.style.display = "none";
  }
  function showFallback(){
    if (loading) loading.style.display = "none";
    document.getElementById("placeholder").style.display = "none";
    if (fallback) fallback.style.display = "block";
  }
  if (typeof DocsAPI === "undefined") {
    showFallback();
    return;
  }
  var editorConfig = ${configJson};
  editorConfig.events = {
    onAppReady: hideLoading,
    onDocumentReady: hideLoading,
    onError: showFallback
  };
  new DocsAPI.DocEditor("placeholder", editorConfig);
})();
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
