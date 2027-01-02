// Module: tasks.js — 过程跟踪（Tasks）— 任务列表分页/详情/停止/重跑
// ============================================================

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
        if (json.code !== 0) { toast(json.message || '查询失败', 'error'); return; }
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
    thead.innerHTML = '<tr><th class="col-seq">序号</th>' + titleTh + '<th>服务路径</th><th class="col-task-status">状态</th><th class="col-date">开始时间</th><th class="col-date">完成时间</th><th class="col-action-left">过程跟踪</th></tr>';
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
        const statusTip = t.error_message || '';
        // 状态列：有 error_message 时在状态旁立一个黄色灯泡，点击查看错误信息；无则仅状态文本
        const statusCell = statusTip
            ? `<td class="col-task-status">${statusText(t.status)}<button type="button" class="err-bulb" onclick="event.stopPropagation();openTaskErrorModal('${escJs(t.task_id)}', '${escJs(statusTip)}')" title="查看错误信息"><i class="fas fa-lightbulb"></i></button></td>`
            : `<td class="col-task-status">${statusText(t.status)}</td>`;
        // 扩展行：前面信息列合并；操作按钮各归各列——停止/重跑在「完成时间」列左对齐，工作目录在「过程跟踪」列
        const infoCols = showTitle ? 4 : 3;
        return `<tr class="main-row">
            <td class="col-seq">${no}</td>
            ${titleCell}
            <td title="${escHtml(ifacePathTip(t.path))}">${escHtml(t.path || '-')}</td>
            ${statusCell}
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

// 打开错误信息弹窗：内容为 task_logs.error_message（状态列灯泡点击）
function openTaskErrorModal(taskId, errMsg) {
    document.getElementById('taskErrorTaskId').textContent = taskId || '-';
    document.getElementById('taskErrorContent').textContent = errMsg || '(无错误信息)';
    document.getElementById('taskErrorModal').classList.add('show');
}

function closeTaskErrorModal() {
    document.getElementById('taskErrorModal').classList.remove('show');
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

