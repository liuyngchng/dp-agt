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
