'use strict';

import { EventEmitter } from 'node:events';
import { detectRupture } from './detect.js';

// 质检抽查助手：只接收“已签结完工”的试验记录，提出破裂峰候选；
// 质检员对候选勾选(approve)或拒签(reject)；只有勾选候选才生成抽查单。
//
// 幂等不变量：
//   1) 同一管同一序号的记录重复进入不重复立候选；
//   2) 抽查单以候选 id 为确定性键，重复签发 / 重开代办都不会多发。

export const CANDIDATE_STATUS = {
  PENDING: 'pending',     // 待质检员处理
  APPROVED: 'approved',  // 已勾选，待发单
  REJECTED: 'rejected',   // 已拒签，不发单
  ISSUED: 'issued',       // 已发抽查单
};

export function candidateIdOf(record, hit) {
  return `QC-${record.tube}-${record.seq}-P${hit.index}`;
}

export function recordKeyOf(record) {
  return `${record.tube}:${record.seq}`;
}

export class QcAssistant extends EventEmitter {
  constructor({ now = () => Date.now(), detect = detectRupture } = {}) {
    super();
    this._now = now;
    this._detect = detect;
    /** @type {Map<string, object>} 候选 id -> 候选 */
    this.candidates = new Map();
    /** @type {Map<string, object>} 候选 id -> 抽查单（确定性键） */
    this.orders = new Map();
    /** @type {Map<string, string|null>} 记录键 -> 候选 id（null=无破裂峰） */
    this.recordIndex = new Map();
    this.orderSerial = 0;
    this.reopenCount = 0;
    this.lastCheckpoint = null;
    this.readySamples = [];
  }

  // 摄入一条已完工记录。worker 签结信封的管别在 meta.tube（记录体本身不含 tube）；
  // meta.enteredAt 可传入记录段进入时刻用于就绪时延度量。
  // 返回候选对象（无破裂峰或重复记录时返回 null / 既有候选）。
  ingestRecord(record, meta = {}) {
    if (!record || record.seq == null || !Array.isArray(record.peaks)) {
      return null;
    }
    const tube = record.tube ?? meta.tube;
    if (tube !== 'A' && tube !== 'B') return null;
    const key = `${tube}:${record.seq}`;
    if (this.recordIndex.has(key)) {
      const id = this.recordIndex.get(key);
      return id ? this.candidates.get(id) ?? null : null;
    }

    const enteredAt = meta.enteredAt ?? record.receivedAt ?? this._now();
    const hit = this._detect(record.peaks);
    this.recordIndex.set(key, null);
    if (!hit) {
      this.emit('record', { key, eligible: false });
      return null;
    }

    const id = candidateIdOf({ tube, seq: record.seq }, hit);
    const readyAt = this._now();
    const readyMs = Math.max(0, readyAt - enteredAt);
    const candidate = {
      id,
      recordKey: key,
      tube,
      seq: record.seq,
      tapeIndex: meta.tapeIndex ?? null,
      ruptureIndex: hit.index,
      ruptureValue: hit.value,
      z: hit.z,
      jump: hit.jump,
      status: CANDIDATE_STATUS.PENDING,
      decision: null,
      inspector: null,
      decidedAt: null,
      detectedAt: record.sealedAt ?? readyAt,
      sealedAt: record.sealedAt ?? null,
      enteredAt,
      readyAt,
      readyMs,
      byteLength: record.byteLength ?? null,
      // 冻结原峰快照：候选回看曲线与抽查单回看原峰都不依赖后续流
      peaks: record.peaks.slice(),
      orderId: null,
      createdAt: readyAt,
    };
    this.recordIndex.set(key, id);
    this.candidates.set(id, candidate);
    this.readySamples.push(readyMs);
    this.emit('candidate', candidate);
    return candidate;
  }

  getCandidate(id) {
    return this.candidates.get(id) ?? null;
  }

  getOrder(id) {
    if (this.orders.has(id)) return this.orders.get(id); // 候选 id 键
    for (const order of this.orders.values()) {
      if (order.id === id || order.orderNo === id || order.candidateId === id) return order;
    }
    return null;
  }

  // 质检员裁决：decision = 'approve'（勾选）| 'reject'（拒签）
  decide(id, decision, { inspector = '质检员' } = {}) {
    const candidate = this.candidates.get(id);
    if (!candidate) {
      const err = new Error(`候选不存在: ${id}`);
      err.code = 'QC_CANDIDATE_NOT_FOUND';
      throw err;
    }
    if (candidate.orderId) {
      const err = new Error(`候选 ${id} 已签发抽查单 ${candidate.orderId}，裁决锁定`);
      err.code = 'QC_ALREADY_ISSUED';
      throw err;
    }
    if (decision !== 'approve' && decision !== 'reject') {
      const err = new Error(`非法裁决: ${decision}（仅支持 approve/reject）`);
      err.code = 'QC_BAD_DECISION';
      throw err;
    }
    candidate.status = decision === 'approve'
      ? CANDIDATE_STATUS.APPROVED
      : CANDIDATE_STATUS.REJECTED;
    candidate.decision = decision;
    candidate.inspector = inspector;
    candidate.decidedAt = this._now();
    this.emit('decision', {
      id,
      recordKey: candidate.recordKey,
      status: candidate.status,
      decision,
      inspector,
      at: candidate.decidedAt,
    });
    return this.toCandidateDTO(candidate);
  }

  check(id, opts) {
    return this.decide(id, 'approve', opts);
  }

  reject(id, opts) {
    return this.decide(id, 'reject', opts);
  }

  // 仅为“已勾选且尚未发单”的候选生成抽查单；重复调用只返回既有单。
  issueOrders({ issuedBy = '质检抽查助手' } = {}) {
    const created = [];
    for (const candidate of this.candidates.values()) {
      if (candidate.status !== CANDIDATE_STATUS.APPROVED) continue;
      let order = this.orders.get(candidate.id);
      if (order) continue;
      this.orderSerial += 1;
      order = {
        id: `SO-${candidate.id}`, // 确定性单号：重开/重发指向同一张单
        orderNo: `QC-SAMPLE-${String(this.orderSerial).padStart(4, '0')}`,
        serial: this.orderSerial,
        candidateId: candidate.id,
        tube: candidate.tube,
        seq: candidate.seq,
        recordKey: candidate.recordKey,
        ruptureIndex: candidate.ruptureIndex,
        ruptureValue: candidate.ruptureValue,
        z: candidate.z,
        peaks: candidate.peaks.slice(), // 相应原峰冻结在单内，可直接回看
        status: 'issued',
        issuedBy,
        issuedAt: this._now(),
      };
      this.orders.set(candidate.id, order);
      candidate.orderId = order.id;
      candidate.status = CANDIDATE_STATUS.ISSUED;
      this.emit('order', order);
      created.push(order);
    }
    const orders = this.listOrders();
    this.emit('issue', { createdCount: created.length, total: orders.length });
    return { orders, created };
  }

  // 重开代办：只重新铺开当前待办台账，不重跑检测、不补签任何抽查单。
  reopenTodo() {
    this.reopenCount += 1;
    const at = this._now();
    this.emit('reopen', { reopenCount: this.reopenCount, at });
    return this.snapshotDTO();
  }

  reset() {
    this.candidates.clear();
    this.orders.clear();
    this.recordIndex.clear();
    this.orderSerial = 0;
    this.reopenCount = 0;
    this.lastCheckpoint = null;
    this.readySamples = [];
    this.emit('reset');
  }

  stats() {
    const s = {
      recordsIngested: this.recordIndex.size,
      candidates: this.candidates.size,
      pending: 0,
      approved: 0,
      rejected: 0,
      issued: 0,
      orders: this.orders.size,
      reopenCount: this.reopenCount,
    };
    for (const c of this.candidates.values()) {
      if (c.status === CANDIDATE_STATUS.PENDING) s.pending++;
      else if (c.status === CANDIDATE_STATUS.APPROVED) s.approved++;
      else if (c.status === CANDIDATE_STATUS.REJECTED) s.rejected++;
      else if (c.status === CANDIDATE_STATUS.ISSUED) s.issued++;
    }
    return s;
  }

  listCandidates() {
    return [...this.candidates.values()]
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((c) => this.toCandidateDTO(c));
  }

  listOrders() {
    return [...this.orders.values()]
      .sort((a, b) => a.serial - b.serial)
      .map((o) => this.toOrderDTO(o));
  }

  toCandidateDTO(c, { withPeaks = false } = {}) {
    const dto = {
      id: c.id,
      recordKey: c.recordKey,
      tube: c.tube,
      seq: c.seq,
      tapeIndex: c.tapeIndex,
      ruptureIndex: c.ruptureIndex,
      ruptureValue: c.ruptureValue,
      z: c.z,
      jump: c.jump,
      status: c.status,
      decision: c.decision,
      inspector: c.inspector,
      decidedAt: c.decidedAt,
      detectedAt: c.detectedAt,
      sealedAt: c.sealedAt,
      enteredAt: c.enteredAt,
      readyAt: c.readyAt,
      readyMs: c.readyMs,
      byteLength: c.byteLength,
      orderId: c.orderId,
      createdAt: c.createdAt,
    };
    if (withPeaks) dto.peaks = c.peaks.slice();
    return dto;
  }

  toOrderDTO(o, { withPeaks = true } = {}) {
    const dto = {
      id: o.id,
      orderNo: o.orderNo,
      serial: o.serial,
      candidateId: o.candidateId,
      tube: o.tube,
      seq: o.seq,
      recordKey: o.recordKey,
      ruptureIndex: o.ruptureIndex,
      ruptureValue: o.ruptureValue,
      z: o.z,
      status: o.status,
      issuedBy: o.issuedBy,
      issuedAt: o.issuedAt,
    };
    if (withPeaks) dto.peaks = o.peaks.slice();
    return dto;
  }

  snapshotDTO() {
    return {
      stats: this.stats(),
      candidates: this.listCandidates(),
      orders: this.listOrders(),
      reopenCount: this.reopenCount,
      checkpoint: this.lastCheckpoint ?? null,
    };
  }
}
