/**
 * ONLYOFFICE 内部下载服务器（仅为 Document Server 提供文件下载）
 *
 * 这是一个独立的 HTTP 服务器（非 HTTPS），仅供 llm_net 内部使用。
 * Document Server 通过此端口拉取工作目录文件，无需 cookie 认证，
 * 改用短期下载 token（默认 5 分钟有效）。
 */
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { URL } from 'node:url';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { getLogger } from '../logger.js';
import { sessionsStore } from '../store.js';
import { verifyDownloadToken, getOnlyOfficeDownloadSecret, onlyOfficeCacheDir } from './onlyoffice-helper.js';
import { sanitizeDirName } from './sdk-runner.js';
import { getRunnerHttpConfig, getRunnerById } from './dispatcher.js';
import { extOf } from './file-preview.js';
import type { Config } from '../config.js';

const log = getLogger();

function buildRunnerProxyTarget(addr: string, path: string): { protocol: 'http:' | 'https:'; hostname: string; port: number; path: string } {
  const url = new URL(addr + path);
  return {
    protocol: url.protocol as 'http:' | 'https:',
    hostname: url.hostname,
    port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
    path: url.pathname + url.search,
  };
}

function resolveSessionRunnerAddr(session: { runner_id: string | null } | undefined): string | null {
  if (!session?.runner_id) return null;
  const runner = getRunnerById(session.runner_id);
  if (!runner || runner.status !== 'up') return null;
  return runner.addr;
}

function downloadFromRunner(runnerAddr: string, path: string): Promise<Buffer> {
  const { protocol, hostname, port } = buildRunnerProxyTarget(runnerAddr, path);
  const doReq = protocol === 'https:' ? httpsRequest : httpRequest;
  const httpCfg = getRunnerHttpConfig();

  return new Promise<Buffer>((resolve, reject) => {
    const headers: Record<string, string> = { Accept: 'application/octet-stream' };
    if (httpCfg.token) headers['Authorization'] = 'Bearer ' + httpCfg.token;

    const req = doReq({
      protocol, hostname, port, path, method: 'GET', headers,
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

/** 启动 ONLYOFFICE 内部下载服务器（HTTP，仅 llm_net 内部可达）。返回 server 或 null（端口未配置）。 */
export function startOnlyOfficeDownloadServer(cfg: Config, port: number): ReturnType<typeof createServer> | null {
  // 端口非法或未配置时直接禁用，绝不阻塞主服务启动
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    log.warn({ port }, 'onlyoffice_download_disabled_invalid_port');
    return null;
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // 全线 try/catch：此服务完全可选，任何意外异常都不应导致主进程崩溃
    try {
    if (req.method !== 'GET') {
      res.writeHead(405).end('method not allowed');
      return;
    }

    const url = new URL(req.url || '/', 'http://localhost');
    const token = url.searchParams.get('token');

    if (!token) {
      res.writeHead(400).end('missing token');
      return;
    }

    const payload = verifyDownloadToken(token, getOnlyOfficeDownloadSecret());
    if (!payload) {
      log.warn({ token: token.slice(0, 12) + '...' }, 'onlyoffice_download_token_invalid');
      res.writeHead(401).end('invalid or expired token');
      return;
    }

    const { session_id, path: relPath, cache: isCache } = payload;
    const session = sessionsStore.get(session_id);
    if (!session) {
      res.writeHead(404).end('session not found');
      return;
    }

    let fileBuf: Buffer;
    const fileName = relPath.split('/').pop() || 'download';

    // ── 缓存文件（doc→docx 转换产物）：直接从控制面本地 onlyoffice-cache 读 ──
    if (isCache) {
      const cacheRoot = onlyOfficeCacheDir(cfg.sys.runtime_dir);
      const cacheAbs = join(cacheRoot, relPath);
      if (!cacheAbs.startsWith(cacheRoot + '/') && cacheAbs !== cacheRoot) {
        res.writeHead(403).end('path traversal denied');
        return;
      }
      if (!existsSync(cacheAbs) || lstatSync(cacheAbs).isDirectory()) {
        res.writeHead(404).end('cache file not found');
        return;
      }
      try {
        fileBuf = readFileSync(cacheAbs);
      } catch {
        res.writeHead(500).end('read cache error');
        return;
      }
      log.info({ sessionId: session_id, path: relPath, size: fileBuf.length, cache: true }, 'onlyoffice_download_served');
    } else {
      const runnerAddr = resolveSessionRunnerAddr(session);
      if (runnerAddr) {
        try {
          fileBuf = await downloadFromRunner(runnerAddr,
            `/session/${encodeURIComponent(session.session_id)}/file-download?path=${encodeURIComponent(relPath)}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn({ sessionId: session_id, path: relPath, error: msg }, 'onlyoffice_download_runner_failed');
          res.writeHead(502).end('从 runner 读取文件失败');
          return;
        }
      } else {
        const workDir = join(cfg.sys.runtime_dir, 'tasks', sanitizeDirName(session.session_id));
        const fullPath = join(workDir, relPath);

        // 防止路径穿越
        if (!fullPath.startsWith(workDir + '/') && fullPath !== workDir) {
          res.writeHead(403).end('path traversal denied');
          return;
        }
        if (!existsSync(fullPath) || lstatSync(fullPath).isDirectory()) {
          res.writeHead(404).end('file not found');
          return;
        }

        try {
          fileBuf = readFileSync(fullPath);
        } catch {
          res.writeHead(500).end('read error');
          return;
        }
      }
      log.info({ sessionId: session_id, path: relPath, size: fileBuf.length, cache: false }, 'onlyoffice_download_served');
    }

    const contentType = contentTypeForExt(extOf(fileName));

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': fileBuf.length,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Access-Control-Allow-Origin': '*',
    });
    res.end(fileBuf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ error: msg }, 'onlyoffice_download_unexpected_error');
      if (!res.headersSent) res.writeHead(500).end('internal error');
      else res.end();
    }
  });

  server.on('error', (err) => {
    log.warn({ port, error: String(err) }, 'onlyoffice_download_server_error');
  });

  try {
    // 显式监听 0.0.0.0（IPv4）：Node 默认 listen(port) 会优先绑定 IPv6 ::，
    // 而 DS 容器通过 llm_net 的 IPv4 地址访问，绑定 :: 会导致连接被拒。
    server.listen(port, '0.0.0.0', () => {
      log.info({ port }, 'onlyoffice_download_server_started');
    });
  } catch (err) {
    log.warn({ port, error: String(err) }, 'onlyoffice_download_server_listen_failed');
  }

  return server;
}

function contentTypeForExt(ext: string): string {
  const map: Record<string, string> = {
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    doc: 'application/msword',
    odt: 'application/vnd.oasis.opendocument.text',
    rtf: 'application/rtf',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    csv: 'text/csv',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ppt: 'application/vnd.ms-powerpoint',
    odp: 'application/vnd.oasis.opendocument.presentation',
    ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
    pdf: 'application/pdf',
    txt: 'text/plain',
    html: 'text/html',
    htm: 'text/html',
    epub: 'application/epub+zip',
  };
  return map[ext] || 'application/octet-stream';
}
