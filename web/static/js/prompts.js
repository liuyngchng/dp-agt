// Module: prompts.js — 岗位配置 — 提示词模板/CSV配置/历史版本/批次回滚
// ============================================================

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
            toast('文件「' + file + '」已存在', 'error');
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
    // 遮罩点击关闭：仅当按下与抬起都在遮罩本身时关闭（与 admin-init.js 的 bindBackdropClose 逻辑一致），
    // 避免在弹窗内容里按下、拖到外部抬起时被误关。
    wrap.addEventListener('mousedown', function(e) { wrap._downOnBackdrop = (e.target === wrap); });
    wrap.addEventListener('mouseup', function(e) {
        if (e.target === wrap && wrap._downOnBackdrop) wrap.remove();
        wrap._downOnBackdrop = false;
    });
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

