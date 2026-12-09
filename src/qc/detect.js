'use strict';

// 破裂峰检测：从已签结试验的 64 个标定峰中识别“破裂峰”。
//
// 破裂峰的物理形态是：整条曲线在正常量程内平滑起伏，唯独某一个峰
// 出现数量级上的 abrupt 极端跳变（管体破裂瞬间的冲击读数）。
// 因此用中位数 + MAD 的鲁棒 z 分数判别“离群尖峰”，再用相邻跳变量
// 确认它是单点冲击而非整条曲线失控。纯函数、无状态，可直接对完工记录调用。

export const RUPTURE_Z_THRESHOLD = 10; // 鲁棒 z 硬阈值
export const RUPTURE_JUMP_MIN = 50_000; // 相邻峰跳变下限（正常曲线量程仅数千）
export const MIN_SCALE = 2_000; // 退化平曲线时的最小尺度，避免 MAD=0 除零

function medianOfSorted(sorted) {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = n >> 1;
  return n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// 返回破裂峰定位；不满足条件返回 null。
// opts: { zThreshold, jumpMin, minScale }
export function detectRupture(peaks, opts = {}) {
  if (!Array.isArray(peaks) || peaks.length < 5) return null;
  const zThreshold = opts.zThreshold ?? RUPTURE_Z_THRESHOLD;
  const jumpMin = opts.jumpMin ?? RUPTURE_JUMP_MIN;
  const minScale = opts.minScale ?? MIN_SCALE;

  const sorted = peaks.slice().sort((a, b) => a - b);
  const med = medianOfSorted(sorted);
  const deviations = peaks.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const mad = medianOfSorted(deviations);
  const scale = Math.max(1.4826 * mad, minScale);

  let best = null;
  for (let i = 0; i < peaks.length; i++) {
    const v = peaks[i] | 0;
    const z = Math.abs(v - med) / scale;
    const leftJump = i > 0 ? Math.abs(v - (peaks[i - 1] | 0)) : 0;
    const rightJump = i < peaks.length - 1 ? Math.abs((peaks[i + 1] | 0) - v) : 0;
    const jump = Math.max(leftJump, rightJump);
    if (z >= zThreshold && jump >= jumpMin) {
      // 多个尖峰并存时取最强者作为该带的主破裂峰（一条带只立一个候选）
      if (!best || z > best.z) {
        best = { index: i, value: v, z, jump, median: med, scale };
      }
    }
  }
  if (!best) return null;
  return {
    kind: 'RUPTURE_SPIKE',
    index: best.index,
    value: best.value,
    z: Number(best.z.toFixed(2)),
    jump: best.jump,
    median: med,
    scale: Number(best.scale.toFixed(2)),
  };
}

// 一条完工记录是否符合抽查条件（含破裂峰）
export function isSamplingEligible(record) {
  return Boolean(record && Array.isArray(record.peaks) && detectRupture(record.peaks));
}
