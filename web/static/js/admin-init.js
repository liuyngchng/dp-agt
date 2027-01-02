// Module: admin-init.js — 初始化（最后加载）— MODAL_STACK/ESC/overlay点击/initNav/启动
// 依赖所有其他模块，必须最后加载
// ============================================================

// ==== Utilities ====
// ==== 弹窗管理：唯一事实来源（含层级顺序） ====
// 顺序从「最底层」到「最顶层」排列；ESC 只关闭当前最顶层可见的弹窗，逐层退出。
// 父子弹窗的级联关闭已在各自的 close 函数内处理（父关子）。
const MODAL_STACK = [
    { id: 'cfgModal', close: closeCfgModal },
    { id: 'memoryModal', close: closeMemoryModal },
    { id: 'memoryDbModal', close: closeMemoryDb },
    { id: 'newMemoryFileModal', close: closeNewMemoryFile },
    { id: 'taskModal', close: closeTaskModal },
    { id: 'taskErrorModal', close: closeTaskErrorModal },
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


// ==============================
// === Init（在所有模块加载完成后执行） ===
// ==============================
// 遮罩点击关闭：仅当「按下」与「抬起」都发生在遮罩本身（空白区域）时才关闭。
// 只用 click 判断会误关：在弹窗内容里按下、拖到弹窗外抬起时，click 的 target
// 是按下点与抬起点的最近公共祖先（恰好是遮罩本身），会误触发关闭。
function bindBackdropClose(id, closeFn) {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('mousedown', function(e) { el._downOnBackdrop = (e.target === el); });
    el.addEventListener('mouseup', function(e) {
        if (e.target === el && el._downOnBackdrop) closeFn();
        el._downOnBackdrop = false;
    });
}

[
    ['cfgModal', closeCfgModal],
    ['memoryModal', closeMemoryModal],
    ['memoryDbModal', closeMemoryDb],
    ['newMemoryFileModal', closeNewMemoryFile],
    ['taskErrorModal', closeTaskErrorModal],
    ['rerunModal', closeRerunModal],
    ['streamModal', closeStreamModal],
    ['chatModal', closeChatModal],
    ['auditDetailModal', closeAuditDetail],
    ['changePwdModal', closeChangePwd],
    ['sessionFilesModal', closeSessionFiles],
    ['sessionFilePreviewModal', closeSessionFilePreview],
    ['promptPreviewModal', closePromptPreview],
    ['newPromptFileModal', closeNewPromptFile],
    ['promptHistoryModal', closePromptHistory],
].forEach(function(p) { bindBackdropClose(p[0], p[1]); });

initNav();
loadSysTitle();
bindFileLabel('tarFileInput', 'tarFileName');
bindFileLabel('csvFileInput', 'csvFileName');
bindFileLabel('memoryFileInput', 'memoryFileName');

// 结果审查页的时间范围筛选选择器（复用导出的 flatpickr 交互）
initFilterDatepickers(['auditStart', 'auditEnd']);

// 探测 ONLYOFFICE 是否启用（后台静默，失败不影响主功能）
(function() {
    fetch(API + '/onlyoffice-status')
        .then(function(r) { return r.json(); })
        .then(function(j) {
            _onlyofficeEnabled = !!(j.data && j.data.enabled);
        })
        .catch(function() { _onlyofficeEnabled = false; });
})();
