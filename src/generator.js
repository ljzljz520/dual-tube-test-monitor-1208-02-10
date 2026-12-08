'use strict';

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFrame, PEAK_COUNT, frameLength } from './protocol.js';

// 确定性伪随机：同一种子永远产出同一组标定峰，保证 64 峰可逐个核对
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const TUBE_BASE_SEQ = { A: 1001, B: 2001 };

// 生成一管的一条试验带：序号、64 个标定峰、填充长度
export function makeTape(tube, pairIndex, seq, padLen) {
  const seed = (pairIndex * 1_000_003 + (tube === 'A' ? 0x4141 : 0x4242)) >>> 0;
  const rand = mulberry32(seed);
  const peaks = new Array(PEAK_COUNT);
  for (let i = 0; i < PEAK_COUNT; i++) {
    // 有符号 32 位峰高，覆盖正负量程
    peaks[i] = ((rand() * 0xffffffff) >>> 0) | 0;
  }
  const frame = buildFrame(seq, peaks, padLen);
  return { tube, pairIndex, seq, peaks, padLen, frame };
}

// 一对试验带。swap=true 时 B 管带更短先收尾、A 管带更长后收尾；
// swap=false 时反过来。序号沿每管各自的计数器递增。
export function makePair(pairIndex, swap, nextSeq) {
  const shortPad = 64 + (pairIndex % 8) * 8;
  const longPad = 2048 + (pairIndex % 16) * 64;
  const padA = swap ? longPad : shortPad;
  const padB = swap ? shortPad : longPad;
  const tapeA = makeTape('A', pairIndex, nextSeq.A, padA);
  const tapeB = makeTape('B', pairIndex, nextSeq.B, padB);
  nextSeq.A += 1;
  nextSeq.B += 1;
  const firstSeal = tapeA.frame.length < tapeB.frame.length ? 'A' : 'B';
  return { tapeA, tapeB, firstSeal };
}

// 逐字节锁步交错：a0 b0 a1 b1 ...；长度不等时短带耗尽后只发长带剩余字节。
// 输出的每个元素都是单字节 Buffer，并标注来源管，供馈入器分别投递。
export function interleaveBytes(tapeA, tapeB) {
  const fa = tapeA.frame;
  const fb = tapeB.frame;
  const min = Math.min(fa.length, fb.length);
  const out = [];
  for (let i = 0; i < min; i++) {
    out.push({ tube: 'A', byte: fa.subarray(i, i + 1) });
    out.push({ tube: 'B', byte: fb.subarray(i, i + 1) });
  }
  for (let i = min; i < fa.length; i++) {
    out.push({ tube: 'A', byte: fa.subarray(i, i + 1) });
  }
  for (let i = min; i < fb.length; i++) {
    out.push({ tube: 'B', byte: fb.subarray(i, i + 1) });
  }
  return out;
}

export function expectedPairBytes(pair) {
  return pair.tapeA.frame.length + pair.tapeB.frame.length;
}

export { frameLength, PEAK_COUNT };

// CLI: 生成一对示范试验带落盘（默认收尾顺序 B 先 A 后，制造半尾标窗口）
function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const outDir = resolve(here, '..', 'tapes');
  mkdirSync(outDir, { recursive: true });
  const nextSeq = { A: TUBE_BASE_SEQ.A, B: TUBE_BASE_SEQ.B };
  const pair = makePair(0, true, nextSeq);
  writeFileSync(resolve(outDir, 'tubeA.bin'), pair.tapeA.frame);
  writeFileSync(resolve(outDir, 'tubeB.bin'), pair.tapeB.frame);
  const meta = {
    pairIndex: 0,
    swap: true,
    firstSeal: pair.firstSeal,
    A: {
      seq: pair.tapeA.seq,
      padLen: pair.tapeA.padLen,
      byteLength: pair.tapeA.frame.length,
      peaks: pair.tapeA.peaks,
    },
    B: {
      seq: pair.tapeB.seq,
      padLen: pair.tapeB.padLen,
      byteLength: pair.tapeB.frame.length,
      peaks: pair.tapeB.peaks,
    },
    interleaveBytes: pair.tapeA.frame.length + pair.tapeB.frame.length,
  };
  writeFileSync(resolve(outDir, 'manifest.json'), JSON.stringify(meta, null, 2));
  console.log(JSON.stringify(meta, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
