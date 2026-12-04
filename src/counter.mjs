// 柜台本地节点：两个柜台可各自装载名单、办理领取/拒收/归还并断连运行，
// 回连时导出同步包交给 CorrectionEngine.syncCounter 分类 reconciliation。
// 该类不引用中心引擎，模拟“柜台离线独立运行”。

import { DomainError } from './domain.mjs';

export class CounterNode {
  /**
   * @param {object} opts
   * @param {{id:string, mode?:'whole-manifest'|'entry', site?:string, name?:string}} opts.desk
   * @param {string} [opts.nodeId]
   */
  constructor({ desk, nodeId = `counter-${desk.id}`, clock = null } = {}) {
    if (!desk?.id) throw new Error('CounterNode 需要 desk.id');
    this.desk = { mode: 'whole-manifest', ...desk };
    this.nodeId = nodeId;
    this.clock = clock;
    this.received = new Map(); // version -> manifest
    this.activeVersion = null;
    this.roster = new Set(); // whole-manifest 当前整份名单
    this.entries = new Map(); // entry 模式 ticket -> entry
    this.enabledVersions = new Set();
    this.actions = []; // 本地动作日志（回连包内容）
    this.localReceipts = [];
    this.seq = 0;
  }

  /** 装载一份名单版本（先收到；是否生效取决于模式与激活） */
  loadManifest(manifest) {
    const key = manifest.version;
    this.received.set(key, { ...manifest });
    return { received: true, desk: this.desk.id, version: manifest.version, kind: 'received' };
  }

  /** 激活已收到的版本 */
  activate(version) {
    const m = this.received.get(version);
    if (!m) throw new DomainError('MANIFEST_NOT_RECEIVED', `柜台 ${this.desk.id} 尚未收到 v${version}`);
    if (this.desk.mode === 'whole-manifest') {
      if (!Array.isArray(m.issued)) {
        throw new DomainError('WHOLE_LIST_REQUIRED',
          `老柜台 ${this.desk.id} 只能一次装整份名单；v${version} 仅含 revoked，无法单独撤回一张`);
      }
      this.activeVersion = version;
      this.roster = new Set(m.issued);
      return { activeVersion: version, roster: [...this.roster] };
    }
    const entries = m.entries ?? (Array.isArray(m.issued) ? m.issued.map((ticket) => ({ ticket, op: 'upsert' })) : []);
    for (const e of entries) {
      const ticket = typeof e === 'string' ? e : e.ticket;
      const op = typeof e === 'string' ? 'upsert' : (e.op ?? 'upsert');
      if (op === 'revoke') this.entries.delete(ticket);
      else this.entries.set(ticket, { ticket, op, version, order: e.order ?? ticket, at: e.at ?? m.at });
    }
    this.enabledVersions.add(version);
    if (this.activeVersion === null) this.activeVersion = version;
    return { activeVersion: version, entries: [...this.entries.values()] };
  }

  _ticketActive(ticket) {
    if (this.desk.mode === 'whole-manifest') return this.roster.has(ticket);
    return this.entries.has(ticket) && this.entries.get(ticket).op === 'upsert';
  }

  _pushAction(action) {
    const generated = `${this.nodeId}-a${++this.seq}`;
    const record = { ...action, clientId: action.clientId ?? generated, desk: this.desk.id };
    this.actions.push(record);
    return record;
  }

  /** 离线办理领取：只认本机已实启名单；成功产生本地收讫 */
  collect({ clientId, ticket, order, item, at, actor = '' }) {
    const ticketId = ticket ?? order;
    if (!this._ticketActive(ticketId)) {
      const action = this._pushAction({
        clientId, kind: 'collect', ticket: ticketId, order: order ?? ticketId, item, at,
        result: 'rejected', reason: 'TICKET_NOT_ON_ACTIVE_LIST',
      });
      return { accepted: false, outcome: 'rejected', action, reason: '票不在本机已启用名单中' };
    }
    const receipt = `LOCAL-RCPT-${this.desk.id}-${clientId ?? this.actions.length + 1}`;
    this.localReceipts.push(receipt);
    const action = this._pushAction({
      clientId, kind: 'collect', ticket: ticketId, order: order ?? ticketId, item, at,
      result: 'done', receiptRef: receipt, actor, finalReceiptWritten: true,
    });
    return { accepted: true, outcome: 'collected', action, localReceipt: receipt };
  }

  /** 柜台主动拒绝（重复扫描、实物不在柜等）——被拒事实也要回连保留 */
  reject({ clientId, kind = 'collect', ticket, order, item, at, reason }) {
    const action = this._pushAction({
      clientId, kind, ticket: ticket ?? order, order: order ?? ticket, item, at,
      result: 'rejected', reason: reason ?? 'COUNTER_REJECTED',
    });
    return { accepted: false, outcome: 'rejected', action };
  }

  /**
   * 办理了动作但最终回执没有写到中心（例如终端写回执前断电/断链）。
   * 本地有事实、中心无最终回执；回连时由 sync 与现场实物记录并案。
   */
  recordWithoutFinalReceipt({ clientId, kind = 'return', ticket, order, item, at, note = '' }) {
    const action = this._pushAction({
      clientId, kind, ticket: ticket ?? order, order: order ?? ticket, item, at,
      result: 'done-no-final-receipt', finalReceiptWritten: false, note,
    });
    return { accepted: true, outcome: 'unreceipted', action };
  }

  /** 收件人归还到柜台（离线登记） */
  returnItem({ clientId, order, item, at, mode = 'self', agent = null, withFinalReceipt = true }) {
    const receipt = withFinalReceipt ? `LOCAL-RCPT-${this.desk.id}-RET-${clientId ?? this.actions.length + 1}` : null;
    if (receipt) this.localReceipts.push(receipt);
    const action = this._pushAction({
      clientId, kind: 'return', ticket: order, order, item, at, mode, agent,
      result: withFinalReceipt ? 'done' : 'done-no-final-receipt',
      finalReceiptWritten: withFinalReceipt, receiptRef: receipt,
    });
    return { accepted: true, outcome: withFinalReceipt ? 'returned' : 'unreceipted', action, localReceipt: receipt };
  }

  /** 导出回连同步包（完整本地动作日志） */
  bundle(syncId = null) {
    return {
      syncId, nodeId: this.nodeId, desk: this.desk.id,
      mode: this.desk.mode, activeVersion: this.activeVersion,
      actions: this.actions.map((a) => ({ ...a })),
    };
  }
}
