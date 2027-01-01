// Module: core.js — 公共基础 — API/auth/idle/toast/弹窗拖动/Markdown/格式化/表格加载/分页
// 被所有其他模块依赖，必须最先加载
// ============================================================

// === VERSION: 2025-07-17-debug-sessions ===
var API = '/admin';

// 当前用户是否管理员（由 /admin/nav 的 role 字段确定）
var _isAdmin = false;

// ============================================================
// 全局 fetch 包装：统一处理 401 未登录 → 跳转登录页
// ============================================================
const _nativeFetch = window.fetch.bind(window);
window.fetch = async function(...args) {
    try {
        const resp = await _nativeFetch(...args);
        if (resp.status === 401) {
            redirectToLogin();
            throw new Error('未登录或登录已过期');
        }
        return resp;
    } catch (err) {
        // 网络错误也走这里，但登录页本身除外
        if (err && err.message === '未登录或登录已过期') throw err;
        throw err;
    }
};

var _loginRedirecting = false;
function redirectToLogin() {
    if (_loginRedirecting) return;
    _loginRedirecting = true;
    window.location.href = '/login';
}

// ============================================================
// 闲置超时自动登出（默认 30 分钟无操作）
// ============================================================
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
let _idleTimer = null;
function resetIdleTimer() {
    if (_idleTimer) clearTimeout(_idleTimer);
    _idleTimer = setTimeout(() => {
        doLogout();
    }, IDLE_TIMEOUT_MS);
}
['click', 'keydown', 'mousemove', 'scroll', 'touchstart'].forEach(evt =>
    document.addEventListener(evt, resetIdleTimer, { passive: true })
);
resetIdleTimer();

// ==== Toast ====
function toast(msg, type) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.className = 'cfg-toast ' + (type || 'success');
    el.style.display = 'block';
    setTimeout(() => { el.style.display = 'none'; }, 2500);
}

// ==== Modal helpers ====
function closeTaskModal() { document.getElementById('taskModal').classList.remove('show'); }

// ==== 弹窗拖动 ====
// 所有 .modal-overlay 内的 .modal-lg / .modal-sm 均可通过标题栏（h3）拖动。
// 用 translate 做视觉偏移：不改变布局流、初始仍居中，松开后保留位置，关闭后重置。
(function initModalDrag() {
    let drag = null; // { el, startX, startY, ox, oy }

    function startDrag(e, panel) {
        if (e.button !== 0 && e.type === 'mousedown') return;
        const overlay = panel.closest('.modal-overlay');
        if (!overlay) return;
        const off = getOffset(panel);
        drag = { el: panel, startX: e.clientX, startY: e.clientY, ox: off.x, oy: off.y };
        overlay.classList.add('dragging');
        e.preventDefault();
    }

    function getOffset(panel) {
        const raw = panel.getAttribute('data-drag');
        if (!raw) return { x: 0, y: 0 };
        try { return JSON.parse(raw); } catch { return { x: 0, y: 0 }; }
    }

    function moveDrag(e) {
        if (!drag) return;
        const nx = drag.ox + (e.clientX - drag.startX);
        const ny = drag.oy + (e.clientY - drag.startY);
        drag.el.style.translate = nx + 'px ' + ny + 'px';
    }

    function endDrag() {
        if (!drag) return;
        const overlay = drag.el.closest('.modal-overlay');
        if (overlay) overlay.classList.remove('dragging');
        // 把当前 translate 固化到 data-drag，供下次拖动累加
        const m = (drag.el.style.translate || '0px 0px').match(/-?\d+(?:\.\d+)?/g);
        if (m) {
            drag.el.setAttribute('data-drag', JSON.stringify({ x: parseFloat(m[0]) || 0, y: parseFloat(m[1]) || 0 }));
        }
        drag = null;
    }

    function resetDrag(overlay) {
        const panel = overlay.querySelector('.modal-lg, .modal-sm');
        if (panel) {
            panel.style.translate = '';
            panel.removeAttribute('data-drag');
        }
    }

    document.addEventListener('mousedown', function (e) {
        const handle = e.target.closest('.modal-overlay .modal-lg > h3, .modal-overlay .modal-sm > h3');
        if (!handle) return;
        if (e.target.closest('button, a, input, select, textarea, label')) return;
        startDrag(e, handle.parentElement);
    });

    document.addEventListener('mousemove', moveDrag);
    document.addEventListener('mouseup', endDrag);

    // 弹窗关闭时重置拖动偏移，下次打开回到居中
    const observer = new MutationObserver(function (mutations) {
        for (const m of mutations) {
            const target = m.target;
            if (target && target.classList && target.classList.contains('modal-overlay') && !target.classList.contains('show')) {
                resetDrag(target);
            }
        }
    });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
})();


// ==== 服务目录 tooltip（用于任务/审计表格的服务路径 tooltip） ====
var _ifaceNameMap = {};
var _ifaceList = [];
function _setIfaceNameMap(list) {
    const m = {};
    (list || []).forEach(i => { if (i.path) m[i.path] = i.name || ''; });
    _ifaceNameMap = m;
    _ifaceList = list || [];
}
async function refreshIfaceNameMap() {
    try {
        const res = await fetch(API + '/interfaces');
        const json = await res.json();
        _setIfaceNameMap(Array.isArray(json.data) ? json.data : []);
    } catch (_) { /* 加载失败则 tooltip 仅显示路径 */ }
}
// 提示词内容变化后，刷新「服务目录」缓存与表格（若当前可见），保证与岗位配置一致
async function refreshIfaceView() {
    await refreshIfaceNameMap();
    const section = document.getElementById('section-paths');
    if (section && section.classList.contains('active')) {
        await loadInterfaces();
    }
}
// 返回用于 title 的提示文本：有功能名时显示功能名，否则仅路径
function ifacePathTip(path) {
    const p = path || '';
    const name = _ifaceNameMap[p];
    return name || p;
}

function fmtSize(bytes) {
    if (!bytes || bytes < 1024) return (bytes || 0) + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1048576).toFixed(1) + ' MB';
}

function fmtDuration(ms) {
    if (!ms || ms <= 0) return '0s';
    if (ms < 1000) return ms + 'ms';
    if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
    // 按量级取最高位的两个单位（天/时/分），秒作为兜底；长时间段里秒是噪音，不显示。
    let rest = Math.floor(ms / 1000);
    const parts = [];
    for (const [sec, label] of [[86400, 'd'], [3600, 'h'], [60, 'm']]) {
        const v = Math.floor(rest / sec);
        rest %= sec;
        if (v > 0) parts.push(v + label);
    }
    if (rest > 0 || parts.length === 0) parts.push(rest + 's');
    return parts.slice(0, 2).join(' ');
}

function bindFileLabel(inputId, nameId) {
    const input = document.getElementById(inputId);
    const nameEl = document.getElementById(nameId);
    if (!input || !nameEl) return;
    input.addEventListener('change', () => {
        nameEl.textContent = input.files && input.files[0] ? input.files[0].name : '未选择文件';
    });
}

function renderSyncResult(d) {
    if (!d) return '';
    const parts = d.details || [];
    const total = d.total ?? 0, ok = d.ok ?? 0, failed = d.failed ?? 0;
    // 未配置任何 runner（单机模式）：无需同步，不提示
    if (total === 0) return '';
    let html = '同步：共 ' + total + ' 台，成功 ' + ok + ' 台，失败 ' + failed + ' 台。';
    if (parts.length > 0) {
        html += ' ' + parts.map(p => {
            const downTag = p.status === 'down' ? '<span style="color:#b7791f;">[down]</span> ' : '';
            return p.ok
                ? '<span style="color:#2e7d32;">' + downTag + escHtml(p.runner) + '✓</span>'
                : '<span style="color:#e53935;">' + downTag + escHtml(p.runner) + '✗(' + escHtml(p.error || '失败') + ')</span>';
        }).join('，');
    }
    if (failed > 0) html += ' <span style="color:#b7791f;">（失败/未上线的 Runner 请在心跳恢复后手动重同步）</span>';
    return html;
}

function escJs(s) {
    if (!s) return '';
    return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

// 复制文本到剪贴板：优先异步 API，失败时回退到 execCommand
async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {}
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    document.body.removeChild(ta);
    return ok;
}

// ==== Tasks (server-side pagination) ====
// 表格加载蒙版：请求期间在指定 .table-scroll 容器上覆盖半透明遮罩 + 菊花。
// 蒙版绝对定位不参与布局，表格与按钮位置不动，避免「加载中」文本导致的抖动。
function setTableLoading(containerId, loading) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.classList.toggle('table-loading', loading);
    if (loading) {
        if (!container.querySelector('.table-loading-mask')) {
            const mask = document.createElement('div');
            mask.className = 'table-loading-mask';
            mask.innerHTML = '<div class="table-loading-inner"><i class="fas fa-spinner fa-spin"></i><div class="table-loading-text">加载中...</div></div>';
            container.appendChild(mask);
        }
    } else {
        const mask = container.querySelector('.table-loading-mask');
        if (mask) mask.remove();
    }
}

// 容器加载蒙版：用于非表格区域（如 SDK Trace 查询结果容器）。
// 原理同 setTableLoading，但容器需 position:relative 由调用方保证，否则蒙版会相对 body 定位。
function setAreaLoading(containerId, loading) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.classList.toggle('table-loading', loading);
    if (loading) {
        if (!container.querySelector('.table-loading-mask')) {
            const mask = document.createElement('div');
            mask.className = 'table-loading-mask';
            mask.innerHTML = '<div class="table-loading-inner"><i class="fas fa-spinner fa-spin"></i><div class="table-loading-text">加载中...</div></div>';
            container.appendChild(mask);
        }
    } else {
        const mask = container.querySelector('.table-loading-mask');
        if (mask) mask.remove();
    }
}

function escHtml(s) { if (!s) return ''; return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

// 统一加载态：居中菊花 + 「加载中...」。color 用于适配深/浅背景，缺省蓝色。
function spinnerHtml(color) {
    return '<div style="display:flex;align-items:center;justify-content:center;gap:10px;padding:48px;color:#8899aa;">'
        + '<i class="fas fa-spinner fa-spin" style="font-size:1.5rem;color:' + (color || '#4b6cb7') + ';"></i>加载中...</div>';
}

// ==== Markdown 渲染预览 ====
// 将 markdown 文本安全渲染为 HTML（marked 解析 + highlight.js 代码着色 + DOMPurify 消毒）。
function renderMarkdownSafe(md) {
    if (!md) return '';
    if (window.marked && window.marked.parse) {
        // 为代码块注入语法高亮：优先按声明的语言着色，未知/未声明语言时自动识别
        if (window.hljs && window.marked.setOptions) {
            try {
                window.marked.setOptions({
                    highlight: function (code, lang) {
                        if (lang && window.hljs.getLanguage(lang)) {
                            try { return window.hljs.highlight(code, { language: lang }).value; } catch (e) {}
                        }
                        try { return window.hljs.highlightAuto(code).value; } catch (e) {}
                        return escHtml(code);
                    }
                });
            } catch (e) {}
        }
        const raw = window.marked.parse(String(md));
        if (window.DOMPurify && window.DOMPurify.sanitize) return window.DOMPurify.sanitize(raw);
        return raw;
    }
    // 未加载渲染库时降级为纯文本
    return '<pre>' + escHtml(md) + '</pre>';
}

// ==== 标题编号 + 左侧目录导航（渲染层后处理，不改源文件） ====
// 返回 { level, text, no, depth, id, el } 的标题清单；no 为 1. / 2.1 / 1.1.1 样式编号，单 H1 文档标题会被跳过。
function extractMdHeadings(renderEl) {
    if (!renderEl) return [];
    const headings = Array.prototype.slice.call(renderEl.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    if (headings.length === 0) return [];
    const levels = headings.map(function (h) { return parseInt(h.tagName.charAt(1), 10); });
    const min = Math.min.apply(null, levels);
    // 若最浅层仅出现一次、是文档第一个标题、且后面还有更深的标题，则视为「文档标题」跳过，编号从下一层开始
    let skipDocTitle = false;
    if (headings.length > 1 && levels[0] === min && levels.filter(function (l) { return l === min; }).length === 1) skipDocTitle = true;

    const counters = [0, 0, 0, 0, 0, 0]; // 下标 = level-1
    let base = 0; // 第一个被编号标题的层级，作为编号起点
    const result = [];
    headings.forEach(function (h, i) {
        const level = levels[i];
        const isDocTitle = skipDocTitle && level === min && i === 0;
        let no = '';
        let depth = 0;
        if (!isDocTitle) {
            if (!base) base = level;
            counters[level - 1] += 1;
            for (let l = level + 1; l <= 6; l++) counters[l - 1] = 0;
            const parts = [];
            for (let l = base; l <= level; l++) parts.push(counters[l - 1]);
            depth = parts.length - 1;
            // 一级编号保留尾点（1.），多级编号不带尾点（2.1、1.1.1）
            no = parts.join('.') + (depth === 0 ? '.' : '');
        }
        const text = h.textContent.trim();
        // 给每个标题分配稳定 id 供目录定位；无标题文本或 id 冲突时自动补后缀
        let id = 'md-hn-' + i;
        if (text) id = 'md-hn-' + text.replace(/[^一-龥A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') + '-' + i;
        if (renderEl.querySelector('#' + CSS.escape(id))) id = 'md-hn-' + i;
        h.id = id;
        result.push({ level: level, text: text, no: no, depth: depth, id: id, el: h });
    });
    return result;
}

// 在标题前插入编号（不含文档标题）；返回 items。同一标题容器上可安全重复调用（会先清理旧编号）。
function applyMdHeadingNumbers(renderEl, items) {
    if (!renderEl) return;
    // 清理上一次注入的编号，避免重复
    Array.prototype.slice.call(renderEl.querySelectorAll('.md-heading-no')).forEach(function (n) { n.remove(); });
    if (!items || !items.length) return;
    items.forEach(function (it) {
        if (!it.no) return;
        const span = document.createElement('span');
        span.className = 'md-heading-no';
        span.textContent = it.no;
        it.el.insertBefore(span, it.el.firstChild);
    });
}

// 渲染目录导航（含滚动高亮）。items 由 extractMdHeadings 返回。
function renderMdToc(tocEl, bodyEl, items) {
    if (!tocEl || !bodyEl) return;
    const listEl = document.createElement('ul');
    listEl.className = 'md-toc-list';

    // 清除上次绑定的滚动/解锁监听，避免重复累积
    if (tocEl._mdScrollHandler) { bodyEl.removeEventListener('scroll', tocEl._mdScrollHandler); tocEl._mdScrollHandler = null; }
    if (tocEl._mdUnlockWheel) { bodyEl.removeEventListener('wheel', tocEl._mdUnlockWheel); tocEl._mdUnlockWheel = null; }
    if (tocEl._mdUnlockTouch) { bodyEl.removeEventListener('touchstart', tocEl._mdUnlockTouch); tocEl._mdUnlockTouch = null; }
    tocEl._mdLock = null;

    items.forEach(function (it) {
        const li = document.createElement('li');
        li.className = 'md-toc-item';
        const a = document.createElement('a');
        a.className = 'md-toc-link';
        a.href = '#' + it.id;
        a.title = it.text;
        const no = document.createElement('span');
        no.className = 'md-toc-no';
        no.textContent = it.no;
        const txt = document.createElement('span');
        txt.className = 'md-toc-txt';
        txt.textContent = it.text;
        a.appendChild(no);
        a.appendChild(txt);
        // 缩进按编号层级深度计算（如 1. → 0 级缩进，2.1 → 1 级缩进）
        const depth = (typeof it.depth === 'number') ? it.depth : 0;
        a.style.paddingLeft = (8 + Math.max(0, depth) * 12) + 'px';
        a.addEventListener('click', function (e) {
            e.preventDefault();
            // 点击即锁定高亮到该项；右侧平滑滚动过程中不再逐级覆盖选中
            tocEl._mdLock = it.id;
            highlightTocLink(listEl, it.id);
            const target = bodyEl.querySelector('#' + CSS.escape(it.id));
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        li.appendChild(a);
        listEl.appendChild(li);
    });
    tocEl.textContent = '';
    const head = document.createElement('div');
    head.className = 'md-toc-head';
    head.innerHTML = '<i class="fas fa-list-ul"></i> 目录';
    tocEl.appendChild(head);
    tocEl.appendChild(listEl);

    // 滚动高亮：按「正文视口顶部」定位当前章节（getBoundingClientRect），
    // 靠后标题即使无法滚动到顶部也能被正确选中。
    function syncActive() {
        // 点击目录项后锁定高亮，直到用户手动滚动才恢复跟随
        if (tocEl._mdLock) return;
        const containerTop = bodyEl.getBoundingClientRect().top;
        let currentId = null;
        items.forEach(function (it) {
            const target = bodyEl.querySelector('#' + CSS.escape(it.id));
            if (!target) return;
            if (target.getBoundingClientRect().top <= containerTop + 4) currentId = it.id;
        });
        highlightTocLink(listEl, currentId);
    }
    // 用户手动滚动（滚轮/触摸）即解除点击锁定，恢复「跟随滚动高亮」
    const unlock = function () { tocEl._mdLock = null; };
    bodyEl.addEventListener('scroll', syncActive);
    bodyEl.addEventListener('wheel', unlock, { passive: true });
    bodyEl.addEventListener('touchstart', unlock, { passive: true });
    tocEl._mdScrollHandler = syncActive;
    tocEl._mdUnlockWheel = unlock;
    tocEl._mdUnlockTouch = unlock;
    syncActive();
}

// 高亮目录中指定 id 对应的项；id 为 null 时不选中任何项
function highlightTocLink(listEl, id) {
    Array.prototype.slice.call(listEl.querySelectorAll('.md-toc-link')).forEach(function (link) {
        const href = link.getAttribute('href');
        link.classList.toggle('active', !!id && href === '#' + id);
    });
}

// 完整渲染：消毒后的 markdown HTML → 提取标题 → 编号 + 目录（固定输出，无需开关）。
// opts: { raw, bodyEl, tocEl, onReady }
function renderMarkdownLayout(opts) {
    const html = renderMarkdownSafe(opts.raw || '');
    if (!opts.bodyEl) return;
    opts.bodyEl.innerHTML = html;
    const items = extractMdHeadings(opts.bodyEl);
    applyMdHeadingNumbers(opts.bodyEl, items);

    if (opts.tocEl) {
        if (items.length > 0) {
            renderMdToc(opts.tocEl, opts.bodyEl, items);
            opts.tocEl.style.display = '';
        } else {
            if (opts.tocEl._mdScrollHandler) {
                opts.bodyEl.removeEventListener('scroll', opts.tocEl._mdScrollHandler);
                opts.tocEl._mdScrollHandler = null;
            }
            if (opts.tocEl._mdUnlockWheel) {
                opts.bodyEl.removeEventListener('wheel', opts.tocEl._mdUnlockWheel);
                opts.tocEl._mdUnlockWheel = null;
            }
            if (opts.tocEl._mdUnlockTouch) {
                opts.bodyEl.removeEventListener('touchstart', opts.tocEl._mdUnlockTouch);
                opts.tocEl._mdUnlockTouch = null;
            }
            opts.tocEl.textContent = '';
            opts.tocEl.style.display = 'none';
        }
    }
    if (opts.onReady) opts.onReady({ items: items, html: html });
}

// 切换「渲染 / 源码」两种预览模式的通用实现（编号/目录仅在渲染态生效）
// opts: { contentId, renderId, tocId, btnId, raw }
function bindMdMode(opts) {
    const contentEl = document.getElementById(opts.contentId);
    const renderEl = document.getElementById(opts.renderId);
    const btn = document.getElementById(opts.btnId);
    const layoutEl = renderEl ? renderEl.parentElement : null;
    const tocEl = opts.tocId ? document.getElementById(opts.tocId) : null;
    const state = { renderOn: true };

    function rerender() {
        renderMarkdownLayout({ raw: opts.raw, bodyEl: renderEl, tocEl: tocEl });
    }
    function setMode(mode) {
        const isRender = (mode === 'render');
        state.renderOn = isRender;
        if (layoutEl) layoutEl.style.display = isRender ? 'flex' : 'none';
        renderEl.style.display = isRender ? 'block' : 'none';
        contentEl.style.display = isRender ? 'none' : 'block';
        btn.innerHTML = isRender
            ? '<i class="fas fa-code"></i> 源码'
            : '<i class="fas fa-eye"></i> 渲染';
    }

    btn._mdRaw = opts.raw;
    btn.onclick = function () {
        const next = (state.renderOn) ? 'source' : 'render';
        setMode(next);
        if (next === 'render') rerender();
    };
    setMode('render');
    rerender();
    // sourceRaw 用于「渲染态与源码态展示不同内容」的场景（如 JSON 预览：渲染态为代码块，源码态为纯 pretty 文本）
    if (contentEl) contentEl.textContent = (opts.sourceRaw !== undefined ? opts.sourceRaw : opts.raw) || '';
}
function fmtTs(s) { if (!s) return '-'; /* 数据库 created_at / finished_at 为 ISO，格式化为秒 */ try { const d = new Date(s); if (isNaN(d.getTime())) return s; const p = (n) => String(n).padStart(2,'0'); return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()); } catch { return s; } }
/** 时间线用：保留毫秒。已格式化的时间直接返回，否则从 ISO 转换 */
function fmtTimelineTs(s) { if (!s) return ''; if (/^\d{2}:\d{2}:\d{2}/.test(s)) return s; /* 旧 HH:MM:ss.SSS */ if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) return s; /* 已是 YYYY-MM-DD HH:MM:ss(.SSS) */ try { const d = new Date(s); if (isNaN(d.getTime())) return s; const p = (n) => String(n).padStart(2,'0'); return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3,'0'); } catch { return s; } }
// JSON 预览字符串值截断阈值：超过该长度的字符串只展示前段 + 截断提示，
// 避免 docx_base64 等超大单行字段在预览时撑爆渲染 / 卡死页面。
const JSON_PREVIEW_STR_MAX = 1000;
function sanitizeJsonValue(v) {
    if (typeof v === 'string') {
        if (v.length > JSON_PREVIEW_STR_MAX) {
            return v.slice(0, JSON_PREVIEW_STR_MAX) + ' … [已截断，原长度 ' + v.length + ' 字符]';
        }
        return v;
    }
    if (Array.isArray(v)) return v.map(sanitizeJsonValue);
    if (v && typeof v === 'object') {
        const out = {};
        for (const k in v) out[k] = sanitizeJsonValue(v[k]);
        return out;
    }
    return v;
}
function jsonFmt(v) {
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return v; } }
    return JSON.stringify(sanitizeJsonValue(v), null, 2);
}
function statusText(s) {
    const map = {
        pending: '排队中',
        processing: '处理中',
        failed: '失败',
        completed: '已完成',
        cancelled: '已取消',
    };
    return map[s] || s || '-';
}


function selectTermBox(box) {
    const range = document.createRange();
    range.selectNodeContents(box);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
}

// 追踪当前鼠标悬停的终端框（keydown 的 e.target 是焦点元素，不代表鼠标位置）
let _hoveredTermBox = null;
document.addEventListener('mouseover', function(e) {
    _hoveredTermBox = e.target.closest('.term-box');
});
document.addEventListener('mouseout', function(e) {
    const box = e.target.closest('.term-box');
    if (box && !box.contains(e.relatedTarget)) _hoveredTermBox = null;
});

document.addEventListener('keydown', function(e) {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;

    const box = _hoveredTermBox;
    if (!box) return;

    if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        selectTermBox(box);
        return;
    }

    if (e.key === 'c' || e.key === 'C') {
        const sel = window.getSelection();
        const hasSelection = sel && !sel.isCollapsed &&
            box.contains(sel.anchorNode) && box.contains(sel.focusNode);
        if (!hasSelection) {
            e.preventDefault();
            selectTermBox(box);
        }
        try {
            document.execCommand('copy');
            toast('已复制框内内容');
        } catch (err) {
            toast('复制失败', 'error');
        }
    }
});

// ==============================

function toggleRowDetail(rid) {
    var el = document.getElementById(rid);
    if (el) el.style.display = el.style.display === 'none' ? '' : 'none';
}

function pagerHtml(page, totalPages, fnName, mode) {
    const modeArg = (mode === undefined) ? '' : (mode + ',');
    const jumpArg = (mode === undefined) ? 'undefined' : mode;
    const disabled = totalPages <= 1;
    return '<span style="color:#888;font-size:0.85rem;">第 ' + page + ' / ' + totalPages + ' 页</span>' +
        '<button class="cfg-btn-sm" onclick="' + fnName + '(' + modeArg + (page - 1) + ')"' + (page <= 1 ? ' disabled' : '') + '><i class="fas fa-chevron-left"></i> 上一页</button>' +
        '<button class="cfg-btn-sm" onclick="' + fnName + '(' + modeArg + (page + 1) + ')"' + (page >= totalPages ? ' disabled' : '') + '>下一页 <i class="fas fa-chevron-right"></i></button>' +
        '<span class="pager-jump">跳至 <input type="number" min="1" max="' + totalPages + '" value="' + page + '" id="jump_' + fnName + '"' + (disabled ? ' disabled' : '') + ' onkeydown="if(event.key===\'Enter\'){event.preventDefault();gotoPage(\'' + fnName + '\',' + jumpArg + ');}"> / ' + totalPages + ' 页' +
        ' <button class="cfg-btn-sm" onclick="gotoPage(\'' + fnName + '\',' + jumpArg + ')"' + (disabled ? ' disabled' : '') + '>跳转</button></span>';
}

// 跳页：读取对应输入框，钳制到 [1, totalPages]，再调用列表加载函数。
// fnName 为全局列表函数名（如 loadTasks / loadSessions / loadAudit / loadAgentStore），
// mode 仅 loadAudit 需要（0=最近, 1=搜索），其余传 undefined。
function gotoPage(fnName, mode) {
    const inp = document.getElementById('jump_' + fnName);
    const fn = window[fnName];
    if (!inp || typeof fn !== 'function') return;
    const max = parseInt(inp.max, 10) || 1;
    let p = parseInt(inp.value, 10);
    if (isNaN(p)) p = 1;
    p = Math.min(Math.max(p, 1), max);
    if (mode === undefined) fn(p);
    else fn(mode, p);
}

// ==============================
// 时间范围筛选（复用导出 CSV 的 flatpickr 交互）
// ==============================

// 给一组 id 初始化「日历 + 时间 + 确定」选择器，格式 YYYY-MM-DD HH:mm:ss，可手动输入。
// 若页面尚未加载 flatpickr 则跳过（admin.html 已在 core.js 之前引入）。
function initFilterDatepickers(ids) {
    if (!window.flatpickr) return;
    const opts = {
        locale: 'zh',
        enableTime: true,
        enableSeconds: true,
        time_24hr: true,
        dateFormat: 'Y-m-d H:i:S',
        allowInput: true,
        plugins: [new window.confirmDatePlugin({ confirmText: '确定 ' })],
    };
    ids.forEach(function(id) {
        const el = document.getElementById(id);
        if (el && !el._flatpickr) window.flatpickr(el, opts);
    });
}

// 读取开始/结束输入框（成对，允许为空表示不筛选），返回 query 参数追加字符串。
// 若只填一边返回 null，调用方据此 toast 提示。
function buildRangeQuery(startId, endId) {
    const startRaw = document.getElementById(startId).value.trim();
    const endRaw = document.getElementById(endId).value.trim();
    if (!startRaw && !endRaw) return '';
    if (!startRaw || !endRaw) return null;
    return '&start=' + encodeURIComponent(startRaw) + '&end=' + encodeURIComponent(endRaw);
}
