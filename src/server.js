'use strict';

import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { makePair, TUBE_BASE_SEQ } from './generator.js';
import { TAIL_MARK, TAIL_HALF, PEAK_COUNT } from './protocol.js';
import { QcAssistant } from './qc/assistant.js';
import { buildQcScenario } from './qc/scenario.js';
import { runQcScenario } from './qc/runner.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const webDir = resolve(root, 'web');
const PORT = Number(process.env.PORT ?? 8080);

// 单进程双线程：两个独立 worker，各自专管一管
const workers = {
  A: new Worker(resolve(here, 'recorder-worker.js'), { env: { ...process.env, TUBE_ID: 'A' } }),
  B: new Worker(resolve(here, 'recorder-worker.js'), { env: { ...process.env, TUBE_ID: 'B' } }),
};
const sseClients = new Set();
let replayRunning = false;
let replayHold = null; // { tube, until }

// 质检抽查助手：只消费 worker 签结的完工记录，提出破裂峰候选并管理勾选/拒签/抽查单
const qc = new QcAssistant();
qc.on('candidate', (candidate) => broadcast({ type: 'qc-candidate', candidate: qc.toCandidateDTO(candidate) }));
qc.on('decision', (e) => broadcast({ type: 'qc-decision', ...e }));
qc.on('order', (order) => broadcast({ type: 'qc-order', order: qc.toOrderDTO(order) }));
qc.on('reopen', (e) => broadcast({ type: 'qc-reopen', ...e }));

function broadcast(event) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) res.write(line);
}

for (const w of Object.values(workers)) {
  w.on('message', (m) => {
    if (m.type === 'progress' || m.type === 'sealed' || m.type === 'error') {
      broadcast(m);
    }
    if (m.type === 'sealed') {
      // 管别在签结信封上；助手只认完工记录，半尾标暂读不会进入这里
      qc.ingestRecord(m.record, { tube: m.tube });
    }
  });
}

function workerRequest(tube, msg) {
  const w = workers[tube];
  return new Promise((resolve) => {
    const reqId = Math.random().toString(36).slice(2);
    const onMsg = (m) => {
      if (m.reqId === reqId) {
        w.off('message', onMsg);
        resolve(m);
      }
    };
    w.on('message', onMsg);
    w.postMessage({ ...msg, reqId });
  });
}

function send(tube, chunk) {
  workers[tube].postMessage({
    type: 'feed',
    tube,
    chunk,
    receivedAt: Date.now(),
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1e6) reject(new Error('payload too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function waitUntil(predicate, timeoutMs = 10_000, intervalMs = 15) {
  const t0 = Date.now();
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return true;
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (req.method === 'GET' && route === '/api/state') {
    const [a, b] = await Promise.all([
      workerRequest('A', { type: 'snapshot' }),
      workerRequest('B', { type: 'snapshot' }),
    ]);
    const body = JSON.stringify({
      A: a.state,
      B: b.state,
      replayRunning,
      replayHold,
      tailLen: TAIL_MARK.length,
      peakCount: PEAK_COUNT,
    });
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
    return;
  }

  if (req.method === 'GET' && route === '/api/record') {
    const tube = url.searchParams.get('tube');
    const seq = Number(url.searchParams.get('seq'));
    if (!workers[tube]) {
      res.writeHead(400).end('bad tube');
      return;
    }
    const r = await workerRequest(tube, { type: 'get-record', tube, seq });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(r));
    return;
  }

  if (req.method === 'POST' && route === '/api/reset') {
    await Promise.all(['A', 'B'].map((tube) => workerRequest(tube, { type: 'reset' })));
    qc.reset();
    replayRunning = false;
    replayHold = null;
    broadcast({ type: 'reset-done' });
    broadcast({ type: 'qc-reset' });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }

  // ---------- 质检抽查助手 ----------
  if (req.method === 'GET' && route === '/api/qc/state') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(qc.snapshotDTO()));
    return;
  }

  if (req.method === 'GET' && route === '/api/qc/candidate') {
    const id = url.searchParams.get('id') ?? '';
    const candidate = qc.getCandidate(id);
    if (!candidate) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"candidate not found"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(qc.toCandidateDTO(candidate, { withPeaks: true })));
    return;
  }

  if (req.method === 'GET' && route === '/api/qc/order') {
    const id = url.searchParams.get('id') ?? '';
    const order = qc.getOrder(id);
    if (!order) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"order not found"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(qc.toOrderDTO(order, { withPeaks: true })));
    return;
  }

  if (req.method === 'POST' && route === '/api/qc/decide') {
    const body = await readJson(req);
    try {
      const candidate = qc.decide(body.id, body.decision, { inspector: body.inspector ?? '质检员' });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, candidate }));
    } catch (err) {
      const status = err.code === 'QC_CANDIDATE_NOT_FOUND' ? 404 : 409;
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === 'POST' && route === '/api/qc/issue') {
    const body = await readJson(req).catch(() => ({}));
    const { orders, created } = qc.issueOrders({ issuedBy: body.issuedBy ?? '质检抽查助手' });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      ok: true,
      createdCount: created.length,
      orders: orders.map((o) => qc.toOrderDTO(o)),
    }));
    return;
  }

  if (req.method === 'POST' && route === '/api/qc/reopen') {
    const state = qc.reopenTodo();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, state }));
    return;
  }

  if (req.method === 'POST' && route === '/api/qc/scenario') {
    if (replayRunning) {
      res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"replay running"}');
      return;
    }
    const body = await readJson(req).catch(() => ({}));
    const holdMs = Number(body.holdMs ?? 120);

    // 验收场景自带确定性 100 带口径：先清空两管与质检台账，避免与手动重放混杂
    await Promise.all(['A', 'B'].map((tube) => workerRequest(tube, { type: 'reset' })));
    qc.reset();
    broadcast({ type: 'reset-done' }); // 同步清空既有管台记录列表
    broadcast({ type: 'qc-reset' });
    broadcast({ type: 'qc-scenario-start', total: 100, ruptureCount: 8 });

    const scenario = buildQcScenario();
    const runnerResult = await runQcScenario(scenario, {
      feed: (tube, chunk) => send(tube, chunk),
      probeRecord: async (tube, seq) => {
        const r = await workerRequest(tube, { type: 'get-record', tube, seq });
        return r.record;
      },
      probeSnapshot: async (tube) => {
        const r = await workerRequest(tube, { type: 'snapshot' });
        return r.state.snapshot;
      },
      candidateLookup: (id) => Boolean(qc.getCandidate(id)),
      holdMs,
      onCheckpoint: async ({ checkpoint }) => {
        qc.lastCheckpoint = checkpoint;
        broadcast({ type: 'qc-hold-checkpoint', checkpoint });
      },
    });

    const settled = await waitUntil(
      () => qc.stats().recordsIngested >= scenario.total,
      10_000,
    );
    const state = qc.snapshotDTO();
    const summary = {
      ok: settled,
      released: scenario.total,
      eligible: scenario.ruptureTapes.length,
      perTube: scenario.perTube,
      checkpoint: runnerResult.checkpoint,
      candidates: state.candidates.map((c) => ({ id: c.id, tube: c.tube, seq: c.seq, ruptureIndex: c.ruptureIndex })),
      stats: state.stats,
    };
    broadcast({ type: 'qc-scenario-done', summary });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(summary));
    return;
  }

  if (req.method === 'POST' && route === '/api/replay') {
    const body = await readJson(req);
    if (replayRunning) {
      res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"replay running"}');
      return;
    }
    const pairIndex = Number(body.pairIndex ?? 0);
    const swap = body.swap !== false; // 默认交换：B 先收尾、A 停在半个尾标
    const holdMs = Number(body.holdMs ?? 1500);
    const nextSeq = { A: TUBE_BASE_SEQ.A + pairIndex, B: TUBE_BASE_SEQ.B + pairIndex };
    const pair = makePair(pairIndex, swap, nextSeq);
    replayRunning = true;
    broadcast({ type: 'replay-start', pairIndex, swap, firstSeal: pair.firstSeal });
    runReplay(pair, holdMs).catch((err) => {
      broadcast({ type: 'error', tube: '-', message: err.message });
    }).finally(() => {
      replayRunning = false;
      replayHold = null;
      broadcast({ type: 'replay-end' });
    });
    res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({
      ok: true,
      firstSeal: pair.firstSeal,
      lengths: { A: pair.tapeA.frame.length, B: pair.tapeB.frame.length },
    }));
    return;
  }

  if (req.method === 'POST' && route === '/api/feed-byte') {
    // 手动逐字节投喂（调试用）
    const body = await readJson(req);
    if (!workers[body.tube]) {
      res.writeHead(400).end('bad tube');
      return;
    }
    send(body.tube, Buffer.from([body.byte & 0xff]));
    res.writeHead(202).end('{"ok":true}');
    return;
  }

  res.writeHead(404).end('not found');
}

// 逐字节锁步交错重放；在先收管抵达“半个尾标”时暂停 holdMs，
// 此时该管保持暂读，另一管照常签结完工。
async function runReplay(pair, holdMs) {
  const fa = pair.tapeA.frame;
  const fb = pair.tapeB.frame;
  const len = { A: fa.length, B: fb.length };
  const min = Math.min(fa.length, fb.length);
  const longTube = fa.length > fb.length ? 'A' : 'B';
  const tailStart = len[longTube] - TAIL_MARK.length;
  let holdFired = false;
  const sent = { A: 0, B: 0 };

  const step = (tube, buf, i) => {
    send(tube, buf.subarray(i, i + 1));
    sent[tube]++;
  };

  for (let i = 0; i < min; i++) {
    step('A', fa, i);
    step('B', fb, i);
    if (!holdFired && longTube === 'A' && sent.A === tailStart + TAIL_HALF) {
      holdFired = true;
      await hold(longTube, holdMs);
    }
  }
  for (let i = min; i < fa.length; i++) {
    step('A', fa, i);
    if (!holdFired && longTube === 'A' && sent.A === tailStart + TAIL_HALF) {
      holdFired = true;
      await hold(longTube, holdMs);
    }
  }
  for (let i = min; i < fb.length; i++) {
    step('B', fb, i);
    if (!holdFired && longTube === 'B' && sent.B === tailStart + TAIL_HALF) {
      holdFired = true;
      await hold(longTube, holdMs);
    }
  }
}

function hold(tube, ms) {
  replayHold = { tube, until: Date.now() + ms };
  broadcast({ type: 'half-tail-hold', tube, ms });
  return new Promise((r) => setTimeout(r, ms));
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if (url.pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    let path = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = resolve(webDir, `.${path}`);
    if (!file.startsWith(webDir) || !existsSync(file)) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': mime[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: err.message }));
  }
});

// 若 tapes/ 下有附带试验带，启动时载入其清单供界面展示
const manifestPath = resolve(root, 'tapes', 'manifest.json');
const manifest = existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, 'utf8'))
  : null;

server.listen(PORT, () => {
  console.log(`双试验管并行记录台: http://localhost:${PORT}`);
  if (manifest) {
    console.log(`已发现附带试验带: 首收尾管=${manifest.firstSeal}, 交错字节=${manifest.interleaveBytes}`);
  }
});
