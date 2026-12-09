'use strict';

// 质检抽查助手 · 验收脚本（npm run qc:accept）
//
// 严格按验收叙述执行并断言：
//   1. 尾标分三批送来，第二批暂缓一根管；检查点上该管未签结、不在完工库、
//      不进候选（哪怕半尾标暂读里已能看到完整峰，含植入的破裂峰）。
//   2. 真实 worker 实放 100 条带，恰好 8 条符合抽查条件。
//   3. 模拟质检员：人工拒签 2 条、勾选其余 6 条 -> 只签发 6 张抽查单。
//   4. 重开代办并再次签发 -> 不新增单、单号与原峰引用不变。
//   5. 抽查单内嵌相应原峰，可逐条回看且与带内字节一致。
//   6. 每秒进入 200 个记录段时，候选就绪 P95 <= 180ms。

import assert from 'node:assert/strict';
import { QcAssistant } from './assistant.js';
import { buildQcScenario, SCRIPTED_REJECT_TAPE_INDEXES } from './scenario.js';
import { runQcScenario } from './runner.js';
import { runQcPerf, createQcWorkerHost, latencyStats } from './perf.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pct(sorted, p) {
  const a = sorted.slice().sort((x, y) => x - y);
  const idx = Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1);
  return a[idx];
}

async function waitUntil(predicate, timeoutMs = 15000, label = 'condition') {
  const t0 = Date.now();
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时: ${label}`);
    await sleep(20);
  }
}

async function main() {
  const scenario = buildQcScenario();
  const qc = new QcAssistant();
  const host = await createQcWorkerHost(qc);

  let checkpoint = null;
  const runnerResult = await runQcScenario(scenario, {
    feed: host.feed,
    probeRecord: host.probeRecord,
    probeSnapshot: host.probeSnapshot,
    candidateLookup: (id) => qc.getCandidate(id),
    holdMs: 120,
    onCheckpoint: async (ctx) => {
      checkpoint = ctx.checkpoint;
      const tape = ctx.tape;

      // —— 检查点硬断言：被暂缓的这根管绝不能被写成完工 ——
      assert.equal(ctx.checkpoint.tube, tape.tube, '检查点管别错误');
      assert.equal(ctx.checkpoint.seq, tape.seq, '检查点序号错误');
      assert.equal(ctx.checkpoint.snapshot?.phase, 'tail', '第二批暂缓后应处于尾标阶段');
      assert.equal(ctx.checkpoint.snapshot?.halfTail, true, '第一批 2 字节后应为半个尾标态');
      assert.equal(ctx.checkpoint.snapshot?.tailGot, 2, `tailGot 应为 2，实际 ${ctx.checkpoint.snapshot?.tailGot}`);
      assert.equal(ctx.checkpoint.sealed, false, '暂缓管不得已签结完工');
      assert.equal(ctx.checkpoint.record, null, '完工记录库中不得存在暂缓管记录');
      assert.equal(ctx.candidatePresent, false, '暂缓管不得进入质检候选');
      // 暂读曲线里破裂峰确实可见——更说明“只认签结”的必要性
      const snapHit = ctx.checkpoint.snapshot.peaks[tape.rupture.index];
      assert.equal(snapHit, tape.rupture.value, '半尾标暂读应已含完整峰数据');
      console.log(`[检查点] 第二批暂缓管 ${tape.tube} #${tape.seq}：半尾标 ${ctx.checkpoint.snapshot.tailGot}/4，`
        + '未签结 / 完工库无记录 / 候选中无此管 ✓');
    },
  });

  await waitUntil(
    () => host.seals.A + host.seals.B === scenario.total && qc.stats().candidates === scenario.ruptureTapes.length,
    15000,
    `100 带签结与 8 候选就绪（seals=${host.seals.A + host.seals.B}, candidates=${qc.stats().candidates}）`,
  );

  // —— 实放规模与错误 ——
  assert.deepEqual(host.errors, [], `解析错误: ${JSON.stringify(host.errors.slice(0, 3))}`);
  assert.equal(host.seals.A + host.seals.B, 100, '实放签结总数应为 100');
  assert.equal(host.seals.A, 50, 'A 管应实放 50 条');
  assert.equal(host.seals.B, 50, 'B 管应实放 50 条');
  assert.equal(scenario.expected.eligible, 8, '场景设定应为 8 条符合抽查条件');

  // 检查点载体恢复后正常签结并成为 8 个候选之一
  const holdTape = scenario.tapes[scenario.holdTapeIndex];
  const holdCandidateId = `QC-${holdTape.tube}-${holdTape.seq}-P${holdTape.rupture.index}`;
  assert.ok(qc.getCandidate(holdCandidateId), '恢复投递后暂缓管应签结并立候选');
  assert.equal(checkpoint?.sealed, false, '检查点证据必须保留“当时未完工”');

  // —— 候选与植入破裂峰逐一对应，原峰逐字节一致 ——
  const candidates = qc.listCandidates();
  assert.equal(candidates.length, 8, `候选数应为 8，实际 ${candidates.length}`);
  const byKey = new Map(scenario.ruptureTapes.map((t) => [`${t.tube}:${t.seq}`, t]));
  for (const c of candidates) {
    const tape = byKey.get(c.recordKey);
    assert.ok(tape, `候选 ${c.id} 不在 8 条植入带中`);
    assert.equal(c.ruptureIndex, tape.rupture.index, `${c.id} 破裂峰位错误`);
    assert.equal(c.ruptureValue, tape.rupture.value, `${c.id} 破裂峰值错误`);
    const full = qc.getCandidate(c.id);
    assert.deepEqual(full.peaks, tape.peaks, `${c.id} 候选原峰与带内不一致`);
  }
  // 92 条正常带不得误报
  const candidateKeys = new Set(candidates.map((c) => c.recordKey));
  for (const tape of scenario.tapes) {
    if (!tape.rupture) assert.equal(candidateKeys.has(`${tape.tube}:${tape.seq}`), false, `正常带 ${tape.label} 被误报`);
  }
  console.log(`[候选] 100 带实放完成：签结 100，提出破裂峰候选 ${candidates.length} 条（92 条正常带零误报）✓`);

  // 重复摄入同一批完工记录不得重复立候选
  for (const tape of scenario.tapes) {
    qc.ingestRecord({ tube: tape.tube, seq: tape.seq, peaks: tape.peaks, sealedAt: Date.now() });
  }
  assert.equal(qc.stats().candidates, 8, '重复记录摄入不得新增候选');

  // —— 质检员人工裁决：拒签 2 条，勾选其余 6 条 ——
  const rejectKeys = scenario.rejectKeys;
  assert.equal(SCRIPTED_REJECT_TAPE_INDEXES.length, 2);
  assert.equal(rejectKeys.size, 2, '脚本化拒签应恰好 2 条');
  let rejected = 0;
  let checked = 0;
  for (const c of qc.listCandidates()) {
    if (rejectKeys.has(c.recordKey)) {
      qc.reject(c.id, { inspector: '质检员·林' });
      rejected++;
    } else {
      qc.check(c.id, { inspector: '质检员·周' });
      checked++;
    }
  }
  assert.equal(rejected, 2, '人工拒签应为 2 条');
  assert.equal(checked, 6, '勾选应为 6 条');
  assert.equal(qc.stats().rejected, 2);
  assert.equal(qc.stats().approved, 6);

  // 拒签候选即使再次调用签发也不得出单
  const firstIssue = qc.issueOrders({ issuedBy: '质检班长' });
  assert.equal(firstIssue.created.length, 6, '首次签发应新建 6 张抽查单');
  assert.equal(qc.listOrders().length, 6, '抽查单总数必须为 6');
  for (const c of qc.listCandidates()) {
    if (rejectKeys.has(c.recordKey)) assert.equal(c.status, 'rejected', '拒签项不得转为已发单');
  }

  // —— 重开代办：多次重开 + 重复签发，不多发 ——
  const beforeReopen = qc.listOrders().map((o) => o.id).sort();
  const reopen1 = qc.reopenTodo();
  const secondIssue = qc.issueOrders();
  assert.equal(secondIssue.created.length, 0, '重开后再次签发不得新建抽查单');
  qc.reopenTodo();
  const thirdIssue = qc.issueOrders();
  assert.equal(thirdIssue.created.length, 0, '第三次签发仍不得新建');
  assert.equal(qc.listOrders().length, 6, '重开代办后抽查单仍为 6 张');
  assert.deepEqual(qc.listOrders().map((o) => o.id).sort(), beforeReopen, '单号必须稳定不变');
  assert.equal(reopen1.reopenCount, 1, '首次重开快照计数应为 1');
  assert.ok(qc.stats().reopenCount >= 2, '重开计数应累计');
  console.log(`[裁决/发单] 拒签 ${rejected} 条、勾选 ${checked} 条 -> 签发抽查单 ${qc.listOrders().length} 张；`
    + `重开代办 ${qc.stats().reopenCount} 次后重复签发新增 0 张 ✓`);

  // —— 抽查单可回看相应原峰 ——
  for (const order of qc.listOrders()) {
    const tape = byKey.get(order.recordKey);
    assert.ok(tape, `抽查单 ${order.orderNo} 来源带缺失`);
    assert.equal(order.peaks.length, 64, `${order.orderNo} 应内嵌 64 原峰`);
    assert.deepEqual(order.peaks, tape.peaks, `${order.orderNo} 回看原峰与带内不一致`);
    assert.equal(order.ruptureIndex, tape.rupture.index);
    assert.equal(order.id, `SO-${order.candidateId}`, '抽查单应为候选的确定性单据');
  }
  const sampleOrder = qc.listOrders()[0];
  console.log(`[回看] 抽查单 ${sampleOrder.orderNo}（${sampleOrder.tube} 管 #${sampleOrder.seq}，`
    + `破裂峰 #${sampleOrder.ruptureIndex}）内嵌原峰 64 点，可直接回看 ✓`);

  await host.terminate();

  // —— 性能 SLA：200 记录段/秒进入，候选就绪 P95 <= 180ms ——
  console.log('\n=== 性能探针：200 记录段/秒 × 400 段（真实双 worker）===');
  const perf = await runQcPerf({ segments: 400, ratePerSec: 200, ruptureRate: 0.08 });
  console.table({
    记录段: perf.segments,
    实际节拍每秒: Math.round((perf.segments / perf.feedElapsedMs) * 1000),
    签结: perf.seals,
    候选: perf.eligible,
    就绪p50_ms: perf.stats.p50,
    就绪p95_ms: perf.stats.p95,
    就绪max_ms: perf.stats.max,
    上限_ms: perf.p95LimitMs,
  });
  assert.equal(perf.errors.length, 0, `性能探针解析错误: ${JSON.stringify(perf.errors.slice(0, 3))}`);
  assert.equal(perf.seals, 400, '性能探针签结数不足');
  assert.ok(perf.stats.p95 <= 180, `候选就绪 P95=${perf.stats.p95}ms 超过 180ms`);

  // 额外：助手内检测+入帐在 200/s 节拍下的纯处理时延分布（大批量样本）
  const big = [];
  const qc2 = new QcAssistant();
  const scenario2 = buildQcScenario({ total: 2000, ruptureCount: 160 });
  const tStart = performance.now();
  for (const tape of scenario2.tapes) {
    const tIn = Date.now();
    const c = qc2.ingestRecord({ tube: tape.tube, seq: tape.seq, peaks: tape.peaks }, { enteredAt: tIn });
    if (c) big.push(c.readyMs);
  }
  const wall = performance.now() - tStart;
  const pure = latencyStats(big);
  console.log(`[纯入帐] 2000 段同步检测入帐耗时 ${wall.toFixed(1)}ms，候选 ${qc2.stats().candidates}，`
    + `就绪时延 p95=${pure.p95}ms`);
  assert.ok(pure.p95 <= 180, `纯入帐候选就绪 P95=${pure.p95}ms 超限`);
  assert.equal(qc2.stats().candidates, 160, '大批量场景应恰好 160 候选');

  console.log('\n========== 质检验收全部通过 ==========');
  console.log('实放 100 带 / 符合条件 8 / 拒签 2 / 实发抽查单 6 / 重开不多发 / 候选就绪 P95 ≤ 180ms');
}

main().catch((err) => {
  console.error('QC ACCEPT FAIL:', err);
  process.exit(1);
});
