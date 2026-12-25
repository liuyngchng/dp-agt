/**
 * 会话工作目录文件预览：判定文件可预览类型 + 图片 MIME 映射。
 * 控制面（admin.ts）与 runner（index.ts）共用，保证两处行为一致。
 */

export type PreviewKind = 'image' | 'text' | 'docx' | 'pdf' | null;

/** 预览大小上限：超过则拒绝预览，提示下载。图片会转 base64（约 +33%），需留出余量。 */
export const PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

/** 可文本预览的扩展名（无点、小写） */
const TEXT_EXTS = new Set([
  'md', 'txt', 'json', 'yml', 'yaml', 'log', 'csv', 'tsv',
  'html', 'htm', 'xml', 'js', 'ts', 'jsx', 'tsx', 'css', 'scss', 'less',
  'sh', 'bat', 'py', 'java', 'c', 'cpp', 'h', 'go', 'rs', 'sql',
  'toml', 'ini', 'env', 'conf', 'properties',
]);

/** 可图片预览的扩展名（无点、小写） */
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico']);

/** 需转 PDF 后预览的 Word 文档扩展名（无点、小写） */
const WORD_EXTS = new Set(['docx', 'doc']);

/** PDF 扩展名（无点、小写） */
const PDF_EXTS = new Set(['pdf']);

/** 图片扩展名 → MIME（供 data URL 内联） */
export const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};

export function extOf(name: string): string {
  const idx = name.lastIndexOf('.');
  if (idx < 0 || idx === name.length - 1) return '';
  return name.slice(idx + 1).toLowerCase();
}

/** 判断文件可预览类型；不可预览返回 null */
export function previewKindForName(name: string): PreviewKind {
  const ext = extOf(name);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (TEXT_EXTS.has(ext)) return 'text';
  if (WORD_EXTS.has(ext)) return 'docx';
  if (PDF_EXTS.has(ext)) return 'pdf';
  return null;
}

/** 是否可在弹窗内预览（图片或文本） */
export function isPreviewableName(name: string): boolean {
  return previewKindForName(name) !== null;
}

// ═══════════════════════════════════════════════════════════════
// Word 文档真实格式探测（magic number）
// 业务里 .doc/.docx 扩展名不可信（.doc 可能是 docx，反之亦然），
// 必须读文件头判断真实格式，再决定走 LibreOffice 转 PDF 还是 ONLYOFFICE。
// ═══════════════════════════════════════════════════════════════

/** Word 文档真实格式 */
export type WordRealFormat = 'doc' | 'docx' | 'unknown';

/**
 * 根据文件头 magic number 判断 Word 文档真实格式。
 * - .docx（OOXML）是 zip 包：文件头以 PK\x03\x04 或 PK\x05\x06 或 PK\x07\x08 开头
 * - .doc（OLE2 复合文档）：文件头 8 字节固定为 D0 CF 11 E0 A1 B1 1A E1
 * 仅需前 8 字节即可可靠区分，无需读整个文件。
 */
export function detectWordRealFormat(buf: Buffer): WordRealFormat {
  if (!buf || buf.length < 8) return 'unknown';

  // OLE2 复合文档（老 .doc）
  if (
    buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0 &&
    buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1
  ) {
    return 'doc';
  }

  // OOXML（.docx 本质是 zip）：PK\x03\x04（空 zip 是 PK\x05\x06 或 PK\x07\x08）
  if (
    (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) ||
    (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x05 && buf[3] === 0x06) ||
    (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x07 && buf[3] === 0x08)
  ) {
    return 'docx';
  }

  return 'unknown';
}

