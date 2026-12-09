'use strict';

import { TAIL_HALF } from '../protocol.js';

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 把场景中的全部条带“实放”到两个记录管：
//   每带先送尾标之前的全部字节（魔数/头/64峰/填充/CRC），
//   再把尾标按三批送出（默认 2+1+1）。
//   对 holdTapeIndex 这一根管载体，第二批刻意暂缓不送：
//   此时它停在“半个尾标”稳定暂读态（tailGot=2），未签结、不在完工库、
//   质检助手也不可能为它立候选。holdMs 后执行 onCheckpoint 采集证据，
//   随后补送第二、三批让该带正常收尾。
//
// 宿主负责把 worker 的 sealed 事件接入 QcAssistant；feed/probe 由宿主提供，
// 因此同一运行器既可驱动真实 worker（server / 验收脚本），也可驱动本地解析器（单测）。
export async function runQcScenario(scenario, opts = {}) {
  const {
    feed,                 // (tube: 'A'|'B', chunk: Buffer) => void
    probeRecord = null,   // async (tube, seq) => record|null
    probeSnapshot = null, // async (tube) => snapshot
    holdMs = 80,
    onCheckpoint = null,
    signal = null,
    drainEachBatch = true,
  } = opts;

  if (typeof feed !== 'function') throw new Error('runQcScenario 需要 feed(tube, chunk)');
  const checkpoint = {
    holdTapeIndex: scenario.holdTapeIndex,
    tube: null,
    seq: null,
    batchSizes: scenario.tailBatchSizes,
    phase: 'second-batch-held',
    snapshot: null,
    record: null,
    sealed: false,
    candidateId: null,
    candidatePresent: null,
    capturedAt: Date.now(),
  };
  const feedStats = { tapes: 0, tailBatches: 0, held: 0 };

  for (const tape of scenario.tapes) {
    if (signal?.aborted) break;
    const { tube, seq } = tape;
    feed(tube, tape.prefix);
    if (drainEachBatch) await tick();

    // 第一批尾标（默认前 2 字节 = 半个尾标）
    feed(tube, tape.tailBatches[0]);
    feedStats.tailBatches++;
    if (drainEachBatch) await tick();

    if (tape.index === scenario.holdTapeIndex) {
      // 第二次投递：暂缓这一根管的第二批尾标
      feedStats.held++;
      checkpoint.tube = tube;
      checkpoint.seq = seq;
      await sleep(holdMs); // 留出 worker 处理与事件回传时间

      const candidateId = `QC-${tube}-${seq}-P${tape.rupture?.index ?? 'x'}`;
      checkpoint.candidateId = tape.rupture ? candidateId : null;
      if (probeSnapshot) {
        try {
          checkpoint.snapshot = await probeSnapshot(tube);
        } catch (e) {
          checkpoint.snapshotError = e.message;
        }
      }
      if (probeRecord) {
        try {
          const rec = await probeRecord(tube, seq);
          checkpoint.record = rec ? { seq: rec.seq, sealedAt: rec.sealedAt } : null;
          checkpoint.sealed = Boolean(rec);
        } catch (e) {
          checkpoint.recordError = e.message;
        }
      }
      if (onCheckpoint) {
        const candidatePresent = opts.candidateLookup
          ? Boolean(opts.candidateLookup(checkpoint.candidateId))
          : null;
        checkpoint.candidatePresent = candidatePresent;
        await onCheckpoint({
          checkpoint,
          tape,
          candidateId: checkpoint.candidateId,
          // 宿主可传入 qc 实例或自行判定候选是否存在
          candidatePresent,
        });
      }

      // 恢复投递：先补送被暂缓的第二批，再送第三批——三批结构对该管同样完整
      for (let b = 1; b < tape.tailBatches.length; b++) {
        feed(tube, tape.tailBatches[b]);
        feedStats.tailBatches++;
        if (drainEachBatch) await tick();
      }
    } else {
      for (let b = 1; b < tape.tailBatches.length; b++) {
        feed(tube, tape.tailBatches[b]);
        feedStats.tailBatches++;
        if (drainEachBatch) await tick();
      }
    }
    feedStats.tapes++;
  }

  // 给跨线程消息与签结事件一点排空时间；宿主仍可自行轮询最终一致
  await sleep(Math.min(holdMs, 60) + 40);
  return { checkpoint, feedStats, tailHalf: TAIL_HALF };
}
