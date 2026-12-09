'use strict';

const TUBE_COLORS = { A: '#5aa2ff', B: '#ff9d5c' };
const state = {
  A: { snapshot: null, sealedCount: 0, recordSeqs: [] },
  B: { snapshot: null, sealedCount: 0, recordSeqs: [] },
};
const curves = {
  A: document.getElementById('curve-A').getContext('2d'),
  B: document.getElementById('curve-B').getContext('2d'),
};

const $ = (id) => document.getElementById(id);

function log(msg, cls = '') {
  const el = $('log');
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

function phaseLabel(snap) {
  if (!snap || snap.phase === 'idle') return { text: '待机', cls: '' };
  if (snap.phase === 'tail') {
    if (snap.tailGot >= snap.tailExpected) return { text: '尾标齐', cls: 'tail' };
    if (snap.halfTail) return { text: `半个尾标 ${snap.tailGot}/${snap.tailExpected}`, cls: 'half' };
    return { text: `收尾标 ${snap.tailGot}/${snap.tailExpected}`, cls: 'tail' };
  }
  if (snap.phase === 'frame') return { text: '接收帧…', cls: 'tail' };
  return { text: snap.phase, cls: '' };
}

function drawCurve(ctx, peaks, ready, color, opts = {}) {
  const { width: w, height: h } = ctx.canvas;
  const markerIndex = Number.isInteger(opts.markerIndex) ? opts.markerIndex : -1;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = '#1d2740';
  ctx.lineWidth = 1;
  for (let g = 0; g <= 4; g++) {
    const y = (h / 4) * g;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  if (!ready || peaks.length === 0) {
    ctx.fillStyle = '#3d4d75';
    ctx.font = '13px sans-serif';
    ctx.fillText('暂读数尚未就绪', 16, h / 2);
    return;
  }
  let min = Infinity;
  let max = -Infinity;
  for (const v of peaks) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const xStep = w / (peaks.length - 1);
  const yOf = (v) => h - ((v - min) / (max - min)) * (h - 16) - 8;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  peaks.forEach((v, i) => {
    const x = i * xStep;
    const y = yOf(v);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = color;
  peaks.forEach((v, i) => {
    const x = i * xStep;
    const y = yOf(v);
    ctx.beginPath();
    ctx.arc(x, y, 2.2, 0, Math.PI * 2);
    ctx.fill();
  });

  // 破裂峰定位标记：红色虚线 + 加大红点
  if (markerIndex >= 0 && markerIndex < peaks.length) {
    const mx = markerIndex * xStep;
    const my = yOf(peaks[markerIndex]);
    ctx.save();
    ctx.strokeStyle = '#ff4d5e';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(mx, 4);
    ctx.lineTo(mx, h - 4);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(255,77,94,0.25)';
    ctx.beginPath();
    ctx.arc(mx, my, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ff4d5e';
    ctx.beginPath();
    ctx.arc(mx, my, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }
}

function renderTube(tube) {
  const st = state[tube];
  const snap = st.snapshot;
  const badge = $(`phase-${tube}`);
  const label = phaseLabel(snap);
  badge.textContent = label.text;
  badge.className = `badge ${label.cls}`;
  $(`seq-${tube}`).textContent = snap?.seq != null ? snap.seq : '—';
  $(`count-${tube}`).textContent = st.sealedCount;
  $(`tail-${tube}`).textContent = snap
    ? `${snap.tailGot} / ${snap.tailExpected}`
    : '0 / 4';

  const status = $(`status-${tube}`);
  if (snap?.halfTail) {
    status.textContent = `尾标只到一半（${snap.tailGot}/${snap.tailExpected}）：显示暂读，未签结`;
    status.style.color = '#ffb37a';
  } else if (snap?.phase === 'frame') {
    const pct = snap.dataLen
      ? Math.min(100, Math.round((snap.cursor / snap.dataLen) * 100))
      : 0;
    status.textContent = `逐字节接收中… 字节 ${snap.cursor}（${pct}%），暂读曲线实时更新`;
    status.style.color = '#9db0d4';
  } else if (snap?.phase === 'tail') {
    status.textContent = `数据区与 CRC 已齐，等待尾标收齐签结`;
    status.style.color = '#ffd97a';
  } else {
    status.textContent = st.sealedCount ? `空闲，已有 ${st.sealedCount} 条完工记录可调阅` : '等待字节流…';
    status.style.color = '#9db0d4';
  }

  drawCurve(curves[tube], snap?.peaks ?? [], Boolean(snap?.peaksReady), TUBE_COLORS[tube]);

  const ul = $(`records-${tube}`);
  const have = new Set([...ul.children].map((li) => li.dataset.seq));
  for (const seq of st.recordSeqs) {
    if (have.has(String(seq))) continue;
    const li = document.createElement('li');
    li.dataset.seq = seq;
    const btn = document.createElement('button');
    btn.className = 'sealed-item';
    btn.textContent = `#${seq}`;
    btn.onclick = () => openRecord(tube, seq);
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

async function openRecord(tube, seq) {
  const res = await fetch(`/api/record?tube=${tube}&seq=${seq}`);
  const data = await res.json();
  const rec = data.record;
  if (!rec) return;
  $('modal').classList.remove('hidden');
  $('modal-actions').innerHTML = '';
  $('modal-title').textContent = `管 ${tube} · 序号 ${rec.seq} 完工记录（${rec.count} 峰）`;
  $('modal-body').innerHTML =
    `<div style="font-size:12px;color:#9db0d4">签结时刻 ${new Date(rec.sealedAt).toLocaleString()} · ` +
    `帧长 ${rec.byteLength} 字节 · 尾标签结内部时延 ${rec.internalMs}ms</div>`;
  const ctx = $('modal-curve').getContext('2d');
  drawCurve(ctx, rec.peaks, true, TUBE_COLORS[tube]);

  const table = $('peak-table');
  table.innerHTML = '';
  const head = document.createElement('tr');
  head.innerHTML = '<th>#</th>' + rec.peaks.map((_, i) => `<th>${i}</th>`).join('');
  table.appendChild(head);
  const row = document.createElement('tr');
  row.innerHTML = '<th>峰高</th>' + rec.peaks.map((v) => `<td>${v}</td>`).join('');
  table.appendChild(row);
  log(`调阅管 ${tube} 序号 ${seq} 的完工记录（读数冻结，不再随流变化）`, 'ok');
}

$('modal-close').onclick = () => $('modal').classList.add('hidden');

async function refreshState() {
  const res = await fetch('/api/state');
  const data = await res.json();
  for (const tube of ['A', 'B']) {
    const part = data[tube];
    state[tube].snapshot = part.snapshot;
    state[tube].sealedCount = part.sealedCount;
    state[tube].recordSeqs = part.recordSeqs;
    renderTube(tube);
  }
}

const es = new EventSource('/events');
es.onopen = () => {
  $('conn').textContent = 'SSE 已连接';
  $('conn').className = 'conn ok';
};
es.onerror = () => {
  $('conn').textContent = '连接中断';
  $('conn').className = 'conn bad';
};
es.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.type === 'progress') {
    state[m.tube].snapshot = m.snapshot;
    state[m.tube].sealedCount = m.sealedCount;
    renderTube(m.tube);
  } else if (m.type === 'sealed') {
    const t = m.tube;
    state[t].sealedCount += 1;
    if (!state[t].recordSeqs.includes(m.record.seq)) {
      state[t].recordSeqs.push(m.record.seq);
    }
    state[t].snapshot = { phase: 'idle', seq: null, peaks: [], peaksReady: false, tailGot: 0, tailExpected: 4 };
    renderTube(t);
    log(`管 ${t} 序号 ${m.record.seq} 尾标到齐，签结完工，64 峰已冻结`, 'ok');
  } else if (m.type === 'half-tail-hold') {
    log(`管 ${m.tube} 只到半个尾标，暂停 ${m.ms}ms：另一管先行完工，本管保持暂读`, 'warn');
  } else if (m.type === 'replay-start') {
    log(`开始重放第 ${m.pairIndex} 对，交换收尾=${m.swap}，先收尾管=${m.firstSeal}`);
  } else if (m.type === 'replay-end') {
    log('重放结束', 'ok');
  } else if (m.type === 'reset-done') {
    for (const t of ['A', 'B']) {
      state[t] = { snapshot: null, sealedCount: 0, recordSeqs: [] };
      renderTube(t);
    }
    $('records-A').innerHTML = '';
    $('records-B').innerHTML = '';
    log('已清空两管状态与完工记录');
  } else if (m.type === 'error') {
    log(`管 ${m.tube}: ${m.message}`, 'err');
  }
  if (typeof window.onQcEvent === 'function') window.onQcEvent(m);
};

$('btn-replay').onclick = async () => {
  const r = await fetch('/api/replay', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ swap: true, holdMs: 1500 }),
  });
  const data = await r.json();
  if (r.ok) log(`已提交重放：先收尾管 ${data.firstSeal}`);
  else log(data.error, 'err');
};

$('btn-replay-swap').onclick = async () => {
  const r = await fetch('/api/replay', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ swap: false, holdMs: 1500 }),
  });
  const data = await r.json();
  if (r.ok) log(`已提交反向重放：先收尾管 ${data.firstSeal}`);
  else log(data.error, 'err');
};

$('btn-reset').onclick = async () => {
  await fetch('/api/reset', { method: 'POST' });
};

refreshState();
setInterval(refreshState, 2000);
