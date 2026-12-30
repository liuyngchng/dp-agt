// Module: chat.js — 会话终端（Chat）— 聊天续聊(SSE流式)
// ============================================================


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
