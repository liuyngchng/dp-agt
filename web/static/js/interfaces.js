// Module: interfaces.js — 服务目录（Interfaces）— 服务路径列表与排序
// ============================================================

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
                else if (tab.dataset.tab === 'agent-store') { switchAgentStoreTab('browse'); }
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

        // 仅管理员加载系统设置表单（/admin/sys-config 受 adminOnlyMiddleware 保护）
        if (_isAdmin) loadSysConfig();
    } catch (_) {}
}

// backward compat: old querySelectorAll removed, replaced by initNav above
// stub kept for manual window.onload — called at bottom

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

