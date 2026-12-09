'use strict';

// 质检抽查助手前端：候选列表、曲线回看（带破裂峰标记）、勾选/拒签、
// 抽查单台账与原峰回看、验收场景驱动、重开代办。
// 依赖 app.js 中的全局 $ / drawCurve / log / TUBE_COLORS（经典脚本共享全局作用域）。

const qcView = {
  data: { stats: {}, candidates: [], orders: [], checkpoint: null },
  modalCandidateId: null,
};
window.qcView = qcView;

const QC_STATUS_META = {
  pending: { text: '待检', cls: 'st-pending' },
  approved: { text: '已勾选', cls: 'st-approved' },
  rejected: { text: '已拒签', cls: 'st-rejected' },
  issued: { text: '已发单', cls: 'st-issued' },
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

function fmtTime(ts) {
  return ts ? new Date(ts).toLocaleTimeString() : '—';
}

async function refreshQc() {
  try {
    const res = await fetch('/api/qc/state');
    if (!res.ok) return;
    qcView.data = await res.json();
    renderQc();
  } catch {
    // 网络瞬断时保留上次渲染，等待轮询/SSE 刷新
  }
}

function renderStats(stats) {
  const chips = [
    ['记录段入库', stats.recordsIngested ?? 0, ''],
    ['破裂峰候选', stats.candidates ?? 0, 'chip-cand'],
    ['待检', stats.pending ?? 0, ''],
    ['已勾选', stats.approved ?? 0, 'chip-ok'],
    ['已拒签', stats.rejected ?? 0, 'chip-bad'],
    ['抽查单', stats.orders ?? 0, 'chip-order'],
    ['代办重开', stats.reopenCount ?? 0, ''],
  ];
  $('qc-stats').innerHTML = chips
    .map(([label, value, cls]) => `<div class="qc-chip ${cls}"><span class="qc-chip-v">${value}</span><span class="qc-chip-l">${label}</span></div>`)
    .join('');
}

function renderCheckpoint(cp) {
  const box = $('qc-checkpoint');
  if (!cp) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const snap = cp.snapshot;
  const tail = snap ? `${snap.tailGot}/${snap.tailExpected ?? 4}` : '—';
  const cand = cp.candidatePresent === true
    ? '<b class="cp-bad">候选中存在（异常）</b>'
    : '<b class="cp-ok">候选中无此管</b>';
  box.classList.remove('hidden');
  box.innerHTML = `
    <span class="cp-icon">⚠</span>
    <div>
      <b>尾标三批投递 · 第二批暂缓检查点</b>：暂缓 <b>管 ${esc(cp.tube)} · 序号 ${esc(cp.seq)}</b>，
      当时尾标进度 ${tail}（半个尾标暂读），签结=${cp.sealed ? '是' : '否'}、
      完工库记录=${cp.record ? '存在' : '无'}、${cand}。
      该管在补齐尾标后才签结，候选不得把检查点时刻的它写成完工。
    </div>`;
}

function renderCandidates(candidates) {
  const tbody = $('qc-candidate-tbody');
  $('qc-cand-count').textContent = `（${candidates.length}）`;
  if (candidates.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="qc-empty">尚无候选：点击右上「实放 100 条带验收」，或在上方管台重放试验后由助手自动提出</td></tr>';
    return;
  }
  tbody.innerHTML = candidates.map((c) => {
    const meta = QC_STATUS_META[c.status] ?? QC_STATUS_META.pending;
    const color = TUBE_COLORS[c.tube] ?? '#5aa2ff';
    let actions = '';
    if (c.status === 'issued') {
      actions = `
        <button class="qc-btn qc-btn-link" onclick="qcView.reviewOrder('${esc(c.orderId)}')">回看抽查单</button>`;
    } else {
      actions = `
        <button class="qc-btn" onclick="qcView.review('${esc(c.id)}')">回看曲线</button>
        <button class="qc-btn qc-btn-check ${c.status === 'approved' ? 'active' : ''}" onclick="qcView.decide('${esc(c.id)}','approve')">勾选</button>
        <button class="qc-btn qc-btn-reject ${c.status === 'rejected' ? 'active' : ''}" onclick="qcView.decide('${esc(c.id)}','reject')">拒签</button>`;
    }
    return `
      <tr class="qc-row qc-row-${c.status}" data-id="${esc(c.id)}">
        <td class="qc-id" title="${esc(c.id)}">${esc(c.id.replace(/^QC-/, ''))}</td>
        <td><span class="tube-dot" style="background:${color}"></span>管 ${esc(c.tube)} · #${esc(c.seq)}</td>
        <td class="qc-peak">第 <b>#${c.ruptureIndex}</b> 峰<br><span class="qc-peak-v">${c.ruptureValue}</span></td>
        <td>${c.z}</td>
        <td><span class="qc-pill ${meta.cls}">${meta.text}</span></td>
        <td class="qc-actions">${actions}</td>
      </tr>`;
  }).join('');
}

function renderOrders(orders) {
  const ul = $('qc-order-list');
  $('qc-order-count').textContent = `（${orders.length}）`;
  if (orders.length === 0) {
    ul.innerHTML = '<li class="qc-empty">暂无抽查单：勾选候选后点击「签发抽查单」，仅勾选项会出单</li>';
    return;
  }
  ul.innerHTML = orders.map((o) => `
    <li class="qc-order-card">
      <div class="qc-order-head">
        <span class="qc-order-no">${esc(o.orderNo)}</span>
        <span class="qc-pill st-issued">已签发</span>
      </div>
      <div class="qc-order-meta">
        来源：管 ${esc(o.tube)} · 完工记录 #${esc(o.seq)} · 破裂峰 #${o.ruptureIndex}
        （峰高 ${o.ruptureValue}，z=${o.z}）<br />
        签发：${esc(o.issuedBy)} · ${fmtTime(o.issuedAt)} · 单号 ${esc(o.id)}
      </div>
      <div class="qc-order-actions">
        <button class="qc-btn qc-btn-primary" onclick="qcView.reviewOrder('${esc(o.id)}')">回看相应原峰曲线</button>
      </div>
    </li>`).join('');
}

function renderQc() {
  renderStats(qcView.data.stats ?? {});
  renderCandidates(qcView.data.candidates ?? []);
  renderOrders(qcView.data.orders ?? []);
  renderCheckpoint(qcView.data.checkpoint);
}

function renderPeakTable(peaks) {
  const table = $('peak-table');
  table.innerHTML = '';
  const head = document.createElement('tr');
  head.innerHTML = '<th>#</th>' + peaks.map((_, i) => `<th>${i}</th>`).join('');
  table.appendChild(head);
  const row = document.createElement('tr');
  row.innerHTML = '<th>峰高</th>' + peaks
    .map((v, i) => `<td class="${i === qcView.markerIndex ? 'peak-mark' : ''}">${v}</td>`)
    .join('');
  table.appendChild(row);
}

function openCurveModal({ title, metaHtml, peaks, color, markerIndex = -1, actionsHtml = '' }) {
  qcView.markerIndex = markerIndex;
  $('modal').classList.remove('hidden');
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = metaHtml;
  const ctx = $('modal-curve').getContext('2d');
  drawCurve(ctx, peaks, true, color, { markerIndex });
  renderPeakTable(peaks);
  $('modal-actions').innerHTML = actionsHtml;
}

function candidateActionsHtml(c) {
  if (c.status === 'issued') {
    return `<span class="modal-decision ok">已签发抽查单 ${esc(c.orderId)}</span>
      <button class="qc-btn qc-btn-primary" onclick="qcView.reviewOrder('${esc(c.orderId)}')">查看抽查单</button>`;
  }
  const checkCls = c.status === 'approved' ? 'qc-btn-check active' : 'qc-btn-check';
  const rejectCls = c.status === 'rejected' ? 'qc-btn-reject active' : 'qc-btn-reject';
  return `
    <span class="modal-decision">当前裁决：${QC_STATUS_META[c.status]?.text ?? c.status}${c.inspector ? `（${esc(c.inspector)}）` : ''}</span>
    <button class="qc-btn ${checkCls}" onclick="qcView.decide('${esc(c.id)}','approve')">勾选（发抽查单）</button>
    <button class="qc-btn ${rejectCls}" onclick="qcView.decide('${esc(c.id)}','reject')">拒签（不发单）</button>`;
}

qcView.review = async function review(id) {
  qcView.modalCandidateId = id;
  const res = await fetch(`/api/qc/candidate?id=${encodeURIComponent(id)}`);
  if (!res.ok) {
    log('候选详情加载失败', 'err');
    return;
  }
  const c = await res.json();
  const color = TUBE_COLORS[c.tube] ?? '#ff5d6c';
  openCurveModal({
    title: `候选破裂峰 ${c.id}`,
    metaHtml: `
      <div class="qc-modal-meta">
        来源已结束试验：<b>管 ${esc(c.tube)} · 序号 ${esc(c.seq)}</b>（${c.byteLength} 字节帧）·
        破裂峰位置 <b style="color:#ff6b7a">#${c.ruptureIndex}</b>，峰高 <b>${c.ruptureValue}</b>，
        鲁棒 z=${c.z}，邻峰跳变 ${c.jump}<br />
        签结时刻 ${c.sealedAt ? new Date(c.sealedAt).toLocaleString() : '—'} ·
        候选就绪时延 ${c.readyMs}ms
      </div>`,
    peaks: c.peaks,
    color,
    markerIndex: c.ruptureIndex,
    actionsHtml: candidateActionsHtml(c),
  });
};

qcView.reviewOrder = async function reviewOrder(id) {
  qcView.modalCandidateId = null;
  const res = await fetch(`/api/qc/order?id=${encodeURIComponent(id)}`);
  if (!res.ok) {
    log('抽查单加载失败', 'err');
    return;
  }
  const o = await res.json();
  const color = TUBE_COLORS[o.tube] ?? '#ff5d6c';
  openCurveModal({
    title: `抽查单 ${o.orderNo} · 回看相应原峰`,
    metaHtml: `
      <div class="qc-modal-meta">
        单号 <b>${esc(o.id)}</b> · 来源 <b>管 ${esc(o.tube)} · 完工记录 #${esc(o.seq)}</b> ·
        破裂峰 <b style="color:#ff6b7a">#${o.ruptureIndex}</b>（峰高 ${o.ruptureValue}，z=${o.z}）<br />
        签发：${esc(o.issuedBy)} · ${new Date(o.issuedAt).toLocaleString()} ·
        曲线为签结时冻结的 64 原峰，与试验带字节一致
      </div>`,
    peaks: o.peaks,
    color,
    markerIndex: o.ruptureIndex,
    actionsHtml: '<span class="modal-decision ok">抽查单已签发，原峰快照随单归档</span>',
  });
};

qcView.decide = async function decide(id, decision) {
  try {
    const res = await fetch('/api/qc/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, decision, inspector: '当班质检员' }),
    });
    const data = await res.json();
    if (!res.ok) {
      log(`裁决失败 ${id}：${data.error ?? res.status}`, 'err');
    } else {
      log(`${decision === 'approve' ? '勾选候选' : '拒签候选'} ${id}（${data.candidate.inspector}）`,
        decision === 'approve' ? 'ok' : 'warn');
    }
  } catch (e) {
    log(`裁决请求异常：${e.message}`, 'err');
  }
  await refreshQc();
  if (qcView.modalCandidateId === id) {
    await qcView.review(id); // 刷新模态内裁决按钮状态
  }
};

$('btn-qc-scenario').onclick = async () => {
  const btn = $('btn-qc-scenario');
  btn.disabled = true;
  log('质检验收场景启动：清空质检台账与两管记录，实放 100 条带（尾标分三批，第二批暂缓一根管）…', 'warn');
  try {
    const res = await fetch('/api/qc/scenario', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ holdMs: 120 }),
    });
    const s = await res.json();
    if (!res.ok) {
      log(`验收场景失败：${s.error ?? res.status}`, 'err');
    } else {
      const cp = s.checkpoint;
      log(`验收场景完成：实放 ${s.released} 条带（A ${s.perTube?.A} / B ${s.perTube?.B}），`
        + `符合抽查条件 ${s.eligible} 条；检查点暂缓管 ${cp?.tube} #${cp?.seq} 当时未签结、未入候选`, 'ok');
    }
  } catch (e) {
    log(`验收场景请求异常：${e.message}`, 'err');
  } finally {
    btn.disabled = false;
    await refreshQc();
  }
};

$('btn-qc-issue').onclick = async () => {
  try {
    const res = await fetch('/api/qc/issue', { method: 'POST' });
    const d = await res.json();
    log(`签发抽查单：本次新建 ${d.createdCount} 张，台账共 ${d.orders.length} 张（仅勾选候选出单）`,
      d.createdCount > 0 ? 'ok' : 'warn');
  } catch (e) {
    log(`签发请求异常：${e.message}`, 'err');
  }
  refreshQc();
};

$('btn-qc-reopen').onclick = async () => {
  try {
    const res = await fetch('/api/qc/reopen', { method: 'POST' });
    const d = await res.json();
    log(`重开代办（第 ${d.state.reopenCount} 次）：候选 ${d.state.stats.candidates}、`
      + `抽查单 ${d.state.stats.orders}，重开不补签、不多发`, 'ok');
  } catch (e) {
    log(`重开代办异常：${e.message}`, 'err');
  }
  refreshQc();
};

$('btn-qc-refresh').onclick = () => refreshQc();

window.onQcEvent = (m) => {
  if (m.type === 'qc-candidate') {
    log(`质检助手提出破裂峰候选：管 ${m.candidate.tube} #${m.candidate.seq} 第 ${m.candidate.ruptureIndex} 峰`, 'warn');
    refreshQc();
  } else if (m.type === 'qc-decision') {
    refreshQc();
  } else if (m.type === 'qc-order') {
    log(`抽查单 ${m.order.orderNo} 已签发：管 ${m.order.tube} #${m.order.seq} 破裂峰 #${m.order.ruptureIndex}，可回看原峰`, 'ok');
    refreshQc();
  } else if (m.type === 'qc-reopen') {
    refreshQc();
  } else if (m.type === 'qc-scenario-start') {
    log(`质检场景开始：实放 ${m.total} 条带、预置 ${m.ruptureCount} 个破裂峰`);
  } else if (m.type === 'qc-hold-checkpoint') {
    const s = m.checkpoint.snapshot;
    log(`尾标第二批暂缓管 ${m.checkpoint.tube} #${m.checkpoint.seq}：尾标 ${s?.tailGot ?? '?'}/4 半尾标态，`
      + '检查确认未签结、完工库无记录、候选中无此管', 'warn');
    refreshQc();
  } else if (m.type === 'qc-scenario-done' || m.type === 'qc-reset') {
    refreshQc();
  }
};

refreshQc();
setInterval(refreshQc, 2000);
