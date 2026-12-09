'use strict';

// 质检助手候选就绪性能基准：npm run qc:bench
// 口径：200 个记录段/秒进入真实双 worker -> 尾标签结 -> 质检助手提出候选，
// 度量“记录段投递 -> 候选就绪”的跨线程端到端时延 P95，硬上限 180ms。

import { runQcPerf } from './qc/perf.js';

const SEGMENTS = Number(process.env.QC_BENCH_SEGMENTS ?? 2000);
const RATE = Number(process.env.QC_BENCH_RATE ?? 200);
const LIMIT_MS = 180;

const perf = await runQcPerf({ segments: SEGMENTS, ratePerSec: RATE, ruptureRate: 0.08 });

console.log(`=== 质检抽查助手性能基准（${SEGMENTS} 记录段 @ ${RATE} 段/秒，真实双 worker）===`);
console.table({
  记录段: perf.segments,
  投递耗时ms: perf.feedElapsedMs,
  实际进入每秒: Math.round((perf.segments / perf.feedElapsedMs) * 1000),
  签结数: perf.seals,
  破裂候选: perf.eligible,
  解析错误: perf.errors.length,
});
console.log('=== 候选就绪时延（投递帧 -> 候选可查，仅破裂候选）===');
console.table(perf.stats);

if (perf.errors.length > 0) {
  console.error('FAIL: 存在解析错误', perf.errors.slice(0, 3));
  process.exit(1);
}
if (perf.seals !== SEGMENTS) {
  console.error(`FAIL: 签结 ${perf.seals}/${SEGMENTS}`);
  process.exit(1);
}
if (perf.stats.p95 > LIMIT_MS) {
  console.error(`FAIL: 候选就绪 P95=${perf.stats.p95}ms > ${LIMIT_MS}ms`);
  process.exit(1);
}
console.log(`\nPASS: 候选就绪 P95=${perf.stats.p95}ms <= ${LIMIT_MS}ms（p50=${perf.stats.p50}ms / max=${perf.stats.max}ms）`);
