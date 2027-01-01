// Module: audit.js — 结果审查（Audit）— 审计列表/时间线/导出
// ============================================================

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

// 结果审查页专用：时间范围查询。开始时间默认「今天 00:00:00」，结束时间默认当前。
// 区间语义 [start, end)，与后端一致。
function initAuditDefaultRange() {
    const startEl = document.getElementById('auditStart');
    const endEl = document.getElementById('auditEnd');
    if (!startEl || !endEl) return;
    if (startEl.value === '' && endEl.value === '') {
        startEl.value = todayStartStr();
        endEl.value = nowStr();
    }
}

// 今天 00:00:00（YYYY-MM-DD HH:mm:ss）
function todayStartStr() {
    return fmtTs(new Date()).substring(0, 10) + ' 00:00:00';
}

// 当前时间（YYYY-MM-DD HH:mm:ss）
function nowStr() {
    return fmtTs(new Date());
}

// 快捷时间范围：今天 / 最近 24h / 最近 7 天
function auditQuickRange(kind) {
    const startEl = document.getElementById('auditStart');
    const endEl = document.getElementById('auditEnd');
    if (!startEl || !endEl) return;
    const end = new Date();
    let start = new Date();
    if (kind === 'today') {
        start = new Date(end.getFullYear(), end.getMonth(), end.getDate(), 0, 0, 0, 0);
    } else if (kind === '24h') {
        start = new Date(end.getTime() - 24 * 3600 * 1000);
    } else if (kind === '7d') {
        start = new Date(end.getTime() - 7 * 24 * 3600 * 1000);
    }
    startEl.value = fmtTs(start);
    endEl.value = fmtTs(end);
    loadAudit(1);
}

async function loadAudit(mode, page = 1) {
    _auditMode = mode;
    const params = new URLSearchParams();
    params.set('page', page);
    params.set('page_size', AUDIT_PAGE_SIZE);
    let rangeQ = '';

    if (mode === 1) {
        initAuditDefaultRange();
        const taskId = document.getElementById('auditTaskId').value.trim();
        const titleQ = (document.getElementById('auditTitle')?.value || '').trim();
        const sessionKeyQ = (document.getElementById('auditSessionKey')?.value || '').trim();
        rangeQ = buildRangeQuery('auditStart', 'auditEnd');
        if (rangeQ === null) { toast('开始时间和结束时间需同时填写', 'error'); return; }
        if (taskId) params.set('task_id', taskId);
        else if (titleQ) params.set('title', titleQ);
        else if (sessionKeyQ) params.set('session_key', sessionKeyQ);
        else if (!rangeQ) { toast('请输入 Task ID、标题、会话分组或时间范围', 'error'); return; }
    }

    const url = API + '/audit?' + params.toString() + rangeQ;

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

function resetAuditFilter() {
    document.getElementById('auditTaskId').value = '';
    document.getElementById('auditStart').value = '';
    document.getElementById('auditEnd').value = '';
    const titleInput = document.getElementById('auditTitle');
    if (titleInput) titleInput.value = '';
    const skInput = document.getElementById('auditSessionKey');
    if (skInput) skInput.value = '';
    loadAudit(0);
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
    fetch('/api/v1/task/audit/' + encodeURIComponent(t.task_id) + '?format=html')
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