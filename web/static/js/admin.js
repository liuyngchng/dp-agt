// === VERSION: 2025-07-17-debug-sessions ===
const API = '/admin';

// 当前用户是否管理员（由 /admin/nav 的 role 字段确定）
let _isAdmin = false;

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

let _loginRedirecting = false;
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

// ==== 根据后端 nav 渲染侧边栏 + 绑定事件 ====
async function initNav() {
    try {
        const res = await fetch(API + '/nav');
        const json = await res.json();
        const tabs = json.data?.tabs || [];
        const defaultTab = json.data?.default_tab || 'audit';
        _isAdmin = (json.data?.role === 1);

        const sidebar = document.getElementById('cfgSidebar');
        sidebar.innerHTML = tabs.map(t =>
            `<div class="cfg-tab" data-tab="${t.id}">
                <i class="fas ${t.icon}"></i> ${t.label}
            </div>`
        ).join('');

        // 绑定 tab 点击
        sidebar.querySelectorAll('.cfg-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                stopMonitorTimer();
                sidebar.querySelectorAll('.cfg-tab').forEach(t => t.classList.remove('active'));
                tab.classList.add('active');
                document.querySelectorAll('.cfg-section').forEach(s => s.classList.remove('active'));
                const section = document.getElementById('section-' + tab.dataset.tab);
                if (section) section.classList.add('active');
                if (tab.dataset.tab === 'paths') { loadInterfaces(); }
                else if (tab.dataset.tab === 'interfaces') { switchInterfaceTab('templates'); loadConfigKeys(); loadPreview(); }
                else if (tab.dataset.tab === 'memory') { switchMemoryTab('list'); }
                else if (tab.dataset.tab === 'simulate') loadSimulateTab();
                else if (tab.dataset.tab === 'tasks') loadTasks();
                else if (tab.dataset.tab === 'monitor') { loadMonitor(); startMonitorTimer(); }
                else if (tab.dataset.tab === 'sys') { switchSysTab('settings'); loadDataTables(); }
                else if (tab.dataset.tab === 'users') loadUsers();
                else if (tab.dataset.tab === 'audit') loadAudit(0);
                else if (tab.dataset.tab === 'sessions') loadSessions();
            });
        });

        // 激活默认 tab
        const defaultEl = sidebar.querySelector('[data-tab="' + defaultTab + '"]');
        if (defaultEl) defaultEl.click();

        // 预加载服务目录→功能名映射（所有登录用户均可访问 /admin/interfaces）
        refreshIfaceNameMap();
    } catch (_) {}
}

// backward compat: old querySelectorAll removed, replaced by initNav above
// stub kept for manual window.onload — called at bottom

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
let _ifaceNameMap = {};
let _ifaceList = [];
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

// ==== Interfaces ====

// 从标题中提取 [1] / [3.2] 这类序号标签，返回分段数字数组；无标签返回 null（排最后）
function ifaceOrderKey(name) {
    const m = (name || '').match(/\[(\d+(?:\.\d+)*)\]/);
    if (!m) return null;
    return m[1].split('.').map(Number);
}

// 自然排序比较：逐段按数值比，[2] < [3.1] < [3.2] < [10]；无标签排最后，其余按名称兜底
function ifaceOrderCompare(a, b) {
    const ka = ifaceOrderKey(a.name);
    const kb = ifaceOrderKey(b.name);
    if (ka === null && kb === null) return a.name.localeCompare(b.name, 'zh-CN');
    if (ka === null) return 1;
    if (kb === null) return -1;
    const len = Math.max(ka.length, kb.length);
    for (let i = 0; i < len; i++) {
        const av = ka[i] ?? 0;
        const bv = kb[i] ?? 0;
        if (av !== bv) return av - bv;
    }
    return a.name.localeCompare(b.name, 'zh-CN');
}

async function loadInterfaces() {
    const res = await fetch(API + '/interfaces');
    const json = await res.json();
    const list = Array.isArray(json.data) ? json.data : [];
    _setIfaceNameMap(list);
    // 按标题序号标签自然排序（[1] < [2] < [3.1] < [3.2] < [10]），无标签排最后
    list.sort(ifaceOrderCompare);
    const tbody = document.getElementById('ifacesTbody');
    if (list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#999;padding:24px;">暂无服务</td></tr>';
        return;
    }
    tbody.innerHTML = list.map((i, idx) => {
        const name = escHtml(i.name);
        const path = escHtml(i.path);
        const ts = fmtTs(i.updated_at);
        return `<tr>
            <td class="col-seq">${idx + 1}</td>
            <td class="col-func"><span title="${name}" style="display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle;">${name}</span></td>
            <td>${path}</td>
            <td>${ts}</td>
            <td class="col-action">
                <button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="previewInterfaceByPath('${escJs(i.path)}')" title="预览"><i class="fas fa-eye"></i></button>
            </td>
        </tr>`;
    }).join('');
}

// 岗位配置：横向子 tab 切换
function switchInterfaceTab(name) {
    document.querySelectorAll('#section-interfaces .sub-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.subtab === name);
    });
    document.querySelectorAll('#section-interfaces .sub-panel').forEach(p => {
        p.classList.toggle('active', p.id === 'sub-' + name);
    });
    if (name === 'templates') loadPreview();
    else if (name === 'placeholder-preview') loadConfigKeys();
    else if (name === 'manage') loadPromptBatches();
}

// ==== 记忆管理 ====
// 记忆管理：横向子 tab 切换
function switchMemoryTab(name) {
    document.querySelectorAll('#section-memory .sub-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.subtab === name);
    });
    document.querySelectorAll('#section-memory .sub-panel').forEach(p => {
        p.classList.toggle('active', p.id === 'sub-memory-' + name);
    });
    if (name === 'list') loadMemories();
    else if (name === 'manage') loadMemorySummary();
}

async function loadMemories() {
    try {
        const res = await fetch(API + '/memory');
        const json = await res.json();
        const items = (json.data && json.data.items) || [];
        const tbody = document.getElementById('memoryTbody');
        if (items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#999;padding:24px;">暂无记忆文件，请上传业务知识文档</td></tr>';
            updateMemorySummary(items);
            return;
        }
        tbody.innerHTML = items.map((m, idx) => {
            const isDb = m.kind === 'db';
            // .db 无编辑能力，用一个不可见的占位按钮保持与 .md 行的删除按钮位置对齐
            const editBtn = isDb
                ? `<button class="cfg-btn-sm cfg-btn-icon" disabled style="visibility:hidden;margin-right:4px;"><i class="fas fa-edit"></i></button>`
                : `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="previewMemory('${escJs(m.filename)}')" title="编辑" style="margin-right:4px;"><i class="fas fa-edit"></i></button>`;
            const typeBadge = isDb
                ? `<span class="badge" style="margin-left:6px;background:#5c6bc0;color:#fff;font-size:0.7rem;padding:2px 6px;border-radius:4px;">db</span>`
                : '';
            return `<tr>
                <td class="col-seq">${idx + 1}</td>
                <td>${escHtml(m.filename)}${typeBadge}</td>
                <td class="col-date">${fmtTs(m.updated_at)}</td>
                <td>${fmtSize(m.size)}</td>
                <td class="col-action">
                    ${editBtn}
                    <button class="cfg-btn-danger-sm" onclick="deleteMemoryFile('${escJs(m.filename)}')" title="删除"><i class="fas fa-trash-alt"></i></button>
                </td>
            </tr>`;
        }).join('');
        updateMemorySummary(items);
    } catch (err) {
        document.getElementById('memoryTbody').innerHTML = '<tr><td colspan="5" style="text-align:center;color:#e53e3e;padding:24px;">加载失败: ' + escHtml(err.message) + '</td></tr>';
    }
}

// 汇总记忆文件数量与总大小，用于「文件管理」面板的清空前提示
async function loadMemorySummary() {
    try {
        const res = await fetch(API + '/memory');
        const json = await res.json();
        const items = (json.data && json.data.items) || [];
        updateMemorySummary(items);
    } catch (err) {
        const el = document.getElementById('memorySummary');
        if (el) el.textContent = '无法获取记忆文件信息';
    }
}

function updateMemorySummary(items) {
    const el = document.getElementById('memorySummary');
    if (!el) return;
    const totalSize = items.reduce((s, m) => s + (m.size || 0), 0);
    el.textContent = items.length === 0
        ? '当前无记忆文件'
        : '当前共 ' + items.length + ' 个文件，总大小 ' + fmtSize(totalSize);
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

// ==== 运行状态 ====
let _monitorTimer = null;

function startMonitorTimer() {
    stopMonitorTimer();
    _monitorTimer = setInterval(loadMonitor, 5000);
}

function stopMonitorTimer() {
    if (_monitorTimer) {
        clearInterval(_monitorTimer);
        _monitorTimer = null;
    }
}

/** 相对时长：ageMs 为服务端算好的心跳年龄（毫秒），输出「X 秒前 / X 分钟前」 */
function fmtAgeMs(ageMs) {
    if (ageMs == null || isNaN(ageMs)) return '-';
    if (ageMs < 1000) return '刚刚';
    if (ageMs < 60000) return Math.floor(ageMs / 1000) + ' 秒前';
    if (ageMs < 3600000) return Math.floor(ageMs / 60000) + ' 分钟前';
    return Math.floor(ageMs / 3600000) + ' 小时前';
}

function statusDot(color, title) {
    return '<span class="monitor-dot" style="background:' + color + ';" title="' + escHtml(title) + '"></span>';
}

async function loadMonitor() {
    const summaryEl = document.getElementById('monitorSummary');
    const controlEl = document.getElementById('monitorControl');
    const listEl = document.getElementById('monitorRunnerList');
    try {
        const res = await fetch(API + '/monitor');
        const json = await res.json();
        const d = json.data || {};
        const runners = d.runners || [];
        const isCluster = d.mode === 'cluster';
        const upCount = runners.filter(r => r.status === 'up').length;
        const busySum = runners.reduce((s, r) => s + (r.busy || 0), 0);
        const freeSum = runners.reduce((s, r) => s + (r.free_slots || 0), 0);

        // 摘要卡片
        const cards = [
            { label: '部署模式', value: isCluster ? '集群（' + runners.length + ' 节点）' : '单实例（本机执行）', icon: 'fa-network-wired' },
            { label: '在线节点', value: upCount + ' / ' + runners.length, icon: 'fa-server' },
            { label: '运行中', value: d.queue.running, icon: 'fa-play-circle' },
            { label: '排队中', value: d.queue.pending, icon: 'fa-hourglass-half' },
            { label: '空闲槽位', value: isCluster ? freeSum : '-', icon: 'fa-battery-half' },
        ];
        summaryEl.innerHTML = cards.map(c =>
            '<div class="monitor-card"><div class="monitor-card-label"><i class="fas ' + c.icon + '"></i> ' + escHtml(c.label) + '</div>'
            + '<div class="monitor-card-value">' + escHtml(String(c.value)) + '</div></div>'
        ).join('');

        // 控制面信息条
        const maxPending = d.queue.max_pending || 0;
        controlEl.innerHTML =
            '<div class="monitor-control-bar">'
            + '<span><i class="fas fa-sliders-h"></i> 全局并发上限：<strong>' + escHtml(String(d.queue.max_concurrent)) + '</strong></span>'
            + '<span><i class="fas fa-layer-group"></i> 队列上限：<strong>' + escHtml(String(maxPending)) + '</strong></span>'
            + '<span><i class="fas fa-clock"></i> 控制面已运行：<strong>' + escHtml(fmtDuration(d.control_uptime_ms)) + '</strong></span>'
            + (isCluster ? '<span><i class="fas fa-heartbeat"></i> 心跳周期：<strong>' + escHtml(fmtDuration(d.runner.heartbeat_ms)) + '</strong></span>' : '')
            + '</div>';

        // 节点列表
        if (!isCluster) {
            listEl.innerHTML = '<p style="color:#888;">未配置远端 runner，任务在本进程内执行（单实例回退模式）。</p>';
            return;
        }

        let html = '<div class="table-scroll"><table class="result-table"><thead><tr>'
            + '<th class="col-status">状态</th><th class="col-node">节点</th><th class="col-num">容量</th>'
            + '<th class="col-num">运行中</th><th class="col-num">派发中</th><th class="col-num">空闲槽位</th>'
            + '<th class="col-date">最后心跳</th><th class="col-date">启动时长</th>'
            + '</tr></thead><tbody>';
        for (const r of runners) {
            const up = r.status === 'up';
            // 心跳是否超时由服务端判定（heartbeat_age_ms 基于控制面单机时间自比，避免客户端时钟偏差），
            // 前端只负责渲染，绝不用 Date.now() 与 last_heartbeat_ts 相减。
            const ageMs = r.heartbeat_age_ms;
            const stale = !!r.stale;
            const hbCell = up && ageMs != null
                ? (stale
                    ? '<span style="color:#f9a825;font-weight:600;">' + escHtml(fmtAgeMs(ageMs)) + '（超时）</span>'
                    : escHtml(fmtAgeMs(ageMs)))
                : '<span style="color:#999;">-</span>';
            // 容量不一致告警：仅对在线且已上报过 /status 的 runner 提示
            const capMismatch = up && r.reported_capacity != null && r.reported_capacity !== r.capacity;
            const capCell = capMismatch
                ? '<td class="col-num" style="color:#c62828;font-weight:600;" title="控制面配置 capacity=' + r.capacity
                    + '，runner 实际 RUNNER_MAX_CONCURRENT=' + r.reported_capacity + '，二者不一致，请对齐">⚠ ' + r.capacity + '</td>'
                : '<td class="col-num">' + r.capacity + '</td>';
            // 状态点：离线=红，在线但心跳超时=黄，在线=绿；hover 显示文字说明
            const dotColor = !up ? '#c62828' : (stale ? '#f9a825' : '#2e7d32');
            const dotTitle = !up ? '离线' : (stale ? '在线（心跳超时）' : '在线');
            html += '<tr>'
                + '<td class="col-status">' + statusDot(dotColor, dotTitle) + '</td>'
                + '<td class="col-node"><span class="node-name" title="' + escHtml(r.name + ' — ' + r.addr) + '">' + escHtml(r.name) + '</span></td>'
                + capCell
                + '<td class="col-num">' + r.running_count + '</td>'
                + '<td class="col-num">' + r.assigned + '</td>'
                + '<td class="col-num">' + r.free_slots + '</td>'
                + '<td>' + hbCell + '</td>'
                + '<td>' + escHtml(up && r.uptime_ms ? fmtDuration(r.uptime_ms) : '-') + '</td>'
                + '</tr>';
        }
        html += '</tbody></table></div>';
        listEl.innerHTML = html;
    } catch (err) {
        summaryEl.innerHTML = '<div style="color:#e53e3e;padding:12px 0;">加载失败: ' + escHtml(err.message) + '</div>';
        controlEl.innerHTML = '';
        listEl.innerHTML = '';
    }
}

// 文件选择后，在自定义按钮旁显示所选文件名
function bindFileLabel(inputId, nameId) {
    const input = document.getElementById(inputId);
    const nameEl = document.getElementById(nameId);
    if (!input || !nameEl) return;
    input.addEventListener('change', () => {
        nameEl.textContent = input.files && input.files[0] ? input.files[0].name : '未选择文件';
    });
}

async function uploadMemory() {
    const input = document.getElementById('memoryFileInput');
    const file = input.files[0];
    if (!file) return toast('请选择 .md / .xmind / .tar.gz / .tgz / .zip 文件', 'error');

    // 单文件快速预检（压缩包需解压后校验，由后端处理）
    const singleFile = /\.(md|xmind)$/i.test(file.name);
    if (singleFile && file.size > 100 * 1024) {
        toast('单个文件超过 100KB 上限，请精简内容', 'error');
        return;
    }

    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(API + '/memory/upload', { method: 'POST', body: fd });
    const json = await res.json();
    const resultEl = document.getElementById('memoryResult');
    if (json.code !== 0) {
        resultEl.innerHTML = '<span style="color:#e53935;">✗ ' + escHtml(json.message || '上传失败') + '</span>';
        return;
    }
    const uploaded = json.data.files || [];
    resultEl.innerHTML = '<span style="color:#2e7d32;">✓ 已上传 ' + json.data.total + ' 个文件: ' + escHtml(uploaded.join(', ')) + '</span>'
        + '<div style="margin-top:6px;">' + renderSyncResult(json.data.sync) + '</div>';
    toast('记忆文件已上传');
    switchMemoryTab('list');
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

// ==== 新建记忆文件 ====
function openNewMemoryFile() {
    document.getElementById('newMemoryFilename').value = '';
    document.getElementById('newMemoryFileModal').classList.add('show');
}

function closeNewMemoryFile() {
    document.getElementById('newMemoryFileModal').classList.remove('show');
}

async function createMemoryFile() {
    let filename = document.getElementById('newMemoryFilename').value.trim();
    if (!filename) return toast('请输入文件名', 'error');
    if (!/\.md$/i.test(filename)) return toast('文件名必须以 .md 结尾', 'error');

    // 已存在的文件不允许「新建」：直接报错（编辑请走文件列表的编辑入口）
    try {
        const res = await fetch(API + '/memory/' + encodeURIComponent(filename) + '/content');
        const json = await res.json();
        if (json.code === 0) {
            toast('文件「' + filename + '」已存在，不允许新建，请改用编辑', 'error');
            return;
        }
    } catch (_) { /* 网络错误先放行，后端 create 校验会兜底 */ }

    closeNewMemoryFile();

    // 复用现有编辑弹窗：填入空内容，直接进入编辑态
    _memoryEditState.filename = filename;
    _memoryEditState.baseHash = '';
    _memoryEditState.original = '';
    _memoryEditState.viewMode = 'source';
    _memoryEditState.editing = true;

    document.getElementById('memoryModalTitle').innerHTML = '<i class="fas fa-file-alt"></i> ' + escHtml(filename) + ' <span style="color:#2e7d32;font-size:0.78rem;">（新建）</span>';
    _memoryMdState.raw = '';
    renderMemoryLayout();
    document.getElementById('memoryContent').textContent = '';
    document.getElementById('memoryEditor').value = '';
    _applyMemoryView();
    document.getElementById('memoryModal').classList.add('show');
    setTimeout(function () { document.getElementById('memoryEditor').focus(); }, 100);
}

// ==== 记忆文件在线编辑（沿用提示词编辑交互：预览 / 编辑 / 乐观锁冲突检测） ====
let _memoryEditState = { filename: '', baseHash: '', original: '', viewMode: 'render', editing: false };
let _memoryMdState = { raw: '' };

function renderMemoryLayout() {
    const bodyEl = document.getElementById('memoryRender');
    const tocEl = document.getElementById('memoryToc');
    if (!bodyEl) return;
    renderMarkdownLayout({ raw: _memoryMdState.raw, bodyEl: bodyEl, tocEl: tocEl });
}

// 按当前状态统一控制记忆弹窗各元素的显隐
function _applyMemoryView() {
    const render = document.getElementById('memoryRender');
    const layout = document.getElementById('memoryMdLayout');
    const content = document.getElementById('memoryContent'); // 只读源码 pre
    const editor = document.getElementById('memoryEditor');   // 可编辑 textarea
    const editBar = document.getElementById('memoryEditBar'); // 编辑提示栏
    const saveBtn = document.getElementById('memorySaveBtn'); // 顶部保存
    const closeBtn = document.getElementById('memoryCloseBtn'); // 顶部关闭/取消
    const btn = document.getElementById('memoryModeBtn');

    const isRender = _memoryEditState.viewMode === 'render';
    const editing = !isRender && _memoryEditState.editing;

    render.style.display = isRender ? 'block' : 'none';
    layout.style.display = isRender ? 'flex' : 'none';
    content.style.display = (!isRender && !editing) ? 'block' : 'none';
    editor.style.display = (!isRender && editing) ? 'block' : 'none';
    editBar.style.display = (!isRender && editing) ? 'flex' : 'none';
    if (saveBtn) saveBtn.style.display = (!isRender && editing) ? 'inline-block' : 'none';

    // 编辑态下「关闭」改名为「取消」：放弃改动并回到预览态；预览态才是真正关闭弹窗
    if (closeBtn) closeBtn.innerHTML = (!isRender && editing) ? '取消' : '<i class="fas fa-times"></i> 关闭';

    // 切换按钮：编辑态下隐藏；预览态显示「编辑」
    if (btn) {
        btn.style.display = editing ? 'none' : 'inline-block';
        if (!editing) {
            btn.innerHTML = isRender ? '<i class="fas fa-edit"></i> 编辑' : '<i class="fas fa-eye"></i> 渲染';
        }
    }
}

async function previewMemory(filename) {
    try {
        const res = await fetch(API + '/memory/' + encodeURIComponent(filename) + '/content');
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '获取失败', 'error');
            return;
        }
        _memoryEditState.filename = filename;
        _memoryEditState.baseHash = json.data.hash || '';
        _memoryEditState.original = '';
        _memoryEditState.viewMode = 'render';
        _memoryEditState.editing = false;
        document.getElementById('memoryModalTitle').innerHTML = '<i class="fas fa-file-alt"></i> ' + escHtml(filename);
        _memoryMdState.raw = json.data.content || '';
        renderMemoryLayout();
        document.getElementById('memoryContent').textContent = json.data.content || '';
        document.getElementById('memoryEditor').value = '';
        _applyMemoryView();
        document.getElementById('memoryModal').classList.add('show');
    } catch (err) {
        toast('预览失败: ' + err.message, 'error');
    }
}

// 「编辑 / 预览」切换：编辑态即可编辑的源码
function toggleMemoryView() {
    if (_memoryEditState.viewMode === 'render') {
        enterMemoryEdit();
    } else {
        // 编辑 → 预览：编辑态下有未保存改动时二次确认
        if (_memoryEditState.editing) {
            const editor = document.getElementById('memoryEditor');
            if (editor && editor.value !== _memoryEditState.original) {
                if (!confirm('有未保存的改动，切换回预览将丢失修改，确定继续？')) return;
            }
        }
        _memoryEditState.viewMode = 'render';
        _memoryEditState.editing = false;
        _applyMemoryView();
    }
}

// 进入编辑态：先拉取服务端最新内容 + 哈希（不直接使用预览缓存，避免过期）
async function enterMemoryEdit() {
    const filename = _memoryEditState.filename;
    if (!filename) return toast('未定位到文件', 'error');
    try {
        const res = await fetch(API + '/memory/' + encodeURIComponent(filename) + '/content');
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '读取失败', 'error');
            return;
        }
        _memoryEditState.baseHash = json.data.hash || '';
        _memoryEditState.original = json.data.content || '';
        document.getElementById('memoryEditor').value = json.data.content || '';
        _memoryEditState.viewMode = 'source';
        _memoryEditState.editing = true;
        _applyMemoryView();
        document.getElementById('memoryEditor').focus();
    } catch (err) {
        toast('读取失败: ' + err.message, 'error');
    }
}

// 保存：带 base_hash 提交，遇 409 弹出冲突处理
async function saveMemoryEdit(force) {
    const filename = _memoryEditState.filename;
    const content = document.getElementById('memoryEditor').value;
    if (!filename) return toast('未定位到文件', 'error');
    try {
        const res = await fetch(API + '/memory/' + encodeURIComponent(filename), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content, base_hash: _memoryEditState.baseHash, force: !!force }),
        });
        const json = await res.json();
        if (res.status === 409) {
            // 冲突：把服务端最新内容呈现给用户，提供「强制覆盖」
            const serverContent = (json.data && json.data.content) || '';
            const serverHash = (json.data && json.data.hash) || '';
            showMemoryConflict(filename, serverContent, serverHash);
            return;
        }
        if (json.code !== 0) {
            toast(json.message || '保存失败', 'error');
            return;
        }
        toast('保存成功，下一个新任务生效');
        // 更新基准哈希与原始内容，回到预览态，并刷新列表
        _memoryEditState.baseHash = (json.data && json.data.hash) || '';
        _memoryEditState.original = content;
        _memoryMdState.raw = content;
        renderMemoryLayout();
        document.getElementById('memoryContent').textContent = content;
        _memoryEditState.viewMode = 'render';
        _memoryEditState.editing = false;
        _applyMemoryView();
        loadMemories();
    } catch (err) {
        toast('保存失败: ' + err.message, 'error');
    }
}

// 冲突弹窗：对比服务端最新内容与本地改动，提供取消 / 强制覆盖
function showMemoryConflict(filename, serverContent, serverHash) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-overlay show';
    wrap.innerHTML =
        '<div class="modal-lg" style="display:flex;flex-direction:column;">'
        + '<h3 style="display:flex;align-items:center;gap:8px;flex-shrink:0;"><i class="fas fa-triangle-exclamation" style="color:#e65100;"></i> 检测到冲突</h3>'
        + '<p style="margin:12px 0 0;color:#555;font-size:0.85rem;">文件 <code>' + escHtml(filename) + '</code> 已被他人或上传包修改。你的改动尚未保存。</p>'
        + '<div style="margin-top:16px;flex:1;min-height:0;overflow:auto;">'
        + '<div style="font-weight:600;margin-bottom:6px;color:#2c3e50;">服务端最新内容：</div>'
        + '<pre style="margin:0 0 16px;padding:12px;background:#2d2d2d;color:#f8f8f2;border-radius:8px;font-size:0.8rem;white-space:pre-wrap;word-break:break-all;max-height:240px;overflow:auto;">' + escHtml(serverContent) + '</pre>'
        + '<div style="font-weight:600;margin-bottom:6px;color:#2c3e50;">你的本地改动：</div>'
        + '<pre style="margin:0;padding:12px;background:#1e1e1e;color:#f8f8f2;border-radius:8px;font-size:0.8rem;white-space:pre-wrap;word-break:break-all;max-height:240px;overflow:auto;">' + escHtml(document.getElementById('memoryEditor').value) + '</pre>'
        + '</div>'
        + '<div class="modal-actions">'
        + '<button type="button" class="cfg-btn cfg-btn-reset" onclick="this.closest(\'.modal-overlay\').remove()"><i class="fas fa-times"></i> 取消</button>'
        + '<button type="button" class="cfg-btn cfg-btn-save" onclick="forceOverwriteMemory(\'' + escJs(serverHash) + '\', this)"><i class="fas fa-triangle-exclamation"></i> 强制覆盖</button>'
        + '</div>'
        + '</div>';
    document.body.appendChild(wrap);
    wrap.addEventListener('click', function(e) { if (e.target === wrap) wrap.remove(); });
}

// 强制覆盖：以当前编辑框内容 + 服务端最新 hash 作为 base，跳过冲突校验
function forceOverwriteMemory(serverHash, btn) {
    btn.closest('.modal-overlay').remove();
    _memoryEditState.baseHash = serverHash;
    saveMemoryEdit(true);
}

function closeMemoryModal() {
    // 编辑态下「关闭」按钮文案为「取消」：放弃改动并回到预览态，不真正关闭弹窗
    if (_memoryEditState.editing) {
        const editor = document.getElementById('memoryEditor');
        if (editor && editor.value !== _memoryEditState.original) {
            if (!confirm('有未保存的改动，确定放弃修改？')) return;
        }
        _memoryEditState.viewMode = 'render';
        _memoryEditState.editing = false;
        _applyMemoryView();
        return;
    }
    document.getElementById('memoryModal').classList.remove('show');
}

async function deleteMemoryFile(filename) {
    if (!confirm('确定删除记忆文件 ' + filename + '？\\n删除后下一个新任务将不再能查到此知识。')) return;
    try {
        const res = await fetch(API + '/memory/' + encodeURIComponent(filename), { method: 'DELETE' });
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '删除失败', 'error');
            return;
        }
        toast('已删除', 'success');
        loadMemories();
    } catch (err) {
        toast('删除失败: ' + err.message, 'error');
    }
}

async function clearAllMemories() {
    let summary = '';
    try {
        const r = await fetch(API + '/memory');
        const j = await r.json();
        const items = (j.data && j.data.items) || [];
        const totalSize = items.reduce((s, m) => s + (m.size || 0), 0);
        summary = items.length === 0
            ? '当前无记忆文件。'
            : '当前共 ' + items.length + ' 个文件，总大小 ' + fmtSize(totalSize) + '。';
    } catch {}
    if (!confirm('确定要清空全部记忆文件吗？\n\n' + summary + '\n\n此操作不可逆，清空后所有 Agent 任务将无法再读取任何业务知识。建议先确认是否需要保留。')) return;
    try {
        const res = await fetch(API + '/memory', { method: 'DELETE' });
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '清空失败', 'error');
            return;
        }
        toast(json.message || '已清空', 'success');
        loadMemories();
    } catch (err) {
        toast('清空失败: ' + err.message, 'error');
    }
}

async function syncMemoryToRunners() {
    const resultEl = document.getElementById('memorySyncResult');
    if (resultEl) resultEl.innerHTML = '<span style="color:#888;">正在同步到各 Runner…</span>';
    try {
        const res = await fetch(API + '/memory/sync', { method: 'POST' });
        const json = await res.json();
        if (json.code !== 0) {
            if (resultEl) resultEl.innerHTML = '<span style="color:#e53935;">✗ 同步失败: ' + escHtml(json.message || '未知错误') + '</span>';
            toast('同步失败', 'error');
            return;
        }
        const d = json.data || {};
        const failed = d.failed ?? 0;
        let html = renderSyncResult(d);
        if (!html) html = '当前未配置任何 Runner（单机模式），无需同步。';
        if (resultEl) resultEl.innerHTML = html;
        toast(failed === 0 ? '同步完成' : '部分 Runner 同步失败', failed === 0 ? 'success' : 'error');
    } catch (err) {
        if (resultEl) resultEl.innerHTML = '<span style="color:#e53935;">✗ 同步失败: ' + escHtml(err.message) + '</span>';
        toast('同步失败: ' + err.message, 'error');
    }
}

function downloadMemory() {
    // 直接以浏览器下载方式拉取打包好的 tar.gz
    const a = document.createElement('a');
    a.href = API + '/memory/download';
    a.download = '';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast('开始下载记忆库', 'success');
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

// ==== 岗位配置（CSV / Tar / 预览） ====

// 下载 CSV 模板
function downloadCsvTemplate() {
    window.location.href = API + '/prompt-config/template';
}

// 单条添加配置项（全局环境变量）— 打开弹窗
// 传入现有 key / value / note 则进入编辑模式（key 锁定，仅改 value/note）
function openCfgModal(key, value, note) {
    const keyInput = document.getElementById('cfgKeyInput');
    const edit = key !== undefined;
    document.getElementById('cfgModalTitle').textContent = edit ? '编辑全局环境变量' : '添加全局环境变量';
    document.getElementById('cfgEditHint').style.display = edit ? 'block' : 'none';
    keyInput.value = key || '';
    keyInput.readOnly = edit;
    document.getElementById('cfgValueInput').value = value || '';
    document.getElementById('cfgNoteInput').value = note || '';
    document.getElementById('cfgModal').classList.add('show');
    if (edit) document.getElementById('cfgValueInput').focus();
    else keyInput.focus();
}

function closeCfgModal() {
    const keyInput = document.getElementById('cfgKeyInput');
    keyInput.readOnly = false;
    document.getElementById('cfgModal').classList.remove('show');
}

// 单条添加配置项 — 提交保存
async function addConfigItem() {
    const keyInput = document.getElementById('cfgKeyInput');
    const editing = keyInput.readOnly;
    const key = keyInput.value.trim();
    const value = document.getElementById('cfgValueInput').value;
    const note = document.getElementById('cfgNoteInput').value.trim();
    if (!key) return toast('请输入 key', 'error');
    if (/^dp_/i.test(key)) return toast('key 不能以 DP_ 开头（前缀由系统自动添加）', 'error');
    if (!value) return toast('请输入 value', 'error');

    const res = await fetch(API + '/prompt-config/item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value, note }),
    });
    const json = await res.json();
    if (json.code !== 0) {
        toast(json.message || '添加失败', 'error');
        return;
    }
    closeCfgModal();
    await loadConfigKeys();
    toast(editing ? '已保存' : '已添加');
}

// 单条删除配置项
async function deleteConfigItem(key) {
    if (!confirm('确认删除配置项 ' + key + ' ？')) return;
    const res = await fetch(API + '/prompt-config/item/' + encodeURIComponent(key), { method: 'DELETE' });
    const json = await res.json();
    if (json.code !== 0) {
        toast(json.message || '删除失败', 'error');
        return;
    }
    await loadConfigKeys();
    toast('已删除');
}

// 上传 CSV
async function uploadCsv() {
    const input = document.getElementById('csvFileInput');
    const file = input.files[0];
    if (!file) return toast('请选择 CSV 文件', 'error');

    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(API + '/prompt-config/upload-csv', { method: 'POST', body: fd });
    const json = await res.json();
    if (json.code !== 0) {
        document.getElementById('csvResult').innerHTML = `<span style="color:#e53935;">✗ ${escHtml(json.message || '上传失败')}</span>`;
        return;
    }
    const keys = json.data.keys || [];
    document.getElementById('csvResult').innerHTML = `<span style="color:#2e7d32;">✓ 已导入 ${json.data.imported} 个配置项</span>`;
    // 刷新 key 列表
    await loadConfigKeys();
    toast('CSV 配置已导入');
}

// 加载配置 key 列表
async function loadConfigKeys() {
    const res = await fetch(API + '/prompt-config');
    const json = await res.json();
    const rows = (json.data && json.data.rows) || [];
    const table = document.getElementById('configKeysTable');
    const empty = document.getElementById('configKeysEmpty');
    if (rows.length === 0) {
        table.innerHTML = '';
        if (empty) empty.style.display = 'block';
        return;
    }
    if (empty) empty.style.display = 'none';

    // 先获取明文（供敏感项切换用）
    let revealMap = {};
    try {
        const rr = await fetch(API + '/prompt-config?reveal=1');
        const rj = await rr.json();
        const rrows = (rj.data && rj.data.rows) || [];
        rrows.forEach(r => { revealMap[r.key] = r.value; });
    } catch {}

    let html = '<table class="result-table" style="font-size:0.85rem;">';
    html += '<thead><tr><th>Key</th><th class="col-val">值</th><th>说明</th><th class="col-action">操作</th></tr></thead><tbody>';
    rows.forEach((r, idx) => {
        const key = escHtml(r.key);
        const note = escHtml(r.note || '-');
        const uid = 'val-' + idx;
        const delBtn = '<button class="cfg-btn-sm del-btn" data-key="' + key + '" title="删除"><i class="fas fa-trash-alt"></i></button>';
        const copyBtn = '<button class="cfg-btn-sm copy-btn" data-key="' + key + '" data-idx="' + idx + '" title="复制值"><i class="fas fa-copy"></i></button>';
        const editBtn = '<button class="cfg-btn-sm edit-btn" data-key="' + key + '" data-idx="' + idx + '" title="编辑"><i class="fas fa-edit"></i></button>';
        if (r.is_secret) {
            html += '<tr><td><code>' + key + '</code></td>'
                + '<td class="val-cell"><span class="val-text" id="' + uid + '" title="' + escHtml(r.value) + '">' + escHtml(r.value) + '</span> '
                + '<button class="cfg-btn-sm eye-btn" data-idx="' + idx + '" data-key="' + key + '"><i class="fas fa-eye"></i></button></td>'
                + '<td>' + note + '</td>'
                + '<td>' + editBtn + ' ' + copyBtn + ' ' + delBtn + '</td></tr>';
        } else {
            html += '<tr><td><code>' + key + '</code></td>'
                + '<td class="val-cell"><span class="val-text" title="' + escHtml(r.value) + '">' + escHtml(r.value) + '</span></td>'
                + '<td>' + note + '</td>'
                + '<td>' + editBtn + ' ' + copyBtn + ' ' + delBtn + '</td></tr>';
        }
    });
    html += '</tbody></table>';
    table.innerHTML = html;

    // 事件委托：复制按钮
    table.querySelectorAll('.copy-btn').forEach(btn => {
        btn.addEventListener('click', function() {
            const idx = parseInt(this.dataset.idx);
            const key = this.dataset.key;
            const plain = (revealMap[key] !== undefined ? revealMap[key] : (rows[idx] && rows[idx].value)) || '';
            copyText(plain).then(ok => {
                toast(ok ? '已复制 ' + key : '复制失败', ok ? 'success' : 'error');
            });
        });
    });

    // 事件委托：眼睛按钮
    table.querySelectorAll('.eye-btn').forEach(btn => {
        btn.addEventListener('click', function() {
            const idx = parseInt(this.dataset.idx);
            const key = this.dataset.key;
            const span = document.getElementById('val-' + idx);
            if (!span) return;
            if (span.dataset.revealed === '1') {
                // 切回脱敏
                span.textContent = rows[idx].value;
                span.title = rows[idx].value;
                span.dataset.revealed = '0';
                this.innerHTML = '<i class="fas fa-eye"></i>';
            } else {
                // 切到明文
                const plain = revealMap[key] || rows[idx].value;
                span.textContent = plain;
                span.title = plain;
                span.dataset.revealed = '1';
                this.innerHTML = '<i class="fas fa-eye-slash"></i>';
            }
        });
    });

    // 事件委托：删除按钮
    table.querySelectorAll('.del-btn').forEach(btn => {
        btn.addEventListener('click', function() {
            deleteConfigItem(this.dataset.key);
        });
    });

    // 事件委托：编辑按钮
    table.querySelectorAll('.edit-btn').forEach(btn => {
        btn.addEventListener('click', function() {
            const idx = parseInt(this.dataset.idx);
            const key = this.dataset.key;
            // 编辑时 value 取明文（敏感项用 revealMap 中的真实值）
            const plain = (revealMap[key] !== undefined ? revealMap[key] : (rows[idx] && rows[idx].value)) || '';
            openCfgModal(key, plain, rows[idx] ? rows[idx].note : '');
        });
    });
}

// 复制全部系统变量（key=value 逐行）
async function copyAllConfigKeys() {
    try {
        const rr = await fetch(API + '/prompt-config?reveal=1');
        const rj = await rr.json();
        const rrows = (rj.data && rj.data.rows) || [];
        if (rrows.length === 0) return toast('暂无配置项', 'error');
        const text = rrows.map(r => r.key + '=' + r.value).join('\n');
        const ok = await copyText(text);
        toast(ok ? '已复制全部 ' + rrows.length + ' 项' : '复制失败', ok ? 'success' : 'error');
    } catch (err) {
        toast('复制失败: ' + err.message, 'error');
    }
}

// 上传 Tar
async function uploadTar() {
    const input = document.getElementById('tarFileInput');
    const file = input.files[0];
    if (!file) return toast('请选择 .tar / .tar.gz / .tgz / .zip 文件', 'error');

    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(API + '/prompt-tar/upload', { method: 'POST', body: fd });
    const json = await res.json();
    const resultEl = document.getElementById('tarResult');
    if (json.code !== 0) {
        let html = `<span style="color:#e53935;">✗ ${escHtml(json.message || '上传失败')}</span>`;
        if (json.data && json.data.errors && json.data.errors.length) {
            html += '<ul style="margin-top:8px;color:#e53935;">' + json.data.errors.map(e => `<li>${escHtml(e)}</li>`).join('') + '</ul>';
        }
        resultEl.innerHTML = html;
        return;
    }
    resultEl.innerHTML = `<span style="color:#2e7d32;">✓ 已上传 ${json.data.total} 个文件</span>`;
    if (json.data.warnings && json.data.warnings.length) {
        resultEl.innerHTML += '<ul style="margin-top:8px;color:#e65100;">' + json.data.warnings.map(w => `<li>⚠ ${escHtml(w)}</li>`).join('') + '</ul>';
    }
    toast('Prompt 文件包已上传');
    await loadPreview();
    await refreshIfaceView();
}

// 下载 tar
function downloadTar() {
    window.location.href = API + '/prompt-tar/download';
}

// 加载预览
async function loadPreview() {
    const res = await fetch(API + '/prompt-preview');
    const json = await res.json();
    const previews = (json.data && json.data.previews) || [];
    const wrap = document.getElementById('previewWrap');
    const container = document.getElementById('previewFiles');
    if (previews.length === 0) {
        wrap.style.display = 'none';
        return;
    }
    wrap.style.display = 'block';
    // 按路径构建目录树：{ dirs: {名: 子树}, files: [{name, idx}] }
    const root = { dirs: {}, files: [] };
    previews.forEach((p, idx) => {
        const parts = p.file.split('/');
        let node = root;
        parts.forEach((part, i) => {
            if (i === parts.length - 1) {
                node.files.push({ name: part, idx });
            } else {
                if (!node.dirs[part]) node.dirs[part] = { dirs: {}, files: [] };
                node = node.dirs[part];
            }
        });
    });
    container.innerHTML =
        '<div class="file-tree-root"><i class="fas fa-folder-open"></i> prompts/</div>' +
        renderFileTree(root, '');
    // 缓存预览数据供弹窗使用
    window._promptPreviews = previews;
}

// 递归渲染文件树（目录在前、文件在后，各自按名称排序）
function renderFileTree(node, path) {
    let html = '';
    const dirNames = Object.keys(node.dirs).sort();
    dirNames.forEach((dirName) => {
        const fullPath = path + dirName + '/';
        const uid = 'dir-' + fullPath.replace(/[^a-zA-Z0-9]/g, '_');
        html +=
            '<div class="file-tree-dir">' +
                '<div class="file-tree-row file-tree-dir-row" onclick="toggleFileDir(\'' + uid + '\')" title="' + escHtml(dirName) + '/">' +
                    '<i class="fas fa-chevron-right file-tree-chevron" id="' + uid + '-chevron"></i>' +
                    '<i class="fas fa-folder file-tree-dir-icon"></i>' +
                    '<span class="file-tree-name">' + escHtml(dirName) + '</span>' +
                '</div>' +
                '<div class="file-tree-children" id="' + uid + '" style="display:none;">' +
                    renderFileTree(node.dirs[dirName], fullPath) +
                '</div>' +
            '</div>';
    });
    const files = node.files.slice().sort((a, b) => a.name.localeCompare(b.name));
    files.forEach((f) => {
        const p = (window._promptPreviews || [])[f.idx];
        const mtime = p && p.mtime ? fmtTs(p.mtime) : '';
        html +=
            '<div class="file-tree-row file-tree-file-row" onclick="openPromptPreview(' + f.idx + ')" title="' + escHtml(path + f.name) + '">' +
                '<i class="fas fa-file-code file-tree-file-icon"></i>' +
                '<span class="file-tree-name">' + escHtml(f.name) + '</span>' +
                (mtime ? '<span class="file-tree-mtime" title="更新时间">' + escHtml(mtime) + '</span>' : '') +
            '</div>';
    });
    return html;
}

// 折叠 / 展开目录
function toggleFileDir(uid) {
    const el = document.getElementById(uid);
    const chevron = document.getElementById(uid + '-chevron');
    if (!el) return;
    const collapsed = el.style.display === 'none';
    el.style.display = collapsed ? 'block' : 'none';
    if (chevron) {
        chevron.className = 'fas ' + (collapsed ? 'fa-chevron-down' : 'fa-chevron-right') + ' file-tree-chevron';
    }
}

// 打开提示词模板预览弹窗
function openPromptPreview(idx) {
    const previews = window._promptPreviews || [];
    const p = previews[idx];
    if (!p) return;
    showPromptPreview(p.file, p.raw || '', p.variables || []);
}

// 回滚/上传后：若预览弹窗正开着且是当前文件，用最新内容刷新它（避免关掉重开）
async function refreshOpenPromptPreview(file) {
    const modal = document.getElementById('promptPreviewModal');
    if (!modal || !modal.classList.contains('show')) return;
    if (!file || _promptEditState.file !== file) return;
    try {
        const res = await fetch(API + '/prompt-file?file=' + encodeURIComponent(file));
        const json = await res.json();
        if (json.code !== 0 || !json.data) return;
        // 刷新预览态内容（回滚时预览必为 render 态，历史按钮只在 render 态可见）
        _promptMdState.raw = json.data.content || '';
        renderPromptLayout();
        document.getElementById('promptPreviewContent').textContent = json.data.content || '';
        document.getElementById('promptPreviewEditor').value = '';
    } catch (_) { /* 刷新失败不阻塞 */ }
}

// 从服务目录表直接预览（普通用户亦可用，接口返回自带 prompt 内容）
function previewInterfaceByPath(path) {
    const iface = (_ifaceList || []).find(i => i.path === path);
    if (!iface) return toast('未找到该服务对应的模板', 'error');
    showPromptPreview(iface.path, iface.prompt || '', [], true);
}

// 统一渲染预览弹窗：file 用于标题，raw 为 markdown 原文，variables 为变量清单（可选）。
// readonly 为 true 时进入「只读预览」：仅显示渲染结果，隐藏编辑/源码切换按钮（服务目录入口）。
function showPromptPreview(file, raw, variables, readonly) {
    // 记录当前预览的文件与状态，供「预览/编辑」切换与编辑态使用
    _promptEditState.file = file || '';
    _promptEditState.baseHash = '';
    _promptEditState.original = '';
    _promptEditState.viewMode = 'render';
    _promptEditState.editing = false;
    _promptEditState.hasVars = !!(variables && variables.length);
    _promptEditState.readonly = !!readonly;

    document.getElementById('promptPreviewTitle').innerHTML = '<i class="fas fa-file-code"></i> ' + escHtml(file);

    // 预览态内容（预览 HTML 与只读源码各备一份；可编辑文件切编辑态时会改用 textarea）
    _promptMdState.raw = raw || '';
    _promptMdState.items = [];
    renderPromptLayout();
    document.getElementById('promptPreviewContent').textContent = raw || '';
    document.getElementById('promptPreviewEditor').value = '';

    // 填充变量清单（仅填充列表，显隐交由 _applyPromptView 统一控制）
    const varsList = document.getElementById('promptPreviewVarsList');
    if (variables && variables.length > 0) {
        varsList.innerHTML = variables.map(function (v, i) {
            return '<span title="' + escHtml(v.hint) + '" style="display:inline-block;padding:2px 6px;font-size:0.78rem;color:#2c3e50;">(' + (i + 1) + ') ' + escHtml(v.label) + '</span>';
        }).join('');
    } else {
        varsList.innerHTML = '';
    }

    _applyPromptView();
    document.getElementById('promptPreviewModal').classList.add('show');
}

// ==== 提示词在线编辑（乐观锁：基于内容哈希的冲突检测） ====

// 在线编辑状态：
//   file     相对路径
//   baseHash 进入编辑时服务端内容哈希
//   original 进入编辑时的原始内容（用于判断是否有未保存改动）
//   viewMode 'render'（预览）| 'source'（编辑）
//   editing  source 态下是否可编辑（可编辑文件用 textarea，否则用只读 pre）
//   readonly 只读预览：仅显示渲染结果，隐藏切换/编辑入口
let _promptEditState = { file: '', baseHash: '', original: '', viewMode: 'render', editing: false, hasVars: false, readonly: false };

// ==== 提示词预览的「编号 / 目录」状态（渲染层，固定输出编号 + 目录） ====
let _promptMdState = { raw: '', items: [] };

function renderPromptLayout() {
    const bodyEl = document.getElementById('promptPreviewRender');
    const tocEl = document.getElementById('promptPreviewToc');
    if (!bodyEl) return;
    renderMarkdownLayout({
        raw: _promptMdState.raw,
        bodyEl: bodyEl,
        tocEl: tocEl,
        onReady: function (res) { _promptMdState.items = res.items; }
    });
}

// 是否允许在线编辑该文件：仅服务目录模板，排除 claude-md.md、sections/、_ 前缀
function isEditablePromptFile(file) {
    if (!file || !/\.md$/.test(file)) return false;
    const parts = String(file).split('/');
    for (const seg of parts) {
        if (seg === 'sections' || seg.startsWith('_')) return false;
    }
    if (parts[parts.length - 1] === 'claude-md.md') return false;
    return true;
}

// ==== 新建提示词模板 ====
function openNewPromptFile() {
    document.getElementById('newPromptFilePath').value = '';
    document.getElementById('newPromptFileModal').classList.add('show');
}

function closeNewPromptFile() {
    document.getElementById('newPromptFileModal').classList.remove('show');
}

async function createPromptFile() {
    const file = document.getElementById('newPromptFilePath').value.trim();
    if (!file) return toast('请输入文件路径', 'error');
    if (!/\.md$/.test(file)) return toast('文件名必须以 .md 结尾', 'error');
    if (!isEditablePromptFile(file)) return toast('不支持该路径：排除 claude-md.md、sections/、_ 前缀', 'error');

    // 已存在的文件不允许「新建」：直接报错（编辑请走文件列表的编辑入口）
    try {
        const res = await fetch(API + '/prompt-file?file=' + encodeURIComponent(file));
        const json = await res.json();
        if (json.code === 0) {
            toast('文件「' + file + '」已存在，不允许新建，请改用编辑', 'error');
            return;
        }
    } catch (_) { /* 网络错误先放行，后端 create 校验会兜底 */ }

    closeNewPromptFile();

    // 复用现有编辑弹窗：填入空内容 + 文件路径，直接进入编辑态
    _promptEditState.file = file;
    _promptEditState.baseHash = '';
    _promptEditState.original = '';
    _promptEditState.viewMode = 'source';
    _promptEditState.editing = true;
    _promptEditState.hasVars = false;
    _promptEditState.readonly = false;

    document.getElementById('promptPreviewTitle').innerHTML = '<i class="fas fa-file-code"></i> ' + escHtml(file) + ' <span style="color:#2e7d32;font-size:0.78rem;">（新建）</span>';
    _promptMdState.raw = '';
    renderPromptLayout();
    document.getElementById('promptPreviewContent').textContent = '';
    document.getElementById('promptPreviewEditor').value = '';
    document.getElementById('promptPreviewEditor').disabled = false;
    document.getElementById('promptPreviewVarsList').innerHTML = '';
    document.getElementById('promptPreviewEditHint').innerHTML = '<span style="color:#888;font-size:0.78rem;">新文件保存即写入磁盘，目录不存在会自动创建，下一个新任务生效。</span>';

    _applyPromptView();
    document.getElementById('promptPreviewModal').classList.add('show');
    setTimeout(function () { document.getElementById('promptPreviewEditor').focus(); }, 100);
}

// 按当前状态统一控制预览弹窗各元素的显隐
function _applyPromptView() {
    const render = document.getElementById('promptPreviewRender');
    const layout = document.getElementById('promptPreviewMdLayout');
    const content = document.getElementById('promptPreviewContent'); // 只读源码 pre
    const editor = document.getElementById('promptPreviewEditor');   // 可编辑 textarea
    const editBar = document.getElementById('promptPreviewEditBar'); // 编辑提示栏
    const saveBtn = document.getElementById('promptPreviewSaveBtn'); // 顶部保存
    const closeBtn = document.getElementById('promptPreviewCloseBtn'); // 顶部关闭/取消
    const vars = document.getElementById('promptPreviewVars');
    const btn = document.getElementById('promptPreviewModeBtn');
    const historyBtn = document.getElementById('promptPreviewHistoryBtn');

    const isRender = _promptEditState.viewMode === 'render';
    const editing = !isRender && _promptEditState.editing;

    render.style.display = isRender ? 'block' : 'none';
    layout.style.display = isRender ? 'flex' : 'none';
    content.style.display = (!isRender && !editing) ? 'block' : 'none';
    editor.style.display = (!isRender && editing) ? 'block' : 'none';
    editBar.style.display = (!isRender && editing) ? 'flex' : 'none';
    if (saveBtn) saveBtn.style.display = (!isRender && editing) ? 'inline-block' : 'none';
    if (vars) vars.style.display = (isRender && _promptEditState.hasVars) ? 'block' : 'none';

    // 历史按钮：仅管理员 + 可编辑文件 + 预览态显示
    if (historyBtn) {
        const showHistory = _isAdmin && isEditablePromptFile(_promptEditState.file) && isRender;
        historyBtn.style.display = showHistory ? 'inline-block' : 'none';
    }

    // 编辑态下「关闭」改名为「取消」：放弃改动并回到预览态；预览态才是真正关闭弹窗
    if (closeBtn) closeBtn.innerHTML = (!isRender && editing) ? '取消' : '<i class="fas fa-times"></i> 关闭';

    // 切换按钮：只读预览或编辑态下隐藏；预览态与「只读源码」态均显示，保证可来回切换
    if (btn) {
        const showSwitch = !_promptEditState.readonly && !editing;
        btn.style.display = showSwitch ? 'inline-block' : 'none';
        if (showSwitch) {
            if (!isRender) {
                // 只读源码态（claude-md.md、sections/ 等不可编辑文件）：切回渲染
                btn.innerHTML = '<i class="fas fa-eye"></i> 渲染';
            } else {
                btn.innerHTML = (_isAdmin && isEditablePromptFile(_promptEditState.file))
                    ? '<i class="fas fa-edit"></i> 编辑'
                    : '<i class="fas fa-code"></i> 源码';
            }
        }
    }
}

// 「编辑 / 预览」切换：编辑态即可编辑的源码（可编辑文件），不可编辑文件仍是只读源码
function togglePromptView() {
    if (_promptEditState.viewMode === 'render') {
        // 预览 → 编辑
        if (_isAdmin && isEditablePromptFile(_promptEditState.file)) {
            enterPromptEdit();
        } else {
            _promptEditState.viewMode = 'source';
            _promptEditState.editing = false;
            _applyPromptView();
        }
    } else {
        // 编辑 → 预览：编辑态下有未保存改动时二次确认
        if (_promptEditState.editing) {
            const editor = document.getElementById('promptPreviewEditor');
            if (editor.value !== _promptEditState.original) {
                if (!confirm('有未保存的改动，切换回预览将丢失修改，确定继续？')) return;
            }
        }
        _promptEditState.viewMode = 'render';
        _promptEditState.editing = false;
        _applyPromptView();
    }
}

// 进入编辑态：先拉取服务端最新内容 + 哈希（不直接使用预览缓存，避免过期）
async function enterPromptEdit() {
    const file = _promptEditState.file;
    if (!file) return toast('未定位到文件', 'error');
    // 先切到编辑态并显示加载中，避免 fetch 期间界面无反馈
    _promptEditState.viewMode = 'source';
    _promptEditState.editing = true;
    _applyPromptView();
    const editor = document.getElementById('promptPreviewEditor');
    if (editor) editor.value = '';
    if (editor) editor.disabled = true;
    document.getElementById('promptPreviewEditHint').innerHTML = '<span style="color:#888;"><i class="fas fa-spinner fa-spin"></i> 加载中...</span>';
    try {
        const res = await fetch(API + '/prompt-file?file=' + encodeURIComponent(file));
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '读取失败', 'error');
            // 回到渲染态
            _promptEditState.viewMode = 'render';
            _promptEditState.editing = false;
            _applyPromptView();
            return;
        }
        _promptEditState.baseHash = json.data.hash || '';
        _promptEditState.original = json.data.content || '';
        if (editor) editor.value = json.data.content || '';
        if (editor) editor.disabled = false;
        if (editor) editor.focus();
        document.getElementById('promptPreviewEditHint').innerHTML = '<span style="color:#888;font-size:0.78rem;">保存即写回磁盘，下一个新任务生效；多人同时修改会做冲突检测。</span>';
    } catch (err) {
        toast('读取失败: ' + err.message, 'error');
        // fetch 失败：恢复渲染态，解除 textarea 禁用，避免停留在空白编辑态
        _promptEditState.viewMode = 'render';
        _promptEditState.editing = false;
        if (editor) editor.disabled = false;
        _applyPromptView();
    }
}

// 保存：带 base_hash 提交，遇 409 弹出冲突处理
async function savePromptEdit(force) {
    const file = _promptEditState.file;
    const content = document.getElementById('promptPreviewEditor').value;
    if (!file) return toast('未定位到文件', 'error');
    try {
        const res = await fetch(API + '/prompt-file', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file, content, base_hash: _promptEditState.baseHash, force: !!force }),
        });
        const json = await res.json();
        if (res.status === 409) {
            // 冲突：把服务端最新内容呈现给用户，提供「强制覆盖」
            const serverContent = (json.data && json.data.content) || '';
            const serverHash = (json.data && json.data.hash) || '';
            showPromptConflict(file, serverContent, serverHash);
            return;
        }
        if (json.code !== 0) {
            toast(json.message || '保存失败', 'error');
            return;
        }
        toast('保存成功，下一个新任务生效');
        // 更新基准哈希与原始内容，回到只读预览态，并刷新文件树缓存
        _promptEditState.baseHash = (json.data && json.data.hash) || '';
        _promptEditState.original = content;
        _promptMdState.raw = content;
        renderPromptLayout();
        document.getElementById('promptPreviewContent').textContent = content;
        _promptEditState.viewMode = 'render';
        _promptEditState.editing = false;
        _applyPromptView();
        // 刷新预览列表，保证文件树与缓存内容一致
        await loadPreview();
        await refreshIfaceView();
    } catch (err) {
        toast('保存失败: ' + err.message, 'error');
    }
}

// 冲突弹窗：对比服务端最新内容与本地改动，提供取消 / 强制覆盖
function showPromptConflict(file, serverContent, serverHash) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-overlay show';
    wrap.innerHTML =
        '<div class="modal-lg" style="display:flex;flex-direction:column;">'
        + '<h3 style="display:flex;align-items:center;gap:8px;flex-shrink:0;"><i class="fas fa-triangle-exclamation" style="color:#e65100;"></i> 检测到冲突</h3>'
        + '<p style="margin:12px 0 0;color:#555;font-size:0.85rem;">文件 <code>' + escHtml(file) + '</code> 已被他人或上传包修改。你的改动尚未保存。</p>'
        + '<div style="margin-top:16px;flex:1;min-height:0;overflow:auto;">'
        + '<div style="font-weight:600;margin-bottom:6px;color:#2c3e50;">服务端最新内容：</div>'
        + '<pre style="margin:0 0 16px;padding:12px;background:#2d2d2d;color:#f8f8f2;border-radius:8px;font-size:0.8rem;white-space:pre-wrap;word-break:break-all;max-height:240px;overflow:auto;">' + escHtml(serverContent) + '</pre>'
        + '<div style="font-weight:600;margin-bottom:6px;color:#2c3e50;">你的本地改动：</div>'
        + '<pre style="margin:0;padding:12px;background:#1e1e1e;color:#f8f8f2;border-radius:8px;font-size:0.8rem;white-space:pre-wrap;word-break:break-all;max-height:240px;overflow:auto;">' + escHtml(document.getElementById('promptPreviewEditor').value) + '</pre>'
        + '</div>'
        + '<div class="modal-actions">'
        + '<button type="button" class="cfg-btn cfg-btn-reset" onclick="this.closest(\'.modal-overlay\').remove()"><i class="fas fa-times"></i> 取消</button>'
        + '<button type="button" class="cfg-btn cfg-btn-save" onclick="forceOverwritePrompt(\'' + escJs(serverHash) + '\', this)"><i class="fas fa-triangle-exclamation"></i> 强制覆盖</button>'
        + '</div>'
        + '</div>';
    document.body.appendChild(wrap);
    wrap.addEventListener('click', function(e) { if (e.target === wrap) wrap.remove(); });
}

// 强制覆盖：以当前编辑框内容 + 服务端最新 hash 作为 base，跳过冲突校验
function forceOverwritePrompt(serverHash, btn) {
    btn.closest('.modal-overlay').remove();
    // 把 base_hash 设为服务端最新值，再以 force=true 提交
    _promptEditState.baseHash = serverHash;
    savePromptEdit(true);
}

function closePromptPreview() {
    // 编辑态下「关闭」按钮文案为「取消」：放弃改动并回到预览态，不真正关闭弹窗
    if (_promptEditState.editing) {
        const editor = document.getElementById('promptPreviewEditor');
        if (editor && editor.value !== _promptEditState.original) {
            if (!confirm('有未保存的改动，确定放弃修改？')) return;
        }
        _promptEditState.viewMode = 'render';
        _promptEditState.editing = false;
        _applyPromptView();
        return;
    }
    // 提示词预览窗口是历史版本窗口的父窗口：关闭父窗口时一并关闭子窗口
    closePromptHistory();
    document.getElementById('promptPreviewModal').classList.remove('show');
}

// ==== 提示词历史版本（回溯） ====

let _promptHistoryState = { file: '' };

function openPromptHistory() {
    const file = _promptEditState.file;
    if (!file) return toast('未定位到文件', 'error');
    _promptHistoryState.file = file;
    document.getElementById('promptHistoryTitle').textContent = file;
    document.getElementById('promptHistoryContent').innerHTML = '<div style="color:#999;text-align:center;padding:32px;">加载中...</div>';
    document.getElementById('promptHistoryModal').classList.add('show');
    loadPromptHistoryContent(file);
}

function closePromptHistory() {
    document.getElementById('promptHistoryModal').classList.remove('show');
}

async function loadPromptHistoryContent(file) {
    const el = document.getElementById('promptHistoryContent');
    try {
        const res = await fetch(API + '/prompt-version?file=' + encodeURIComponent(file));
        const json = await res.json();
        if (json.code !== 0) { el.innerHTML = '<div style="color:#e53e3e;text-align:center;padding:32px;">' + escHtml(json.message || '加载失败') + '</div>'; return; }
        const versions = (json.data && json.data.versions) || [];
        if (versions.length === 0) {
            el.innerHTML = '<div style="color:#999;text-align:center;padding:32px;">暂无历史版本（该文件尚未有过改动）</div>';
            return;
        }
        const sourceLabel = { edit: '在线编辑', upload: '文件包上传', rollback: '回滚' };
        el.innerHTML = versions.map(function (v) {
            const src = sourceLabel[v.source] || v.source || '-';
            const stageTag = v.stage === 'before' ? '<span style="font-size:0.72rem;background:#e8f5e9;color:#2e7d32;padding:1px 6px;border-radius:4px;">上传前</span>'
                : v.stage === 'after' ? '<span style="font-size:0.72rem;background:#fff3e0;color:#e65100;padding:1px 6px;border-radius:4px;">上传后</span>' : '';
            return '<div style="display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid #f0f0f0;">'
                + '<span style="color:#2c3e50;">v' + v.version + '</span>'
                + '<span style="color:#888;font-size:0.82rem;">' + fmtTs(v.created_at) + '</span>'
                + '<span style="color:#888;font-size:0.82rem;">' + src + '</span>'
                + stageTag
                + (v.by ? '<span style="color:#888;font-size:0.82rem;">' + escHtml(v.by) + '</span>' : '')
                + '<span style="margin-left:auto;display:flex;gap:8px;">'
                + '<button type="button" class="cfg-btn-sm" onclick="viewPromptVersion(' + v.id + ')"><i class="fas fa-eye"></i> 查看</button>'
                + '<button type="button" class="cfg-btn-sm" onclick="rollbackPromptVersion(' + v.id + ')"><i class="fas fa-undo"></i> 回滚到此版本</button>'
                + '</span></div>';
        }).join('');
    } catch (err) {
        el.innerHTML = '<div style="color:#e53e3e;text-align:center;padding:32px;">加载失败: ' + escHtml(err.message) + '</div>';
    }
}

async function viewPromptVersion(id) {
    try {
        const res = await fetch(API + '/prompt-version/' + id);
        const json = await res.json();
        if (json.code !== 0) { toast(json.message || '读取失败', 'error'); return; }
        const v = json.data && json.data.version;
        if (!v) return toast('版本不存在', 'error');
        // 复用现有预览弹窗展示该版本内容
        showPromptPreview(_promptHistoryState.file, v.content || '', [], true);
        closePromptHistory();
        toast('正在查看版本 v' + v.version + '（只读）');
    } catch (err) {
        toast('读取失败: ' + err.message, 'error');
    }
}

async function rollbackPromptVersion(id) {
    const file = _promptHistoryState.file;
    if (!file) return;
    if (!confirm('确定回滚「' + file + '」到此版本？当前内容会被覆盖，回滚会作为新版本记录。')) return;
    try {
        const res = await fetch(API + '/prompt-version/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file: file, version_id: id }),
        });
        const json = await res.json();
        if (json.code !== 0) { toast(json.message || '回滚失败', 'error'); return; }
        toast('回滚成功，下一个新任务生效');
        closePromptHistory();
        await loadPreview();
        await refreshOpenPromptPreview(file);
        await refreshIfaceView();
    } catch (err) {
        toast('回滚失败: ' + err.message, 'error');
    }
}

// ==== 上传批次历史（整批回滚） ====

async function loadPromptBatches() {
    const tbody = document.getElementById('promptBatchesTbody');
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#999;padding:16px;">加载中...</td></tr>';
    try {
        const res = await fetch(API + '/prompt-version/batches');
        const json = await res.json();
        if (json.code !== 0) { tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#e53e3e;padding:16px;">' + escHtml(json.message || '加载失败') + '</td></tr>'; return; }
        const batches = (json.data && json.data.batches) || [];
        if (batches.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#999;padding:16px;">暂无上传批次历史</td></tr>';
            return;
        }
        tbody.innerHTML = batches.map(function (b) {
            return '<tr>'
                + '<td class="col-date">' + fmtTs(b.created_at) + '</td>'
                + '<td>' + b.file_count + '</td>'
                + '<td>' + escHtml(b.batch_label || '-') + '</td>'
                + '<td class="col-action"><button type="button" class="cfg-btn-danger-sm" onclick="rollbackPromptBatch(\'' + escJs(b.batch_id) + '\')"><i class="fas fa-undo"></i> 整批回滚</button></td>'
                + '</tr>';
        }).join('');
    } catch (err) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#e53e3e;padding:16px;">加载失败: ' + escHtml(err.message) + '</td></tr>';
    }
}

async function rollbackPromptBatch(batchId) {
    if (!confirm('确定回滚整个上传批次？将恢复到该批次上传前的提示词状态，回滚会作为新版本记录。')) return;
    try {
        const res = await fetch(API + '/prompt-version/rollback-batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ batch_id: batchId }),
        });
        const json = await res.json();
        if (json.code !== 0) { toast(json.message || '回滚失败', 'error'); return; }
        toast('批次回滚成功，下一个新任务生效');
        await loadPromptBatches();
        await loadPreview();
        // 若当前预览的文件在本次批次中，刷新它（refreshOpenPromptPreview 内部会校验 modal 是否打开）
        await refreshOpenPromptPreview(_promptEditState.file);
        await refreshIfaceView();
    } catch (err) {
        toast('回滚失败: ' + err.message, 'error');
    }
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

const TASKS_PAGE_SIZE = 10;
let _tasksPage = 1;
let _tasksTotal = 0;
let _tasksDisplayField = '';

async function loadTasks(page = 1) {
    _tasksPage = page;
    setTableLoading('tasksTableWrap', true);
    try {
        const taskId = (document.getElementById('tasksTaskId')?.value || '').trim();
        const params = new URLSearchParams();
        params.set('page', page);
        params.set('page_size', TASKS_PAGE_SIZE);
        if (taskId) params.set('task_id', taskId);
        const res = await fetch(API + '/tasks?' + params.toString());
        const json = await res.json();
        const data = json.data || {};
        const list = Array.isArray(data.items) ? data.items : [];
        _tasksTotal = data.total || 0;
        _tasksDisplayField = data.display_field || '';
        renderTasksPage(list);
    } catch (e) {
        toast('加载任务失败: ' + (e.message || e), 'error');
    } finally {
        setTableLoading('tasksTableWrap', false);
    }
}

function resetTaskFilter() {
    const input = document.getElementById('tasksTaskId');
    if (input) input.value = '';
    loadTasks(1);
}

// 按当前 display_field 是否配置，动态渲染表头（未配置时隐藏「任务标题」列）
function renderTasksHeader() {
    const thead = document.getElementById('tasksThead');
    const showTitle = !!_tasksDisplayField;
    const titleTh = showTitle ? '<th class="col-title">任务标题</th>' : '';
    thead.innerHTML = '<tr><th class="col-seq">序号</th>' + titleTh + '<th>服务路径</th><th>状态</th><th class="col-date">开始时间</th><th class="col-date">完成时间</th><th class="col-action-left">过程跟踪</th></tr>';
    return showTitle;
}

function renderTasksPage(list) {
    const total = _tasksTotal;
    const totalPages = Math.max(1, Math.ceil(total / TASKS_PAGE_SIZE));
    const tbody = document.getElementById('tasksTbody');
    const showTitle = renderTasksHeader();
    const colCount = showTitle ? 7 : 6;
    if (total === 0) {
        tbody.innerHTML = '<tr><td colspan="' + colCount + '" style="text-align:center;color:#999;padding:24px;">暂无任务</td></tr>';
        document.getElementById('tasksPager').innerHTML = '';
        return;
    }
    const start = (_tasksPage - 1) * TASKS_PAGE_SIZE;
    tbody.innerHTML = list.map((t, i) => {
        const no = start + i + 1;
        const rid = 'trow-' + no;
        const taskId = escHtml(t.task_id);
        const title = t.title || '-';
        const titleDisplay = title.length > 20 ? escHtml(title.substring(0, 20)) + '...' : escHtml(title);
        const hasSession = !!t.session_id;
        // 会话记录仅在 session 仍 active 时可点；已关闭/无 session 时置灰。
        const sessionOpen = hasSession && t.session_status === 'active';
        const viewBtn = sessionOpen
            ? `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="viewSession('${escHtml(t.session_id)}', '${taskId}', '${escHtml(t.status || '')}')" title="过程跟踪"><i class="fas fa-comments"></i></button>`
            : `<button class="cfg-btn-sm cfg-btn-icon" disabled title="${hasSession ? '会话已关闭' : '无会话记录'}"><i class="fas fa-comments"></i></button>`;
        // 停止按钮：仅管理员、且任务处于排队中/处理中时可用
        const canStop = _isAdmin && (t.status === 'pending' || t.status === 'processing');
        const stopBtn = canStop
            ? `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-danger" onclick="event.stopPropagation();stopTask('${taskId}', '${escHtml(t.status || '')}')" title="停止任务"><i class="fas fa-stop"></i></button>`
            : '';
        // 重跑按钮：仅管理员可见，仅已完成/失败/取消的任务可重跑（运行中的任务不允许）
        const canRerun = _isAdmin && t.status !== 'pending' && t.status !== 'processing';
        const rerunBtn = canRerun
            ? `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="event.stopPropagation();rerunTask('${taskId}', '${escHtml(t.path || '')}')" title="重跑任务"><i class="fas fa-redo"></i></button>`
            : '';
        // 工作目录：仅管理员可见（同 stopBtn），只要有 session_id 就能看，不受会话是否关闭限制（文件保留到 retention 清理）
        const filesBtn = (_isAdmin && hasSession)
            ? `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="event.stopPropagation();openSessionFiles('${escHtml(t.session_id)}')" title="工作目录"><i class="fas fa-folder-open"></i></button>`
            : '';
        // 完成时间列：仅显示时间（停止/重跑按钮放在扩展行，左对齐到本列）
        const titleCell = showTitle
            ? `<td class="col-title"><span title="${escHtml(title)}" onclick="toggleRowDetail('${rid}')" style="cursor:pointer;color:#4b6cb7;text-decoration:underline;text-decoration-style:dotted;text-underline-offset:4px;">${titleDisplay}</span></td>`
            : '';
        // 扩展行：前面信息列合并；操作按钮各归各列——停止/重跑在「完成时间」列左对齐，工作目录在「过程跟踪」列
        const infoCols = showTitle ? 4 : 3;
        return `<tr class="main-row">
            <td class="col-seq">${no}</td>
            ${titleCell}
            <td title="${escHtml(ifacePathTip(t.path))}">${escHtml(t.path || '-')}</td>
            <td>${statusText(t.status)}</td>
            <td class="col-date">${fmtTs(t.started_at)}</td>
            <td class="col-date">${fmtTs(t.finished_at)}</td>
            <td class="col-action-left">${viewBtn}</td>
        </tr>
        <tr class="row-detail" id="${rid}" style="display:none;">
            <td class="col-seq"></td>
            <td colspan="${infoCols}" style="padding:4px 12px 8px;font-size:0.82rem;color:#555;user-select:text;">
                <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap;">
                    <span><span class="audit-info-label">Task ID:</span> ${taskId}</span>
                    <span><span class="audit-info-label">创建时间:</span> ${fmtTs(t.created_at)}</span>
                    <span><span class="audit-info-label">执行节点:</span> ${escHtml(t.runner_name || '本机')}</span>
                </div>
            </td>
            <td style="padding:4px 12px 8px;">
                <div style="display:flex;align-items:center;gap:8px;">
                    <span>${stopBtn}</span>
                    <span>${rerunBtn}</span>
                </div>
            </td>
            <td style="padding:4px 12px 8px;">
                <div style="display:flex;align-items:center;">
                    <span>${filesBtn}</span>
                </div>
            </td>
        </tr>`;
    }).join('');
    document.getElementById('tasksPager').innerHTML = pagerHtml(_tasksPage, totalPages, 'loadTasks');
}

async function viewTask(taskId) {
    const res = await fetch(API + '/tasks/' + encodeURIComponent(taskId));
    const json = await res.json();
    const t = json.data;
    if (!t) return toast('未找到', 'error');

    document.getElementById('taskDetail').innerHTML = taskDetailHtml(t);
    document.getElementById('taskModal').classList.add('show');
}

async function stopTask(taskId, status) {
    const label = status === 'processing' ? '停止' : '取消';
    if (!confirm('确认' + label + '该任务？\n\n' + (status === 'processing'
        ? '将中断正在执行的 Agent。'
        : '将从队列中移除该排队任务。'))) return;
    try {
        const res = await fetch(API + '/tasks/' + encodeURIComponent(taskId), { method: 'DELETE' });
        const json = await res.json();
        if (json.code !== 0) return toast(json.message || '操作失败', 'error');
        toast(json.message || '已提交', 'success');
        loadTasks(_tasksPage);
    } catch (e) {
        toast('请求失败: ' + (e.message || e), 'error');
    }
}

async function rerunTask(taskId, path) {
    // 打开重跑弹窗（不再用 alert/confirm）
    window._rerunTaskId = taskId;
    document.getElementById('rerunPath').textContent = path || '-';
    const name = _ifaceNameMap[path] || '';
    document.getElementById('rerunName').textContent = name ? '[' + name + ']' : '';
    const radios = document.getElementsByName('rerunSessionMode');
    for (const r of radios) {
        if (r.value === 'new') r.checked = true;
    }
    document.getElementById('rerunModal').classList.add('show');
}

function closeRerunModal() {
    document.getElementById('rerunModal').classList.remove('show');
}

async function confirmRerunTask() {
    const taskId = window._rerunTaskId;
    if (!taskId) return toast('缺少任务 ID', 'error');
    const reuseSession = (document.querySelector('input[name="rerunSessionMode"]:checked')?.value === 'reuse');
    try {
        const res = await fetch(API + '/tasks/' + encodeURIComponent(taskId) + '/rerun', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reuse_session: reuseSession }),
        });
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '重跑失败', 'error');
            return;
        }
        closeRerunModal();
        toast('重跑已提交，新任务 ID：' + (json.task_id || '-'), 'success');
        loadTasks(_tasksPage);
    } catch (e) {
        toast('请求失败: ' + (e.message || e), 'error');
    }
}

function taskDetailHtml(t) {
    let step = 0;
    const errMsg = t.error_message || '';
    const titleRow = (t.title && t.title !== '-')
        ? '<div class="task-info-row"><span class="task-info-label">标题：</span>' + escHtml(t.title) + '</div>'
        : '';
    // 信息头 — 固定不动
    let html = '<div class="task-info-bar" style="flex-shrink:0;">' +
        titleRow +
        '<div class="task-info-row"><span class="task-info-label">Task ID：</span>' + escHtml(t.task_id) + '<span class="task-info-label" style="margin-left:8px;">Session：</span>' + escHtml((t.session_id || '-').substring(0,8)) + '</div>' +
        '<div class="task-info-row"><span class="task-info-label">服务：</span><span title="' + escHtml(ifacePathTip(t.path)) + '">' + escHtml(t.path || '-') + '</span><span class="task-info-label" style="margin-left:8px;">状态：</span>' + statusText(t.status) + '</div>' +
        '<div class="task-info-row"><span class="task-info-label">创建：</span>' + fmtTs(t.created_at) + '<span class="task-info-label" style="margin-left:8px;">完成：</span>' + fmtTs(t.finished_at) + '</div>' +
        (errMsg ? '<div class="task-info-row" style="color:#c62828;"><span class="task-info-label">错误信息：</span>' + escHtml(errMsg) + '</div>' : '') +
        '</div>';
    // 折叠区 — 可滚动
    html += '<div class="task-steps-scroll" style="flex:1;min-height:0;overflow-y:auto;padding-top:12px;">';
    html += '<div class="kv-section" onclick="toggleTaskDetail(this)" style="cursor:pointer;"><i class="fas fa-arrow-right"></i> ' + (++step) + '. 请求体 <i class="fas fa-chevron-right task-detail-toggle" style="margin-left:auto;color:#999;font-size:0.75rem;"></i></div>';
    html += '<div class="task-detail-json term-box" style="display:none;">' + escHtml(jsonFmt(t.request_body)) + '</div>';
    html += '<div class="kv-section" onclick="toggleTaskDetail(this)" style="cursor:pointer;"><i class="fas fa-arrow-left"></i> ' + (++step) + '. 请求体返回 <i class="fas fa-chevron-right task-detail-toggle" style="margin-left:auto;color:#999;font-size:0.75rem;"></i></div>';
    html += '<div class="task-detail-json term-box" style="display:none;">' + escHtml(jsonFmt(t.request_response)) + '</div>';
    html += '<div class="kv-section" onclick="toggleTaskDetail(this)" style="cursor:pointer;"><i class="fas fa-arrow-right"></i> ' + (++step) + '. 提示词 <i class="fas fa-chevron-right task-detail-toggle" style="margin-left:auto;color:#999;font-size:0.75rem;"></i></div>';
    html += '<div class="task-detail-json term-box" style="display:none;">' + escHtml(t.prompt || '(未记录)') + '</div>';
    html += '<div class="kv-section" onclick="toggleTaskDetail(this)" style="cursor:pointer;"><i class="fas fa-arrow-right"></i> ' + (++step) + '. Agent 输出 <i class="fas fa-chevron-right task-detail-toggle" style="margin-left:auto;color:#999;font-size:0.75rem;"></i></div>';
    html += '<div class="task-detail-json term-box" style="display:none;">' + escHtml(t.sdk_output || '(未记录)') + '</div>';
    html += '</div>';
    return html;
}

// ==============================
document.getElementById('auditDetailModal').addEventListener('click', function(e) { if (e.target === this) closeAuditDetail(); });
document.getElementById('streamModal').addEventListener('click', function(e) { if (e.target === this) closeStreamModal(); });
document.getElementById('chatModal').addEventListener('click', function(e) { if (e.target === this) closeChatModal(); });
document.getElementById('memoryModal').addEventListener('click', function(e) { if (e.target === this) closeMemoryModal(); });
document.getElementById('cfgModal').addEventListener('click', function(e) { if (e.target === this) closeCfgModal(); });

// Init
initNav();
loadSysConfig();
bindFileLabel('tarFileInput', 'tarFileName');
bindFileLabel('csvFileInput', 'csvFileName');
bindFileLabel('memoryFileInput', 'memoryFileName');

// 探测 ONLYOFFICE 是否启用（后台静默，失败不影响主功能）
(async function probeOnlyOffice() {
    try {
        const r = await fetch(API + '/onlyoffice-status');
        const j = await r.json();
        _onlyofficeEnabled = !!(j.data && j.data.enabled);
    } catch (_) { _onlyofficeEnabled = false; }
})();

// ==== Utilities ====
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
function jsonFmt(v) { if (typeof v === 'string') try { return JSON.stringify(JSON.parse(v), null, 2); } catch { return v; } return JSON.stringify(v, null, 2); }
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

// Close modal on overlay click
document.getElementById('taskModal').addEventListener('click', function(e) { if (e.target === this) closeTaskModal(); });
document.getElementById('streamModal').addEventListener('click', function(e) { if (e.target === this) closeStreamModal(); });

// ==== 弹窗管理：唯一事实来源（含层级顺序） ====
// 顺序从「最底层」到「最顶层」排列；ESC 只关闭当前最顶层可见的弹窗，逐层退出。
// 父子弹窗的级联关闭已在各自的 close 函数内处理（父关子）。
const MODAL_STACK = [
    { id: 'cfgModal', close: closeCfgModal },
    { id: 'memoryModal', close: closeMemoryModal },
    { id: 'newMemoryFileModal', close: closeNewMemoryFile },
    { id: 'taskModal', close: closeTaskModal },
    { id: 'streamModal', close: closeStreamModal },
    { id: 'chatModal', close: closeChatModal },
    { id: 'traceModal', close: closeTraceModal },
    { id: 'auditDetailModal', close: closeAuditDetail },
    { id: 'changePwdModal', close: closeChangePwd },
    { id: 'sessionFilesModal', close: closeSessionFiles },
    { id: 'sessionFilePreviewModal', close: closeSessionFilePreview },
    { id: 'promptPreviewModal', close: closePromptPreview },
    { id: 'newPromptFileModal', close: closeNewPromptFile },
    { id: 'promptHistoryModal', close: closePromptHistory },
];

function _modalIsShown(id) {
    const el = document.getElementById(id);
    return !!(el && el.classList.contains('show'));
}
// 关闭最顶层可见弹窗（从栈顶往下找第一个可见的）。
function closeTopModal() {
    for (let i = MODAL_STACK.length - 1; i >= 0; i--) {
        const m = MODAL_STACK[i];
        if (_modalIsShown(m.id)) { m.close(); return; }
    }
}

// Close modal on ESC
document.addEventListener('keydown', function(e) {
    // 输入法组合中（如中文拼音候选）的 Enter/ESC 由 IME 消费，不应触发弹窗关闭或提交，
    // 否则输入中文时回车选词/ESC 取消候选会误关弹窗、误保存。
    if (e.isComposing || e.keyCode === 229) return;

    if (e.key === 'Escape') {
        closeTopModal();
    }
    // 配置弹窗内按回车提交
    if (e.key === 'Enter' && document.getElementById('cfgModal').classList.contains('show')
        && ['cfgKeyInput', 'cfgValueInput', 'cfgNoteInput'].includes(e.target.id)) {
        e.preventDefault();
        addConfigItem();
    }
    // 新建提示词弹窗内按回车提交
    if (e.key === 'Enter' && document.getElementById('newPromptFileModal').classList.contains('show')
        && e.target.id === 'newPromptFilePath') {
        e.preventDefault();
        createPromptFile();
    }
    // 新建记忆弹窗内按回车提交
    if (e.key === 'Enter' && document.getElementById('newMemoryFileModal').classList.contains('show')
        && e.target.id === 'newMemoryFilename') {
        e.preventDefault();
        createMemoryFile();
    }
});

// 终端黑框：鼠标悬停时 Ctrl+A 全选框内、Ctrl+C 复制框内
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

function toggleTimelineDetail(header) {
    const detail = header.nextElementSibling;
    if (detail && detail.classList.contains('timeline-detail')) {
        const toggle = header.querySelector('.timeline-toggle');
        if (detail.style.display === 'none') {
            detail.style.display = '';
            toggle.className = 'fas fa-chevron-down timeline-toggle';
        } else {
            detail.style.display = 'none';
            toggle.className = 'fas fa-chevron-right timeline-toggle';
        }
    }
}

function toggleTaskDetail(section) {
    const detail = section.nextElementSibling;
    if (detail && detail.classList.contains('task-detail-json')) {
        const toggle = section.querySelector('.task-detail-toggle');
        if (detail.style.display === 'none') {
            detail.style.display = '';
            if (toggle) toggle.className = 'fas fa-chevron-down task-detail-toggle';
        } else {
            detail.style.display = 'none';
            if (toggle) toggle.className = 'fas fa-chevron-right task-detail-toggle';
        }
    }
}

const DEFAULT_BODY = `{
  "callback_url": "",
  "files": [
    {"file_url": "http://example.com/doc.pdf", "file_name": "doc.pdf"}
  ],
  "form_data": {
    "doc_type": "company",
    "source_type": "group"
  }
}`;

async function loadSimulateTab() {
    const res = await fetch(API + '/interfaces');
    const json = await res.json();
    const list = Array.isArray(json.data) ? json.data : [];
    // 与“服务目录”表格一致，按功能名中的序号标签自然排序
    list.sort(ifaceOrderCompare);
    const sel = document.getElementById('simIface');
    sel.innerHTML = '<option value="">-- 请选择服务 --</option>' +
        list.map(i => '<option value="' + escHtml(i.path) + '">' + escHtml(i.name) + ' (' + escHtml(i.path) + ')</option>').join('');

    if (!document.getElementById('simBody').value.trim()) {
        try {
            const mr = await fetch(API + '/mock');
            const mj = await mr.json();
            if (mj.code === 0 && mj.data) {
                document.getElementById('simBody').value = JSON.stringify(mj.data, null, 2);
                return;
            }
        } catch { /* ignore */ }
        document.getElementById('simBody').value = DEFAULT_BODY;
    }
}

document.getElementById('simSubmit').addEventListener('click', async () => {
    const ifacePath = document.getElementById('simIface').value;
    const bodyStr = document.getElementById('simBody').value.trim();

    if (!ifacePath) return toast('请选择服务', 'error');
    if (!bodyStr) return toast('请输入请求体 JSON', 'error');

    let requestBody;
    try {
        requestBody = JSON.parse(bodyStr);
    } catch (e) {
        return toast('请求体 JSON 格式错误: ' + e.message, 'error');
    }

    const btn = document.getElementById('simSubmit');
    const wrap = document.getElementById('simResultWrap');
    const resultPre = document.getElementById('simResult');
    const curlPre = document.getElementById('simCurl');
    const curlToggle = document.getElementById('simCurlToggle');
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 提交中...';
    wrap.style.display = 'none';

    // 从后端获取真实的服务器地址（协议/IP/端口）
    let proto = window.location.protocol;
    let host = window.location.hostname;
    let port = window.location.port || (proto === 'https:' ? '443' : '80');
    try {
        const siRes = await fetch(API + '/server-info');
        const siJson = await siRes.json();
        if (siJson.data) {
            proto = siJson.data.protocol + ':';
            host = siJson.data.host;
            port = String(siJson.data.port);
        }
    } catch { /* fallback to window.location */ }

    // 生成等效 curl 命令
    const apiPath = '/api/v1/' + ifacePath;
    const needPort = (proto === 'https:' && port !== '443') || (proto === 'http:' && port !== '80');
    const apiUrl = proto + '//' + host + (needPort ? ':' + port : '') + apiPath;
    const bodyJson = JSON.stringify(requestBody);
    const curlCmd = `curl -k --noproxy '*' \\
  -H 'Content-Type: application/json' \\
  -H 'Authorization: Bearer sk-***' \\
  -d '${bodyJson.replace(/'/g, "'\\''")}' \\
  ${apiUrl}`;

    curlPre.textContent = curlCmd;
    curlPre.style.display = 'none';
    curlToggle.className = 'fas fa-chevron-right';

    try {
        const res = await fetch(API + '/simulate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ interface_path: ifacePath, request_body: requestBody })
        });
        const json = await res.json();
        resultPre.textContent = JSON.stringify(json, null, 2);
    } catch (e) {
        resultPre.textContent = '网络错误: ' + e.message;
    }
    wrap.style.display = 'block';
    btn.disabled = false;
    btn.innerHTML = '<i class="fas fa-play"></i> 提交';
});

function toggleSimCurl() {
    const curl = document.getElementById('simCurl');
    const toggle = document.getElementById('simCurlToggle');
    if (curl.style.display === 'none') {
        curl.style.display = '';
        toggle.className = 'fas fa-chevron-down';
    } else {
        curl.style.display = 'none';
        toggle.className = 'fas fa-chevron-right';
    }
}

async function doLogout() {
    try {
        await fetch('/api/logout', { method: 'POST' });
    } catch (_) {
        // 忽略网络错误；若 token 已过期则 401 拦截器已触发跳转
    }
    if (!_loginRedirecting) {
        window.location.href = '/login';
    }
}

// ==== 系统设置 ====
async function loadSysConfig() {
    try {
        const res = await fetch(API + '/sys-config');
        const json = await res.json();
        if (json.data) {
            const sysName = json.data.sys.name || 'AI 数字员工';
            document.getElementById('sysName').value = sysName;
            document.getElementById('sessionKey').value = json.data.sys.session_key || '';
            document.getElementById('displayField').value = json.data.sys.display_field || '';
            // 同步更新页面标题和 header
            const title = sysName;
            document.getElementById('pageTitle').textContent = title;
            document.getElementById('sysNameHeader').textContent = title;
            const apiEnabled = json.data.api && json.data.api.auth_enabled;
            const hasToken = json.data.api && json.data.api.has_token;
            document.getElementById('apiAuthEnabled').checked = apiEnabled || false;
            // token 回显：有加密副本时回显明文；仅有哈希的旧数据无法回显，显示占位提示
            const tokenInput = document.getElementById('apiAuthToken');
            const tokenValue = (json.data.api && json.data.api.auth_token) || '';
            tokenInput.value = tokenValue;
            tokenInput.placeholder = hasToken
                ? (tokenValue ? '' : '已配置（历史数据不可回显，重新设置可覆盖）')
                : '设置认证 token';
            document.getElementById('apiTokenRow').style.display = apiEnabled ? 'block' : 'none';
        }
    } catch (_) {}
}

function generateAPIToken() {
    // 用密码学安全随机源生成 64 位十六进制 token（256 bit 熵）
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    let token = '';
    for (const b of bytes) token += b.toString(16).padStart(2, '0');
    document.getElementById('apiAuthToken').value = token;
}

function toggleTokenVisibility() {
    const inp = document.getElementById('apiAuthToken');
    const icon = document.querySelector('#apiTokenRow .fa-eye, #apiTokenRow .fa-eye-slash');
    if (inp.type === 'password') {
        inp.type = 'text';
        if (icon) icon.className = 'fas fa-eye-slash';
    } else {
        inp.type = 'password';
        if (icon) icon.className = 'fas fa-eye';
    }
}

// ==== 修改密码 ====
function togglePwd(icon) {
    const input = icon.parentElement.querySelector('input');
    if (input.type === 'password') {
        input.type = 'text';
        icon.className = 'fas fa-eye-slash pwd-eye';
    } else {
        input.type = 'password';
        icon.className = 'fas fa-eye pwd-eye';
    }
}

function openChangePwd() {
    document.getElementById('changePwdError').style.display = 'none';
    document.getElementById('changePwdForm').reset();
    document.getElementById('changePwdModal').classList.add('show');
    document.getElementById('curPwd').focus();
}

function closeChangePwd() {
    document.getElementById('changePwdModal').classList.remove('show');
}

function showChangePwdError(msg) {
    const errDiv = document.getElementById('changePwdError');
    errDiv.textContent = msg;
    errDiv.style.display = 'block';
}

async function submitChangePwd(e) {
    e.preventDefault();
    const curPwd = document.getElementById('curPwd').value;
    const newPwd = document.getElementById('newPwd').value;
    const confirmPwd = document.getElementById('confirmPwd').value;

    if (!curPwd || !newPwd || !confirmPwd) {
        showChangePwdError('请填写完整信息');
        return;
    }
    if (newPwd !== confirmPwd) {
        showChangePwdError('两次输入的新密码不一致');
        return;
    }
    if (newPwd.length < 15) {
        showChangePwdError('密码长度至少 15 位');
        return;
    }
    if (!/[a-zA-Z]/.test(newPwd) || !/[0-9]/.test(newPwd)) {
        showChangePwdError('密码必须同时包含字母和数字');
        return;
    }

    const btn = e.target.querySelector('button[type="submit"]');
    const oldHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 修改中';
    try {
        const resp = await fetch('/api/inner/user/password', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ old_pwd: curPwd, new_pwd: newPwd })
        });
        const json = await resp.json();
        if (resp.ok) {
            toast('密码修改成功，请重新登录', 'success');
            closeChangePwd();
            // 改密会使旧 token 失效，跳转登录页重新登录
            setTimeout(() => { window.location.href = '/login'; }, 800);
        } else {
            showChangePwdError(json.error || '修改失败');
            btn.disabled = false;
            btn.innerHTML = oldHtml;
        }
    } catch (err) {
        showChangePwdError('网络错误: ' + err.message);
        btn.disabled = false;
        btn.innerHTML = oldHtml;
    }
}

document.getElementById('changePwdForm').addEventListener('submit', submitChangePwd);

async function saveSysConfig() {
    try {
        const res = await fetch(API + '/sys-config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sys: {
                    name: document.getElementById('sysName').value,
                    session_key: document.getElementById('sessionKey').value,
                    display_field: document.getElementById('displayField').value
                },
                api: {
                    auth_enabled: document.getElementById('apiAuthEnabled').checked,
                    auth_token: document.getElementById('apiAuthToken').value
                }
            })
        });
        const json = await res.json();
        if (json.code === 0) toast('保存成功', 'success');
        else toast(json.message || '保存失败', 'error');
    } catch (err) { toast('保存失败: ' + err.message, 'error'); }
}

// ==== 系统管理（设置 / SDK Trace / 数据管理） ====

function switchSysTab(name) {
    document.querySelectorAll('#section-sys .sub-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.subtab === name);
    });
    document.querySelectorAll('#section-sys .sub-panel').forEach(p => {
        p.classList.toggle('active', p.id === 'sub-sys-' + name);
    });
    if (name === 'settings') {
        loadSysConfig();
    } else if (name === 'trace') {
        // 切到 SDK Trace 时默认显示最新 5 条
        loadLatestTraces();
    } else if (name === 'data') {
        loadDataTables();
    } else if (name === 'cache') {
        // 缓存管理无动态加载，按钮直接操作
    }
}

let _dataTableMeta = [];
let _traceTask = null;      // 当前查看 sdk_trace 的任务
let _traceRaw = '';         // 原始 sdk_trace 字符串（导出用）

async function loadDataTables() {
    try {
        const res = await fetch(API + '/data-tables');
        const json = await res.json();
        _dataTableMeta = (json.data && json.data.tables) || [];

        // 数据库文件大小
        const dbSizeEl = document.getElementById('dbFileSize');
        if (dbSizeEl) {
            dbSizeEl.textContent = fmtSize((json.data && json.data.db_size_bytes) || 0);
        }

        let html = '';
        for (const t of _dataTableMeta) {
            html += '<div class="data-table-row" style="display:flex;align-items:center;gap:16px;padding:14px 18px;border:1px solid #e0e3e8;border-radius:8px;margin-bottom:12px;cursor:pointer;transition:all 0.15s;"'
                + ' onclick="selectDataTable(\'' + escJs(t.id) + '\')"'
                + ' id="dtRow_' + escJs(t.id) + '">'
                + '<div style="flex:1;"><div style="font-weight:600;color:#333;">' + escHtml(t.label) + '</div>'
                + '<div style="font-size:0.82rem;color:#888;margin-top:4px;">' + escHtml(t.note) + '</div></div>'
                + '<div style="font-size:0.85rem;color:#888;white-space:nowrap;"><span style="font-weight:700;color:#4b6cb7;font-size:1.2rem;">' + t.count.toLocaleString() + '</span> 条记录</div>'
                + '</div>';
        }

        if (_dataTableMeta.length === 0) {
            html = '<div style="color:#999;padding:24px;text-align:center;">暂无数据表</div>';
        }
        document.getElementById('dataTableSelector').innerHTML = html;
        document.getElementById('dataTableActions').style.display = 'none';
    } catch (err) {
        document.getElementById('dataTableSelector').innerHTML = '<div style="color:#e53e3e;">加载失败: ' + escHtml(err.message) + '</div>';
    }
}

function selectDataTable(tableId) {
    // 高亮选中行
    document.querySelectorAll('[id^="dtRow_"]').forEach(el => el.style.borderColor = '#e0e3e8');
    const el = document.getElementById('dtRow_' + tableId);
    if (el) el.style.borderColor = '#4b6cb7';

    const t = _dataTableMeta.find(t => t.id === tableId);
    if (!t) return;

    const actions = document.getElementById('dataTableActions');
    actions.style.display = 'block';
    actions.innerHTML =
        '<div style="background:#f8f9fb;border:1px solid #e0e3e8;border-radius:8px;padding:16px 18px;">'
        + '<div style="font-weight:600;color:#333;margin-bottom:12px;"><i class="fas fa-cog"></i> ' + escHtml(t.label) + ' — 操作</div>'
        + '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">'
        + '<button class="cfg-btn cfg-btn-danger-sm" style="padding:11px 28px;font-size:0.95rem;font-weight:600;border-radius:8px;" onclick="clearDataTable(\'' + escJs(tableId) + '\', \'' + escJs(t.label) + '\', ' + t.count + ')"><i class="fas fa-trash-alt"></i> 清空全表</button>'
        + '</div></div>';

    // 选中 task_logs 时显示「异步导出 CSV」面板
    const exportPanel = document.getElementById('taskLogExportPanel');
    if (exportPanel) {
        if (tableId === 'task_logs') {
            exportPanel.style.display = 'block';
            loadExportJobs();
        } else {
            exportPanel.style.display = 'none';
        }
    }
}

// ==== SDK Trace 查询 ====

function renderTraceList(items, total, label) {
    const box = document.getElementById('traceQueryResult');
    if (items.length === 0) {
        box.innerHTML = '<div style="color:#999;padding:12px 0;">暂无任务记录</div>';
        return;
    }

    let html = '<div style="font-size:0.82rem;color:#888;margin-bottom:8px;">' + label + '，共 ' + total + ' 条</div>';
    html += '<div class="table-scroll"><table class="result-table"><thead><tr>'
        + '<th class="col-seq">序号</th><th>标题</th><th>服务</th><th>状态</th><th class="col-date">创建时间</th><th class="col-action">操作</th>'
        + '</tr></thead><tbody>';
    items.forEach((t, idx) => {
        html += '<tr>'
            + '<td class="col-seq">' + (idx + 1) + '</td>'
            + '<td class="col-title" title="' + escHtml(t.title || '-') + '">' + escHtml(t.title || '-') + '</td>'
            + '<td title="' + escHtml(ifacePathTip(t.path)) + '">' + escHtml(t.path || '-') + '</td>'
            + '<td>' + escHtml(statusText(t.status)) + '</td>'
            + '<td>' + escHtml(fmtTs(t.created_at)) + '</td>'
            + '<td class="col-action"><button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="viewTrace(\'' + escJs(t.task_id) + '\')" title="查看 sdk_trace"><i class="fas fa-terminal"></i></button></td>'
            + '</tr>';
    });
    html += '</tbody></table></div>';
    box.innerHTML = html;
}

async function loadLatestTraces() {
    try {
        const res = await fetch(API + '/data-tables/task_logs/latest?limit=5');
        const json = await res.json();
        const items = (json.data && json.data.items) || [];
        const total = (json.data && json.data.total) || 0;
        renderTraceList(items, total, '最新 5 条已完成任务');
    } catch (err) {
        document.getElementById('traceQueryResult').innerHTML = '<div style="color:#e53e3e;padding:12px 0;">加载失败: ' + escHtml(err.message) + '</div>';
    }
}

async function queryTraceTab() {
    const taskId = document.getElementById('traceQueryTaskId').value.trim();
    if (!taskId) {
        toast('请输入 Task ID', 'error');
        return;
    }
    const params = new URLSearchParams();
    params.set('task_id', taskId);

    setAreaLoading('traceQueryResult', true);
    try {
        const res = await fetch(API + '/data-tables/task_logs/query?' + params.toString());
        const json = await res.json();
        const items = (json.data && json.data.items) || [];
        const total = (json.data && json.data.total) || 0;
        renderTraceList(items, total, '查询结果');
    } catch (err) {
        document.getElementById('traceQueryResult').innerHTML = '<div style="color:#e53e3e;padding:12px 0;">查询失败: ' + escHtml(err.message) + '</div>';
    } finally {
        setAreaLoading('traceQueryResult', false);
    }
}

// 过滤 sdk_trace 中的 system 类型消息（SDK 内部记账，无业务价值）
function filterTraceMessages(rawStr) {
    if (!rawStr) return rawStr;
    try {
        const arr = JSON.parse(rawStr);
        if (!Array.isArray(arr)) return rawStr;
        const filtered = arr.filter(m => m.type !== 'system');
        return filtered.length === arr.length ? rawStr : JSON.stringify(filtered);
    } catch {
        return rawStr;
    }
}

async function viewTrace(taskId) {
    // 先打开弹窗并显示加载态，fetch 完成后再填充内容，避免网络卡时点按钮无反馈
    document.getElementById('traceMeta').innerHTML = '';
    document.getElementById('traceContent').innerHTML = spinnerHtml('#4b6cb7');
    document.getElementById('traceExportBtn').style.display = 'none';
    document.getElementById('traceExportMdBtn').style.display = 'none';
    document.getElementById('traceModal').classList.add('show');
    document.getElementById('traceModalTitle').innerHTML = '<i class="fas fa-terminal"></i> sdk_trace';
    try {
        const res = await fetch(API + '/audit/' + encodeURIComponent(taskId));
        const json = await res.json();
        const t = json.data;
        if (!t) {
            document.getElementById('traceContent').textContent = '(任务不存在)';
            return;
        }

        _traceTask = t;
        _traceRaw = t.sdk_trace || '';

        // 消息总数 & 统计信息：从 sdk_trace 数组和 result 消息中提取
        let msgCount = 0;
        let totalTokens = null;     // 总 token 数
        let numTurns = null;         // LLM 调用轮次
        let apiDurationMs = null;    // LLM API 累计耗时（ms）
        let totalDurationMs = null;  // 整个任务 wall-clock 总耗时（ms）
        if (_traceRaw) {
            try {
                const parsed = JSON.parse(_traceRaw);
                if (Array.isArray(parsed)) {
                    msgCount = parsed.length;
                    const resultMsg = parsed.find(m => m.type === 'result');
                    if (resultMsg) {
                        const u = resultMsg.usage;
                        if (u) {
                            totalTokens = (u.input_tokens || 0) + (u.output_tokens || 0)
                                + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
                        }
                        if (typeof resultMsg.num_turns === 'number') numTurns = resultMsg.num_turns;
                        if (typeof resultMsg.duration_api_ms === 'number') apiDurationMs = resultMsg.duration_api_ms;
                        if (typeof resultMsg.duration_ms === 'number') totalDurationMs = resultMsg.duration_ms;
                    }
                }
            } catch { /* 解析失败按 0 处理 */ }
        }

        // 第一行：身份 + 体积
        let line1 = '<strong>Task ID:</strong> <code>' + escHtml(t.task_id) + '</code>'
            + ' &nbsp;|&nbsp; <strong>大小:</strong> ' + fmtSize(_traceRaw ? new Blob([_traceRaw]).size : 0)
            + ' &nbsp;|&nbsp; <strong>消息总数:</strong> ' + msgCount;

        // 第二行：执行指标
        let line2 = '<strong>轮次:</strong> ' + (numTurns !== null ? numTurns : '-');
        line2 += ' &nbsp;|&nbsp; <strong>总 tokens:</strong> ' + (totalTokens !== null ? totalTokens.toLocaleString() : '-');
        line2 += ' &nbsp;|&nbsp; <strong>API 累计耗时:</strong> ' + (apiDurationMs !== null ? fmtDuration(apiDurationMs) : '-');
        line2 += ' &nbsp;|&nbsp; <strong>总耗时:</strong> ' + (totalDurationMs !== null ? fmtDuration(totalDurationMs) : '-');

        document.getElementById('traceModalTitle').innerHTML = '<i class="fas fa-terminal"></i> sdk_trace';
        document.getElementById('traceMeta').innerHTML =
            '<div>' + line1 + '</div>'
            + '<div style="margin-top:6px;">' + line2 + '</div>';

        const pre = document.getElementById('traceContent');
        if (!_traceRaw) {
            pre.textContent = '(该任务无 sdk_trace 数据)';
        } else {
            // sdk_trace 本身是 JSON 字符串（消息流数组），过滤 system 消息后美化展示
            try {
                pre.textContent = JSON.stringify(JSON.parse(filterTraceMessages(_traceRaw)), null, 2);
            } catch {
                pre.textContent = _traceRaw;
            }
        }
        document.getElementById('traceExportBtn').style.display = _traceRaw ? 'inline-flex' : 'none';
        document.getElementById('traceExportMdBtn').style.display = _traceRaw ? 'inline-flex' : 'none';
    } catch (err) {
        document.getElementById('traceContent').innerHTML = '<div style="color:#e53e3e;padding:24px;text-align:center;">查看失败: ' + escHtml(err.message) + '</div>';
    }
}

function exportTrace() {
    if (!_traceTask || !_traceRaw) { toast('无数据', 'error'); return; }
    const filtered = filterTraceMessages(_traceRaw);
    const blob = new Blob([filtered], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = _traceTask.task_id + '.json';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('已导出 ' + _traceTask.task_id + '.json', 'success');
}

// 将 sdk_trace 消息流导出为 markdown 文档（taskid.md）
function exportTraceMd() {
    if (!_traceTask || !_traceRaw) { toast('无数据', 'error'); return; }

    let messages;
    try {
        const parsed = JSON.parse(_traceRaw);
        messages = Array.isArray(parsed) ? parsed.filter(m => m.type !== 'system') : [];
    } catch {
        messages = [];
    }

    const t = _traceTask;
    const totalTokens = countTraceTokens(messages);
    const md = buildTraceMd(t, messages, totalTokens);

    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = t.task_id + '.md';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('已导出 ' + t.task_id + '.md', 'success');
}

// 统计 result 消息中的 token 总量（输入+输出+缓存读写）
function countTraceTokens(messages) {
    for (const m of messages) {
        if (m.type === 'result' && m.usage) {
            return (m.usage.input_tokens || 0) + (m.usage.output_tokens || 0)
                + (m.usage.cache_creation_input_tokens || 0) + (m.usage.cache_read_input_tokens || 0);
        }
    }
    return 0;
}

function buildTraceMd(t, messages, totalTokens) {
    const lines = [];
    lines.push('# sdk_trace 消息流');
    lines.push('');
    lines.push('- Task ID: `' + t.task_id + '`');
    lines.push('- Session ID: `' + (t.session_id || '-') + '`');
    lines.push('- 服务: `' + (t.path || '-') + '`');
    lines.push('- 消息总数: ' + messages.length);
    lines.push('- 总 tokens: ' + (totalTokens || 0).toLocaleString());
    lines.push('- 导出时间: ' + fmtTimelineTs(new Date().toISOString()));
    lines.push('');

    messages.forEach((m, i) => {
        const ts = m.message?.timestamp || m.timestamp || '';
        const tsStr = ts ? fmtTimelineTs(ts) : '';
        const roleLabel = m.type === 'user' ? '用户' : m.type === 'assistant' ? '助手' : m.type;
        lines.push('## [' + (i + 1) + '] ' + tsStr + ' [' + roleLabel + ']');
        lines.push('');

        if (m.type === 'result') {
            lines.push(mdCodeBlock(JSON.stringify(m, null, 2), 'json'));
            return;
        }

        lines.push(mdFromContent(m.message?.content));
    });

    return lines.join('\n');
}

function closeTraceModal() {
    document.getElementById('traceModal').classList.remove('show');
}

async function clearDataTable(tableId, label, count) {
    if (!confirm('确定要清空 ' + label + ' 的全部 ' + count.toLocaleString() + ' 条记录？\n\n此操作不可逆！建议先导出备份。')) return;
    try {
        const res = await fetch(API + '/data-tables/' + encodeURIComponent(tableId), { method: 'DELETE' });
        const json = await res.json();
        if (json.code === 0) {
            toast(json.message || '已清空', 'success');
            loadDataTables();
        } else {
            toast(json.message || '清空失败', 'error');
        }
    } catch (err) {
        toast('清空失败: ' + err.message, 'error');
    }
}

// ==== task_logs 异步导出 CSV ====

// 时间选择器：日历 + 时间，显示 YYYY-MM-DD HH:mm:ss（24 小时制），可手动输入，带「确定」按钮
function initExportDatepickers() {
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
    window.flatpickr('#exportStart', opts);
    window.flatpickr('#exportEnd', opts);
}
initExportDatepickers();

function createTaskLogExport() {
    const startRaw = document.getElementById('exportStart').value;
    const endRaw = document.getElementById('exportEnd').value;
    if (!startRaw || !endRaw) {
        toast('请填写开始时间和结束时间', 'error');
        return;
    }

    // 接受 YYYY-MM-DD HH:mm:ss / YYYY-MM-DD HH:mm（空格或 T 分隔），统一为 YYYY-MM-DD HH:mm:ss
    const norm = (v) => {
        const t = v.trim().replace('T', ' ');
        if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(t)) return null;
        return /:\d{2}$/.test(t) ? t : t + ':00';
    };
    const start = norm(startRaw);
    const end = norm(endRaw);
    if (!start || !end) {
        toast('时间格式应为 YYYY-MM-DD HH:mm:ss', 'error');
        return;
    }

    const btn = event && event.currentTarget;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 提交中...'; }
    fetch(API + '/data-tables/task_logs/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start: start, end: end }),
    })
        .then(res => res.json())
        .then(json => {
            if (json.code === 0) {
                toast('导出任务已创建，正在后台生成 CSV', 'success');
                loadExportJobs();
            } else {
                toast(json.message || '创建导出任务失败', 'error');
            }
        })
        .catch(err => toast('创建导出任务失败: ' + err.message, 'error'))
        .finally(() => {
            if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-play"></i> 导出'; }
        });
}

async function loadExportJobs() {
    const box = document.getElementById('exportJobsList');
    if (!box) return;
    try {
        const res = await fetch(API + '/data-tables/task_logs/export/jobs?limit=20');
        const json = await res.json();
        const items = (json.data && json.data.items) || [];
        if (items.length === 0) {
            box.innerHTML = '<div style="color:#999;padding:12px 0;">暂无导出任务</div>';
            return;
        }

        let html = '<div class="table-scroll"><table class="result-table"><thead><tr>'
            + '<th>状态</th><th>时间范围</th><th>行数</th><th>大小</th><th>创建时间</th><th class="col-action">操作</th>'
            + '</tr></thead><tbody>';
        items.forEach(j => {
            const statusBadge = j.status === 'done'
                ? '<span style="color:#2e7d32;font-weight:600;"><i class="fas fa-check-circle"></i> 完成</span>'
                : j.status === 'failed'
                    ? '<span style="color:#e53e3e;font-weight:600;" title="' + escHtml(j.error || '') + '"><i class="fas fa-times-circle"></i> 失败</span>'
                    : '<span style="color:#b7791f;font-weight:600;"><i class="fas fa-spinner fa-spin"></i> 导出中</span>';

            const range = escHtml((j.start_at || '') + ' ~ ' + (j.end_at || ''));
            const actions = j.status === 'done'
                ? '<a class="cfg-btn-sm" style="text-decoration:none;" href="' + API + '/data-tables/task_logs/export/' + encodeURIComponent(j.job_id) + '/download"><i class="fas fa-download"></i> 下载</a>'
                    + '<button class="cfg-btn-sm del-btn" style="margin-left:6px;" onclick="deleteExportJob(\'' + escJs(j.job_id) + '\')" title="删除"><i class="fas fa-trash-alt"></i></button>'
                : (j.status === 'failed'
                    ? '<button class="cfg-btn-sm del-btn" onclick="deleteExportJob(\'' + escJs(j.job_id) + '\')" title="删除"><i class="fas fa-trash-alt"></i></button>'
                    : '');

            html += '<tr>'
                + '<td>' + statusBadge + '</td>'
                + '<td>' + range + '</td>'
                + '<td>' + (j.row_count || 0).toLocaleString() + '</td>'
                + '<td>' + (j.size_bytes ? fmtSize(j.size_bytes) : '-') + '</td>'
                + '<td>' + escHtml(fmtTs(j.created_at)) + '</td>'
                + '<td class="col-action">' + actions + '</td>'
                + '</tr>';
        });
        html += '</tbody></table></div>';
        box.innerHTML = html;
    } catch (err) {
        box.innerHTML = '<div style="color:#e53e3e;">加载导出任务失败: ' + escHtml(err.message) + '</div>';
    }
}

async function deleteExportJob(jobId) {
    if (!confirm('确定要删除该导出任务及其文件吗？')) return;
    try {
        const res = await fetch(API + '/data-tables/task_logs/export/' + encodeURIComponent(jobId), { method: 'DELETE' });
        const json = await res.json();
        if (json.code === 0) {
            toast(json.message || '已删除', 'success');
            loadExportJobs();
        } else {
            toast(json.message || '删除失败', 'error');
        }
    } catch (err) {
        toast('删除失败: ' + err.message, 'error');
    }
}

async function vacuumDatabase() {
    if (!confirm('确定要压缩数据库吗？\n\n压缩会短暂锁库，且需要额外临时磁盘空间。建议在低峰期操作。')) return;
    const btn = event && event.currentTarget;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 压缩中...'; }
    try {
        const res = await fetch(API + '/data-tables/vacuum', { method: 'POST' });
        const json = await res.json();
        if (json.code === 0) {
            toast(json.message || '压缩完成', 'success');
            loadDataTables();  // 刷新数据库文件大小
        } else {
            toast(json.message || '压缩失败', 'error');
        }
    } catch (err) {
        toast('压缩失败: ' + err.message, 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-compress-alt"></i> 压缩数据库'; }
    }
}

async function clearDocUtilCache() {
    if (!confirm('确定要清空文档解析服务（doc-util）的缓存吗？\n\n清空后已转换/提取过的文件将需要重新处理。')) return;
    const btn = event && event.currentTarget;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 清空中...'; }
    try {
        const res = await fetch(API + '/cache/doc-util-cache', { method: 'DELETE' });
        const json = await res.json();
        if (json.code === 0) {
            toast(json.message || '缓存已清空', 'success');
        } else {
            toast(json.message || '清空失败', 'error');
        }
    } catch (err) {
        toast('清空失败: ' + err.message, 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-broom"></i> 清空'; }
    }
}

// 刷新提示词内存缓存（兜底：磁盘与内存不一致时手动重扫）
async function refreshPromptCache() {
    const btn = event && event.currentTarget;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 刷新中...'; }
    try {
        const res = await fetch(API + '/cache/prompt-refresh', { method: 'POST' });
        const json = await res.json();
        if (json.code === 0) {
            toast(json.message + '（' + (json.data && json.data.count) + ' 个文件）', 'success');
        } else {
            toast(json.message || '刷新失败', 'error');
        }
    } catch (err) {
        toast('刷新失败: ' + err.message, 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-sync-alt"></i> 刷新'; }
    }
}

// ==== 用户管理 ====
async function loadUsers() {
    try {
        const res = await fetch(API + '/users');
        const json = await res.json();
        const data = json.data || [];
        const tbody = document.getElementById('usersTbody');
        tbody.innerHTML = data.map(function(u, idx) {
            const roleLabel = u.role === 1 ? '管理员' : '普通用户';
            return '<tr><td>' + (idx + 1) + '</td><td>' + escHtml(u.user_name) + '</td><td>' + roleLabel + '</td><td>' + escHtml(u.note||'') + '</td>' +
                '<td>' + (u.user_name !== 'admin' ? '<button class="cfg-btn-danger-sm" onclick="deleteUser(\'' + escHtml(u.user_name) + '\')" title="删除"><i class="fas fa-trash-alt"></i></button>' : '') + '</td></tr>';
        }).join('');
    } catch (err) { toast('加载用户失败: ' + err.message, 'error'); }
}

async function addUser() {
    const name = document.getElementById('newUserName').value.trim();
    const pwd = document.getElementById('newUserPwd').value.trim();
    const role = parseInt(document.getElementById('newUserRole').value);
    if (!name || !pwd) { toast('用户名和密码不能为空', 'error'); return; }
    try {
        const res = await fetch(API + '/users', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_name: name, user_pwd: pwd, role: role })
        });
        const json = await res.json();
        if (json.code === 0) {
            toast('添加成功', 'success');
            loadUsers();
            document.getElementById('newUserName').value = '';
            document.getElementById('newUserPwd').value = '';
        } else {
            toast(json.message || '添加失败', 'error');
        }
    } catch (err) { toast('添加失败: ' + err.message, 'error'); }
}

async function deleteUser(username) {
    if (!confirm('确定删除用户 ' + username + '？')) return;
    try {
        const res = await fetch(API + '/users/' + encodeURIComponent(username), { method: 'DELETE' });
        const json = await res.json();
        if (json.code === 0) { toast('删除成功', 'success'); loadUsers(); }
        else { toast(json.message || '删除失败', 'error'); }
    } catch (err) { toast('删除失败: ' + err.message, 'error'); }
}

// ==== 结果审查 ====
function closeAuditDetail() {
    _auditDetailData = null;
    document.getElementById('auditDetailModal').classList.remove('show');
    // 恢复默认标题
    document.querySelector('#auditDetailModal h3 span').innerHTML = '<i class="fas fa-history"></i> 任务执行时间线';
}

const AUDIT_PAGE_SIZE = 10;
let _auditPage = 1;
let _auditTotal = 0;
let _auditMode = 0;  // 0=最近, 1=搜索
let _auditDisplayField = '';
let _auditSessionKeyField = '';

async function loadAudit(mode, page = 1) {
    _auditMode = mode;
    let url = API + '/audit?page=' + page + '&page_size=' + AUDIT_PAGE_SIZE;
    if (mode === 1) {
        const taskId = document.getElementById('auditTaskId').value.trim();
        const titleQ = (document.getElementById('auditTitle')?.value || '').trim();
        const sessionKeyQ = (document.getElementById('auditSessionKey')?.value || '').trim();
        const params = new URLSearchParams();
        if (taskId) params.set('task_id', taskId);
        else if (titleQ) params.set('title', titleQ);
        else if (sessionKeyQ) params.set('session_key', sessionKeyQ);
        else { toast('请输入 Task ID、标题或会话分组', 'error'); return; }
        params.set('page', page);
        params.set('page_size', AUDIT_PAGE_SIZE);
        url = API + '/audit?' + params.toString();
    }

    setTableLoading('auditTableWrap', true);
    try {
        _auditPage = page;
        const res = await fetch(url);
        const json = await res.json();
        if (json.code !== 0) { toast(json.message || '查询失败', 'error'); return; }
        const data = json.data || {};
        const list = Array.isArray(data.items) ? data.items : [];
        _auditTotal = data.total || 0;
        _auditDisplayField = data.display_field || '';
        _auditSessionKeyField = data.session_key_field || '';
        updateAuditSearchInputs();
        renderAuditPage(list);
    } catch (err) { toast('查询失败: ' + err.message, 'error'); }
    finally {
        setTableLoading('auditTableWrap', false);
    }
}

// 仅当配置了「任务展示字段（标题）/ 会话分组字段」时展示对应查询输入框
// TODO 临时隐藏「标题」「会话分组」两个检索项
function updateAuditSearchInputs() {
    const titleG = document.getElementById('auditTitleG');
    const titleInput = document.getElementById('auditTitle');
    if (titleG) titleG.style.display = 'none';
    if (titleInput) titleInput.value = '';
    const skG = document.getElementById('auditSessionKeyG');
    const skInput = document.getElementById('auditSessionKey');
    if (skG) skG.style.display = 'none';
    if (skInput) skInput.value = '';
}

function renderAuditHeader() {
    const thead = document.getElementById('auditThead');
    const showTitle = !!_auditDisplayField;
    const titleTh = showTitle ? '<th class="col-title">任务标题</th>' : '';
    thead.innerHTML = '<tr><th class="col-seq">序号</th>' + titleTh + '<th>服务路径</th><th>状态</th><th class="col-date">创建时间</th><th class="col-action">时间线</th></tr>';
    return showTitle;
}

function renderAuditPage(list) {
    const total = _auditTotal;
    const totalPages = Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE));
    const tbody = document.getElementById('auditTbody');
    const showTitle = renderAuditHeader();
    const colCount = showTitle ? 7 : 6;
    if (total === 0) {
        tbody.innerHTML = '<tr><td colspan="' + colCount + '" style="text-align:center;color:#999;padding:24px;">暂无记录</td></tr>';
        document.getElementById('auditPager').innerHTML = '';
        return;
    }
    const start = (_auditPage - 1) * AUDIT_PAGE_SIZE;
    tbody.innerHTML = list.map((t, i) => {
        const no = start + i + 1;
        const rid = 'arow-' + no;
        const taskId = escHtml(t.task_id);
        const title = t.title || '-';
        const titleDisplay = title.length > 20 ? escHtml(title.substring(0, 20)) + '...' : escHtml(title);
        const titleCell = showTitle
            ? `<td class="col-title"><span title="${escHtml(title)}" onclick="toggleRowDetail('${rid}')" style="cursor:pointer;color:#4b6cb7;text-decoration:underline;text-decoration-style:dotted;text-underline-offset:4px;">${titleDisplay}</span></td>`
            : '';
        return `<tr class="main-row">
            <td class="col-seq">${no}</td>
            ${titleCell}
            <td title="${escHtml(ifacePathTip(t.path))}">${escHtml(t.path || '-')}</td>
            <td>${statusText(t.status)}</td>
            <td class="col-date">${fmtTs(t.created_at)}</td>
            <td class="col-action"><button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="viewAuditDetail('${taskId}')" title="时间线"><i class="fas fa-history"></i></button></td>
        </tr>
        <tr class="row-detail" id="${rid}" style="display:none;">
            <td class="col-seq"></td>
            <td colspan="${colCount - 1}" style="padding:4px 12px 8px;font-size:0.82rem;color:#555;user-select:text;">
                <span class="audit-info-label">Task ID:</span> <code style="font-size:0.82rem;">${taskId}</code>
            </td>
        </tr>`;
    }).join('');
    document.getElementById('auditPager').innerHTML = pagerHtml(_auditPage, totalPages, 'loadAudit', _auditMode);
}

function closeStreamModal() {
    if (_streamEs) { _streamEs.close(); _streamEs = null; }
    _streamSessionId = null;
    _streamCount = 0;
    document.getElementById('streamModal').classList.remove('show');
}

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
let _onlyofficeEnabled = false;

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
                    try { pretty = JSON.stringify(JSON.parse(raw), null, 2); } catch (e) { /* 非法 JSON 原样展示 */ }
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

// ---- 会话续聊（debug 用，终端风格）----
let _chatEs = null;
let _chatSessionId = '';
let _chatCount = 0;      // 已渲染历史消息数
let _chatRunning = false; // 是否正在执行（决定输入是排队还是立即发送）
let _chatQueue = [];      // 排队中的消息
let _chatAbort = null;    // 当前执行的 fetch AbortController（前端主动断流用）
let _chatStopped = false; // 本轮是否被用户主动停止（区分正常结束与中止）

// 终端追加（统一走 insertAdjacentHTML，避免 innerHTML += 重建 DOM 导致已展开的折叠块复位）
function chatAppend(html) {
    const term = document.getElementById('chatTerminal');
    term.insertAdjacentHTML('beforeend', html);
    term.scrollTop = term.scrollHeight;
}

function chatSet(html) {
    const term = document.getElementById('chatTerminal');
    term.innerHTML = html;
    term.scrollTop = term.scrollHeight;
}

async function openChat(sessionId) {
    console.log('[openChat] sessionId:', sessionId);
    _chatSessionId = sessionId;
    _chatCount = 0;
    _chatRunning = false;
    _chatQueue = [];
    if (_chatAbort) { _chatAbort.abort(); _chatAbort = null; }
    document.getElementById('chatModalTitle').innerHTML = '<i class="fas fa-terminal"></i> 会话终端';
    document.getElementById('chatStatus').textContent = sessionId || '-';
    document.getElementById('chatInput').value = '';
    document.getElementById('chatModal').classList.add('show');
    document.getElementById('chatInput').focus();
    updateChatRunningUI();

    chatSet(spinnerHtml('#4ec9b0'));

    try {
        const url = API + '/sessions/' + encodeURIComponent(sessionId) + '/messages';
        console.log('[openChat] fetch:', url);
        const res = await fetch(url);
        const json = await res.json();
        console.log('[openChat] response code:', json.code, 'messages:', Array.isArray(json.data?.messages) ? json.data.messages.length : 'N/A');
        const data = json.data || {};
        const messages = Array.isArray(data.messages) ? data.messages : [];
        _chatCount = messages.length;
        const { output } = formatSessionMessages(messages, 0);
        chatSet('<span style="color:#6a9955;"># 共 ' + messages.length + ' 条消息</span>\n\n' + (output || '<span class="smsg-dim">(空会话)</span>'));
    } catch (e) {
        console.error('[openChat] error:', e);
        chatSet('<span style="color:#f44747;"># 加载失败: ' + escHtml(e.message) + '</span>');
    }
}

async function newChat() {
    const msg = prompt('请输入第一条消息：', '你好，请帮我分析现有业务背景知识。');
    if (!msg || !msg.trim()) return;

    _chatSessionId = '';
    _chatCount = 0;
    _chatRunning = false;
    _chatQueue = [];
    if (_chatAbort) { _chatAbort.abort(); _chatAbort = null; }
    document.getElementById('chatModalTitle').innerHTML = '<i class="fas fa-terminal"></i> 新建聊天';
    document.getElementById('chatStatus').innerHTML = '<span style="color:#4ec9b0;">● 创建中...</span>';
    document.getElementById('chatInput').value = '';
    document.getElementById('chatModal').classList.add('show');
    document.getElementById('chatInput').focus();
    updateChatRunningUI();

    chatSet('<span style="color:#6a9955;"># 创建聊天上下文，首次发送：</span>\n' + escHtml(msg) + '\n');

    const status = document.getElementById('chatStatus');
    status.innerHTML = '<span style="color:#4ec9b0;">● thinking...</span>';

    try {
        const r = await fetch(API + '/chat/new', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: msg }),
        });
        if (!r.ok) {
            const j = await r.json().catch(() => ({}));
            throw new Error(j.message || r.statusText);
        }

        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                if (!line.startsWith('data: ')) continue;
                try {
                    const m = JSON.parse(line.slice(6));
                    // capture session_id for subsequent messages
                    const sid = m.session_id || (m.type === 'end' ? m.session_id : '');
                    if (sid && !_chatSessionId) {
                        _chatSessionId = sid;
                        document.getElementById('chatModalTitle').innerHTML = '<i class="fas fa-terminal"></i> 聊天 ' + escHtml(sid.substring(0,8));
                    }
                    if (m.type === 'end') {
                        if (m.session_id) _chatSessionId = m.session_id;
                        continue;
                    }
                    if (m.type === 'error') {
                        chatAppend('\n<span style="color:#f44747;">[错误]</span> ' + escHtml(m.message || '') + '\n');
                        continue;
                    }
                    if (m.type === 'user' || m.type === 'assistant') {
                        const { output } = formatSessionMessages([m], _chatCount);
                        chatAppend(output);
                        _chatCount++;
                    }
                } catch { /* skip malformed */ }
            }
        }
        status.innerHTML = '<span style="color:#6a9955;">✓ done</span>';
    } catch (e) {
        chatAppend('\n<span style="color:#f44747;">[错误]</span> ' + escHtml(e.message) + '\n');
        status.innerHTML = '<span style="color:#f44747;">✗ ' + escHtml(e.message) + '</span>';
    }
    document.getElementById('chatInput').disabled = false;
    document.getElementById('chatInput').focus();
}

function closeChatModal() {
    if (_chatEs) { _chatEs.close(); _chatEs = null; }
    _chatSessionId = '';
    _chatCount = 0;
    _chatRunning = false;
    _chatQueue = [];
    _chatStopped = false;
    if (_chatAbort) { _chatAbort.abort(); _chatAbort = null; }
    updateChatRunningUI();
    document.getElementById('chatModal').classList.remove('show');
}

async function sendChatMessage() {
    const input = document.getElementById('chatInput');
    const msg = input.value.trim();
    if (!msg || !_chatSessionId) return;
    input.value = '';

    // 正在执行时：排队，不禁用输入框（语义与 Claude Code CLI 一致：输入排队，等当前轮结束后处理）
    if (_chatRunning) {
        _chatQueue.push(msg);
        chatAppend('\n<span style="color:#8899aa;">[已排队] ' + escHtml(msg) + '</span>\n');
        updateChatRunningUI();
        return;
    }

    await runChatTurn(msg);
}

async function runChatTurn(msg) {
    _chatRunning = true;
    _chatStopped = false;
    updateChatRunningUI();

    const status = document.getElementById('chatStatus');

    // 终端追加用户消息
    const ts = fmtTimelineTs(new Date().toISOString());
    chatAppend('\n[' + ts + '] <span style="color:#4ec9b0;">[你]</span>\n' + escHtml(msg) + '\n');
    status.innerHTML = '<span style="color:#4ec9b0;">● thinking...</span>';

    const abortController = new AbortController();
    _chatAbort = abortController;

    try {
        const r = await fetch('/admin/sessions/' + encodeURIComponent(_chatSessionId) + '/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: msg }),
            signal: abortController.signal,
        });
        if (!r.ok) {
            const j = await r.json().catch(() => ({}));
            throw new Error(j.message || r.statusText);
        }

        // 收 SSE 流，复用 formatSessionMessages 保持渲染一致
        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                if (!line.startsWith('data: ')) continue;
                try {
                    const m = JSON.parse(line.slice(6));
                    if (m.type === 'end') continue;
                    if (m.type === 'error') {
                        chatAppend('\n<span style="color:#f44747;">[错误]</span> ' + escHtml(m.message || '') + '\n');
                        continue;
                    }
                    if (m.type === 'user' || m.type === 'assistant') {
                        const { output } = formatSessionMessages([m], _chatCount);
                        chatAppend(output);
                        _chatCount++;
                    }
                } catch { /* skip malformed */ }
            }
        }
        status.innerHTML = '<span style="color:#6a9955;">✓ done</span>';
    } catch (e) {
        if (e.name === 'AbortError' || _chatStopped) {
            chatAppend('\n<span style="color:#e67e22;">[已停止]</span>\n');
            status.innerHTML = '<span style="color:#e67e22;">■ 已停止</span>';
        } else {
            chatAppend('\n<span style="color:#f44747;">[错误]</span> ' + escHtml(e.message) + '\n');
            status.innerHTML = '<span style="color:#f44747;">✗ ' + escHtml(e.message) + '</span>';
        }
    } finally {
        _chatRunning = false;
        _chatStopped = false;
        _chatAbort = null;
        updateChatRunningUI();
    }

    // 处理队列中的下一条
    if (_chatQueue.length > 0) {
        const next = _chatQueue.shift();
        await runChatTurn(next);
    }
}

async function stopChat() {
    if (!_chatRunning) return;
    const sessionId = _chatSessionId;
    if (!sessionId) return;

    _chatStopped = true;

    // 清空排队
    if (_chatQueue.length > 0) {
        chatAppend('\n<span style="color:#8899aa;">[已清空排队消息]</span>\n');
        _chatQueue = [];
    }

    try {
        await fetch('/admin/sessions/' + encodeURIComponent(sessionId) + '/chat/stop', { method: 'POST' });
    } catch { /* 忽略网络错误 */ }

    // 前端断流（后端已切断 runner 执行）
    if (_chatAbort) _chatAbort.abort();
}

function updateChatRunningUI() {
    const stopBtn = document.getElementById('chatStopBtn');
    const input = document.getElementById('chatInput');
    const queueLen = _chatQueue.length;

    if (stopBtn) stopBtn.style.display = _chatRunning ? 'inline-flex' : 'none';

    // 排队提示显示在输入框 placeholder
    if (input) {
        if (_chatRunning && queueLen > 0) {
            input.placeholder = '正在执行，输入将排队（当前排队 ' + queueLen + ' 条）…';
        } else if (_chatRunning) {
            input.placeholder = '正在执行，输入将排队…';
        } else {
            input.placeholder = '输入消息，回车发送...';
        }
    }
}

// ---- 会话记录实时推送（SSE）----
let _streamEs = null;         // EventSource 实例
let _streamSessionId = null;
let _streamCount = 0;         // 已渲染消息条数
let _streamMessages = [];     // 原始消息数组，供导出使用

function formatSessionMessages(messages, startSeq) {
    const esc = (s) => escHtml(s);
    // 压缩空白为单行预览，超长截断，供折叠条 summary 使用
    const firstLine = (s, n) => {
        if (!s) return '';
        const one = String(s).replace(/\s+/g, ' ').trim();
        return one.length > n ? one.slice(0, n) + '…' : one;
    };
    // 折叠块：label 为主标题，id 为括号后缀，preview 为灰色单行摘要
    const fold = (cls, label, id, body, preview) => {
        let summary = '<summary>' + esc(label);
        if (id) summary += ' <span class="smsg-fold-id">(' + esc(id) + ')</span>';
        if (preview) summary += '<span class="smsg-fold-preview">' + esc(preview) + '</span>';
        summary += '</summary>';
        return '<details class="smsg-fold ' + cls + '">' + summary + body + '</details>';
    };
    const textDiv = (s) => '<div class="smsg-text">' + esc(s) + '</div>';
    // tool_result 的 content 可能是字符串或 block 数组，统一取文本
    const toolResultText = (content) => {
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
            let t = '';
            for (const cb of content) if (cb.type === 'text' && cb.text) t += cb.text;
            return t;
        }
        return '';
    };
    // 提取 user 消息 content（string 或 block 数组）中的纯文本，用于识别任务请求与取标题
    const contentText = (content) => {
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
            let t = '';
            for (const b of content) if (b.type === 'text' && b.text) t += b.text + '\n';
            return t;
        }
        return '';
    };
    // 任务请求 prompt 识别：模板第一行是「# [N] 任务名」或「# N 任务名」，
    // 聊天输入（人工敲的消息）不会是这个格式。同时排除 tool_result 拼接进 text 的情况。
    const isTaskRequest = (content) => {
        const t = contentText(content);
        if (!t) return false;
        // 取第一个非空行判断（容忍前导空行）
        const first = t.split('\n').map((s) => s.trim()).find((s) => s.length > 0) || '';
        return /^#\s*(\[\d+\]|\d+)\s*\S/.test(first) || /^#\s*(\[\d+\]|\d+)\s*$/.test(first);
    };
    // 提取任务标题：取第一个非空行，去掉 # 与编号，保留任务名
    const extractTaskTitle = (content) => {
        const t = contentText(content);
        const first = t.split('\n').map((s) => s.trim()).find((s) => s.length > 0) || '';
        return first.replace(/^#\s*/, '').trim();
    };

    let output = '';
    let seq = startSeq;
    for (const msg of messages) {
        seq++;
        const ts = msg.message?.timestamp || msg.timestamp || '';
        const tsStr = ts ? fmtTimelineTs(ts) : '';
        const c = msg.message?.content;

        if (msg.type === 'user') {
            // 任务请求消息（首次注入或 session 复用中途注入）：折叠 + 分隔头
            if (isTaskRequest(c)) {
                const fullText = contentText(c);
                const body = formatUserContentHTML(c);
                const title = extractTaskTitle(c);
                const preview = firstLine(fullText.replace(/^#\s*(\[\d+\]|\d+)\s*/m, ''), 100);

                // 分隔头：带任务标题，一眼看出这是新任务
                output += '<div class="smsg-divider">══════ ' + esc(title) + ' ══════</div>';
                output += '<div class="smsg"><div class="smsg-head smsg-head-user">[' + seq + '] ' + esc(tsStr) + ' [用户]</div>';
                output += fold('smsg-request', '📋 任务请求（提示词 + API 请求 JSON）', '', body, preview);
                output += '</div>';
                continue;
            }

            // 普通用户消息（聊天输入）：正常展开显示
            output += '<div class="smsg"><div class="smsg-head smsg-head-user">[' + seq + '] ' + esc(tsStr) + ' [用户]</div>';
            if (typeof c === 'string') {
                output += textDiv(c);
            } else if (Array.isArray(c)) {
                for (const b of c) {
                    if (b.type === 'text' && b.text) {
                        output += textDiv(b.text);
                    } else if (b.type === 'tool_result') {
                        const txt = toolResultText(b.content);
                        const body = txt ? '<pre class="smsg-pre">' + esc(txt) + '</pre>' : '<div class="smsg-empty">(空返回)</div>';
                        output += fold('smsg-result', '[工具返回]', b.tool_use_id, body, firstLine(txt, 80));
                    }
                }
            }
            output += '</div>';
        } else if (msg.type === 'assistant') {
            output += '<div class="smsg"><div class="smsg-head smsg-head-ai">[' + seq + '] ' + esc(tsStr) + ' [助手]</div>';
            if (typeof c === 'string') {
                output += textDiv(c);
            } else if (Array.isArray(c)) {
                for (const b of c) {
                    if (b.type === 'text' && b.text) {
                        output += textDiv(b.text);
                    } else if (b.type === 'tool_use') {
                        const input = b.input ? JSON.stringify(b.input, null, 2) : '';
                        const body = input ? '<pre class="smsg-pre">' + esc(input) + '</pre>' : '<div class="smsg-empty">(无参数)</div>';
                        const summary = toolSummary(b.name, b.input);
                        output += fold('smsg-tool', summary, b.id, body, '');
                    } else if (b.type === 'thinking' && b.thinking) {
                        const body = '<pre class="smsg-pre">' + esc(b.thinking) + '</pre>';
                        output += fold('smsg-thinking', '🤔 思考', '', body, firstLine(b.thinking, 80));
                    } else if (b.type === 'redacted_thinking') {
                        output += fold('smsg-thinking', '🤔 思考 (已过滤)', '', '<div class="smsg-empty">内容不可见</div>', '');
                    }
                }
            }
            output += '</div>';
        }
    }
    return { output, endSeq: seq };
}

/** 提取 tool_use 的可读摘要标题（不显示原始 JSON） */
function toolSummary(name, input) {
    const esc = escHtml;
    if (!input) return esc(name || '?');

    // 智能体给出的 description 是语义化意图（如「批量测试所有服务当前连通性」），
    // 比截取命令/参数更贴合「这一步在干嘛」，优先使用。
    const desc = typeof input.description === 'string' ? input.description.trim() : '';
    if (desc) {
        const d = desc.length > 100 ? desc.slice(0, 100) + '…' : desc;
        return (name || '?') + ': ' + esc(d);
    }

    switch (name) {
        case 'Bash': {
            const cmd = typeof input.command === 'string' ? input.command : '';
            // 截断：取前 120 字符，仅首行
            const oneLine = cmd.replace(/\n/g, ' ↵ ').trim();
            return oneLine.length > 120 ? 'Bash: ' + esc(oneLine.slice(0, 120) + '…') : 'Bash: ' + esc(oneLine);
        }
        case 'Read':
            return 'Read: ' + esc(typeof input.file_path === 'string' ? input.file_path : '(?)');
        case 'Write':
            return 'Write: ' + esc(typeof input.file_path === 'string' ? input.file_path : '(?)');
        case 'Edit':
            return 'Edit: ' + esc(typeof input.file_path === 'string' ? input.file_path : '(?)');
        case 'Grep':
            return 'Grep: ' + esc(typeof input.pattern === 'string' ? input.pattern : '?');
        case 'Glob':
            return 'Glob: ' + esc(typeof input.pattern === 'string' ? input.pattern : '?');
        case 'TodoWrite':
            return esc('☑ TodoWrite');
        case 'WebFetch':
            return 'WebFetch: ' + esc(typeof input.url === 'string' ? input.url : '?');
        case 'WebSearch':
            return 'WebSearch: ' + esc(typeof input.query === 'string' ? input.query : '?');
        case 'Task':
            return 'Task: ' + esc(typeof input.description === 'string' ? input.description : '?');
        case 'Agent':
            return 'Agent: ' + esc(typeof input.description === 'string' ? input.description : (typeof input.prompt === 'string' ? input.prompt : '?'));
        case 'Skill':
            return 'Skill: ' + esc(typeof input.skill === 'string' ? input.skill : '?');
        default:
            return esc(name || '?');
    }
}

/** 将 user 消息 content（string 或 block 数组）渲染为 HTML 片段（供折叠体内使用） */
function formatUserContentHTML(c) {
    const esc = escHtml;
    const textDiv = (s) => '<div class="smsg-text">' + esc(s) + '</div>';
    if (typeof c === 'string') return textDiv(c);
    if (!Array.isArray(c)) return '';
    let out = '';
    for (const b of c) {
        if (b.type === 'text' && b.text) {
            out += textDiv(b.text);
        }
        // tool_result 不出现在首条 user 消息的 content 中，但以防万一
        else if (b.type === 'tool_result') {
            let txt = '';
            if (typeof b.content === 'string') txt = b.content;
            else if (Array.isArray(b.content)) {
                for (const cb of b.content) if (cb.type === 'text' && cb.text) txt += cb.text;
            }
            out += '<pre class="smsg-pre">' + esc(txt) + '</pre>';
        }
    }
    return out;
}

function mdCodeBlock(text, lang) {
    // 动态围栏：外层反引号数比内容里最长的连续反引号串多 1，避免内容中的 ``` 提前闭合
    let maxRun = 0, run = 0;
    for (const ch of text) {
        if (ch === '`') { run++; if (run > maxRun) maxRun = run; }
        else run = 0;
    }
    const fence = '`'.repeat(Math.max(3, maxRun + 1));
    return fence + (lang || '') + '\n' + text + '\n' + fence + '\n\n';
}

// 将消息 content（string 或 block 数组）渲染为 markdown 片段（text/tool_use/tool_result/thinking）
function mdFromContent(c) {
    let out = '';
    if (typeof c === 'string') {
        out += mdCodeBlock(c);
    } else if (Array.isArray(c)) {
        for (const b of c) {
            if (b.type === 'text' && b.text) {
                out += mdCodeBlock(b.text);
            } else if (b.type === 'tool_use') {
                out += '> >> 工具调用: ' + (b.name || '?');
                if (b.id) out += '  (' + b.id + ')';
                out += '\n>\n';
                if (b.input) {
                    out += mdCodeBlock(JSON.stringify(b.input, null, 2), 'json');
                }
            } else if (b.type === 'tool_result') {
                out += '> [工具返回]';
                if (b.tool_use_id) out += '  (' + b.tool_use_id + ')';
                out += '\n>\n';
                let toolText = '';
                if (typeof b.content === 'string') {
                    toolText = b.content;
                } else if (Array.isArray(b.content)) {
                    for (const cb of b.content) {
                        if (cb.type === 'text' && cb.text) toolText += cb.text;
                    }
                }
                if (toolText) {
                    out += mdCodeBlock(toolText);
                } else {
                    out += '\n';
                }
            } else if (b.type === 'thinking' && b.thinking) {
                out += '> 🤔 思考:\n>\n';
                out += mdCodeBlock(b.thinking);
            } else if (b.type === 'redacted_thinking') {
                out += '> 🤔 思考 (已过滤): 内容不可见\n\n';
            }
        }
    }
    return out;
}

function formatSessionMessagesMD(messages, sessionId) {
    let md = '# 会话记录 ' + sessionId + '\n\n';
    let seq = 0;
    for (const msg of messages) {
        // 与界面显示保持一致：只导出 user / assistant，过滤 system 等内部消息
        if (msg.type !== 'user' && msg.type !== 'assistant') continue;
        seq++;
        const ts = msg.message?.timestamp || msg.timestamp || '';
        const tsStr = ts ? fmtTimelineTs(ts) : '';
        const roleLabel = msg.type === 'user' ? '用户' : '助手';
        md += '## [' + seq + '] ' + tsStr + ' [' + roleLabel + ']\n\n';
        md += mdFromContent(msg.message?.content);
    }
    return md;
}

function exportStreamMD() {
    if (!_streamMessages || _streamMessages.length === 0) {
        return toast('没有可导出的消息', 'error');
    }
    const sessionId = _streamSessionId || 'session';
    // 文件名只用前 8 位，避免过长
    const shortId = sessionId.length > 8 ? sessionId.substring(0, 8) : sessionId;
    const hostname = window.location.hostname || 'localhost';
    const filename = 'session_' + shortId + '_' + hostname + '.md';
    const md = formatSessionMessagesMD(_streamMessages, sessionId);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('已导出: ' + filename, 'success');
}

async function viewSession(sessionId, taskId, taskStatus) {
    if (!sessionId) return toast('该任务无关联 Session', 'error');

    // 关闭上一次的 SSE 连接
    if (_streamEs) { _streamEs.close(); _streamEs = null; }
    _streamSessionId = sessionId;
    _streamCount = 0;

    document.getElementById('streamModalTitle').innerHTML = '<i class="fas fa-comments"></i> 会话记录 <span style="font-weight:400;font-size:0.8rem;color:#888;">' + escHtml(sessionId) + '</span>';
    document.getElementById('streamStatus').innerHTML = '<span style="color:#4b6cb7;"><i class="fas fa-spinner fa-spin"></i> 加载中...</span>';
    /* merged into title */

    const container = document.getElementById('streamMessages');
    container.innerHTML = spinnerHtml('#4b6cb7');
    document.getElementById('streamModal').classList.add('show');

    const active = ['pending', 'processing'].includes(taskStatus);

    if (!active) {
        // 任务已结束：一次性拉取完整历史
        try {
            const url = API + '/sessions/' + encodeURIComponent(sessionId) + '/messages';
            console.log('[viewSession] finished task, fetch:', url);
            const res = await fetch(url);
            const json = await res.json();
            console.log('[viewSession] response code:', json.code, 'messages:', Array.isArray(json.data?.messages) ? json.data.messages.length : 'N/A');
            const data = json.data || {};
            const messages = Array.isArray(data.messages) ? data.messages : [];
            _streamMessages = messages;
            const { output } = formatSessionMessages(messages, 0);
            container.textContent = '';
            container.insertAdjacentHTML('beforeend', output || '<span class="smsg-dim">(空会话)</span>');
            _streamCount = messages.length;
            document.getElementById('streamStatus').innerHTML = '<span style="color:#4b6cb7;">共 ' + messages.length + ' 条消息</span>';
            /* merged into title */
        } catch (err) {
            console.error('[viewSession] error:', err);
            container.textContent = '读取会话记录失败: ' + err.message;
        }
        return;
    }

    // 任务处理中：订阅 SSE，实时接收快照 + 增量消息
    const es = new EventSource(API + '/sessions/' + encodeURIComponent(sessionId) + '/stream');
    _streamEs = es;

    es.onmessage = (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch { return; }

        // 快照：全量历史
        if (msg.type === 'snapshot') {
            const messages = Array.isArray(msg.messages) ? msg.messages : [];
            _streamMessages = messages;
            const { output } = formatSessionMessages(messages, 0);
            container.textContent = '';
            container.insertAdjacentHTML('beforeend', output || '<span class="smsg-dim">(空会话)</span>');
            _streamCount = messages.length;
            document.getElementById('streamStatus').innerHTML = '<span style="color:#4b6cb7;">共 ' + messages.length + ' 条消息</span>';
            /* merged into title */
            container.scrollTop = container.scrollHeight;
        } else if (msg.type === 'error') {
            container.textContent = '读取会话记录失败: ' + (msg.message || '');
        } else if (msg.type === 'end') {
            // 任务结束，直接用局部引用关闭连接（防止 onerror 竞态导致 _streamEs 已被置 null）
            es.close();
            _streamEs = null;
            /* merged into title */
        } else {
            // 增量消息：全部存储供导出，仅 user/assistant 更新显示和计数
            _streamMessages.push(msg);
            if (msg.type === 'user' || msg.type === 'assistant') {
                const { output } = formatSessionMessages([msg], _streamCount);
                container.insertAdjacentHTML('beforeend', output);
                _streamCount++;
                document.getElementById('streamStatus').innerHTML = '<span style="color:#4b6cb7;">共 ' + _streamCount + ' 条消息</span>';
            }
            container.scrollTop = container.scrollHeight;
        }
    };

    es.onerror = () => {
        // SSE 连接错误（如任务已结束导致服务端关闭连接），保持已显示内容
        if (_streamEs === es) {
            _streamEs = null;
        }
    };
}

function toggleRowDetail(rid) {
    var el = document.getElementById(rid);
    if (el) el.style.display = el.style.display === 'none' ? '' : 'none';
}

function pagerHtml(page, totalPages, fnName, mode) {
    const modeArg = (mode === undefined) ? '' : (mode + ',');
    return '<span style="color:#888;font-size:0.85rem;">第 ' + page + ' / ' + totalPages + ' 页</span>' +
        '<button class="cfg-btn-sm" onclick="' + fnName + '(' + modeArg + (page - 1) + ')"' + (page <= 1 ? ' disabled' : '') + '><i class="fas fa-chevron-left"></i> 上一页</button>' +
        '<button class="cfg-btn-sm" onclick="' + fnName + '(' + modeArg + (page + 1) + ')"' + (page >= totalPages ? ' disabled' : '') + '>下一页 <i class="fas fa-chevron-right"></i></button>';
}

let _auditDetailData = null;  // 当前查看的详情数据，供导出使用

async function viewAuditDetail(taskId) {
    // 先打开弹窗并显示加载态，fetch 完成后再填充内容，避免网络卡时点按钮无反馈
    document.getElementById('auditDetailContent').innerHTML = spinnerHtml('#4b6cb7');
    document.getElementById('auditDetailModal').classList.add('show');
    document.querySelector('#auditDetailModal h3 span').innerHTML = '<i class="fas fa-history"></i> 任务执行时间线';
    try {
        const res = await fetch(API + '/audit/' + encodeURIComponent(taskId));
        const json = await res.json();
        const t = json.data;
        if (!t) {
            document.getElementById('auditDetailContent').innerHTML = '<div style="color:#999;padding:24px;text-align:center;">未找到该任务</div>';
            return;
        }
        _auditDetailData = t;
        document.getElementById('auditDetailContent').innerHTML = auditTimelineHtml(t);
    } catch (err) {
        document.getElementById('auditDetailContent').innerHTML = '<div style="color:#e53e3e;padding:24px;text-align:center;">加载详情失败: ' + escHtml(err.message) + '</div>';
    }
}

function auditTimelineHtml(t) {
    const events = buildAuditEvents(t);
    const startStr = fmtTs(t.created_at);
    const endStr = t.finished_at ? fmtTs(t.finished_at) : '处理中';
    const titleRow = (t.title && t.title !== '-')
        ? '<div class="audit-info-row"><span class="audit-info-label">标题:</span> <span class="audit-info-title">' + escHtml(t.title) + '</span></div>'
        : '';
    // 顶部信息条（固定不随滚动）
    let html = '<div class="audit-info-bar" style="flex-shrink:0;">' +
        titleRow +
        '<div class="audit-info-row"><span class="audit-info-label">执行周期:</span> ' + escHtml(startStr) + ' ~ ' + escHtml(endStr) + '</div>' +
        '<div class="audit-info-row"><span class="audit-info-label">执行节点:</span> ' + escHtml(t.runner_name || '本机') + '</div>' +
        '<div class="audit-info-row"><span class="audit-info-label">Task ID:</span> ' + escHtml(t.task_id) + '</div>' +
        '</div>';
    // 时间线 — 可滚动
    html += '<div class="audit-timeline-scroll" style="flex:1;min-height:0;">';
    html += '<div class="audit-timeline">';
    let step = 0;
    for (const ev of events) {
        step++;
        const icon = ev.type === 'tool' ? 'fa-wrench'
            : ev.type === 'input' ? 'fa-inbox'
            : ev.type === 'output' ? 'fa-file-alt'
            : ev.type === 'done' ? 'fa-check-circle'
            : ev.type === 'error' ? 'fa-times-circle'
            : ev.type === 'create' ? 'fa-plus-circle'
            : ev.type === 'start' ? 'fa-play-circle'
            : ev.type === 'prompt' ? 'fa-file-code'
            : 'fa-circle';
        const cls = ev.type === 'error' ? 'error'
            : ev.type === 'done' ? 'done'
            : 'info';
        html += '<div class="timeline-item ' + cls + '">';
        html += '<div class="timeline-dot"><i class="fas ' + icon + '"></i></div>';
        html += '<div class="timeline-body">';
        html += '<div class="timeline-header" onclick="toggleTimelineDetail(this)" style="cursor:pointer;">';
        if (ev.time) html += '<span class="timeline-time">' + fmtTimelineTs(ev.time) + '</span>';
        html += '<strong>' + step + '. ' + escHtml(ev.title) + '</strong>';
        html += '<i class="fas fa-chevron-right timeline-toggle" style="margin-left:auto;color:#999;font-size:0.75rem;"></i></div>';
        if (ev.detail) {
            html += '<pre class="timeline-detail term-box" style="display:none;">' + escHtml(ev.detail) + '</pre>';
        }
        html += '</div></div>';
    }
    html += '</div>';
    html += '</div>';  // close audit-timeline-scroll
    return html;
}

function buildAuditEvents(t) {
    const events = [];
    // 1. 任务创建
    events.push({ time: t.created_at, type: 'create', title: '任务创建', detail: '服务: ' + (t.path || '-') });
    // 2. 任务开始（出队进入处理）
    if (t.started_at) {
        events.push({ time: t.started_at, type: 'start', title: '任务开始', detail: '' });
    }
    // 3. 收到请求数据
    if (t.request_body) {
        events.push({ time: t.created_at, type: 'input', title: '收到请求数据', detail: jsonFmt(t.request_body) });
    }
    // 4. 返回同步响应
    if (t.request_response) {
        events.push({ time: t.created_at, type: 'output', title: '返回同步响应', detail: jsonFmt(t.request_response) });
    }
    // 5. 渲染提示词
    if (t.prompt) {
        events.push({ time: t.created_at, type: 'prompt', title: '渲染提示词', detail: t.prompt });
    }
    // 6. Agent 输出结果（查看上方「对话」按钮可获取完整 SDK 对话记录）
    // 7. Agent 最终输出
    if (t.sdk_output) {
        events.push({ time: t.finished_at, type: 'output', title: 'Agent 输出结果', detail: t.sdk_output });
    }
    // 8. 结果回调（从 SDK trace 中提取 Bash curl 记录）
    const cbEvent = tryExtractCallbackFromTrace(t.sdk_trace, t.finished_at);
    if (cbEvent) events.push(cbEvent);
    // 9. 完成 / 失败
    events.push({
        time: t.finished_at,
        type: t.status === 'completed' ? 'done' : (t.status === 'failed' ? 'error' : 'info'),
        title: statusText(t.status),
        detail: t.error_message || ''
    });
    return events;
}

function tryExtractCallbackFromTrace(sdkTrace, fallbackTime) {
    if (!sdkTrace) return null;
    let messages;
    try { messages = JSON.parse(sdkTrace); } catch { return null; }
    if (!Array.isArray(messages) || messages.length === 0) return null;

    // Step 1: Find actual callback Bash commands (those using /tmp/callback_payload)
    // and extract the request body from the heredoc.
    // Key insight: the prompt tells the agent to use "/tmp/callback_payload" —
    // this is the reliable marker.  Do NOT match every command that mentions
    // "callback" (e.g. "getent hosts callback.test.me" is a DNS probe, not a callback).
    const callbackMap = new Map();
    for (const msg of messages) {
        if (msg.type !== 'assistant') continue;
        for (const block of (msg.message?.content || [])) {
            if (block.type !== 'tool_use' || block.name !== 'Bash') continue;
            const cmd = typeof block.input?.command === 'string' ? block.input.command : '';
            if (!cmd.includes('/tmp/callback_payload')) continue;
            if (!block.id) continue;
            callbackMap.set(block.id, { payload: extractCallbackPayload(cmd), response: '' });
        }
    }
    if (callbackMap.size === 0) return null;

    // Step 2: Collect the tool_result (response) for each callback command
    for (const msg of messages) {
        if (msg.type !== 'user') continue;
        for (const block of (msg.message?.content || [])) {
            if (block.type !== 'tool_result') continue;
            if (!block.tool_use_id || !callbackMap.has(block.tool_use_id)) continue;
            const raw = block.content;
            const text = typeof raw === 'string'
                ? raw
                : Array.isArray(raw)
                    ? raw.map(c => (typeof c.text === 'string' ? c.text : JSON.stringify(c))).join('')
                    : '';
            callbackMap.get(block.tool_use_id).response = text.trim();
        }
    }

    const entries = Array.from(callbackMap.entries());
    const allOk = entries.every(([, e]) => {
        const resp = e.response;
        return !resp.includes('curl: (') && !resp.includes('command failed') && !resp.includes('Error');
    });

    // Build detail: for each callback, show the request body first, then the response
    const parts = entries.map(([, e], i) => {
        const prefix = entries.length > 1 ? '[回调 ' + (i + 1) + ']\n' : '';
        const payloadBlock = e.payload ? '请求体:\n' + e.payload : '(无法提取请求体)';
        const responseBlock = '响应:\n' + (e.response || '(无响应)');
        return prefix + payloadBlock + '\n\n' + responseBlock;
    });
    const detail = parts.join('\n\n---\n\n');

    return {
        time: fallbackTime,
        type: allOk ? 'done' : 'error',
        title: allOk ? '回调成功' : '回调失败',
        detail: detail
    };
}

function extractCallbackPayload(cmd) {
    // Match: cat > /tmp/callback_payload.json << 'PAYLOAD_EOF'  (or "PAYLOAD_EOF" or PAYLOAD_EOF)
    //        <content>
    //        PAYLOAD_EOF
    const m = cmd.match(/<<\s*['"]?PAYLOAD_EOF['"]?\s*\n([\s\S]*?)\nPAYLOAD_EOF/);
    return (m && m[1]) ? m[1].trim() : '';
}

function exportAuditMd() {
    const t = _auditDetailData;
    if (!t) return toast('无数据', 'error');
    const filename = t.task_id || 'export';

    // 直接请求后端渲染的 HTML 页面，保持与 API 一致
    fetch('/api/v1/task/log/' + encodeURIComponent(t.task_id) + '?format=html')
        .then(r => r.text())
        .then(html => {
            const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = filename + '.html';
            a.click();
            URL.revokeObjectURL(a.href);
            toast('已导出');
        })
        .catch(err => toast('导出失败: ' + err.message));
}