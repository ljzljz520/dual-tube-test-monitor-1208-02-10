'use strict';

import { EventEmitter } from 'node:events';
import { interleaveBytes } from './generator.js';
import { TAIL_MARK, TAIL_HALF } from './protocol.js';

// 把一对试验带逐字节锁步交错，分别投递到两个管的输入口。
// chunkSize=1 即严格逐字节；基准模式可加大以模拟真实分包。
export async function feedPair(workerSend, pair, {
  chunkSize = 1,
  halfTailHoldMs = 0,
  signal = null,
} = {}) {
  const stream = interleaveBytes(pair.tapeA, pair.tapeB);
  const pending = { A: [], B: [] };
  const lengths = { A: pair.tapeA.frame.length, B: pair.tapeB.frame.length };
  const sent = { A: 0, B: 0 };
  let held = false;
  let resumeFn = null;

  const flush = (tube) => {
    const bytes = pending[tube];
    if (bytes.length === 0) return;
    const chunk = Buffer.concat(bytes, bytes.length);
    pending[tube] = [];
    workerSend(tube, chunk, Date.now());
  };

  const maybeHold = (tube) => {
    if (halfTailHoldMs <= 0) return false;
    // 该管已把数据区与 CRC 全部送出，只剩尾标；尾标发到一半时挂起
    const tailStart = lengths[tube] - TAIL_MARK.length;
    if (sent[tube] === tailStart + TAIL_HALF) return true;
    return false;
  };

  for (const item of stream) {
    if (signal?.aborted) break;
    const tube = item.tube;
    pending[tube].push(item.byte);
    sent[tube]++;

    if (!held && maybeHold(tube)) {
      flush('A');
      flush('B');
      held = true;
      await new Promise((resolve) => {
        resumeFn = resolve;
        setTimeout(resolve, halfTailHoldMs);
      });
      held = false;
    }

    if (pending[tube].length >= chunkSize) flush(tube);
  }
  flush('A');
  flush('B');
  return {
    held,
    resume: () => resumeFn && resumeFn(),
  };
}

// 连续重放多对：每对按 swap 标志交换收尾先后；可挂事件监听签结。
export class ReplayRunner extends EventEmitter {
  constructor(workerSend, pairs, opts = {}) {
    super();
    this.workerSend = workerSend;
    this.pairs = pairs;
    this.opts = opts;
  }

  async run() {
    for (let i = 0; i < this.pairs.length; i++) {
      const pair = this.pairs[i];
      this.emit('pair-start', i, pair);
      await feedPair(this.workerSend, pair, this.opts);
      this.emit('pair-fed', i, pair);
    }
  }
}

export { TAIL_MARK, TAIL_HALF };
