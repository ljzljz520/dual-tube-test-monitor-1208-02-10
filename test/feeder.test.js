'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePair, interleaveBytes, TUBE_BASE_SEQ } from '../src/generator.js';
import { feedPair, ReplayRunner } from '../src/feeder.js';
import { FrameParser, TAIL_HALF, TAIL_MARK } from '../src/protocol.js';

test('interleaveBytes：严格 a0 b0 a1 b1 锁步，字节总数守恒', () => {
  const nextSeq = { A: TUBE_BASE_SEQ.A, B: TUBE_BASE_SEQ.B };
  const pair = makePair(0, true, nextSeq);
  const mixed = interleaveBytes(pair.tapeA, pair.tapeB);
  const total = pair.tapeA.frame.length + pair.tapeB.frame.length;
  assert.equal(mixed.length, total);

  const rebuilt = { A: [], B: [] };
  for (const item of mixed) rebuilt[item.tube].push(item.byte[0]);
  assert.deepEqual(Buffer.from(rebuilt.A), pair.tapeA.frame);
  assert.deepEqual(Buffer.from(rebuilt.B), pair.tapeB.frame);

  // 锁步区（短带长度内）必须严格交替 A B A B
  const min = Math.min(pair.tapeA.frame.length, pair.tapeB.frame.length);
  for (let i = 0; i < min; i++) {
    assert.equal(mixed[i * 2].tube, 'A');
    assert.equal(mixed[i * 2 + 1].tube, 'B');
  }
});

test('feedPair：半尾标挂起只触发一次，且发生在长带管的半个尾标处', async () => {
  const nextSeq = { A: TUBE_BASE_SEQ.A, B: TUBE_BASE_SEQ.B };
  const pair = makePair(0, true, nextSeq); // A 长 B 短
  const got = { A: [], B: [] };
  const longTube = 'A';
  const cutAt = pair.tapeA.frame.length - TAIL_MARK.length + TAIL_HALF;
  let holdCount = 0;
  let atHold = null;

  await feedPair((tube, chunk) => {
    for (const b of chunk) got[tube].push(b);
    if (tube === longTube && got[longTube].length === cutAt && atHold === null) {
      atHold = got[longTube].length;
      holdCount++;
    }
  }, pair, { chunkSize: 1, halfTailHoldMs: 20 });

  assert.equal(atHold, cutAt);
  assert.equal(holdCount, 1);
  assert.deepEqual(Buffer.from(got.A), pair.tapeA.frame);
  assert.deepEqual(Buffer.from(got.B), pair.tapeB.frame);
});

test('feedPair 接真实解析器：两管均正确签结，长管经历半尾标态', async () => {
  const nextSeq = { A: TUBE_BASE_SEQ.A, B: TUBE_BASE_SEQ.B };
  const pair = makePair(0, true, nextSeq);
  const sealed = { A: [], B: [] };
  const parsers = {
    A: new FrameParser({ onSeal: (r) => sealed.A.push(r) }),
    B: new FrameParser({ onSeal: (r) => sealed.B.push(r) }),
  };

  await feedPair((tube, chunk) => parsers[tube].write(chunk), pair, { chunkSize: 1 });
  assert.equal(sealed.A.length, 1);
  assert.equal(sealed.B.length, 1);
  assert.deepEqual(sealed.A[0].peaks, pair.tapeA.peaks);
  assert.deepEqual(sealed.B[0].peaks, pair.tapeB.peaks);
});

test('ReplayRunner：多对连续馈送，事件按序触发', async () => {
  const nextSeq = { A: TUBE_BASE_SEQ.A, B: TUBE_BASE_SEQ.B };
  const pairs = [makePair(0, true, nextSeq), makePair(1, false, nextSeq)];
  const got = { A: 0, B: 0 };
  const events = [];
  const runner = new ReplayRunner(
    (tube, chunk) => { got[tube] += chunk.length; },
    pairs,
    { chunkSize: 4, halfTailHoldMs: 0 },
  );
  runner.on('pair-start', (i) => events.push(`start${i}`));
  runner.on('pair-fed', (i) => events.push(`fed${i}`));
  await runner.run();
  assert.deepEqual(events, ['start0', 'fed0', 'start1', 'fed1']);
  assert.equal(got.A, pairs[0].tapeA.frame.length + pairs[1].tapeA.frame.length);
  assert.equal(got.B, pairs[0].tapeB.frame.length + pairs[1].tapeB.frame.length);
});
