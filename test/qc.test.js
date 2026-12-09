'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameParser, TAIL_MARK } from '../src/protocol.js';
import { detectRupture } from '../src/qc/detect.js';
import { QcAssistant } from '../src/qc/assistant.js';
import {
  buildQcScenario,
  buildNormalPeaks,
  deriveRuptureTapeIndexes,
  DEFAULT_TAIL_BATCH_SIZES,
} from '../src/qc/scenario.js';
import { runQcScenario } from '../src/qc/runner.js';
import { runQcPerf } from '../src/qc/perf.js';
import { makePair, TUBE_BASE_SEQ } from '../src/generator.js';

function recordFromTape(tape) {
  return { tube: tape.tube, seq: tape.seq, peaks: tape.peaks, sealedAt: 1 };
}

test('检测器：植入的单点极端破裂峰在精确峰位命中', () => {
  const peaks = buildNormalPeaks(42);
  peaks[31] = -1_900_000_000;
  const hit = detectRupture(peaks);
  assert.ok(hit);
  assert.equal(hit.index, 31);
  assert.equal(hit.value, -1_900_000_000);
  assert.ok(hit.z >= 10);
});

test('检测器：场景 92 条正常带全部无候选，8 条植入带全部精确命中', () => {
  const scenario = buildQcScenario();
  assert.equal(scenario.tapes.length, 100);
  assert.equal(scenario.ruptureTapes.length, 8);
  for (const tape of scenario.tapes) {
    const hit = detectRupture(tape.peaks);
    if (tape.rupture) {
      assert.ok(hit, `带 ${tape.index} 应检出破裂峰`);
      assert.equal(hit.index, tape.rupture.index, `带 ${tape.index} 峰位`);
      assert.equal(hit.value, tape.rupture.value);
    } else {
      assert.equal(hit, null, `正常带 ${tape.index} 不应误报: ${JSON.stringify(hit)}`);
    }
  }
});

test('检测器：既有随机标定峰（满量程均匀）不触发鲁棒尖峰规则', () => {
  const nextSeq = { A: TUBE_BASE_SEQ.A, B: TUBE_BASE_SEQ.B };
  for (let i = 0; i < 20; i++) {
    const pair = makePair(i, i % 2 === 1, nextSeq);
    assert.equal(detectRupture(pair.tapeA.peaks), null, `pair ${i} A 随机峰误报`);
    assert.equal(detectRupture(pair.tapeB.peaks), null, `pair ${i} B 随机峰误报`);
  }
});

test('检测器：平曲线加单个尖峰也能识别；无异常返回 null', () => {
  const flat = new Array(64).fill(0);
  flat[10] = 2_147_483_000;
  const hit = detectRupture(flat);
  assert.ok(hit);
  assert.equal(hit.index, 10);
  assert.equal(detectRupture(new Array(64).fill(0)), null);
  assert.equal(detectRupture([1, 2, 3]), null);
});

test('场景构造：尾标恰好切成三批且可无损拼回 TAIL', () => {
  const scenario = buildQcScenario();
  for (const tape of scenario.tapes.slice(0, 5)) {
    assert.equal(tape.tailBatches.length, 3);
    assert.deepEqual(tape.tailBatches.map((b) => b.length), DEFAULT_TAIL_BATCH_SIZES);
    const tail = Buffer.concat(tape.tailBatches);
    assert.deepEqual(tail, TAIL_MARK);
    assert.equal(tape.prefix.length + tail.length, tape.frame.length);
    assert.ok(tape.prefix.subarray(tape.prefix.length - 4).equals(
      tape.frame.subarray(tape.tailStart - 4, tape.tailStart),
    ));
  }
  assert.deepEqual(deriveRuptureTapeIndexes(100, 8), [0, 14, 28, 42, 57, 71, 85, 99]);
});

test('场景每一帧经真实 FrameParser 整帧喂入都正确签结且峰一致', () => {
  const scenario = buildQcScenario();
  for (const tape of scenario.tapes) {
    const sealed = [];
    const parser = new FrameParser({ onSeal: (r) => sealed.push(r) });
    parser.write(tape.frame);
    assert.equal(sealed.length, 1, `带 ${tape.index} 未签结`);
    assert.equal(sealed[0].seq, tape.seq);
    assert.deepEqual(sealed[0].peaks, tape.peaks);
  }
});

test('QcAssistant：100 条完工记录 -> 8 候选；重复摄入幂等', () => {
  const scenario = buildQcScenario();
  const qc = new QcAssistant();
  for (const tape of scenario.tapes) qc.ingestRecord(recordFromTape(tape), { tapeIndex: tape.index });
  assert.equal(qc.stats().candidates, 8);
  assert.equal(qc.stats().recordsIngested, 100);
  const ids = qc.listCandidates().map((c) => c.id);
  assert.equal(new Set(ids).size, 8);
  // 重复全部摄入一遍
  for (const tape of scenario.tapes) qc.ingestRecord(recordFromTape(tape));
  assert.equal(qc.stats().candidates, 8);
  assert.equal(qc.stats().recordsIngested, 100);
});

test('QcAssistant：只认带管别的已签结记录，信封 tube 可经 meta 传入', () => {
  const qc = new QcAssistant();
  const tape = buildQcScenario().tapes[0];
  const c1 = qc.ingestRecord({ seq: tape.seq, peaks: tape.peaks }, { tube: 'A' });
  assert.ok(c1);
  assert.equal(c1.tube, 'A');
  // 无管别/缺峰的非法记录被忽略
  assert.equal(qc.ingestRecord({ seq: 1, peaks: tape.peaks }), null);
  assert.equal(qc.ingestRecord({ tube: 'X', seq: 2, peaks: tape.peaks }), null);
  assert.equal(qc.stats().candidates, 1);
});

test('裁决与发单：拒签 2、勾选 6 -> 恰好 6 张单；重开与重复签发不多发', () => {
  const scenario = buildQcScenario();
  const qc = new QcAssistant();
  for (const tape of scenario.tapes) qc.ingestRecord(recordFromTape(tape));

  const rejectKeys = scenario.rejectKeys;
  assert.equal(rejectKeys.size, 2);
  for (const c of qc.listCandidates()) {
    if (rejectKeys.has(c.recordKey)) qc.reject(c.id, { inspector: '拒签员' });
    else qc.check(c.id, { inspector: '勾选员' });
  }
  assert.equal(qc.stats().rejected, 2);
  assert.equal(qc.stats().approved, 6);

  const issued = qc.issueOrders();
  assert.equal(issued.created.length, 6);
  assert.equal(qc.listOrders().length, 6);

  // 拒签候选不发单
  for (const c of qc.listCandidates()) {
    if (rejectKeys.has(c.recordKey)) {
      assert.equal(c.status, 'rejected');
      assert.equal(c.orderId, null);
    } else {
      assert.equal(c.status, 'issued');
      assert.ok(c.orderId.startsWith('SO-'));
    }
  }

  // 确定性单号 + 幂等
  const idsBefore = qc.listOrders().map((o) => o.id).sort();
  qc.reopenTodo();
  assert.equal(qc.issueOrders().created.length, 0);
  qc.reopenTodo();
  const again = qc.issueOrders();
  assert.equal(again.created.length, 0);
  assert.equal(qc.listOrders().length, 6);
  assert.deepEqual(qc.listOrders().map((o) => o.id).sort(), idsBefore);
  assert.ok(qc.stats().reopenCount >= 2);

  // 已发单候选裁决锁定
  const issuedCandidate = qc.listCandidates().find((c) => c.status === 'issued');
  assert.throws(() => qc.reject(issuedCandidate.id), /已签发/);
  // 不存在的候选
  assert.throws(() => qc.check('QC-NOPE-999-P0'), /候选不存在/);
});

test('抽查单内嵌原峰：每张单都能回看对应原峰且与带内一致', () => {
  const scenario = buildQcScenario();
  const qc = new QcAssistant();
  for (const tape of scenario.tapes) qc.ingestRecord(recordFromTape(tape));
  for (const c of qc.listCandidates()) qc.check(c.id);
  qc.issueOrders();
  const byKey = new Map(scenario.ruptureTapes.map((t) => [`${t.tube}:${t.seq}`, t]));
  for (const order of qc.listOrders()) {
    const tape = byKey.get(order.recordKey);
    assert.ok(tape);
    assert.equal(order.peaks.length, 64);
    assert.deepEqual(order.peaks, tape.peaks);
    assert.equal(order.ruptureIndex, tape.rupture.index);
    const fetched = qc.getOrder(order.id);
    assert.deepEqual(fetched.peaks, tape.peaks);
  }
  assert.equal(qc.listOrders().length, 8);
});

test('三批尾标运行器（真实 FrameParser）：第二批暂缓管检查点未完工且不进候选，恢复后 100 带齐', async () => {
  const scenario = buildQcScenario();
  const qc = new QcAssistant();
  const sealed = { A: [], B: [] };
  const errors = [];
  const records = new Map();
  const makeParser = (tube) => new FrameParser({
    onSeal: (r) => {
      records.set(`${tube}:${r.seq}`, r);
      sealed[tube].push(r);
      qc.ingestRecord(r, { tube });
    },
    onError: (e) => errors.push(e),
  });
  const parsers = { A: makeParser('A'), B: makeParser('B') };

  let checkpoint = null;
  const result = await runQcScenario(scenario, {
    feed: (tube, chunk) => parsers[tube].write(chunk),
    probeRecord: async (tube, seq) => records.get(`${tube}:${seq}`) ?? null,
    probeSnapshot: async (tube) => parsers[tube].snapshot(),
    candidateLookup: (id) => qc.getCandidate(id),
    holdMs: 20,
    onCheckpoint: async (ctx) => {
      checkpoint = ctx.checkpoint;
      assert.equal(ctx.checkpoint.tube, 'A');
      assert.equal(ctx.checkpoint.seq, 5001);
      assert.equal(ctx.checkpoint.snapshot.halfTail, true);
      assert.equal(ctx.checkpoint.snapshot.tailGot, 2);
      assert.equal(ctx.checkpoint.sealed, false);
      assert.equal(ctx.checkpoint.record, null);
      assert.equal(ctx.candidatePresent, false);
      // 半尾标暂读里破裂峰已可见，但不得据此立候选
      assert.equal(ctx.checkpoint.snapshot.peaks[21], 1_920_000_000);
    },
  });

  assert.equal(result.checkpoint.phase, 'second-batch-held');
  assert.equal(checkpoint.sealed, false);
  assert.equal(errors.length, 0, `解析错误: ${JSON.stringify(errors)}`);
  assert.equal(sealed.A.length + sealed.B.length, 100);
  assert.equal(sealed.A.length, 50);
  assert.equal(sealed.B.length, 50);
  assert.equal(qc.stats().candidates, 8);
  assert.ok(qc.getCandidate(`QC-A-5001-P21`), '恢复后暂缓管应成为候选');
});

test('性能探针：200 段/秒节拍下候选就绪 P95 不超过 180ms', async () => {
  const perf = await runQcPerf({ segments: 200, ratePerSec: 200, ruptureRate: 0.08, settleMs: 5000 });
  assert.equal(perf.errors.length, 0);
  assert.equal(perf.seals, 200);
  assert.ok(perf.eligible >= 10);
  assert.ok(perf.stats.p95 <= 180, `p95=${perf.stats.p95}ms`);
  assert.equal(perf.pass, true);
}, { timeout: 30000 });
