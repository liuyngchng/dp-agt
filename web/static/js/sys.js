// Module: sys.js — 系统管理 — 设置/修改密码/数据表/SDK Trace/SQLite导出
// ============================================================

// ==== 系统设置 ====
// 仅加载页面标题（所有登录用户可用）：走公开 /api/info，避免普通用户请求 /admin/sys-config 被 403。
async function loadSysTitle() {
    try {
        const res = await fetch('/api/info');
        const json = await res.json();
        const name = (json.data && json.data.sys_name) || 'AI 数字员工';
        document.getElementById('pageTitle').textContent = name;
        document.getElementById('sysNameHeader').textContent = name;
    } catch (_) {
        document.getElementById('pageTitle').textContent = 'AI 数字员工';
        document.getElementById('sysNameHeader').textContent = 'AI 数字员工';
    }
}

async function loadSysConfig() {
    try {
        const res = await fetch(API + '/sys-config');
        const json = await res.json();
        if (json.data) {
            const sysName = json.data.sys.name || 'AI 数字员工';
            document.getElementById('sysName').value = sysName;
            document.getElementById('sessionKey').value = json.data.sys.session_key || '';
            document.getElementById('displayField').value = json.data.sys.display_field || '';
            // 后端单位为毫秒，界面按「分钟」展示；取值钳制在 [10, 60] 分钟
            const taskMaxMs = parseInt(json.data.sys.task_max_duration_ms || '', 10);
            const taskMaxMin = Math.min(60, Math.max(10, Math.round(taskMaxMs / 60000)));
            document.getElementById('taskMaxDuration').value = Number.isFinite(taskMaxMs) ? String(taskMaxMin) : '30';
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
    } catch (_) {
        // 普通用户请求 /admin/sys-config 会被 403，这里静默跳过；
        // 页面标题由 loadSysTitle() 负责，不受影响。
    }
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
    // 任务最大执行时长：取值必须在 [10, 60] 分钟之间，非法/越界值阻止保存（后端仍会兜底钳制）
    const maxDurationRaw = document.getElementById('taskMaxDuration').value.trim();
    const maxDurationMin = parseInt(maxDurationRaw, 10);
    if (!Number.isFinite(maxDurationMin) || maxDurationMin < 10 || maxDurationMin > 60) {
        toast('任务最大执行时长必须在 10~60 分钟之间', 'error');
        return;
    }
    try {
        const res = await fetch(API + '/sys-config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sys: {
                    name: document.getElementById('sysName').value,
                    session_key: document.getElementById('sessionKey').value,
                    display_field: document.getElementById('displayField').value,
                    task_max_duration_ms: maxDurationMin * 60000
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

    // 选中 task_logs 时显示「异步导出 SQLite db」面板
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

// ==== task_logs 异步导出 SQLite db ====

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

// 快捷时间范围：今天 / 最近 24h / 最近 7 天（仅填充输入框，不自动提交）
function exportQuickRange(kind) {
    const startEl = document.getElementById('exportStart');
    const endEl = document.getElementById('exportEnd');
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
}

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
                toast('导出任务已创建，正在后台生成 SQLite db', 'success');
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
    // 「刷新任务状态」按钮转菊花 + 禁用，避免快速连点重复请求
    const btn = document.getElementById('exportJobsRefreshBtn');
    const btnOld = btn ? btn.innerHTML : '';
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 刷新中...';
    }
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
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = btnOld;
        }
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

