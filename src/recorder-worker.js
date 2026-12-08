'use strict';

import { parentPort } from 'node:worker_threads';
import { FrameParser, TAIL_MARK } from './protocol.js';

// 单管记录台：一个 worker 线程专管一条试验管，
// 持有该管独立的序号流、解析状态机与完工记录库。
const tube = process.env.TUBE_ID;
if (tube !== 'A' && tube !== 'B') {
  throw new Error(`worker 缺少合法 TUBE_ID: ${tube}`);
}

const records = new Map();
let sealedCount = 0;
let lastReceivedAt = 0;
let quiet = false;
let lastProgressAt = 0;

const parser = new FrameParser({
  onSeal: (record) => {
    const workerSealAt = Date.now();
    record.internalMs = lastReceivedAt ? workerSealAt - lastReceivedAt : 0;
    record.workerSealAt = workerSealAt;
    records.set(record.seq, record);
    sealedCount++;
    parentPort.postMessage({ type: 'sealed', tube, record });
  },
  onError: (err) => {
    parentPort.postMessage({ type: 'error', tube, message: err.message });
  },
});

function postProgress() {
  if (quiet) return;
  const now = Date.now();
  if (now - lastProgressAt < 16) return; // 约 60fps 节流
  lastProgressAt = now;
  parentPort.postMessage({
    type: 'progress',
    tube,
    snapshot: parser.snapshot(),
    sealedCount,
  });
}

parentPort.on('message', (msg) => {
  switch (msg.type) {
    case 'feed': {
      lastReceivedAt = msg.receivedAt;
      parser.write(msg.chunk, msg.receivedAt);
      postProgress();
      return;
    }
    case 'snapshot': {
      parentPort.postMessage({
        type: 'state',
        tube,
        state: {
          tube,
          snapshot: parser.snapshot(),
          sealedCount,
          recordSeqs: [...records.keys()],
        },
        reqId: msg.reqId,
      });
      return;
    }
    case 'get-record': {
      parentPort.postMessage({
        type: 'record',
        tube,
        seq: msg.seq,
        record: records.get(msg.seq) ?? null,
        reqId: msg.reqId,
      });
      return;
    }
    case 'set-quiet': {
      quiet = msg.value;
      return;
    }
    case 'reset': {
      parser.reset();
      records.clear();
      sealedCount = 0;
      lastReceivedAt = 0;
      parentPort.postMessage({ type: 'reset-done', tube, reqId: msg.reqId });
      return;
    }
  }
});

parentPort.postMessage({ type: 'ready', tube, tailLen: TAIL_MARK.length });
