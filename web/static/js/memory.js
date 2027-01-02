// Module: memory.js — 记忆管理 — 列表/上传/编辑/DB浏览/同步/下载
// ============================================================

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
            const editBtn = isDb
                ? `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="previewMemoryDb('${escJs(m.filename)}')" title="浏览" style="margin-right:4px;"><i class="fas fa-eye"></i></button>`
                : `<button class="cfg-btn-sm cfg-btn-icon cfg-btn-icon-primary" onclick="previewMemory('${escJs(m.filename)}')" title="预览" style="margin-right:4px;"><i class="fas fa-eye"></i></button>`;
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
            toast('文件「' + filename + '」已存在', 'error');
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
    // 遮罩点击关闭：仅当按下与抬起都在遮罩本身时关闭（与 admin-init.js 的 bindBackdropClose 逻辑一致），
    // 避免在弹窗内容里按下、拖到外部抬起时被误关。
    wrap.addEventListener('mousedown', function(e) { wrap._downOnBackdrop = (e.target === wrap); });
    wrap.addEventListener('mouseup', function(e) {
        if (e.target === wrap && wrap._downOnBackdrop) wrap.remove();
        wrap._downOnBackdrop = false;
    });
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

// ==== 记忆库 .db 只读浏览 ====
const MEMORY_DB_PAGE_SIZE = 10;
let _memoryDbState = { filename: '', currentTable: '', total: 0, page: 1 };

async function previewMemoryDb(filename) {
    _memoryDbState = { filename, currentTable: '', total: 0, page: 1 };
    document.getElementById('memoryDbTitle').innerHTML = '<i class="fas fa-database"></i> ' + escHtml(filename);
    document.getElementById('memoryDbTable').innerHTML = '';
    document.getElementById('memoryDbThead').innerHTML = '';
    document.getElementById('memoryDbTbody').innerHTML = '<tr><td style="text-align:center;color:#999;padding:24px;">加载中...</td></tr>';
    document.getElementById('memoryDbMeta').textContent = '';
    document.getElementById('memoryDbPager').innerHTML = '';
    document.getElementById('memoryDbModal').classList.add('show');
    await loadMemoryDb(1);
}

async function loadMemoryDb(page) {
    const st = _memoryDbState;
    if (!st.filename) return;
    page = page || 1;
    const table = document.getElementById('memoryDbTable').value || st.currentTable || '';
    setTableLoading('memoryDbScroll', true);
    try {
        const params = new URLSearchParams();
        params.set('page', page);
        params.set('page_size', MEMORY_DB_PAGE_SIZE);
        if (table) params.set('table', table);
        const res = await fetch(API + '/memory/' + encodeURIComponent(st.filename) + '/db-preview?' + params.toString());
        const json = await res.json();
        if (json.code !== 0) {
            toast(json.message || '读取失败', 'error');
            document.getElementById('memoryDbTbody').innerHTML = '<tr><td style="text-align:center;color:#e53e3e;padding:24px;">' + escHtml(json.message || '读取失败') + '</td></tr>';
            return;
        }
        const data = json.data || {};
        renderMemoryDb(data);
    } catch (err) {
        toast('读取数据库失败: ' + err.message, 'error');
        document.getElementById('memoryDbTbody').innerHTML = '<tr><td style="text-align:center;color:#e53e3e;padding:24px;">读取失败: ' + escHtml(err.message) + '</td></tr>';
    } finally {
        setTableLoading('memoryDbScroll', false);
    }
}

function renderMemoryDb(data) {
    const tables = Array.isArray(data.tables) ? data.tables : [];
    const currentTable = data.currentTable || '';
    const columns = Array.isArray(data.columns) ? data.columns : [];
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const total = data.total || 0;
    const page = data.page || 1;
    const pageSize = data.pageSize || MEMORY_DB_PAGE_SIZE;

    _memoryDbState.currentTable = currentTable;
    _memoryDbState.total = total;
    _memoryDbState.page = page;

    // 表选择下拉
    const sel = document.getElementById('memoryDbTable');
    sel.innerHTML = tables.map(t =>
        '<option value="' + escHtml(t.name) + '"' + (t.name === currentTable ? ' selected' : '') + '>' + escHtml(t.name) + '（' + t.rowCount + ' 行）</option>'
    ).join('');

    // 元信息
    document.getElementById('memoryDbMeta').textContent =
        '共 ' + total + ' 行 · ' + columns.length + ' 列';

    // 表头
    document.getElementById('memoryDbThead').innerHTML =
        '<tr>' + columns.map(c => '<th>' + escHtml(c.name) + '</th>').join('') + '</tr>';

    // 表体
    const tbody = document.getElementById('memoryDbTbody');
    if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="' + (columns.length || 1) + '" style="text-align:center;color:#999;padding:24px;">无数据</td></tr>';
    } else {
        tbody.innerHTML = rows.map(r => {
            return '<tr>' + columns.map(c => {
                const v = r[c.name];
                const text = v === null || v === undefined ? '' : String(v);
                const short = text.length > 200 ? text.substring(0, 200) + '…' : text;
                return '<td title="' + escHtml(text) + '" style="max-width:320px;overflow:hidden;text-overflow:ellipsis;">' + escHtml(short) + '</td>';
            }).join('') + '</tr>';
        }).join('');
    }

    // 分页
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    document.getElementById('memoryDbPager').innerHTML =
        '<span style="color:#888;font-size:0.85rem;">第 ' + page + ' / ' + totalPages + ' 页</span>' +
        '<button class="cfg-btn-sm" onclick="loadMemoryDb(' + (page - 1) + ')"' + (page <= 1 ? ' disabled' : '') + '><i class="fas fa-chevron-left"></i> 上一页</button>' +
        '<button class="cfg-btn-sm" onclick="loadMemoryDb(' + (page + 1) + ')"' + (page >= totalPages ? ' disabled' : '') + '>下一页 <i class="fas fa-chevron-right"></i></button>';
}

function closeMemoryDb() {
    document.getElementById('memoryDbModal').classList.remove('show');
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

