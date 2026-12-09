'use strict';

import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { QcAssistant } from './assistant.js';
import { buildQcScenario } from './scenario.js';

const here = dirname(fileURLToPath(import.meta.url));
const workerUrl = resolve(here, '..', 'recorder-worker.js');

export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

export function latencyStats(arr) {
  const a = arr.slice().sort((x, y) => x - y);
  if (a.length === 0) return { count: 0, min: 0, p50: 0, p95: 0, max: 0, avg: 0 };
  return {
    count: a.length,
    min: a[0],
    p50: percentile(a, 50),
    p95: percentile(a, 95),
    max: a[a.length - 1],
    avg: Math.round((a.reduce((s, x) => s + x, 0) / a.length) * 100) / 100,
  };
}

function workerRequest(worker, msg) {
  return new Promise((resolve) => {
    const reqId = Math.random().toString(36).slice(2);
    const onMsg = (m) => {
      if (m.reqId === reqId) {
        worker.off('message', onMsg);
        resolve(m);
      }
    };
    worker.on('message', onMsg);
    worker.postMessage({ ...msg, reqId });
  });
}

// 以 ratePerSec 节拍把 segments 条记录段（整帧）投递到两个真实记录 worker，
// sealed 事件接入 QcAssistant；度量“记录段投递时刻 -> 破裂峰候选就绪”。
// 仅对破裂候选计入就绪时延（候选就绪 SLA 的口径）。
export async function runQcPerf({
  segments = 1000,
  ratePerSec = 200,
  ruptureRate = 0.08,
  settleMs = 3000,
} = {}) {
  const ruptureCount = Math.round(segments * ruptureRate);
  const scenario = buildQcScenario({ total: segments, ruptureCount });
  const qc = new QcAssistant();

  const workers = {
    A: new Worker(workerUrl, { env: { ...process.env, TUBE_ID: 'A' } }),
    B: new Worker(workerUrl, { env: { ...process.env, TUBE_ID: 'B' } }),
  };
  await Promise.all(Object.values(workers).map(
    (w) => new Promise((res) => w.once('message', (m) => m.type === 'ready' && res())),
  ));
  for (const w of Object.values(workers)) w.postMessage({ type: 'set-quiet', value: true });

  const postedAt = new Map();
  const errors = [];
  let seals = 0;
  for (const [tube, w] of Object.entries(workers)) {
    w.on('message', (m) => {
      if (m.type === 'sealed') {
        seals++;
        const key = `${m.tube}:${m.record.seq}`;
        qc.ingestRecord(m.record, { tube: m.tube, enteredAt: postedAt.get(key) ?? Date.now() });
      } else if (m.type === 'error') {
        errors.push(m);
      }
    });
  }

  const intervalMs = 1000 / ratePerSec;
  const t0 = Date.now();
  let nextAt = t0;
  for (const tape of scenario.tapes) {
    const now = Date.now();
    if (now < nextAt) await new Promise((r) => setTimeout(r, nextAt - now));
    const postTime = Date.now();
    postedAt.set(`${tape.tube}:${tape.seq}`, postTime);
    workers[tape.tube].postMessage({ type: 'feed', tube: tape.tube, chunk: tape.frame, receivedAt: postTime });
    nextAt += intervalMs;
  }
  const feedElapsed = Date.now() - t0;

  const deadline = Date.now() + settleMs;
  while (seals < segments && Date.now() < deadline) {
    await new Promise((r) => setImmediate(r));
  }
  await new Promise((r) => setTimeout(r, 50));

  const latencies = qc.candidates.size
    ? [...qc.candidates.values()].map((c) => c.readyMs)
    : qc.readySamples.slice();
  const stats = latencyStats(latencies);

  await Promise.all(Object.values(workers).map((w) => w.terminate()));

  return {
    segments,
    ratePerSec,
    feedElapsedMs: feedElapsed,
    seals,
    errors,
    eligible: qc.candidates.size,
    stats,
    p95LimitMs: 180,
    pass: errors.length === 0 && seals === segments && qc.candidates.size === scenario.ruptureTapes.length
      && stats.p95 <= 180,
  };
}

// 供验收脚本/服务复用：起两个 worker 并把 sealed 接入 qc，返回控制句柄
export async function createQcWorkerHost(qc) {
  const workers = {
    A: new Worker(workerUrl, { env: { ...process.env, TUBE_ID: 'A' } }),
    B: new Worker(workerUrl, { env: { ...process.env, TUBE_ID: 'B' } }),
  };
  await Promise.all(Object.values(workers).map(
    (w) => new Promise((res) => w.once('message', (m) => m.type === 'ready' && res())),
  ));
  for (const w of Object.values(workers)) w.postMessage({ type: 'set-quiet', value: true });

  const seals = { A: 0, B: 0 };
  const errors = [];
  for (const [tube, w] of Object.entries(workers)) {
    w.on('message', (m) => {
      if (m.type === 'sealed') {
        seals[m.tube]++;
        qc.ingestRecord(m.record, { tube: m.tube });
      } else if (m.type === 'error') {
        errors.push(m);
      }
    });
  }

  const feed = (tube, chunk) => {
    workers[tube].postMessage({ type: 'feed', tube, chunk, receivedAt: Date.now() });
  };
  const probeRecord = async (tube, seq) => {
    const r = await workerRequest(workers[tube], { type: 'get-record', tube, seq });
    return r.record;
  };
  const probeSnapshot = async (tube) => {
    const r = await workerRequest(workers[tube], { type: 'snapshot' });
    return r.state.snapshot;
  };
  const reset = async () => {
    await Promise.all(['A', 'B'].map((t) => workerRequest(workers[t], { type: 'reset' })));
  };
  const terminate = () => Promise.all(Object.values(workers).map((w) => w.terminate()));

  return { workers, feed, probeRecord, probeSnapshot, seals, errors, reset, terminate };
}
