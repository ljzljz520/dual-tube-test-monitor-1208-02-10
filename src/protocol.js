'use strict';

// 试验带帧协议（小端序）
//
// 偏移        长度  字段
// 0           4     魔数 0x54 0x55 0x42 0x45 ('TUBE')
// 4           4     本管序号 uint32
// 8           1     标定峰计数 uint8（固定 64）
// 9           2     填充长度 uint16（用于拉开两管收尾先后）
// 11          1     保留
// 12          256   64 个标定峰，每个 int32
// 268         N     填充字节（伪随机，不含尾标串）
// 268+N       4     CRC32（对偏移 0 .. 267+N-1）
// 272+N       4     尾标 0x54 0x41 0x49 0x4C ('TAIL')

export const MAGIC = Buffer.from([0x54, 0x55, 0x42, 0x45]); // TUBE
export const TAIL_MARK = Buffer.from([0x54, 0x41, 0x49, 0x4c]); // TAIL
export const TAIL_HALF = TAIL_MARK.length / 2; // 半个尾标 = 2 字节
export const PEAK_COUNT = 64;
export const HEADER_LEN = 12;
export const PEAKS_LEN = PEAK_COUNT * 4;
export const BODY_PREFIX_LEN = HEADER_LEN + PEAKS_LEN; // 268
export const CRC_LEN = 4;
export const MAX_PAD = 4096;
export const MAX_FRAME_LEN = BODY_PREFIX_LEN + MAX_PAD + CRC_LEN + TAIL_MARK.length;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function frameLength(padLen) {
  return BODY_PREFIX_LEN + padLen + CRC_LEN + TAIL_MARK.length;
}

// 构造一帧试验带。peaks 长度必须为 64。
export function buildFrame(seq, peaks, padLen = 0) {
  if (peaks.length !== PEAK_COUNT) {
    throw new Error(`标定峰必须恰好 ${PEAK_COUNT} 个，收到 ${peaks.length}`);
  }
  if (padLen < 0 || padLen > MAX_PAD) {
    throw new Error(`填充长度越界: ${padLen}`);
  }
  const buf = Buffer.alloc(frameLength(padLen));
  let off = 0;
  MAGIC.copy(buf, off); off += MAGIC.length;
  buf.writeUInt32LE(seq >>> 0, off); off += 4;
  buf.writeUInt8(PEAK_COUNT, off); off += 1;
  buf.writeUInt16LE(padLen, off); off += 2;
  off += 1; // 保留字节
  for (let i = 0; i < PEAK_COUNT; i++) {
    buf.writeInt32LE(peaks[i] | 0, off);
    off += 4;
  }
  // 填充字节伪随机且避开尾标首字节，杜绝填充区伪造尾标
  let seed = (seq * 2654435761) >>> 0;
  for (let i = 0; i < padLen; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    let b = seed & 0xff;
    if (b === TAIL_MARK[0]) b = (b + 1) & 0xff;
    buf[off++] = b;
  }
  buf.writeUInt32LE(crc32(buf.subarray(0, off)), off); off += CRC_LEN;
  TAIL_MARK.copy(buf, off);
  return buf;
}

// 逐字节帧解析状态机。任意切分的字节流均可喂入；
// 尾标按字节收齐，“只到半个尾标”是稳定可见的中间态。
//   phase: idle（帧间/滑动搜帧） | frame（魔数已齐..CRC） | tail（收尾标中）
export class FrameParser {
  constructor({ onSeal, onError } = {}) {
    this.onSeal = onSeal ?? (() => {});
    this.onError = onError ?? (() => {});
    this._buf = Buffer.alloc(MAX_FRAME_LEN);
    this.phase = 'idle';
    this._magicGot = 0;
    this._cursor = 0;
    this._seq = null;
    this._count = 0;
    this._padLen = 0;
    this._dataLen = 0;
    this.tailGot = 0;
    this.totalBytes = 0;
    this.corruptions = 0;
  }

  reset() {
    this.phase = 'idle';
    this._magicGot = 0;
    this._cursor = 0;
    this._seq = null;
    this._count = 0;
    this._padLen = 0;
    this._dataLen = 0;
    this.tailGot = 0;
  }

  write(chunk, receivedAt) {
    for (let i = 0; i < chunk.length; i++) {
      this._byte(chunk[i], receivedAt);
    }
  }

  _startFrame() {
    this._cursor = 0;
    MAGIC.copy(this._buf, 0);
    this._cursor = MAGIC.length;
    this.phase = 'frame';
    this._seq = null;
    this._count = 0;
    this._padLen = 0;
    this._dataLen = 0;
    this.tailGot = 0;
  }

  // 滑动匹配 4 字节魔数；支持重叠匹配（新首字节即时重试）
  _matchMagic(b) {
    if (b === MAGIC[this._magicGot]) {
      this._magicGot++;
      if (this._magicGot === MAGIC.length) {
        this._magicGot = 0;
        this._startFrame();
      }
    } else if (b === MAGIC[0]) {
      this._magicGot = 1;
    } else {
      this._magicGot = 0;
    }
  }

  _byte(b, receivedAt) {
    this.totalBytes++;

    if (this.phase === 'idle') {
      this._matchMagic(b);
      return;
    }

    if (this.phase === 'tail') {
      if (b === TAIL_MARK[this.tailGot]) {
        this.tailGot++;
        if (this.tailGot === TAIL_MARK.length) this._seal(receivedAt);
      } else {
        this.corruptions++;
        this.onError(new Error('尾标不匹配，丢弃残帧并重新搜帧'));
        this.reset();
        this._matchMagic(b);
      }
      return;
    }

    // phase === 'frame'：累积数据区与 CRC
    this._buf[this._cursor++] = b;
    const n = this._cursor;

    if (n === 8) this._seq = this._buf.readUInt32LE(4);
    if (n === HEADER_LEN) {
      this._count = this._buf.readUInt8(8);
      this._padLen = this._buf.readUInt16LE(9);
      if (this._padLen > MAX_PAD) {
        this.corruptions++;
        this.onError(new Error(`填充长度越界 seq=${this._seq ?? '?'}`));
        this.reset();
        this._matchMagic(b);
        return;
      }
      this._dataLen = BODY_PREFIX_LEN + this._padLen;
    }
    if (this._dataLen > 0 && n === this._dataLen + CRC_LEN) {
      const wantCrc = this._buf.readUInt32LE(this._dataLen);
      const gotCrc = crc32(this._buf.subarray(0, this._dataLen));
      if (gotCrc !== wantCrc) {
        this.corruptions++;
        this.onError(new Error(`CRC 校验失败 seq=${this._seq ?? '?'}`));
        this.reset();
        this._matchMagic(b);
        return;
      }
      this.phase = 'tail';
      this.tailGot = 0;
    }
  }

  _seal(receivedAt) {
    const peaks = new Array(PEAK_COUNT);
    for (let i = 0; i < PEAK_COUNT; i++) {
      peaks[i] = this._buf.readInt32LE(HEADER_LEN + i * 4);
    }
    const record = {
      seq: this._seq,
      count: this._count,
      peaks,
      padLen: this._padLen,
      byteLength: frameLength(this._padLen),
      receivedAt: receivedAt ?? 0,
      sealedAt: Date.now(),
    };
    if (this._count !== PEAK_COUNT) record.flags = ['COUNT_MISMATCH'];
    this.onSeal(record);
    this.reset();
  }

  // 当前暂读快照（尾标未齐时仍可见，含半个尾标态）
  snapshot() {
    const peaksReady = this._cursor >= BODY_PREFIX_LEN && this.phase !== 'idle';
    const peaks = new Array(PEAK_COUNT);
    if (peaksReady) {
      for (let i = 0; i < PEAK_COUNT; i++) {
        peaks[i] = this._buf.readInt32LE(HEADER_LEN + i * 4);
      }
    } else {
      peaks.fill(0);
    }
    return {
      phase: this.phase,
      seq: this._seq,
      count: this._count,
      peaks,
      peaksReady,
      tailGot: this.phase === 'tail' ? this.tailGot : 0,
      tailExpected: TAIL_MARK.length,
      halfTail: this.phase === 'tail' && this.tailGot < TAIL_MARK.length,
      cursor: this._cursor,
      dataLen: this._dataLen,
      totalBytes: this.totalBytes,
      corruptions: this.corruptions,
    };
  }
}
