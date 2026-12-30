// Module: simulate.js — 服务试用 — 模拟调用/curl生成/登出
// ============================================================

const DEFAULT_BODY = `{
  "callback_url": "",
  "files": [
    {"file_url": "http://example.com/doc.pdf", "file_name": "doc.pdf"}
  ],
  "form_data": {
    "doc_type": "company",
    "source_type": "group"
  }
}`;

async function loadSimulateTab() {
    const res = await fetch(API + '/interfaces');
    const json = await res.json();
    const list = Array.isArray(json.data) ? json.data : [];
    // 与“服务目录”表格一致，按功能名中的序号标签自然排序
    list.sort(ifaceOrderCompare);
    const sel = document.getElementById('simIface');
    sel.innerHTML = '<option value="">-- 请选择服务 --</option>' +
        list.map(i => '<option value="' + escHtml(i.path) + '">' + escHtml(i.name) + ' (' + escHtml(i.path) + ')</option>').join('');

    if (!document.getElementById('simBody').value.trim()) {
        try {
            const mr = await fetch(API + '/mock');
            const mj = await mr.json();
            if (mj.code === 0 && mj.data) {
                document.getElementById('simBody').value = JSON.stringify(mj.data, null, 2);
                return;
            }
        } catch { /* ignore */ }
        document.getElementById('simBody').value = DEFAULT_BODY;
    }
}

document.getElementById('simSubmit').addEventListener('click', async () => {
    const ifacePath = document.getElementById('simIface').value;
    const bodyStr = document.getElementById('simBody').value.trim();

    if (!ifacePath) return toast('请选择服务', 'error');
    if (!bodyStr) return toast('请输入请求体 JSON', 'error');

    let requestBody;
    try {
        requestBody = JSON.parse(bodyStr);
    } catch (e) {
        return toast('请求体 JSON 格式错误: ' + e.message, 'error');
    }

    const btn = document.getElementById('simSubmit');
    const wrap = document.getElementById('simResultWrap');
    const resultPre = document.getElementById('simResult');
    const curlPre = document.getElementById('simCurl');
    const curlToggle = document.getElementById('simCurlToggle');
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 提交中...';
    wrap.style.display = 'none';

    // 从后端获取真实的服务器地址（协议/IP/端口）
    let proto = window.location.protocol;
    let host = window.location.hostname;
    let port = window.location.port || (proto === 'https:' ? '443' : '80');
    try {
        const siRes = await fetch(API + '/server-info');
        const siJson = await siRes.json();
        if (siJson.data) {
            proto = siJson.data.protocol + ':';
            host = siJson.data.host;
            port = String(siJson.data.port);
        }
    } catch { /* fallback to window.location */ }

    // 生成等效 curl 命令
    const apiPath = '/api/v1/' + ifacePath;
    const needPort = (proto === 'https:' && port !== '443') || (proto === 'http:' && port !== '80');
    const apiUrl = proto + '//' + host + (needPort ? ':' + port : '') + apiPath;
    const bodyJson = JSON.stringify(requestBody);
    const curlCmd = `curl -k --noproxy '*' \\
  -H 'Content-Type: application/json' \\
  -H 'Authorization: Bearer sk-***' \\
  -d '${bodyJson.replace(/'/g, "'\\''")}' \\
  ${apiUrl}`;

    curlPre.textContent = curlCmd;
    curlPre.style.display = 'none';
    curlToggle.className = 'fas fa-chevron-right';

    try {
        const res = await fetch(API + '/simulate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ interface_path: ifacePath, request_body: requestBody })
        });
        const json = await res.json();
        resultPre.textContent = JSON.stringify(json, null, 2);
    } catch (e) {
        resultPre.textContent = '网络错误: ' + e.message;
    }
    wrap.style.display = 'block';
    btn.disabled = false;
    btn.innerHTML = '<i class="fas fa-play"></i> 提交';
});

function toggleSimCurl() {
    const curl = document.getElementById('simCurl');
    const toggle = document.getElementById('simCurlToggle');
    if (curl.style.display === 'none') {
        curl.style.display = '';
        toggle.className = 'fas fa-chevron-down';
    } else {
        curl.style.display = 'none';
        toggle.className = 'fas fa-chevron-right';
    }
}

async function doLogout() {
    try {
        await fetch('/api/logout', { method: 'POST' });
    } catch (_) {
        // 忽略网络错误；若 token 已过期则 401 拦截器已触发跳转
    }
    if (!_loginRedirecting) {
        window.location.href = '/login';
    }
}

