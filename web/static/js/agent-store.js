// Module: agent-store.js — 数据共享 — Agent 跨任务共享数据（agent-store.db）浏览 + 使用说明
// ============================================================

const AGENT_STORE_PAGE_SIZE = 10;
let _agentStorePage = 1;
let _agentStoreNs = '';

// ==== 子 Tab 切换 ====
function switchAgentStoreTab(name) {
    document.querySelectorAll('#section-agent-store .sub-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.subtab === name);
    });
    document.querySelectorAll('#section-agent-store .sub-panel').forEach(p => {
        p.classList.toggle('active', p.id === 'sub-agentstore-' + name);
    });
    if (name === 'browse') {
        loadAgentStoreOverview();
        loadAgentStore(_agentStorePage || 1);
    } else if (name === 'help') {
        loadAgentStoreHelp();
    }
}

async function loadAgentStoreHelp() {
    const renderEl = document.getElementById('agentStoreHelpRender');
    const tocEl = document.getElementById('agentStoreHelpToc');
    if (!renderEl) return;
    renderEl.innerHTML = spinnerHtml();
    try {
        const res = await fetch(API + '/agent-store/help');
        const json = await res.json();
        if (json.code !== 0) {
            renderEl.innerHTML = '<div style="color:#e53e3e;padding:24px;">加载失败: ' + escHtml(json.message || '未知错误') + '</div>';
            return;
        }
        renderMarkdownLayout({ raw: json.data.content, bodyEl: renderEl, tocEl: tocEl });
    } catch (err) {
        renderEl.innerHTML = '<div style="color:#e53e3e;padding:24px;">加载失败: ' + escHtml(err.message) + '</div>';
    }
}

async function loadAgentStoreOverview() {
    try {
        const res = await fetch(API + '/agent-store');
        const json = await res.json();
        if (json.code !== 0) {
            document.getElementById('agentStoreSummary').textContent = '加载失败: ' + (json.message || '未知错误');
            return;
        }
        const overview = (json.data && json.data.overview) || [];
        const retention = (json.data && json.data.retention_days) || 7;
        const el = document.getElementById('agentStoreRetentionDays');
        if (el) el.textContent = retention;

        const nsSel = document.getElementById('agentStoreNs');
        const current = _agentStoreNs;
        nsSel.innerHTML = '<option value="">全部</option>' + overview.map(o =>
            '<option value="' + escHtml(o.ns) + '"' + (o.ns === current ? ' selected' : '') + '>' + escHtml(o.ns) + '（' + o.keyCount + ' 键）</option>'
        ).join('');
        _agentStoreNs = current;

        const totalKeys = overview.reduce((s, o) => s + (o.keyCount || 0), 0);
        document.getElementById('agentStoreSummary').textContent = overview.length === 0
            ? '当前无共享数据'
            : '共 ' + overview.length + ' 个命名空间，' + totalKeys + ' 条数据';
    } catch (err) {
        document.getElementById('agentStoreSummary').textContent = '加载失败: ' + err.message;
    }
}

// 刷新：按钮转菊花 + 重新加载概览与数据表
async function refreshAgentStore() {
    const btn = document.getElementById('agentStoreRefreshBtn');
    if (!btn) return;
    btn.disabled = true;
    const icon = btn.querySelector('i');
    const origClass = icon ? icon.className : 'fas fa-sync-alt';
    if (icon) icon.className = 'fas fa-spinner fa-spin';
    try {
        await loadAgentStoreOverview();
        await loadAgentStore(_agentStorePage || 1);
    } finally {
        if (icon) icon.className = origClass;
        btn.disabled = false;
    }
}

async function loadAgentStore(page) {
    page = page || 1;
    _agentStorePage = page;
    const nsSel = document.getElementById('agentStoreNs');
    const ns = nsSel ? nsSel.value : '';
    _agentStoreNs = ns;

    setTableLoading('agentStoreScroll', true);
    try {
        const params = new URLSearchParams();
        params.set('page', page);
        params.set('page_size', AGENT_STORE_PAGE_SIZE);
        if (ns) params.set('ns', ns);
        const res = await fetch(API + '/agent-store/preview?' + params.toString());
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '读取失败', 'error');
            document.getElementById('agentStoreTbody').innerHTML = '<tr><td colspan="6" style="text-align:center;color:#e53e3e;padding:24px;">' + escHtml(json.message || '读取失败') + '</td></tr>';
            return;
        }
        renderAgentStore(json.data || {});
    } catch (err) {
        toast('读取失败: ' + err.message, 'error');
        document.getElementById('agentStoreTbody').innerHTML = '<tr><td colspan="6" style="text-align:center;color:#e53e3e;padding:24px;">读取失败: ' + escHtml(err.message) + '</td></tr>';
    } finally {
        setTableLoading('agentStoreScroll', false);
    }
}

function renderAgentStore(data) {
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const total = data.total || 0;
    const page = data.page || 1;
    const pageSize = data.pageSize || AGENT_STORE_PAGE_SIZE;

    const tbody = document.getElementById('agentStoreTbody');
    if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#999;padding:24px;">无数据</td></tr>';
    } else {
        tbody.innerHTML = rows.map((r, idx) => {
            const value = r.value === null || r.value === undefined ? '' : String(r.value);
            // json 类型做 pretty 展示，text 原样
            const isJson = r.value_type === 'json';
            const display = isJson ? jsonFmt(value) : value;
            const short = display.length > 200 ? display.substring(0, 200) + '…' : display;
            const ns = r.ns || '';
            const key = r.key || '';
            const typeBadge = isJson ? '<span class="badge" style="margin-left:4px;background:#5c6bc0;color:#fff;font-size:0.7rem;padding:2px 6px;border-radius:4px;">json</span>' : '';
            const delBtn = '<button class="cfg-btn-danger-sm" onclick="deleteAgentStoreEntry(\'' + escJs(ns) + '\', \'' + escJs(key) + '\')" title="删除"><i class="fas fa-trash-alt"></i></button>';
            return '<tr>'
                + '<td class="col-seq">' + ((page - 1) * pageSize + idx + 1) + '</td>'
                + '<td>' + escHtml(ns) + '</td>'
                + '<td>' + escHtml(key) + typeBadge + '</td>'
                + '<td title="' + escHtml(display) + '" style="max-width:360px;overflow:hidden;text-overflow:ellipsis;">' + escHtml(short) + '</td>'
                + '<td class="col-date">' + fmtTs(r.updated_at) + '</td>'
                + '<td class="col-action">' + delBtn + '</td>'
                + '</tr>';
        }).join('');
    }

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    document.getElementById('agentStorePager').innerHTML = pagerHtml(page, totalPages, 'loadAgentStore');
}

async function deleteAgentStoreEntry(ns, key) {
    if (!confirm('确定删除共享数据 ' + ns + '/' + key + '？')) return;
    try {
        const res = await fetch(API + '/agent-store', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ns, key }),
        });
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '删除失败', 'error');
            return;
        }
        toast('已删除', 'success');
        loadAgentStore(_agentStorePage);
        loadAgentStoreOverview();
    } catch (err) {
        toast('删除失败: ' + err.message, 'error');
    }
}
