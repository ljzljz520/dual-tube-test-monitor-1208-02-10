'use strict';

import { buildFrame, PEAK_COUNT, TAIL_MARK } from '../protocol.js';
import { mulberry32 } from '../generator.js';

// 质检抽查验收场景（确定性，可重复）：
//   实放 100 条试验带，其中恰好 8 条植入“破裂峰”符合抽查条件；
//   第 0 条（A 管）作为尾标三批投递、第二批暂缓一根管的检查点载体，
//   它本身也是 8 个破裂峰之一——用于证明“半尾标暂读曲线不得被写成完工候选”。

export const SCENARIO_TOTAL = 100;
export const SCENARIO_RUPTURE_COUNT = 8;

// 与既有双管序号流错开的质检场景序号段
export const QC_SEQ_BASE = { A: 5000, B: 6000 };

// 100 条带中植入破裂峰的条带下标（含检查点载体 0）
export const RUPTURE_TAPE_INDEXES = [0, 13, 26, 38, 51, 63, 76, 89];
// 每条植入带的破裂峰位置（64 峰之内）
export const RUPTURE_PEAK_INDEXES = [21, 7, 44, 30, 58, 12, 50, 33];
// 破裂冲击读数：远超正常量程（约 ±3000），且全部在 int32 范围内
export const RUPTURE_VALUES = [
  1_920_000_000,
  -1_840_000_000,
  2_050_000_000,
  -1_990_000_000,
  1_760_000_000,
  -2_080_000_000,
  1_880_000_000,
  -1_950_000_000,
];

// 脚本化人工裁决（验收用）：拒签第 3、第 7 个破裂带（下标 26、76），其余勾选
export const SCRIPTED_REJECT_TAPE_INDEXES = [26, 76];

// 尾标 4 字节分三批：2 + 1 + 1（第一批即半个尾标，与既有半尾标稳定态衔接）
export const DEFAULT_TAIL_BATCH_SIZES = [TAIL_MARK.length / 2, 1, TAIL_MARK.length - TAIL_MARK.length / 2 - 1];

// 正常试验曲线：多频平滑正弦 + 小幅确定性噪声，量程约 ±3100，
// 保证鲁棒检测器在 92 条正常带上零误报。
export function buildNormalPeaks(seed) {
  const rand = mulberry32(seed >>> 0);
  const phase = rand() * Math.PI * 2;
  const freq = 1 + Math.floor(rand() * 3);
  const peaks = new Array(PEAK_COUNT);
  for (let i = 0; i < PEAK_COUNT; i++) {
    const wave = Math.sin((i / PEAK_COUNT) * Math.PI * 2 * freq + phase) * 2600;
    const noise = (rand() * 2 - 1) * 500;
    // 规范化为 int32 整数（Math.round 对微小负值会得到 -0，帧写入经 |0 后为 0）
    peaks[i] = Math.round(wave + noise) | 0;
  }
  return peaks;
}

// 把一帧的 TAIL 尾标按 sizes 切成三批 Buffer；
// 同时返回 prefix（魔数..CRC，尾标之前的全部字节）。
export function splitTailBatches(frame, sizes = DEFAULT_TAIL_BATCH_SIZES) {
  const tailStart = frame.length - TAIL_MARK.length;
  const batches = [];
  let off = tailStart;
  for (const n of sizes) {
    if (n <= 0) continue;
    batches.push(frame.subarray(off, off + n));
    off += n;
  }
  if (off !== frame.length) {
    throw new Error(`尾标分批长度 ${JSON.stringify(sizes)} 未覆盖完整 ${TAIL_MARK.length} 字节尾标`);
  }
  return { prefix: frame.subarray(0, tailStart), batches, tailStart };
}

// 均匀派生 ruptureCount 个破裂带位置（性能探针等场景用），含首条。
export function deriveRuptureTapeIndexes(total, ruptureCount) {
  if (ruptureCount <= 0) return [];
  if (ruptureCount === 1) return [0];
  const out = [];
  for (let k = 0; k < ruptureCount; k++) {
    out.push(Math.min(total - 1, Math.round((k * (total - 1)) / (ruptureCount - 1))));
  }
  return [...new Set(out)];
}

// 构造完整验收场景。返回 tapes（每条含 frame/peaks/rupture/尾标分批）与预期清单。
export function buildQcScenario(opts = {}) {
  const total = opts.total ?? SCENARIO_TOTAL;
  const ruptureCount = opts.ruptureCount ?? SCENARIO_RUPTURE_COUNT;
  const ruptureTapeIndexes = opts.ruptureTapeIndexes
    ?? (ruptureCount === SCENARIO_RUPTURE_COUNT && total === SCENARIO_TOTAL
      ? RUPTURE_TAPE_INDEXES.slice()
      : deriveRuptureTapeIndexes(total, ruptureCount));
  const tailBatchSizes = opts.tailBatchSizes ?? DEFAULT_TAIL_BATCH_SIZES;
  const tubeFor = opts.tubeFor ?? ((i) => (i % 2 === 0 ? 'A' : 'B'));
  const seedBase = opts.seed ?? 20261209;

  const perTube = { A: 0, B: 0 };
  const tapes = [];
  const ruptureTapes = [];

  for (let i = 0; i < total; i++) {
    const tube = tubeFor(i);
    if (tube !== 'A' && tube !== 'B') throw new Error(`非法管别: ${tube}`);
    perTube[tube] += 1;
    const seq = (opts.seqBase?.[tube] ?? QC_SEQ_BASE[tube]) + perTube[tube];
    const peaks = buildNormalPeaks(seedBase + i * 977 + tube.charCodeAt(0));
    const rupturePos = ruptureTapeIndexes.indexOf(i);
    let rupture = null;
    if (rupturePos >= 0) {
      const peakIndex = RUPTURE_PEAK_INDEXES[rupturePos % RUPTURE_PEAK_INDEXES.length];
      const value = RUPTURE_VALUES[rupturePos % RUPTURE_VALUES.length];
      peaks[peakIndex] = value;
      rupture = { index: peakIndex, value };
    }
    const padLen = 128 + (i % 7) * 32;
    const frame = buildFrame(seq, peaks, padLen);
    const { prefix, batches, tailStart } = splitTailBatches(frame, tailBatchSizes);
    const tape = {
      index: i,
      label: `带#${String(i + 1).padStart(3, '0')}`,
      tube,
      seq,
      peaks,
      padLen,
      frame,
      rupture,
      prefix,
      tailBatches: batches,
      tailStart,
    };
    tapes.push(tape);
    if (rupture) ruptureTapes.push(tape);
  }

  const rejectIndexes = opts.scriptedRejectIndexes ?? SCRIPTED_REJECT_TAPE_INDEXES;
  const rejectKeys = new Set(
    tapes.filter((t) => rejectIndexes.includes(t.index)).map((t) => `${t.tube}:${t.seq}`),
  );
  const approveTapes = ruptureTapes.filter((t) => !rejectKeys.has(`${t.tube}:${t.seq}`));

  return {
    total,
    tapes,
    ruptureTapes,
    ruptureTapeIndexes,
    rejectTapeIndexes: rejectIndexes.filter((i) => ruptureTapeIndexes.includes(i)),
    rejectKeys,
    approveTapes,
    holdTapeIndex: opts.holdTapeIndex ?? 0,
    tailBatchSizes,
    perTube,
    expected: {
      released: total,
      eligible: ruptureTapes.length,
      rejected: rejectKeys.size,
      orders: approveTapes.length,
    },
  };
}
