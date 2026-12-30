// Module: stream.js — 会话记录（Stream）— SSE实时推送/closeStreamModal/消息格式化/导出
// ============================================================

function closeStreamModal() {
    if (_streamEs) { _streamEs.close(); _streamEs = null; }
    _streamSessionId = null;
    _streamCount = 0;
    document.getElementById('streamModal').classList.remove('show');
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
    document.getElementById('streamStatus').innerHTML = '';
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
