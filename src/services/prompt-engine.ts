/**
 * 提示词渲染引擎
 *
 * 提示词来源：prompts/ 目录下的 .md 文件（自动发现，目录结构即访问路径）
 *
 * 映射规则：
 *   prompts/doc/classify.md   →  path = doc/classify
 *   prompts/hr/recruit.md     →  path = hr/recruit
 *
 * 排除规则：
 *   claude-md.md              →  特殊文件，不作为访问路径
 *   sections/                 →  条件段落目录，不作为访问路径
 *   以 _ 开头的文件或目录      →  不作为访问路径
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';

export interface PromptFile {
  filename: string;    // 相对路径，如 doc/classify.md
  path: string;        // 访问路径，如 doc/classify
  name: string;        // 从文件中提取的标题（第一行 #），否则用 filename
  content: string | null;
  mtimeMs: number;     // 文件系统修改时间（Unix 毫秒时间戳），页面「更新时间」以此为准
  absPath: string;     // 磁盘绝对路径，用于缓存命中时对比 mtime 检测磁盘变更（内部字段）
}

const PROMPT_MAP = new Map<string, PromptFile>();

/** 重新扫描 prompts/ 目录，更新 path→file 映射 */
export function rescanPromptsDir(): PromptFile[] {
  PROMPT_MAP.clear();
  const results: PromptFile[] = [];

  const dirs = [
    resolve(process.cwd(), 'prompts'),
    resolve(process.cwd(), 'dist', 'prompts'),
  ];

  for (const baseDir of dirs) {
    if (!existsSync(baseDir)) continue;

    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith('_') || entry === 'sections') continue;
        const full = join(dir, entry);
        const rel = prefix + entry;
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full, rel + '/');
        } else if (st.isFile() && entry.endsWith('.md')) {
          const relPath = rel.replace(/\.md$/, ''); // doc/classify
          const basename = entry.replace(/\.md$/, '');

          // claude-md 不作为访问路径
          if (basename === 'claude-md') continue;

          let name = basename;
          let content: string | null = null;
          try {
            content = readFileSync(full, 'utf8');
            const m = content.match(/^#\s+(.+)/m);
            if (m) name = m[1].trim();
          } catch { /* skip */ }

          const pf: PromptFile = { filename: rel, path: relPath, name, content, mtimeMs: st.mtimeMs, absPath: full };
          PROMPT_MAP.set(relPath, pf);
          results.push(pf);
        }
      }
    };
    walk(baseDir, '');
    break;
  }

  return results;
}

/** 从磁盘重新读取单个提示词文件，更新缓存并返回最新 PromptFile（磁盘变更时兜底同步） */
function reloadPromptFileFromDisk(path: string): PromptFile | null {
  const filename = path + '.md';
  const dirs = [
    resolve(process.cwd(), 'prompts'),
    resolve(process.cwd(), 'dist', 'prompts'),
  ];
  for (const dir of dirs) {
    const full = join(dir, filename);
    if (!existsSync(full)) continue;
    try {
      const st = statSync(full);
      const content = readFileSync(full, 'utf8');
      let name = path.split('/').pop() || path;
      const m = content.match(/^#\s+(.+)/m);
      if (m) name = m[1].trim();
      const pf: PromptFile = {
        filename,
        path,
        name,
        content,
        mtimeMs: st.mtimeMs,
        absPath: full,
      };
      PROMPT_MAP.set(path, pf);
      return pf;
    } catch { /* 读取失败继续尝试下一个目录 */ }
  }
  return null;
}

/** 从 prompts/ 目录读取指定 path 对应的提示词 */
export function loadPromptFromDisk(path: string): string | null {
  // 先从已扫描的 map 中取
  const pf = PROMPT_MAP.get(path);
  if (pf) {
    // mtime 对比：磁盘文件比缓存新（如绕过界面直接改文件）时，重新读磁盘同步缓存
    try {
      const st = statSync(pf.absPath);
      if (st.mtimeMs === pf.mtimeMs && pf.content !== null) {
        return pf.content;
      }
    } catch { /* 文件可能被删除，继续走重读兜底 */ }
    // 磁盘有变更（mtime 变化或缓存内容缺失），重新读取
    const fresh = reloadPromptFileFromDisk(path);
    if (fresh) return fresh.content;
  }

  // 兜底：path 如 "doc/classify" → 文件 "prompts/doc/classify.md"
  return reloadPromptFileFromDisk(path)?.content ?? null;
}

/** 获取所有已发现的 path 列表 */
export function listAllPaths(): string[] {
  return Array.from(PROMPT_MAP.keys());
}

/** 获取所有 PromptFile */
export function listAllPromptFiles(): PromptFile[] {
  return Array.from(PROMPT_MAP.values());
}

/** path → 显示名称 */
export function pathToName(path: string): string {
  const pf = PROMPT_MAP.get(path);
  return pf?.name ?? path;
}

// 从对象中按点号路径取值
export function deepGet(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/** 从请求体快照（JSON 字符串）中按配置字段路径提取展示值；缺失/空 → null */
export function extractDisplayField(requestBody: string | null, fieldPath: string): string | null {
  if (!requestBody || !fieldPath) return null;
  let obj: unknown;
  try { obj = JSON.parse(requestBody); } catch { return null; }
  if (obj === null || typeof obj !== 'object') return null;
  const v = deepGet(obj as Record<string, unknown>, fieldPath);
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/**
 * 渲染提示词，替换 {{request.*}}、{{task_id}} 和 {{agent_store_ns}} 占位符。
 * {{agent_store_ns}} 渲染为接口路径的点号形式（如 doc1/auto → doc1.auto）。
 */
export function renderPrompt(template: string, requestBody: Record<string, unknown>, taskId?: string, interfacePath?: string): string {
  let result = template;
  if (taskId) {
    result = result.replace(/\{\{task_id\}\}/g, taskId);
  }
  if (interfacePath) {
    const ns = interfacePath.replace(/\//g, '.');
    result = result.replace(/\{\{agent_store_ns\}\}/g, ns);
  }
  return result.replace(
    /\{\{(request\.[^}]+)\}\}/g,
    (_match: string, path: string) => {
      const fieldPath = path.replace(/^request\./, '');
      let value: unknown;
      if (fieldPath === 'body') {
        value = requestBody;
      } else {
        value = deepGet(requestBody, fieldPath);
      }
      if (value === undefined || value === null) return '';
      if (typeof value === 'string') return value;
      return JSON.stringify(value, null, 2);
    }
  );
}