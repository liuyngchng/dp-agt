// Module: sessions.js — 会话管理 — 会话列表/工作目录浏览/PDF预览/deleteSession
// ============================================================


// ==============================
// 会话管理
// ==============================
const SESSIONS_PAGE_SIZE = 10;
let _sessionsPage = 1;
let _sessionsTotal = 0;

async function loadSessions(page = 1) {
    _sessionsPage = page;
    const tbody = document.getElementById('sessionsTbody');
    if (!tbody) return;
    setTableLoading('sessionsTableWrap', true);
    try {
        const taskId = (document.getElementById('sessionsTaskId')?.value || '').trim();
        const params = new URLSearchParams();
        params.set('page', page);
        params.set('page_size', SESSIONS_PAGE_SIZE);
        if (taskId) params.set('task_id', taskId);
        const r = await fetch(API + '/sessions?' + params.toString());
        const j = await r.json();
        if (j.code !== 0) { toast(j.message || '查询失败', 'error'); return; }
        const data = j.data || {};
        const list = Array.isArray(data.items) ? data.items : [];
        _sessionsTotal = data.total || 0;
        renderSessionsPage(list);
    } catch (e) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#e53e3e;padding:24px;">加载失败</td></tr>';
        document.getElementById('sessionsPager').innerHTML = '';
    } finally {
        setTableLoading('sessionsTableWrap', false);
    }
}

function resetSessionFilter() {
    const input = document.getElementById('sessionsTaskId');
    if (input) input.value = '';
    loadSessions(1);
}

function renderSessionsPage(list) {
    const tbody = document.getElementById('sessionsTbody');
    const total = _sessionsTotal;
    const totalPages = Math.max(1, Math.ceil(total / SESSIONS_PAGE_SIZE));
    if (total === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#999;padding:24px;">暂无会话</td></tr>';
        document.getElementById('sessionsPager').innerHTML = '';
        return;
    }
    const start = (_sessionsPage - 1) * SESSIONS_PAGE_SIZE;
    tbody.innerHTML = list.map((s, i) => {
        const sid = s.session_id || '';
        const isActive = s.status === 'active';
        // 已关闭会话：续聊 / 删除按钮置灰禁用；时间线按钮仍可查看历史记录
        const chatBtn = isActive
            ? `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="event.stopPropagation();openChat('${escHtml(sid)}')" title="进入会话" style="margin-right:4px;"><i class="fas fa-comment-dots"></i></button>`
            : `<button class="cfg-btn-sm cfg-btn-icon" disabled title="会话已关闭，无法续聊" style="margin-right:4px;"><i class="fas fa-comment-dots"></i></button>`;
        const delBtn = isActive
            ? `<button class="cfg-btn-danger-sm" onclick="event.stopPropagation();deleteSession('${escHtml(sid)}')" title="删除会话"><i class="fas fa-trash-alt"></i></button>`
            : `<button class="cfg-btn-danger-sm" disabled title="会话已关闭" style="opacity:0.45;cursor:not-allowed;"><i class="fas fa-trash-alt"></i></button>`;
        const filesBtn = `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="event.stopPropagation();openSessionFiles('${escHtml(sid)}')" title="工作目录" style="margin-right:4px;"><i class="fas fa-folder-open"></i></button>`;
        return `<tr>
            <td class="col-seq">${start + i + 1}</td>
            <td>${escHtml(sid)}</td>
            <td>${isActive ? statusDot('#2e7d32', '活跃') : statusDot('#9e9e9e', '关闭')}</td>
            <td class="col-date">${fmtTs(s.created_at)}</td>
            <td class="col-date">${fmtTs(s.updated_at)}</td>
            <td class="col-action" style="width:140px;">
                ${filesBtn}
                ${chatBtn}
                ${delBtn}
            </td>
        </tr>`;
    }).join('');
    document.getElementById('sessionsPager').innerHTML = pagerHtml(_sessionsPage, totalPages, 'loadSessions');
}

// 会话工作目录文件浏览
let _sessionFilesSessionId = '';
// 当前预览文件的相对路径（供 PDF 下载按钮使用）
let _previewRelPath = '';
// 文件预览 iframe 加载兜底 timer（快速切换文件时清除旧 timer，避免错乱）
let _previewLoadTimer = null;
// 预览请求序号：每次打开预览自增，旧请求的异步回调据此判断是否已过期
let _previewSeq = 0;

// PDF.js 渲染状态（自定义 PDF 查看器，替代浏览器原生 iframe 工具栏）
let _pdfjs = null;          // pdfjs 模块（懒加载）
let _pdfDoc = null;         // 当前 PDF 文档
let _pdfScale = 1.0;        // 当前缩放比例
let _pdfRenderTasks = new Set();  // 进行中的渲染任务（快速切换时取消）
let _pdfPages = [];         // 每页对应的 canvas 元素
let _pdfRendered = 0;       // 已渲染页数
let _pdfRenderBusy = false; // 是否正在渲染（避免滚动触发并发渲染）

// 懒加载 pdf.js 模块（避免每个非 PDF 预览都加载 2MB 资源）
async function _loadPdfjs() {
    if (_pdfjs) return _pdfjs;
    const mod = await import('/static/lib/pdfjs/pdf.min.mjs');
    mod.GlobalWorkerOptions.workerSrc = '/static/lib/pdfjs/pdf.worker.min.mjs';
    _pdfjs = mod;
    return _pdfjs;
}

// 渲染单页到指定 canvas
async function _renderPdfPageToCanvas(pageNum, canvas) {
    if (!_pdfDoc) return;
    const page = await _pdfDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale: _pdfScale });
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = Math.floor(viewport.width) + 'px';
    canvas.style.height = Math.floor(viewport.height) + 'px';
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const task = page.render({ canvasContext: ctx, viewport });
    _pdfRenderTasks.add(task);
    try {
        await task.promise;
    } finally {
        _pdfRenderTasks.delete(task);
    }
}

// 渲染第 pageNum 页（若未渲染则创建 canvas 并渲染）
async function _ensurePdfPage(pageNum) {
    if (pageNum <= 0 || pageNum > (_pdfDoc ? _pdfDoc.numPages : 0)) return;
    if (_pdfPages[pageNum]) return; // 已渲染
    const container = document.getElementById('pdfPages');
    if (!container) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-page-canvas';
    canvas.style.boxShadow = '0 2px 16px rgba(0,0,0,0.35)';
    canvas.dataset.page = pageNum;
    _pdfPages[pageNum] = canvas;
    container.appendChild(canvas);
    try {
        await _renderPdfPageToCanvas(pageNum, canvas);
        if (pageNum > _pdfRendered) _pdfRendered = pageNum;
    } catch (e) {
        // 渲染被取消或失败，移除画布
        canvas.remove();
        _pdfPages[pageNum] = null;
    }
}

// 滚动触底时惰性渲染后续页（每次多渲染一页，直到全部渲染完）
async function _pdfScrollTick() {
    const wrap = document.getElementById('pdfCanvasWrap');
    if (!wrap || !_pdfDoc) return;
    // 距底部小于 600px 时渲染下一页
    const nearBottom = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 600;
    if (!nearBottom) return;
    if (_pdfRenderBusy) return;
    const next = _pdfRendered + 1;
    if (next > _pdfDoc.numPages) return;
    _pdfRenderBusy = true;
    try {
        await _ensurePdfPage(next);
    } finally {
        _pdfRenderBusy = false;
    }
}

// 刷新所有已渲染页（缩放改变时重渲染）
async function _rerenderAllPdfPages() {
    const count = _pdfDoc ? _pdfDoc.numPages : 0;
    for (const t of _pdfRenderTasks) { try { t.cancel(); } catch {} }
    _pdfRenderTasks.clear();
    const container = document.getElementById('pdfPages');
    if (container) container.innerHTML = '';
    _pdfPages = [];
    _pdfRendered = 0;
    if (count > 0) await _ensurePdfPage(1);
    _updatePdfPageInfo();
}

// 更新工具栏页码显示
function _updatePdfPageInfo() {
    const el = document.getElementById('pdfPageInfo');
    if (el) el.textContent = '共 ' + (_pdfDoc ? _pdfDoc.numPages : 0) + ' 页';
}

// 从后端拉取 PDF 二进制并用 pdf.js 渲染
async function _renderPdfFromUrl(url, seq) {
    const pdfjs = await _loadPdfjs();
    if (seq !== _previewSeq) return; // 已被新预览替代
    const resp = await fetch(url);
    if (seq !== _previewSeq) return;
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const buf = await resp.arrayBuffer();
    if (seq !== _previewSeq) return;
    _pdfDoc = await pdfjs.getDocument({ data: buf }).promise;
    if (seq !== _previewSeq) return;
    _pdfScale = 1.0;
    _pdfRendered = 0;
    document.getElementById('pdfZoomLabel').textContent = '100%';
    _updatePdfPageInfo();
    // 渲染第一页，后续页滚动时惰性加载
    await _ensurePdfPage(1);
    const loadingEl = document.getElementById('sessionFilePreviewLoading');
    if (loadingEl) loadingEl.style.display = 'none';
    document.getElementById('sessionFilePreviewPdf').style.display = 'flex';
}

// 释放 PDF 资源（切换/关闭预览时调用）
function _resetPdfViewer() {
    for (const t of _pdfRenderTasks) { try { t.cancel(); } catch {} }
    _pdfRenderTasks.clear();
    if (_pdfDoc) { _pdfDoc.destroy(); _pdfDoc = null; }
    _pdfScale = 1.0;
    _pdfRendered = 0;
    _pdfPages = [];
    _pdfRenderBusy = false;
    const container = document.getElementById('pdfPages');
    if (container) container.innerHTML = '';
}

// 绑定 PDF 工具栏事件（页面加载时调用一次）
function _bindPdfToolbar() {
    const zin = document.getElementById('pdfZoomIn');
    const zout = document.getElementById('pdfZoomOut');
    const dbtn = document.getElementById('pdfDownloadBtn');
    const wrap = document.getElementById('pdfCanvasWrap');
    if (zin && !zin._bound) {
        zin._bound = true;
        zin.addEventListener('click', () => {
            if (!_pdfDoc) return;
            _pdfScale = Math.min(3.0, _pdfScale + 0.25);
            document.getElementById('pdfZoomLabel').textContent = Math.round(_pdfScale * 100) + '%';
            _rerenderAllPdfPages();
        });
        zout.addEventListener('click', () => {
            if (!_pdfDoc) return;
            _pdfScale = Math.max(0.25, _pdfScale - 0.25);
            document.getElementById('pdfZoomLabel').textContent = Math.round(_pdfScale * 100) + '%';
            _rerenderAllPdfPages();
        });
        if (dbtn) {
            dbtn.addEventListener('click', () => {
                if (!_sessionFilesSessionId || !_previewRelPath) return;
                window.location.href = API + '/sessions/' + encodeURIComponent(_sessionFilesSessionId) + '/file-raw?path=' + encodeURIComponent(_previewRelPath) + '&download=1';
            });
        }
        if (wrap) {
            wrap.addEventListener('scroll', _pdfScrollTick, { passive: true });
        }
    }
}

async function openSessionFiles(sessionId) {
    _sessionFilesSessionId = sessionId;
    document.getElementById('sessionFilesTitle').innerHTML = '<i class="fas fa-folder-open"></i> 工作目录文件';
    document.getElementById('sessionFilesMeta').textContent = '';
    document.getElementById('sessionFilesList').innerHTML = '<div style="padding:24px;text-align:center;color:#999;">加载中...</div>';
    document.getElementById('sessionFilesModal').classList.add('show');
    await loadSessionFiles(sessionId);
}

async function loadSessionFiles(sessionId) {
    const listEl = document.getElementById('sessionFilesList');
    const metaEl = document.getElementById('sessionFilesMeta');
    try {
        const r = await fetch(API + '/sessions/' + encodeURIComponent(sessionId) + '/files');
        const j = await r.json();
        if (j.code !== 0) {
            listEl.innerHTML = '<div style="padding:24px;text-align:center;color:#e53e3e;">加载失败: ' + escHtml(j.message || '未知错误') + '</div>';
            return;
        }
        const data = j.data || {};
        const files = data.files || [];
        metaEl.textContent = '目录: ' + (data.workDir || '-');
        if (files.length === 0) {
            listEl.innerHTML = '<div style="padding:24px;text-align:center;color:#999;">该会话工作目录为空</div>';
            return;
        }
        // 扁平列表 → 目录树（{ dirs: {名: 子树}, files: [{name, relPath, size}] }）
        const root = { dirs: {}, files: [] };
        for (const f of files) {
            const clean = f.isDir ? f.path.replace(/\/+$/, '') : f.path;
            const parts = clean.split('/').filter(Boolean);
            let node = root;
            parts.forEach((part, i) => {
                const isLast = i === parts.length - 1;
                if (isLast && !f.isDir) {
                    node.files.push({ name: part, relPath: f.path, size: f.size });
                } else {
                    if (!node.dirs[part]) node.dirs[part] = { dirs: {}, files: [] };
                    node = node.dirs[part];
                }
            });
        }
        listEl.innerHTML = renderSessionFileTree(root, '');
    } catch (e) {
        listEl.innerHTML = '<div style="padding:24px;text-align:center;color:#e53e3e;">加载失败: ' + escHtml(e.message) + '</div>';
    }
}

// 递归渲染会话文件树（目录在前、文件在后，各自按名称排序，文件夹默认折叠）
function renderSessionFileTree(node, prefix) {
    let html = '';
    const dirNames = Object.keys(node.dirs).sort();
    dirNames.forEach((dirName) => {
        const uid = ('sessdir-' + prefix + dirName).replace(/[^a-zA-Z0-9_-]/g, '_');
        html +=
            '<div class="file-tree-dir">' +
                '<div class="file-tree-row file-tree-dir-row" onclick="toggleSessionDir(\'' + uid + '\')" title="' + escHtml(dirName) + '/">' +
                    '<i class="fas fa-chevron-right file-tree-chevron" id="' + uid + '-chevron"></i>' +
                    '<i class="fas fa-folder file-tree-dir-icon"></i>' +
                    '<span class="file-tree-name">' + escHtml(dirName) + '</span>' +
                '</div>' +
                '<div class="file-tree-children" id="' + uid + '" style="display:none;">' +
                    renderSessionFileTree(node.dirs[dirName], prefix + dirName + '/') +
                '</div>' +
            '</div>';
    });
    node.files.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach((f) => {
        const icon = fileIconForName(f.name);
        const previewable = isPreviewableFileName(f.name);
        const previewBtn = previewable
            ? '<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="previewSessionFile(\'' + escJs(f.relPath) + '\')" title="预览" style="flex-shrink:0;"><i class="fas fa-eye"></i></button>'
            : '<button class="cfg-btn-sm cfg-btn-icon" style="visibility:hidden;flex-shrink:0;pointer-events:none;" tabindex="-1"><i class="fas fa-eye"></i></button>';
        html +=
            '<div class="file-tree-row file-tree-file-row" title="' + escHtml(f.relPath) + '">' +
                icon +
                '<span class="file-tree-name">' + escHtml(f.name) + '</span>' +
                '<span style="color:#999;font-size:0.72rem;flex-shrink:0;">' + formatFileSize(f.size) + '</span>' +
                previewBtn +
                '<button class="cfg-btn-sm cfg-btn-icon" onclick="downloadSessionFile(\'' + escJs(f.relPath) + '\')" title="下载" style="flex-shrink:0;"><i class="fas fa-download"></i></button>' +
            '</div>';
    });
    return html;
}

// 折叠 / 展开会话文件目录
function toggleSessionDir(uid) {
    const el = document.getElementById(uid);
    const chevron = document.getElementById(uid + '-chevron');
    if (!el) return;
    const collapsed = el.style.display === 'none';
    el.style.display = collapsed ? 'block' : 'none';
    if (chevron) {
        chevron.className = 'fas ' + (collapsed ? 'fa-chevron-down' : 'fa-chevron-right') + ' file-tree-chevron';
    }
}

function fileIconForName(name) {
    const ext = name.split('.').pop().toLowerCase();
    if (ext === 'md') return '<i class="fas fa-file-code" style="color:#4b6cb7;flex-shrink:0;"></i>';
    if (ext === 'json') return '<i class="fas fa-file-code" style="color:#9c27b0;flex-shrink:0;"></i>';
    if (ext === 'txt') return '<i class="fas fa-file-lines" style="color:#607d8b;flex-shrink:0;"></i>';
    if (ext === 'doc' || ext === 'docx') return '<i class="fas fa-file-word" style="color:#2b579a;flex-shrink:0;"></i>';
    if (ext === 'pdf') return '<i class="fas fa-file-pdf" style="color:#d32f2f;flex-shrink:0;"></i>';
    if (ext === 'xls' || ext === 'xlsx') return '<i class="fas fa-file-excel" style="color:#217346;flex-shrink:0;"></i>';
    if (['png','jpg','jpeg','gif'].includes(ext)) return '<i class="fas fa-file-image" style="color:#00897b;flex-shrink:0;"></i>';
    return '<i class="fas fa-file" style="color:#90a4ae;flex-shrink:0;"></i>';
}

// 与后端 file-preview.ts 保持一致的可预览扩展名（图片 + 文本 + word 转 PDF + pdf + ONLYOFFICE）
const SESSION_PREVIEW_TEXT_EXTS = new Set([
    'md','txt','json','yml','yaml','log','csv','tsv',
    'html','htm','xml','js','ts','jsx','tsx','css','scss','less',
    'sh','bat','py','java','c','cpp','h','go','rs','sql',
    'toml','ini','env','conf','properties',
]);
const SESSION_PREVIEW_IMAGE_EXTS = new Set(['png','jpg','jpeg','gif','webp','bmp','ico']);
const SESSION_PREVIEW_WORD_EXTS = new Set(['docx','doc']);       // doc-util 转 PDF
const SESSION_PREVIEW_PDF_EXTS = new Set(['pdf']);
// ONLYOFFICE 可预览的扩展名（启用了 ONLYOFFICE 时才有预览按钮）。
// doc/docx 已切回 doc-util 转 PDF 预览，暂不交给 ONLYOFFICE（保留注释，需要时恢复）。
const SESSION_PREVIEW_ONLYOFFICE_EXTS = new Set([/* 'docx','doc', */'odt','rtf','xlsx','xls','ods','csv','pptx','ppt','odp','ppsx']);

// ONLYOFFICE 功能是否已启用（页面加载时从后端探测，默认 false）
var _onlyofficeEnabled = false;

function isPreviewableFileName(name) {
    const idx = name.lastIndexOf('.');
    if (idx < 0 || idx === name.length - 1) return false;
    const ext = name.slice(idx + 1).toLowerCase();
    return SESSION_PREVIEW_IMAGE_EXTS.has(ext)
        || SESSION_PREVIEW_TEXT_EXTS.has(ext)
        || SESSION_PREVIEW_WORD_EXTS.has(ext)
        || SESSION_PREVIEW_PDF_EXTS.has(ext)
        || (_onlyofficeEnabled && SESSION_PREVIEW_ONLYOFFICE_EXTS.has(ext));
}

function isOnlyOfficeFileName(name) {
    if (!_onlyofficeEnabled) return false;
    const idx = name.lastIndexOf('.');
    if (idx < 0 || idx === name.length - 1) return false;
    const ext = name.slice(idx + 1).toLowerCase();
    return SESSION_PREVIEW_ONLYOFFICE_EXTS.has(ext);
}

function formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function closeSessionFiles() {
    // 工作目录窗口是文件预览窗口的父窗口：关闭父窗口时一并关闭子窗口，避免残留孤儿弹窗
    closeSessionFilePreview();
    document.getElementById('sessionFilesModal').classList.remove('show');
    _sessionFilesSessionId = '';
}

async function previewSessionFile(relPath) {
    if (!_sessionFilesSessionId) return;
    _previewRelPath = relPath;
    // 自增序号，使上一次预览尚未完成的异步回调（fetch/onload/timeout）作废
    const seq = ++_previewSeq;
    if (_previewLoadTimer) { clearTimeout(_previewLoadTimer); _previewLoadTimer = null; }
    document.getElementById('sessionFilePreviewTitle').innerHTML = '<i class="fas fa-file-alt"></i> ' + escHtml(relPath);
    document.getElementById('sessionFilePreviewModal').classList.add('show');
    const contentEl = document.getElementById('sessionFilePreviewContent');
    const renderEl = document.getElementById('sessionFilePreviewRender');
    const layoutEl = document.getElementById('sessionFilePreviewMdLayout');
    const imageEl = document.getElementById('sessionFilePreviewImage');
    const pdfEl = document.getElementById('sessionFilePreviewPdf');
    const onlyofficeEl = document.getElementById('sessionFilePreviewOnlyOffice');
    const loadingEl = document.getElementById('sessionFilePreviewLoading');
    const modeBtn = document.getElementById('sessionFilePreviewModeBtn');
    const modalLg = document.querySelector('#sessionFilePreviewModal .modal-lg');
    // 复位弹窗宽度（图片预览时收窄）。按钮位置已由外层 span 的 margin-left:auto 固定，无需再处理。
    if (modalLg) modalLg.classList.remove('narrow');
    contentEl.style.display = 'none';
    if (layoutEl) layoutEl.style.display = 'none';
    renderEl.style.display = 'none';
    if (imageEl) imageEl.style.display = 'none';
    if (pdfEl) pdfEl.style.display = 'none';
    _resetPdfViewer();
    if (onlyofficeEl) onlyofficeEl.style.display = 'none';
    if (onlyofficeEl) onlyofficeEl.src = 'about:blank';
    if (onlyofficeEl) onlyofficeEl.onload = null;
    if (modeBtn) modeBtn.style.display = 'none';
    // 绑定 PDF 工具栏事件（仅首次）
    _bindPdfToolbar();
    // 加载态：用中性文字占位，避免闪现深色源码框
    if (loadingEl) loadingEl.style.display = 'flex';
    // 若 iframe 一直未 onload（如转换失败/网络异常），超时后兜底展示并隐藏菊花
    function bindIframeLoading(iframeEl) {
        if (!iframeEl) return;
        iframeEl.onload = function () {
            if (seq !== _previewSeq) return;
            if (iframeEl.style.display === 'none') iframeEl.style.display = 'block';
            if (loadingEl) loadingEl.style.display = 'none';
        };
        _previewLoadTimer = setTimeout(function () {
            if (seq !== _previewSeq) return;
            if (iframeEl && iframeEl.style.display === 'none') iframeEl.style.display = 'block';
            if (loadingEl) loadingEl.style.display = 'none';
        }, 30000);
    }
    try {
        // ONLYOFFICE 格式（含 doc/docx）：统一走 /onlyoffice-preview。
        // 后端内部用 magic number 判断真实格式，真实 .doc 自动经 doc-util 转 docx 再渲染。
        if (isOnlyOfficeFileName(relPath)) {
            contentEl.style.display = 'none';
            if (modeBtn) modeBtn.style.display = 'none';
            if (onlyofficeEl) {
                onlyofficeEl.style.display = 'none';
                bindIframeLoading(onlyofficeEl);
                onlyofficeEl.src = API + '/sessions/' + encodeURIComponent(_sessionFilesSessionId) + '/onlyoffice-preview?path=' + encodeURIComponent(relPath);
            }
            return;
        }

        // PDF / Word（doc/docx）：后端 file-raw 直接返回 PDF 二进制，用 pdf.js 自定义渲染，
        // 去掉浏览器原生 viewer 的打印/下载工具栏。
        const _ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
        if (_ext === 'pdf' || _ext === 'doc' || _ext === 'docx') {
            contentEl.style.display = 'none';
            if (modeBtn) modeBtn.style.display = 'none';
            const rawUrl = API + '/sessions/' + encodeURIComponent(_sessionFilesSessionId) + '/file-raw?path=' + encodeURIComponent(relPath);
            try {
                await _renderPdfFromUrl(rawUrl, seq);
            } catch (e) {
                if (seq !== _previewSeq) return;
                if (loadingEl) loadingEl.style.display = 'none';
                if (modeBtn) modeBtn.style.display = '';
                bindMdMode({ contentId: 'sessionFilePreviewContent', renderId: 'sessionFilePreviewRender', tocId: 'sessionFilePreviewToc', btnId: 'sessionFilePreviewModeBtn', raw: '预览失败: ' + e.message });
            }
            return;
        }

        const r = await fetch(API + '/sessions/' + encodeURIComponent(_sessionFilesSessionId) + '/file-content?path=' + encodeURIComponent(relPath));
        const j = await r.json();
        if (seq !== _previewSeq) return;
        if (loadingEl) loadingEl.style.display = 'none';
        if (j.code === 0) {
            const kind = j.data && j.data.kind;
            if (kind === 'image') {
                // 图片：内联 <img>，可滚动缩放查看
                contentEl.style.display = 'none';
                if (modeBtn) modeBtn.style.display = 'none';
                if (modalLg) modalLg.classList.add('narrow');
                if (imageEl) {
                    imageEl.innerHTML = '<img src="' + escHtml(j.data.content || '') + '" alt="' + escHtml(relPath) + '" style="max-width:100%;max-height:none;background:repeating-conic-gradient(#f0f0f0 0 25%, #fff 0 50%) 0 0/20px 20px;border-radius:6px;">';
                    imageEl.style.display = 'block';
                }
            } else {
                // 文本类（含 .md）：渲染/源码切换沿用 bindMdMode
                if (modeBtn) modeBtn.style.display = '';
                const raw = j.data.content || '';
                const relLower = String(relPath || '').toLowerCase();
                // .json 文件：先 pretty 化再展示。渲染态包成 ```json 代码块（保留换行 + 语法高亮），源码态显示纯 pretty 文本。
                if (relLower.endsWith('.json')) {
                    let pretty = raw;
                    try { pretty = JSON.stringify(sanitizeJsonValue(JSON.parse(raw)), null, 2); } catch (e) { /* 非法 JSON 原样展示 */ }
                    bindMdMode({ contentId: 'sessionFilePreviewContent', renderId: 'sessionFilePreviewRender', tocId: 'sessionFilePreviewToc', btnId: 'sessionFilePreviewModeBtn', raw: '```json\n' + pretty + '\n```', sourceRaw: pretty });
                } else {
                    bindMdMode({ contentId: 'sessionFilePreviewContent', renderId: 'sessionFilePreviewRender', tocId: 'sessionFilePreviewToc', btnId: 'sessionFilePreviewModeBtn', raw: raw });
                }
            }
        } else {
            bindMdMode({ contentId: 'sessionFilePreviewContent', renderId: 'sessionFilePreviewRender', tocId: 'sessionFilePreviewToc', btnId: 'sessionFilePreviewModeBtn', raw: '无法预览: ' + (j.message || '未知错误') });
        }
    } catch (e) {
        if (seq !== _previewSeq) return;
        if (loadingEl) loadingEl.style.display = 'none';
        bindMdMode({ contentId: 'sessionFilePreviewContent', renderId: 'sessionFilePreviewRender', tocId: 'sessionFilePreviewToc', btnId: 'sessionFilePreviewModeBtn', raw: '预览失败: ' + e.message });
    }
}

function closeSessionFilePreview() {
    if (_previewLoadTimer) { clearTimeout(_previewLoadTimer); _previewLoadTimer = null; }
    _previewSeq++; // 使进行中的预览异步回调作废
    _previewRelPath = '';
    _resetPdfViewer();
    document.getElementById('sessionFilePreviewModal').classList.remove('show');
}

function downloadSessionFile(relPath) {
    if (!_sessionFilesSessionId) return;
    window.location.href = API + '/sessions/' + encodeURIComponent(_sessionFilesSessionId) + '/file-download?path=' + encodeURIComponent(relPath);
}


async function deleteSession(sessionId) {
    if (!confirm('删除会话 ' + sessionId.substring(0, 12) + '... ?\n\n将同时清理该会话的 SDK 工作目录，包含上下文快照。')) return;
    try {
        const r = await fetch('/admin/sessions/' + encodeURIComponent(sessionId), { method: 'DELETE' });
        const j = await r.json();
        if (j.code === 0) {
            toast('已删除', 'success');
            loadSessions(_sessionsPage);
        } else {
            toast(j.message || '删除失败', 'error');
        }
    } catch (e) {
        toast('删除失败: ' + e.message, 'error');
    }
}
