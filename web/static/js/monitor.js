// Module: monitor.js — 运行状态（Monitor）— 控制面概览与 Runner 节点状态
// ============================================================

// ==== 运行状态 ====
let _monitorTimer = null;

function startMonitorTimer() {
    stopMonitorTimer();
    _monitorTimer = setInterval(loadMonitor, 5000);
}

function stopMonitorTimer() {
    if (_monitorTimer) {
        clearInterval(_monitorTimer);
        _monitorTimer = null;
    }
}

/** 相对时长：ageMs 为服务端算好的心跳年龄（毫秒），输出「X 秒前 / X 分钟前」 */
function fmtAgeMs(ageMs) {
    if (ageMs == null || isNaN(ageMs)) return '-';
    if (ageMs < 1000) return '刚刚';
    if (ageMs < 60000) return Math.floor(ageMs / 1000) + ' 秒前';
    if (ageMs < 3600000) return Math.floor(ageMs / 60000) + ' 分钟前';
    return Math.floor(ageMs / 3600000) + ' 小时前';
}

function statusDot(color, title) {
    return '<span class="monitor-dot" style="background:' + color + ';" title="' + escHtml(title) + '"></span>';
}

async function loadMonitor() {
    const summaryEl = document.getElementById('monitorSummary');
    const controlEl = document.getElementById('monitorControl');
    const listEl = document.getElementById('monitorRunnerList');
    try {
        const res = await fetch(API + '/monitor');
        const json = await res.json();
        const d = json.data || {};
        const runners = d.runners || [];
        const isCluster = d.mode === 'cluster';
        const upCount = runners.filter(r => r.status === 'up').length;
        const busySum = runners.reduce((s, r) => s + (r.busy || 0), 0);
        const freeSum = runners.reduce((s, r) => s + (r.free_slots || 0), 0);

        // 摘要卡片
        const cards = [
            { label: '部署模式', value: isCluster ? '集群（' + runners.length + ' 节点）' : '单实例（本机执行）', icon: 'fa-network-wired' },
            { label: '在线节点', value: upCount + ' / ' + runners.length, icon: 'fa-server' },
            { label: '运行中', value: d.queue.running, icon: 'fa-play-circle' },
            { label: '排队中', value: d.queue.pending, icon: 'fa-hourglass-half' },
            { label: '空闲槽位', value: isCluster ? freeSum : '-', icon: 'fa-battery-half' },
        ];
        summaryEl.innerHTML = cards.map(c =>
            '<div class="monitor-card"><div class="monitor-card-label"><i class="fas ' + c.icon + '"></i> ' + escHtml(c.label) + '</div>'
            + '<div class="monitor-card-value">' + escHtml(String(c.value)) + '</div></div>'
        ).join('');

        // 控制面信息条
        const maxPending = d.queue.max_pending || 0;
        controlEl.innerHTML =
            '<div class="monitor-control-bar">'
            + '<span><i class="fas fa-sliders-h"></i> 全局并发上限：<strong>' + escHtml(String(d.queue.max_concurrent)) + '</strong></span>'
            + '<span><i class="fas fa-layer-group"></i> 队列上限：<strong>' + escHtml(String(maxPending)) + '</strong></span>'
            + '<span><i class="fas fa-clock"></i> 控制面已运行：<strong>' + escHtml(fmtDuration(d.control_uptime_ms)) + '</strong></span>'
            + (isCluster ? '<span><i class="fas fa-heartbeat"></i> 心跳周期：<strong>' + escHtml(fmtDuration(d.runner.heartbeat_ms)) + '</strong></span>' : '')
            + '</div>';

        // 节点列表
        if (!isCluster) {
            listEl.innerHTML = '<p style="color:#888;">未配置远端 runner，任务在本进程内执行（单实例回退模式）。</p>';
            return;
        }

        let html = '<div class="table-scroll"><table class="result-table"><thead><tr>'
            + '<th class="col-status">状态</th><th class="col-node">节点</th><th class="col-num">容量</th>'
            + '<th class="col-num">运行中</th><th class="col-num">派发中</th><th class="col-num">空闲槽位</th>'
            + '<th class="col-date">最后心跳</th><th class="col-date">启动时长</th>'
            + '</tr></thead><tbody>';
        for (const r of runners) {
            const up = r.status === 'up';
            // 心跳是否超时由服务端判定（heartbeat_age_ms 基于控制面单机时间自比，避免客户端时钟偏差），
            // 前端只负责渲染，绝不用 Date.now() 与 last_heartbeat_ts 相减。
            const ageMs = r.heartbeat_age_ms;
            const stale = !!r.stale;
            const hbCell = up && ageMs != null
                ? (stale
                    ? '<span style="color:#f9a825;font-weight:600;">' + escHtml(fmtAgeMs(ageMs)) + '（超时）</span>'
                    : escHtml(fmtAgeMs(ageMs)))
                : '<span style="color:#999;">-</span>';
            // 容量不一致告警：仅对在线且已上报过 /status 的 runner 提示
            const capMismatch = up && r.reported_capacity != null && r.reported_capacity !== r.capacity;
            const capCell = capMismatch
                ? '<td class="col-num" style="color:#c62828;font-weight:600;" title="控制面配置 capacity=' + r.capacity
                    + '，runner 实际 RUNNER_MAX_CONCURRENT=' + r.reported_capacity + '，二者不一致，请对齐">⚠ ' + r.capacity + '</td>'
                : '<td class="col-num">' + r.capacity + '</td>';
            // 状态点：离线=红，在线但心跳超时=黄，在线=绿；hover 显示文字说明
            const dotColor = !up ? '#c62828' : (stale ? '#f9a825' : '#2e7d32');
            const dotTitle = !up ? '离线' : (stale ? '在线（心跳超时）' : '在线');
            html += '<tr>'
                + '<td class="col-status">' + statusDot(dotColor, dotTitle) + '</td>'
                + '<td class="col-node"><span class="node-name" title="' + escHtml(r.name + ' — ' + r.addr) + '">' + escHtml(r.name) + '</span></td>'
                + capCell
                + '<td class="col-num">' + r.running_count + '</td>'
                + '<td class="col-num">' + r.assigned + '</td>'
                + '<td class="col-num">' + r.free_slots + '</td>'
                + '<td>' + hbCell + '</td>'
                + '<td>' + escHtml(up && r.uptime_ms ? fmtDuration(r.uptime_ms) : '-') + '</td>'
                + '</tr>';
        }
        html += '</tbody></table></div>';
        listEl.innerHTML = html;
    } catch (err) {
        summaryEl.innerHTML = '<div style="color:#e53e3e;padding:12px 0;">加载失败: ' + escHtml(err.message) + '</div>';
        controlEl.innerHTML = '';
        listEl.innerHTML = '';
    }
}

// 文件选择后，在自定义按钮旁显示所选文件名
