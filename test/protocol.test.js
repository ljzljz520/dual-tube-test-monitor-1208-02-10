'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FrameParser,
  buildFrame,
  crc32,
  MAGIC,
  TAIL_MARK,
  TAIL_HALF,
  PEAK_COUNT,
  frameLength,
} from '../src/protocol.js';
import { makePair, makeTape, interleaveBytes, TUBE_BASE_SEQ } from '../src/generator.js';

function samplePeaks(seed = 7) {
  const peaks = [];
  let x = seed >>> 0;
  for (let i = 0; i < PEAK_COUNT; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    peaks.push(x | 0);
  }
  return peaks;
}

test('整帧一次性喂入：64 峰逐个还原并签结', () => {
  const peaks = samplePeaks();
  const frame = buildFrame(1234, peaks, 100);
  const sealed = [];
  const parser = new FrameParser({ onSeal: (r) => sealed.push(r) });
  parser.write(frame);
  assert.equal(sealed.length, 1);
  const rec = sealed[0];
  assert.equal(rec.seq, 1234);
  assert.equal(rec.count, PEAK_COUNT);
  assert.equal(rec.byteLength, frameLength(100));
  assert.deepEqual(rec.peaks, peaks);
  assert.equal(parser.phase, 'idle');
});

test('严格逐字节喂入结果与整帧一致', () => {
  const peaks = samplePeaks(99);
  const frame = buildFrame(4242, peaks, 37);
  const sealed = [];
  const parser = new FrameParser({ onSeal: (r) => sealed.push(r) });
  for (const b of frame) parser.write(Buffer.from([b]));
  assert.equal(sealed.length, 1);
  assert.deepEqual(sealed[0].peaks, peaks);
});

test('任意随机分包（含单字节）均可正确签结', () => {
  const peaks = samplePeaks(2024);
  const frame = buildFrame(77, peaks, 500);
  for (let trial = 0; trial < 20; trial++) {
    const sealed = [];
    const parser = new FrameParser({ onSeal: (r) => sealed.push(r) });
    let pos = 0;
    let seed = trial * 131 + 17;
    while (pos < frame.length) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      const n = 1 + (seed % 64);
      parser.write(frame.subarray(pos, Math.min(frame.length, pos + n)));
      pos += n;
    }
    assert.equal(sealed.length, 1, `trial ${trial} 未签结`);
    assert.deepEqual(sealed[0].peaks, peaks);
  }
});

test('尾标只到一半时处于稳定半尾标暂读态，补齐后才签结', () => {
  const peaks = samplePeaks(3);
  const frame = buildFrame(9, peaks, 8);
  const sealed = [];
  const parser = new FrameParser({ onSeal: (r) => sealed.push(r) });
  const half = frame.length - TAIL_MARK.length + TAIL_HALF;
  parser.write(frame.subarray(0, half));
  const snap = parser.snapshot();
  assert.equal(snap.phase, 'tail');
  assert.equal(snap.halfTail, true);
  assert.equal(snap.tailGot, TAIL_HALF);
  assert.equal(snap.tailExpected, TAIL_MARK.length);
  assert.equal(snap.peaksReady, true);
  assert.deepEqual(snap.peaks, peaks); // 暂读已是完整 64 峰
  assert.equal(sealed.length, 0); // 尾标未齐不得签结

  parser.write(frame.subarray(half));
  assert.equal(sealed.length, 1);
  assert.equal(sealed[0].seq, 9);
});

test('CRC 损坏：残帧丢弃并能重新搜帧，后续完好帧照常签结', () => {
  const f0 = buildFrame(0, samplePeaks(4), 4);
  const f1 = buildFrame(1, samplePeaks(5), 4);
  const f2 = buildFrame(2, samplePeaks(6), 4);
  const corrupt = Buffer.from(f1);
  corrupt[30] ^= 0xff; // 翻转峰区字节，CRC 必失败
  const sealed = [];
  const errors = [];
  const parser = new FrameParser({
    onSeal: (r) => sealed.push(r),
    onError: (e) => errors.push(e),
  });
  parser.write(Buffer.concat([f0, corrupt, f2]));
  assert.equal(errors.length, 1);
  assert.equal(parser.corruptions, 1);
  assert.deepEqual(sealed.map((r) => r.seq), [0, 2]);
  assert.deepEqual(sealed[1].peaks, samplePeaks(6));
});

test('尾标损坏：报错并重新搜帧', () => {
  const frame = buildFrame(11, samplePeaks(), 0);
  const bad = Buffer.from(frame);
  bad[bad.length - 1] ^= 0x01;
  const errors = [];
  const sealed = [];
  const parser = new FrameParser({
    onSeal: (r) => sealed.push(r),
    onError: (e) => errors.push(e),
  });
  parser.write(bad);
  assert.equal(sealed.length, 0);
  assert.ok(errors.some((e) => e.message.includes('尾标')));
});

test('帧间噪声字节被跳过，不影响后续帧', () => {
  const frame = buildFrame(31, samplePeaks(12), 16);
  const noise = Buffer.from([0x00, 0x11, 0xff, MAGIC[0] ^ 0x01, 0x42]);
  const sealed = [];
  const parser = new FrameParser({ onSeal: (r) => sealed.push(r) });
  parser.write(Buffer.concat([noise, frame]));
  assert.equal(sealed.length, 1);
  assert.equal(sealed[0].seq, 31);
});

test('连续多帧流：序号与峰全部按序还原', () => {
  const sealed = [];
  const parser = new FrameParser({ onSeal: (r) => sealed.push(r) });
  const stream = [];
  for (let seq = 100; seq < 106; seq++) {
    const f = buildFrame(seq, samplePeaks(seq), seq % 30);
    stream.push(f);
  }
  parser.write(Buffer.concat(stream));
  assert.equal(sealed.length, 6);
  assert.deepEqual(sealed.map((r) => r.seq), [100, 101, 102, 103, 104, 105]);
  for (const rec of sealed) assert.equal(rec.peaks.length, PEAK_COUNT);
});

test('逐字节交错流：按来源管分流后各自独立签结', () => {
  const nextSeq = { A: TUBE_BASE_SEQ.A, B: TUBE_BASE_SEQ.B };
  const pair = makePair(0, true, nextSeq);
  const out = {
    A: new FrameParser({ onSeal: (r) => pair.resultsA?.push(r) }),
    B: new FrameParser({ onSeal: (r) => pair.resultsB?.push(r) }),
  };
  pair.resultsA = [];
  pair.resultsB = [];
  const mixed = interleaveBytes(pair.tapeA, pair.tapeB);
  for (const item of mixed) {
    out[item.tube].write(item.byte);
  }
  assert.equal(pair.resultsA.length, 1);
  assert.equal(pair.resultsB.length, 1);
  assert.deepEqual(pair.resultsA[0].peaks, pair.tapeA.peaks);
  assert.deepEqual(pair.resultsB[0].peaks, pair.tapeB.peaks);
  assert.equal(pair.resultsA[0].seq, pair.tapeA.seq);
  assert.equal(pair.resultsB[0].seq, pair.tapeB.seq);
});

test('交换收尾先后：短带管先签结，长带管仍停在半个尾标', () => {
  const nextSeq = { A: TUBE_BASE_SEQ.A, B: TUBE_BASE_SEQ.B };
  const pair = makePair(0, true, nextSeq); // swap=true -> A 长 B 短
  assert.equal(pair.firstSeal, 'B');
  const parsers = { A: null, B: null };
  const sealed = { A: [], B: [] };
  parsers.A = new FrameParser({ onSeal: (r) => sealed.A.push(r) });
  parsers.B = new FrameParser({ onSeal: (r) => sealed.B.push(r) });

  const mixed = interleaveBytes(pair.tapeA, pair.tapeB);
  const longTube = 'A';
  const tailStart = pair.tapeA.frame.length - TAIL_MARK.length;
  const cutAt = tailStart + TAIL_HALF;
  let sent = { A: 0, B: 0 };
  for (const item of mixed) {
    parsers[item.tube].write(item.byte);
    sent[item.tube]++;
    if (sent[longTube] === cutAt) break;
  }
  // B 管（短带）已收全并完工
  assert.equal(sealed.B.length, 1);
  assert.deepEqual(sealed.B[0].peaks, pair.tapeB.peaks);
  // A 管只到半个尾标，仍为暂读
  const snapA = parsers.A.snapshot();
  assert.equal(snapA.halfTail, true);
  assert.equal(snapA.tailGot, TAIL_HALF);
  assert.equal(sealed.A.length, 0);
  assert.deepEqual(snapA.peaks, pair.tapeA.peaks);
});

test('完工记录不可变：签结后再喂噪声不改变既有读数', () => {
  const peaks = samplePeaks(71);
  const frame = buildFrame(555, peaks, 12);
  const sealed = [];
  const parser = new FrameParser({ onSeal: (r) => sealed.push(r) });
  parser.write(frame);
  const frozen = sealed[0].peaks.slice();
  parser.write(Buffer.from([0x99, 0x88, 0x77, MAGIC[0]]));
  assert.deepEqual(sealed[0].peaks, frozen);
});

test('crc32 自洽：构造帧内嵌 CRC 可被独立复核', () => {
  const frame = buildFrame(1, samplePeaks(), 64);
  const dataLen = frame.length - TAIL_MARK.length - 4;
  const want = frame.readUInt32LE(dataLen);
  assert.equal(crc32(frame.subarray(0, dataLen)), want);
});

test('填充长度越界在构造期即被拒绝', async () => {
  assert.throws(() => buildFrame(1, samplePeaks(), 99999));
  const tape = makeTape('A', 0, 1, 0);
  assert.equal(tape.peaks.length, PEAK_COUNT);
});
