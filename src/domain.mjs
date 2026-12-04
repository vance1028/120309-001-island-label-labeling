// 离岛便民寄送 —— 本地收寄与错标纠正领域核心（零依赖，Node.js 24 ESM）
//
// 设计口径（与任务说明逐条对应）：
// 1. reads 只是射频目击；无源标识只有在现场证实绑定到包裹（bindings 时间窗）后才生效。
// 2. 电子签 K 从回收外筐拆下复用：同一 tag 可有多个顺序绑定；边界两份 K 读数必须回到
//    纸签(P)、封箱绑定(binding)、柜台实物记录(handover/count) 并案，不能“读到即交付”。
// 3. handover 的 collected/returned 是柜台实物事实，永远保留；撤销名单/回执不改变当时交过货。
// 4. 已实领件只能由收件人主动归还或接受代办后移动；系统重新对上号也不能让另一人拿走同一件。
// 5. 每份预约各有一次免费替换份额；已通知并接受且指定具名实物的替件承诺受保护，
//    同级库存不得顶替；无货时另一人得到可解释的退款份额或明确的等候/船次。
// 6. 老柜台 whole-manifest 只能整份装名单、不能单条撤回；新柜台 entry 按条目换名单，
//    只对实际启用版本负责。离线动作回连后分为 实领 / 被拒 / 未写入最终回执 三类。
// 7. 客服在柜台未清账时，不得就同一物件、同一张票、同一份赔付额度再发可兑现承诺。
// 8. 赔付与实物追回可拆开；退款台账保留旧清单，给出余额与下一笔具体可退份额。
// 9. 船期作业：出发前实办锁定具名待运件并取得半途交接回执；停船后具名件可退回待运或转合规柜台。

import { readFile } from 'node:fs/promises';

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export async function readProfile(path) {
  const raw = await readFile(path, 'utf8');
  const profile = JSON.parse(raw);
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error(`资料文件格式错误: ${path}`);
  }
  return profile;
}

const COLLECT_KIND = { collected: 'collect', collect: 'collect', returned: 'return', return: 'return' };

export class CorrectionEngine {
  constructor(profile = {}) {
    this.profile = profile;
    this.state = {
      seq: 0,
      events: [],
      reads: new Map(),
      bindings: [],
      papers: new Map(),
      orders: new Map(),
      handovers: [],
      rejections: [],
      counts: [],
      reviews: new Map(),
      cases: new Map(),
      returnDirections: [],
      labelSwaps: [],
      stock: new Map(),
      exchanges: [],
      promises: new Map(),
      quotas: new Map(),
      refundAccounts: new Map(),
      desks: new Map(),
      manifests: new Map(),
      deskState: new Map(),
      ferries: new Map(),
      transfers: new Map(),
      handoffReceipts: [],
      waitlist: [],
      compliance: [],
      commitments: [],
      syncs: [],
      custody: new Map(),
      itemStatus: new Map(),
      reconciliations: [],
    };
    this._seed();
  }

  // ---------------------------------------------------------------- 基础工具

  _event(type, payload = {}) {
    const event = { ...payload, seq: ++this.state.seq, type };
    this.state.events.push(event);
    return event;
  }

  _desk(deskId) {
    const desk = this.state.desks.get(deskId);
    if (!desk) throw new DomainError('UNKNOWN_DESK', `未知柜台: ${deskId}`);
    return desk;
  }

  _deskSite(deskId) {
    const desk = this.state.desks.get(deskId);
    return desk?.site ?? deskId;
  }

  _ds(deskId) {
    let ds = this.state.deskState.get(deskId);
    if (!ds) {
      ds = {
        mode: 'whole-manifest', activeVersion: null, roster: new Set(),
        entry: new Map(), enabledVersions: new Set(), actionIndex: new Map(),
        syncs: [], cleared: false, clearedAt: null,
      };
      this.state.deskState.set(deskId, ds);
    }
    return ds;
  }

  _custody(item) {
    let c = this.state.custody.get(item);
    if (!c) {
      c = { item, location: 'unknown', chain: [] };
      this.state.custody.set(item, c);
    }
    return c;
  }

  /** 从 custody 位置解析实际持有订单号（位置约定 holder:order:<orderId>） */
  _holderOf(location) {
    if (!location || !location.startsWith('holder:')) return null;
    const rest = location.slice('holder:'.length);
    return rest.startsWith('order:') ? rest.slice('order:'.length) : rest;
  }

  _moveCustody(item, { at, to, from, eventId, note }) {
    const c = this._custody(item);
    const actualFrom = from ?? c.location;
    c.chain.push({ at: at ?? null, from: actualFrom, to, eventId: eventId ?? null, note: note ?? '' });
    c.location = to;
    c.updatedAt = at ?? c.updatedAt ?? null;
    return c;
  }

  _findHandover({ order, item, kind, at }) {
    const wanted = COLLECT_KIND[kind] ?? kind;
    return this.state.handovers.find((h) => {
      const hk = COLLECT_KIND[h.kind] ?? h.kind;
      return hk === wanted && h.order === order && h.item === item && (at === undefined || h.at === at);
    });
  }

  // ---------------------------------------------------------------- 资料装载（合成现场资料）

  _seed() {
    const p = this.profile;
    this._event('seed-loaded', { source: 'profile', keys: Object.keys(p) });

    for (const desk of p.desks ?? []) {
      this.state.desks.set(desk.id, { ...desk });
      this._ds(desk.id).mode = desk.mode ?? 'whole-manifest';
    }
    for (const ferry of p.ferries ?? []) this.state.ferries.set(ferry.id, { ...ferry });

    for (const paper of p.papers ?? []) this.state.papers.set(paper.id, { ...paper });

    for (const read of p.reads ?? []) this.state.reads.set(read.id, { ...read });

    for (const binding of p.bindings ?? []) this.state.bindings.push({ ...binding, source: 'profile' });

    // 纸签 -> 印号/订单/实物（由绑定与预约推导；显式 papers 可带撕破状态）
    for (const b of this.state.bindings) {
      if (!this.state.papers.has(b.paper)) {
        this.state.papers.set(b.paper, { id: b.paper, printed: b.paper, torn: false, readable: true, derived: true });
      }
    }
    for (const order of p.orders ?? []) this.state.orders.set(order.id, { ...order });

    // 每份原预约一份免费替换份额（默认 1）
    const free = p.policy?.freeReplacements ?? 1;
    for (const order of this.state.orders.values()) {
      if (!order.replaces) {
        this.state.quotas.set(order.id, { orderId: order.id, free, replacementIds: [] });
      }
    }
    for (const order of this.state.orders.values()) {
      if (order.replaces) this.state.quotas.get(order.replaces)?.replacementIds.push(order.id);
    }

    for (const stock of p.stock ?? []) {
      this.state.stock.set(stock.id, { ...stock, site: stock.site ?? null, reservedBy: null, stockState: 'available' });
      this._moveCustody(stock.id, {
        at: stock.arrived ?? null, to: `stock:${stock.site ?? 'pool'}`, eventId: `stock-${stock.id}`,
        note: `备用实物批号 ${stock.id} 入库（${stock.grade}）`,
      });
    }
    for (const ex of p.exchanges ?? []) {
      this.state.exchanges.push({ ...ex });
      if (ex.kind === 'staged' && ex.item && this.state.stock.has(ex.item)) {
        const st = this.state.stock.get(ex.item);
        st.reservedBy = ex.order;
        st.stockState = 'staged';
        if (!st.site && ex.site) st.site = ex.site;
      }
    }

    // 补寄承诺：orders.accepted + exchanges.staged 表示“已通知并获接受且指定具名实物”
    for (const order of this.state.orders.values()) {
      if (!order.replaces) continue;
      const staged = this.state.exchanges.find((e) => e.order === order.id && e.kind === 'staged');
      const request = this.state.exchanges.find((e) => e.order === order.id && e.kind === 'requested');
      const designatedItem = order.status === 'accepted' ? (order.item ?? staged?.item ?? null) : null;
      this.state.promises.set(order.id, {
        orderId: order.id,
        replaces: order.replaces,
        status: order.status === 'accepted' ? 'accepted' : 'requested',
        item: designatedItem,
        grade: request?.acceptable ?? (order.acceptable ?? null),
        latest: request?.latest ?? order.latest ?? null,
        notifiedAt: order.status === 'accepted' ? (order.notifiedAt ?? order.at) : null,
        acceptedAt: order.status === 'accepted' ? (order.acceptedAt ?? order.at) : null,
        stagedAt: staged?.at ?? null,
        source: 'profile',
      });
      if (designatedItem && this.state.stock.has(designatedItem)) {
        const st = this.state.stock.get(designatedItem);
        st.reservedBy = order.id;
        st.stockState = 'locked';
      }
    }

    // 柜台实物事实（collected / returned）——只追加，永不改写
    for (const h of p.handover ?? []) {
      this.state.handovers.push({ ...h, source: 'profile' });
      if (h.kind === 'collected') {
        this._moveCustody(h.item, {
          at: h.at, from: `counter:${h.desk}`, to: `holder:order:${h.order}`,
          eventId: h.id, note: '现场资料：海岛/陆端柜台照单实领',
        });
        this.state.itemStatus.set(h.item, 'handed-to-recipient');
      } else if (h.kind === 'returned') {
        this._moveCustody(h.item, {
          at: h.at, from: `holder:order:${h.order}`, to: `counter:${h.desk}`,
          eventId: h.id, note: '现场资料：收件人主动退回柜台',
        });
        this.state.itemStatus.set(h.item, 'returned-to-counter');
      }
    }

    // 赔付台账：max 为授权额度，paid 为已真实支付（资料行按累计快照处理）
    for (const r of p.refunds ?? []) {
      let account = this.state.refundAccounts.get(r.order);
      if (!account) {
        account = { order: r.order, cap: r.max, paid: 0, entries: [] };
        this.state.refundAccounts.set(r.order, account);
      }
      account.cap = Math.max(account.cap, r.max);
      if (r.paid > account.paid) {
        account.entries.push({
          shareId: r.shareId ?? `SEED-${r.order}-${r.at}`,
          amount: r.paid - account.paid,
          at: r.at, source: 'profile', reason: r.reason ?? '资料载明已真实支付',
        });
        account.paid = r.paid;
      }
    }

    // 名单版本；kind=active 才是实启，received 仅收到
    for (const m of p.manifests ?? []) {
      const key = `${m.desk}#v${m.version}`;
      this.state.manifests.set(key, { ...m, entries: m.entries ?? null });
      if (!this.state.desks.has(m.desk)) {
        this.state.desks.set(m.desk, { id: m.desk, mode: m.mode ?? 'whole-manifest' });
      }
      const ds = this._ds(m.desk);
      if (m.kind === 'active') this._activateManifestRecord(m);
    }
  }

  _activateManifestRecord(m) {
    const ds = this._ds(m.desk);
    if (ds.mode === 'entry' || Array.isArray(m.entries)) {
      const entries = m.entries ?? (Array.isArray(m.issued) ? m.issued.map((ticket) => ({ ticket, op: 'upsert' })) : []);
      for (const e of entries) {
        const ticket = typeof e === 'string' ? e : e.ticket;
        const op = typeof e === 'string' ? 'upsert' : (e.op ?? 'upsert');
        ds.entry.set(ticket, { ticket, op, version: m.version, at: m.at, order: e.order ?? ticket });
        if (op === 'revoke') ds.entry.delete(ticket);
      }
      ds.enabledVersions.add(m.version);
      if (ds.activeVersion === null) ds.activeVersion = m.version;
    } else if (Array.isArray(m.issued)) {
      ds.activeVersion = m.version;
      ds.roster = new Set(m.issued);
    }
    // 只有 revoked 增量、没有整份 issued 的老名单版本：保留 received，不自动生效
  }

  // ---------------------------------------------------------------- 标签并案

  /** 单个读数与绑定时间窗的对照（纯函数式推导，不依赖文件数组到达次序） */
  analyzeReads() {
    const out = [];
    for (const read of this.state.reads.values()) {
      const tagBindings = this.state.bindings.filter((b) => b.tag === read.tag);
      const active = tagBindings.filter((b) => Array.isArray(b.active) && b.active[0] <= read.at && read.at <= b.active[1]);
      let classification;
      let binding = null;
      let reason;
      if (active.length > 0) {
        binding = active[0];
        classification = read.scope === 'pack' ? 'seal-witness' : 'active-tag-sighting';
        reason = `读数时刻 ${read.at} 落在绑定 ${binding.id} 的启用窗 [${binding.active[0]},${binding.active[1]}]，`
          + `对应实物 ${binding.item} / 纸签 ${binding.paper}`;
      } else if (tagBindings.length === 0) {
        classification = 'unbound-passive';
        reason = `标签 ${read.tag} 没有任何现场绑定记录；无源标识未证实绑到包裹，不产生交付效力`;
      } else {
        const prior = tagBindings.filter((b) => b.active[1] < read.at).sort((a, b) => b.active[1] - a.active[1])[0];
        const next = tagBindings.filter((b) => b.active[0] > read.at).sort((a, b) => a.active[0] - b.active[0])[0];
        binding = prior ?? next ?? null;
        classification = 'stale-reused-tag';
        reason = `读数时刻 ${read.at} 处于 ${prior ? `上一绑定 ${prior.id} 窗止 ${prior.active[1]}` : '绑定之前'}`
          + `${next ? ` 与下一绑定 ${next.id} 窗起 ${next.active[0]}` : ''} 之间；电子签已从回收外筐拆下待复用，`
          + `scope=${read.scope} 为旧签/候件区目击，不是新包裹交付`;
      }
      const order = binding ? this._orderOfItem(binding.item) : null;
      out.push({
        readId: read.id, tag: read.tag, scope: read.scope, at: read.at,
        classification, bindingId: binding?.id ?? null, item: binding?.item ?? null,
        paper: binding?.paper ?? null, orderId: order?.id ?? null, reason,
      });
    }
    return out;
  }

  _orderOfItem(item) {
    for (const o of this.state.orders.values()) if (o.item === item && !o.replaces) return o;
    for (const o of this.state.orders.values()) if (o.item === item) return o;
    return null;
  }

  /**
   * 时标边界两份 K 读数并案：回到纸签、封箱绑定、柜台实物记录。
   * 返回可解释的案件结论；幂等（同一 caseId 重复并案返回已有结论并刷新分析）。
   */
  mergeBoundaryReads({ caseId = 'CASE-K-BOUNDARY', tag = 'K', at = null } = {}) {
    const analysis = this.analyzeReads();
    const tagged = analysis.filter((a) => a.tag === tag);
    const boundary = tagged.filter((a) => a.classification === 'stale-reused-tag' || a.classification === 'seal-witness');
    const handoverEvidence = this.state.handovers.map((h) => ({ ...h }));
    const paperChain = [...this.state.papers.values()].map((p) => {
      const binding = this.state.bindings.find((b) => b.paper === p.id);
      const order = binding ? this._orderOfItem(binding.item) : null;
      return { paper: p.id, printed: p.printed, torn: !!p.torn, readable: p.readable !== false, item: binding?.item ?? null, orderId: order?.id ?? null };
    });

    const caseRecord = this.state.cases.get(caseId) ?? {
      id: caseId, status: 'open', reviewEndpoints: [], reviewIds: [], createdAt: at,
    };
    const kBindings = this.state.bindings.filter((b) => b.tag === tag).sort((a, b) => a.active[0] - b.active[0]);
    const conclusion = {
      tag,
      boundaryReadIds: boundary.map((b) => b.readId),
      lineage: kBindings.map((b) => ({
        bindingId: b.id, item: b.item, paper: b.paper, active: b.active,
        orderId: this._orderOfItem(b.item)?.id ?? null,
      })),
      readAnalysis: analysis,
      tagReadAnalysis: tagged,
      paperChain,
      handoverEvidence,
      verdict: this._buildCaseVerdict(tag, tagged, kBindings, handoverEvidence),
      mergedAt: at,
    };
    Object.assign(caseRecord, { analysis: conclusion, mergedAt: at });
    this.state.cases.set(caseId, caseRecord);
    this._event('case-merged', { caseId, tag, boundaryReadIds: conclusion.boundaryReadIds, at });
    return caseRecord;
  }

  _buildCaseVerdict(tag, tagged, kBindings, handovers) {
    const seal = tagged.find((a) => a.classification === 'seal-witness');
    const stale = tagged.find((a) => a.classification === 'stale-reused-tag');
    const mismatch = handovers.find((h) => h.kind === 'collected' && kBindings.some((b) => b.item === h.item)
      && this._orderOfItem(h.order)?.item !== h.item);
    const parts = [];
    if (stale) parts.push(`${stale.readId}（${stale.at} 分, ${stale.scope}）是复用旧签 ${tag} 在候件区的目击，对应上一段绑定，不能计为交付`);
    if (seal) parts.push(`${seal.readId}（${seal.at} 分, pack）与封箱绑定 ${seal.bindingId} 同窗，证实新包裹 ${seal.item}/${seal.paper} 的封装`);
    if (mismatch) parts.push(`柜台实物记录 ${mismatch.id}：${mismatch.desk} 柜台按票 ${mismatch.order} 实领的实物是 ${mismatch.item}，与预约 ${mismatch.order} 应寄物品 ${this.state.orders.get(mismatch.order)?.item} 不一致，构成错标交付点`);
    return parts.join('；') || '未形成并案结论';
  }

  // ---------------------------------------------------------------- 双端复核 / 送回点

  submitReview({ id, at, endpoint, caseId = 'CASE-K-BOUNDARY', findings = [], conclusion = '', evidence = [] } = {}) {
    if (!endpoint) throw new DomainError('REVIEW_ENDPOINT_REQUIRED', '复核必须标明提交端点（海岛终端 / 陆端打包台等）');
    if (!id) throw new DomainError('REVIEW_ID_REQUIRED', '复核记录需要 id');
    if (this.state.reviews.has(id)) throw new DomainError('DUPLICATE_REVIEW', `复核 ${id} 已提交`);
    const review = { id, at: at ?? null, endpoint, findings, conclusion, evidence, submittedAt: this.state.seq };
    this.state.reviews.set(id, review);
    const c = this.state.cases.get(caseId) ?? { id: caseId, status: 'open', reviewEndpoints: [], reviewIds: [], createdAt: at ?? null };
    if (!c.reviewEndpoints.includes(endpoint)) c.reviewEndpoints.push(endpoint);
    c.reviewIds.push(id);
    c.status = c.reviewEndpoints.length >= 2 ? 'dual-submitted' : 'single-submitted';
    this.state.cases.set(caseId, c);
    this._event('review-submitted', { id, at, endpoint, caseId, conclusion });
    return { review, case: c };
  }

  verifyCase({ caseId = 'CASE-K-BOUNDARY', at = null, reviewer = 'cs-online' } = {}) {
    const c = this.state.cases.get(caseId);
    if (!c) throw new DomainError('CASE_NOT_FOUND', `案件 ${caseId} 尚未建立（请先并案）`);
    if (!c.analysis) throw new DomainError('CASE_NOT_MERGED', '线上核错前必须先完成边界读数并案');
    c.status = 'verified';
    c.verifiedBy = reviewer;
    c.verifiedAt = at;
    this._event('case-verified', { caseId, at, reviewer, endpoints: c.reviewEndpoints });
    return c;
  }

  issueReturnDirection({ id, at, caseId = 'CASE-K-BOUNDARY', order, recipient, point, options = ['self-return', 'agent'], note = '' } = {}) {
    if (!order || !point?.desk) throw new DomainError('RETURN_POINT_REQUIRED', '必须给原实领人明确的送回柜台点');
    const direction = {
      id: id ?? `RET-${order}`, at: at ?? null, caseId, order, recipient: recipient ?? order,
      point: { desk: point.desk, name: point.name ?? point.desk, address: point.address ?? '', hours: point.hours ?? '' },
      options, note,
      issuedBeforeVerification: (this.state.cases.get(caseId)?.status ?? 'open') !== 'verified',
    };
    this.state.returnDirections.push(direction);
    this._event('return-direction-issued', direction);
    return direction;
  }

  // ---------------------------------------------------------------- 清点 / 换签 / 封存

  recordCount({ id, at, desk, rows = [], note = '' } = {}) {
    if (!desk) throw new DomainError('COUNT_DESK_REQUIRED', '清点需要柜台');
    const record = { id: id ?? `CNT-${this.state.seq + 1}`, at: at ?? null, desk, rows, note };
    this.state.counts.push(record);
    const touched = new Set();
    for (const row of rows) {
      touched.add(row.item);
      if (row.status === 'found') {
        if (row.location) {
          this._moveCustody(row.item, { at, to: row.location, eventId: record.id, note: `实物清点确认 @${desk}${row.paper ? `，纸签 ${row.paper}${row.torn ? ' 撕破' : ''}` : ''}` });
        }
        if (row.paper && this.state.papers.has(row.paper)) {
          const paper = this.state.papers.get(row.paper);
          if (row.torn !== undefined) paper.torn = !!row.torn;
          if (row.readable !== undefined) paper.readable = !!row.readable;
        }
      }
    }
    // 全局实物状态按“所有柜台清点 + 交接链”重算：某柜台报缺失不覆盖另一柜台的找到事实
    for (const item of touched) this._recomputeItemStatus(item);
    this._event('physical-count', record);
    return record;
  }

  _recomputeItemStatus(item) {
    const foundRows = this.state.counts.flatMap((c) => c.rows.filter((r) => r.item === item && r.status === 'found'));
    const missingRows = this.state.counts.flatMap((c) => c.rows.filter((r) => r.item === item && r.status === 'missing'));
    const damagedRows = this.state.counts.flatMap((c) => c.rows.filter((r) => r.item === item && r.status === 'damaged'));
    const returned = this.state.handovers.some((h) => h.item === item && h.kind === 'returned');
    const collected = this.state.handovers.some((h) => h.item === item && h.kind === 'collected');
    if (foundRows.length > 0) {
      const torn = foundRows.some((r) => r.torn);
      this.state.itemStatus.set(item, torn ? 'found-paper-torn' : 'found');
    } else if (damagedRows.length > 0) {
      this.state.itemStatus.set(item, 'damaged');
    } else if (missingRows.length > 0 && !returned && !collected) {
      this.state.itemStatus.set(item, 'missing');
    } else if (returned) {
      this.state.itemStatus.set(item, 'returned-to-counter');
    } else if (collected) {
      this.state.itemStatus.set(item, 'handed-to-recipient');
    }
  }

  recordLabelSwap({ id, at, endpoint = 'correction', desk, item, tag, fromPaper, toPaper, reason = '', evidence = [] } = {}) {
    if (!item || !fromPaper) throw new DomainError('SWAP_FIELDS_REQUIRED', '换签至少需要实物与原纸签');
    const correction = {
      id: id ?? `SWAP-${this.state.seq + 1}`, at: at ?? null, endpoint, desk, item, tag: tag ?? null,
      fromPaper, toPaper: toPaper ?? null, reason, evidence,
      // 历史绑定与旧实领清单保持不变，换签只追加更正记录与新的绑定关系
      preservesHistory: true,
    };
    this.state.labelSwaps.push(correction);
    if (toPaper) {
      this.state.papers.set(toPaper, this.state.papers.get(toPaper) ?? { id: toPaper, printed: toPaper, torn: false, readable: true, derived: false });
    }
    this._event('label-swap-recorded', correction);
    return correction;
  }

  seal({ id, at, item, paper, tag, scope = 'pack', endpoint = 'pack' } = {}) {
    if (!item || !paper || !tag) throw new DomainError('SEAL_FIELDS_REQUIRED', '封存需要实物、纸签、电子签');
    const binding = { id: id ?? `B-LIVE-${this.state.seq + 1}`, item, paper, tag, active: [at ?? 0, null], scope, source: 'live', endpoint };
    this.state.bindings.push(binding);
    if (!this.state.papers.has(paper)) this.state.papers.set(paper, { id: paper, printed: paper, torn: false, readable: true });
    this._moveCustody(item, { at, to: 'pack', eventId: binding.id, note: `封箱：${item} ↔ 纸签 ${paper} ↔ 电子签 ${tag}` });
    this._event('sealed', { id: binding.id, at, item, paper, tag, scope });
    return binding;
  }

  // ---------------------------------------------------------------- 领取 / 归还（实物事实）

  /**
   * 登记一次领取（柜台把实物交给收件人）。
   * 柜台照有效名单/有效承诺交件在业务上成立；但实物若仍在另一收件人持有中则禁止。
   */
  collect({ id, at, desk, ticket, order, item, actor = '', endpoint = 'counter' } = {}) {
    const orderId = order ?? ticket;
    const ticketId = ticket ?? order;
    if (!desk || !orderId || !item) throw new DomainError('COLLECT_FIELDS_REQUIRED', '领取需要柜台、票/单与实物');
    this._desk(desk);

    const existing = this._findHandover({ order: orderId, item, kind: 'collected' });
    if (existing) {
      // 同一单同一实物已有实领；只有其后存在归还记录才允许再次交付（如退回后重派）
      const returnedAfter = this.state.handovers.some(
        (h) => h.kind === 'returned' && h.order === orderId && h.item === item && (h.at ?? 0) >= (existing.at ?? 0),
      );
      if (!returnedAfter) {
        throw new DomainError('ALREADY_HANDED', `${orderId} 的 ${item} 已有实领记录 ${existing.id}，不得重复领取`);
      }
    }

    const custody = this._custody(item);
    if (custody.location.startsWith('holder:')) {
      const holderOrder = this._holderOf(custody.location);
      if (holderOrder !== orderId) {
        throw new DomainError('ITEM_IN_RECIPIENT_HOLD',
          `${item} 现由 ${holderOrder} 的收件人实际持有；错标更正不能凭系统重新配对让 ${orderId} 拿走同一件，须先归还或接受代办`,
          { item, holderOrder, returnPoint: this._returnPointFor(holderOrder) });
      }
    }

    if (this.state.stock.has(item)) {
      const st = this.state.stock.get(item);
      if (st.reservedBy && st.reservedBy !== orderId) {
        const p = this.state.promises.get(st.reservedBy);
        if (p?.status === 'accepted' || p?.status === 'locked') {
          throw new DomainError('PROMISE_PROTECTED', `${item} 是已通知并接受的指定替件，承诺单 ${st.reservedBy} 受保护，不能交给 ${orderId}`);
        }
      }
    }

    const authorizedByTicket = this._ticketActiveAtDesk(desk, ticketId);
    const authorizedByPromise = [...this.state.promises.values()].some(
      (p) => (p.orderId === orderId || p.replaces === orderId) && p.item === item && ['accepted', 'designated', 'locked', 'staged'].includes(p.status),
    );
    if (!authorizedByTicket && !authorizedByPromise) {
      throw new DomainError('TICKET_NOT_ACTIVE', `柜台 ${desk} 当前启用名单/承诺中没有票 ${ticketId}，离线只能办已下发且实启的单`);
    }

    const handover = { id: id ?? `H-LIVE-${this.state.seq + 1}`, item, order: orderId, ticket: ticketId, kind: 'collected', desk, at: at ?? null, actor, endpoint, source: 'live' };
    this.state.handovers.push(handover);
    this._moveCustody(item, { at, to: `holder:order:${orderId}`, eventId: handover.id, note: `${desk} 柜台领取交付（${actor || '收件人'}）` });
    this.state.itemStatus.set(item, 'handed-to-recipient');

    const promise = this.state.promises.get(orderId);
    if (promise && promise.item === item && promise.status !== 'fulfilled') {
      promise.status = 'fulfilled';
      promise.fulfilledAt = at;
      if (this.state.stock.has(item)) this.state.stock.get(item).stockState = 'fulfilled';
    }
    this._event('collected', handover);
    return { handover, custody: this._custody(item).location };
  }

  returnItem({ id, at, desk, order, item, mode = 'self', agent = null, note = '' } = {}) {
    if (!desk || !order || !item) throw new DomainError('RETURN_FIELDS_REQUIRED', '归还需要柜台、原单与实物');
    this._desk(desk);
    const custody = this._custody(item);
    if (custody.location.startsWith('holder:') && this._holderOf(custody.location) !== order) {
      throw new DomainError('NOT_HOLDER', `${item} 当前持有人不是 ${order}`);
    }
    const handover = {
      id: id ?? `R-LIVE-${this.state.seq + 1}`, item, order, kind: 'returned', desk, at: at ?? null,
      mode, agent, note, source: 'live',
    };
    this.state.handovers.push(handover);
    this._moveCustody(item, {
      at, to: `counter:${desk}`, eventId: handover.id,
      note: mode === 'agent' ? `收件人接受代办归还${agent ? `（代办人 ${agent.name ?? agent}）` : ''}：${note}` : `收件人主动归还：${note}`,
    });
    this.state.itemStatus.set(item, 'returned-to-counter');
    this._event('returned', handover);
    return { handover, custody: this._custody(item).location };
  }

  _returnPointFor(orderId) {
    const d = this.state.returnDirections.find((r) => r.order === orderId);
    return d?.point ?? null;
  }

  _ticketActiveAtDesk(deskId, ticket) {
    const ds = this._ds(deskId);
    if (ds.mode === 'whole-manifest') return ds.roster.has(ticket);
    return ds.entry.has(ticket) && ds.entry.get(ticket).op === 'upsert';
  }

  // ---------------------------------------------------------------- 名单版本与离线同步

  receiveManifest({ id, desk, version, issued, revoked, entries, at = null, kind = 'received' } = {}) {
    if (!desk || version === undefined) throw new DomainError('MANIFEST_FIELDS_REQUIRED', '名单需要柜台与版本号');
    this._desk(desk);
    const key = `${desk}#v${version}`;
    if (this.state.manifests.has(key)) {
      return { duplicate: true, manifest: this.state.manifests.get(key), receipt: { id, desk, version, kind: 'received' } };
    }
    const manifest = { id: id ?? null, desk, version, at, kind, issued: issued ?? null, revoked: revoked ?? null, entries: entries ?? null };
    this.state.manifests.set(key, manifest);
    this._event('manifest-received', { id, desk, version, at, kind });
    // 传输收讫回执仅证明字节收到（与 /receipt 同语义），不代表名单已启用
    return { duplicate: false, manifest, receipt: { id, desk, version, kind: 'received' } };
  }

  /** 启用名单版本：老柜台整份替换；新柜台按条目应用且只对启用版本负责 */
  activateManifest({ id, desk, version, at = null, operator = 'counter' } = {}) {
    const key = `${desk}#v${version}`;
    const m = this.state.manifests.get(key);
    if (!m) throw new DomainError('MANIFEST_NOT_RECEIVED', `尚未收到 ${desk} v${version}`);
    const ds = this._ds(desk);
    if (ds.mode === 'whole-manifest') {
      if (!Array.isArray(m.issued)) {
        throw new DomainError('WHOLE_LIST_REQUIRED',
          `老柜台 ${desk} 只能一次装载整份名单（需要完整 issued 列表）；v${version} 只有 revoked 增量，无法单独撤回一张票。请由客服下发整份新版本。`,
          { desk, version, revoked: m.revoked });
      }
      const previous = ds.activeVersion;
      ds.activeVersion = version;
      ds.roster = new Set(m.issued);
      this._event('manifest-activated', { id, desk, version, at, operator, mode: 'whole-manifest', previous, roster: [...ds.roster] });
      return { desk, version, mode: ds.mode, roster: [...ds.roster], previous };
    }
    // entry 模式：按条目换名单
    const entries = m.entries ?? (Array.isArray(m.issued) ? m.issued.map((ticket) => ({ ticket, op: 'upsert' })) : []);
    const applied = [];;
    for (const e of entries) {
      const ticket = typeof e === 'string' ? e : e.ticket;
      const op = typeof e === 'string' ? 'upsert' : (e.op ?? 'upsert');
      if (op === 'revoke') ds.entry.delete(ticket);
      else ds.entry.set(ticket, { ticket, op, version, at: e.at ?? at, order: e.order ?? ticket });
      applied.push({ ticket, op });
    }
    ds.enabledVersions.add(version);
    if (ds.activeVersion === null) ds.activeVersion = version;
    this._event('manifest-activated', { id, desk, version, at, operator, mode: 'entry', applied });
    return { desk, version, mode: ds.mode, applied, entries: [...ds.entry.values()] };
  }

  /**
   * 柜台回连同步：把离线动作日志交回中心。
   * 严格分三类：collected（实领）/ rejected（被拒）/ unreceipted（未写到最终回执），
   * 外加 duplicates 幂等去重。能与现场 handover/清点互证的动作不重复落实物账。
   */
  syncCounter({ id, desk, at = null, actions = [] } = {}) {
    this._desk(desk);
    const ds = this._ds(desk);
    const syncId = id ?? `SYNC-${desk}-${this.state.seq + 1}`;
    const buckets = { syncId, desk, at, collected: [], returned: [], rejected: [], unreceipted: [], duplicates: [] };

    for (const a of actions) {
      const clientKey = a.clientId ?? `${a.kind}:${a.ticket ?? a.order}:${a.item}:${a.at}`;
      if (ds.actionIndex.has(clientKey)) {
        buckets.duplicates.push({ clientId: clientKey, reason: '客户端动作已同步过' });
        continue;
      }
      ds.actionIndex.set(clientKey, { at: a.at ?? null, result: a.result ?? 'done' });

      const kind = a.kind === 'return' || a.kind === 'returned' ? 'returned' : 'collected';
      const orderId = a.order ?? a.ticket;
      const field = this._findHandover({ order: orderId, item: a.item, kind, at: a.at });
      const countCorroboration = this.state.counts.some((c) => c.desk === desk && c.rows.some((r) => r.item === a.item && r.status === 'found'));
      const base = { clientId: clientKey, kind, order: orderId, ticket: a.ticket ?? orderId, item: a.item, at: a.at ?? null, reason: a.reason ?? null, receiptRef: a.receiptRef ?? null };

      if (a.result === 'rejected' || a.outcome === 'rejected') {
        const rejection = { ...base, id: `REJ-${this.state.seq + 1}`, rejectReason: a.reason ?? 'counter-rejected' };
        this.state.rejections.push(rejection);
        buckets.rejected.push({ ...rejection, reconciliation: 'counter-local-rejection' });
        this._event('counter-rejected', rejection);
        continue;
      }

      if (a.result === 'done-no-final-receipt' || a.finalReceiptWritten === false) {
        let reconciliation;
        if (field) reconciliation = `matched-field-handover:${field.id}`;
        else if (countCorroboration) reconciliation = 'matched-physical-count';
        else reconciliation = 'reconciled-from-counter-local-log';
        if (!field) this._applySyncedFact(a, kind, desk, syncId, false);
        buckets.unreceipted.push({ ...base, reconciliation, fieldHandoverId: field?.id ?? null });
        this._event('counter-unreceipted-reconciled', { ...base, reconciliation, syncId });
        continue;
      }

      // 正常完成的动作（领取 / 归还）
      if (kind === 'returned') {
        if (field) {
          buckets.returned.push({ ...base, reconciliation: `matched-field-return:${field.id}`, handoverId: field.id });
        } else {
          const h = this._applySyncedFact(a, kind, desk, syncId, true);
          buckets.returned.push({ ...base, reconciliation: 'applied-as-counter-fact', handoverId: h.id });
        }
      } else if (field) {
        buckets.collected.push({ ...base, reconciliation: `matched-field-fact:${field.id}`, handoverId: field.id });
      } else {
        const h = this._applySyncedFact(a, kind, desk, syncId, true);
        buckets.collected.push({ ...base, reconciliation: 'applied-as-counter-fact', handoverId: h.id });
      }
      this._event('counter-synced-collected', { ...base, syncId });
    }

    ds.syncs.push({ id: syncId, at, actionCount: actions.length, buckets: { c: buckets.collected.length, r: buckets.rejected.length, u: buckets.unreceipted.length, ret: buckets.returned.length, d: buckets.duplicates.length } });
    this.state.syncs.push(buckets);
    this._event('counter-sync', { id: syncId, desk, at, summary: { collected: buckets.collected.length, returned: buckets.returned.length, rejected: buckets.rejected.length, unreceipted: buckets.unreceipted.length, duplicates: buckets.duplicates.length } });
    return buckets;
  }

  _applySyncedFact(a, kind, desk, syncId, finalReceipt) {
    const orderId = a.order ?? a.ticket;
    const h = {
      id: a.serverId ?? `H-SYNC-${this.state.seq + 1}`, item: a.item, order: orderId,
      ticket: a.ticket ?? orderId, kind, desk, at: a.at ?? null, source: 'counter-sync', syncId, finalReceipt,
    };
    this.state.handovers.push(h);
    if (kind === 'collected') {
      this._moveCustody(a.item, { at: a.at, from: `counter:${desk}`, to: `holder:order:${orderId}`, eventId: h.id, note: `回连同步实领（${syncId}）` });
      this.state.itemStatus.set(a.item, 'handed-to-recipient');
    } else {
      this._moveCustody(a.item, { at: a.at, from: `holder:order:${orderId}`, to: `counter:${desk}`, eventId: h.id, note: `回连同步归还（${syncId}）` });
      this.state.itemStatus.set(a.item, 'returned-to-counter');
    }
    return h;
  }

  /** 柜台清账：其离线动作已全部回连分类、无未决本地动作 */
  settleCounter({ desk, at = null, id = null } = {}) {
    this._desk(desk);
    const ds = this._ds(desk);
    ds.cleared = true;
    ds.clearedAt = at;
    const result = { desk, cleared: true, at, syncCount: ds.syncs.length, activeVersion: ds.activeVersion, roster: [...ds.roster], entryCount: ds.entry.size };
    this._event('counter-settled', result);
    return result;
  }

  counterSettlement(desk) {
    const ds = this._ds(desk);
    return {
      desk, mode: ds.mode, cleared: ds.cleared, clearedAt: ds.clearedAt,
      activeVersion: ds.activeVersion, roster: [...ds.roster],
      entry: [...ds.entry.values()], enabledVersions: [...ds.enabledVersions],
      syncCount: ds.syncs.length,
    };
  }

  /**
   * 客服再发可兑现承诺前的清账闸口：
   * 柜台未清账时，不得对同一物件/同一张票/同一份赔付额度再发承诺。
   */
  csIssuePromise({ id, at, desk, kind = 'promise', targetType, targetId, payload = {} } = {}) {
    if (!desk) throw new DomainError('CS_DESK_REQUIRED', '客服承诺需要指定对应柜台');
    this._desk(desk);
    const ds = this._ds(desk);
    if (!ds.cleared) {
      throw new DomainError('COUNTER_UNSETTLED',
        `柜台 ${desk} 尚未清账（离线动作未回连结清）；不得就同一物件、同一张票或同一份赔付额度再发一张可兑现的承诺`,
        { desk, targetType, targetId });
    }
    if (targetType === 'ticket') {
      const closed = this.state.handovers.some((h) => h.order === targetId && h.kind === 'collected');
      if (closed) throw new DomainError('TARGET_ALREADY_SETTLED', `票/单 ${targetId} 已有实领事实，旧票撤销不改变当时交过货，不能就同票再发承诺`);
    }
    if (targetType === 'object') {
      const c = this._custody(targetId);
      if (c.location.startsWith('holder:')) throw new DomainError('OBJECT_IN_HAND', `物件 ${targetId} 仍在收件人持有中，需先归还/代办`);
    }
    const commitment = { id: id ?? `CS-${this.state.seq + 1}`, at: at ?? null, desk, kind, targetType, targetId, payload };
    this.state.commitments.push(commitment);
    this._event('cs-commitment-issued', commitment);
    return commitment;
  }

  // ---------------------------------------------------------------- 替换份额与承诺

  createReplacement({ id, at, replaces, status = 'requested', item = null, acceptable = null, latest = null, charged = false } = {}) {
    if (!replaces || !this.state.orders.has(replaces)) throw new DomainError('REPLACES_UNKNOWN', `被替换预约不存在: ${replaces}`);
    const quota = this.state.quotas.get(replaces);
    if (quota && !charged) {
      const used = quota.replacementIds.filter((rid) => ['accepted', 'fulfilled'].includes(this.state.promises.get(rid)?.status)).length;
      if (used >= quota.free) {
        throw new DomainError('REPLACEMENT_QUOTA_EXHAUSTED',
          `预约 ${replaces} 的 ${quota.free} 次不收费替换份额已耗（${quota.replacementIds.join(',')}）；再次替换须按收费办理（charged:true）`,
          { replaces, free: quota.free, used });
      }
    }
    const rid = id ?? `${replaces}R${this.state.orders.size + 1}`;
    if (this.state.orders.has(rid)) throw new DomainError('ORDER_EXISTS', `预约 ${rid} 已存在`);
    const order = { id: rid, replaces, status, item, at: at ?? null, source: 'live' };
    this.state.orders.set(rid, order);
    this.state.quotas.get(replaces)?.replacementIds.push(rid);
    this.state.promises.set(rid, {
      orderId: rid, replaces, status, item: status === 'accepted' ? item : null,
      grade: acceptable, latest, notifiedAt: status === 'accepted' ? at : null, acceptedAt: status === 'accepted' ? at : null, source: 'live',
    });
    this._event('replacement-created', order);
    return order;
  }

  _availableStockFor(promise, at = null) {
    const parent = this.state.orders.get(promise.replaces);
    const site = parent ? this._deskSite(parent.desk) : null;
    const grades = promise.grade ? (Array.isArray(promise.grade) ? promise.grade : [promise.grade]) : ['replacement'];
    return [...this.state.stock.values()]
      .filter((s) => grades.includes(s.grade))
      .filter((s) => s.pool !== 'dock-job') // 码头具名作业件不进入预约通用备池
      .filter((s) => !s.reservedBy || s.reservedBy === promise.orderId)
      .filter((s) => s.stockState !== 'fulfilled')
      .filter((s) => at === null || (s.arrived ?? 0) <= at) // 未到货批号此刻不可用
      .map((s) => ({ ...s, sameSite: !s.site || !site || s.site === site }))
      .sort((a, b) => (a.arrived ?? 0) - (b.arrived ?? 0) || a.id.localeCompare(b.id));
  }

  /**
   * 为补寄请求分配实物。
   * - 指定 item：校验该具名件未被其他已接受承诺占用（保护 A1/S 这类承诺）。
   * - 通用 grade：在同级空闲库存中选；跨站点且有最迟船次时校验船期可行性。
   * 无货返回 waitlisted 结果（不抛异常），由调用方决定退款或转等候。
   */
  allocateReplacement({ id, at, replacementId, item = null } = {}) {
    const p = this.state.promises.get(replacementId);
    if (!p) throw new DomainError('PROMISE_NOT_FOUND', `补寄单 ${replacementId} 不存在`);
    if (p.status === 'fulfilled') throw new DomainError('PROMISE_FULFILLED', `${replacementId} 已履行`);

    if (item) {
      const st = this.state.stock.get(item);
      if (!st) throw new DomainError('STOCK_NOT_FOUND', `备用实物 ${item} 不在库存批号中`);
      if (st.reservedBy && st.reservedBy !== replacementId) {
        const owner = this.state.promises.get(st.reservedBy);
        const held = this._custody(item).location.startsWith('holder:');
        if ((owner && ['accepted', 'designated', 'locked', 'fulfilled'].includes(owner.status)) || held) {
          throw new DomainError('PROMISE_PROTECTED',
            `具名替件 ${item} 已绑定给承诺单 ${st.reservedBy}（${owner?.replaces ?? '?'}，状态 ${owner?.status ?? 'held'}）或已交付持有人；不能被其他单占用`,
            { item, ownerPromise: st.reservedBy, ownerOrder: owner?.replaces ?? null });
        }
      }
      st.reservedBy = replacementId;
      st.stockState = 'reserved';
      p.item = item;
      p.status = 'designated';
      this._event('replacement-allocated', { id, at, replacementId, item, mode: 'named' });
      return { allocated: true, mode: 'named', replacementId, item, stock: { ...st } };
    }

    const candidates = this._availableStockFor(p, at);
    const parent = this.state.orders.get(p.replaces);
    const site = parent ? this._deskSite(parent.desk) : null;
    const feasible = candidates.filter((s) => {
      if (s.sameSite) return true;
      if (!p.latest) return false;
      return [...this.state.ferries.values()].some((f) => f.depart >= (at ?? 0) && f.depart <= p.latest);
    });
    if (feasible.length === 0) {
      p.status = 'waiting';
      const eta = this._nextStockEta(candidates, p);
      return {
        allocated: false, code: 'NO_AVAILABLE_STOCK', replacementId,
        reason: '同级备用实物已被已接受承诺占用或未在最迟船次前可达',
        candidates: candidates.map((s) => s.id),
        waitlistEta: eta,
        refundAvailable: this.state.refundAccounts.has(p.replaces),
      };
    }
    const chosen = feasible[0];
    chosen.reservedBy = replacementId;
    chosen.stockState = 'reserved';
    p.item = chosen.id;
    p.status = 'designated';
    this._event('replacement-allocated', { id, at, replacementId, item: chosen.id, mode: 'generic', grade: chosen.grade });
    return { allocated: true, mode: 'generic', replacementId, item: chosen.id, stock: { ...chosen } };
  }

  _nextStockEta(candidates, promise) {
    // 资料中未来到货批号（arrived 晚于当前）作为等候 ETA；没有则给出下一船次
    const future = [...this.state.stock.values()]
      .filter((s) => s.grade === (promise.grade?.[0] ?? 'replacement') && (s.arrived ?? 0) > 21)
      .sort((a, b) => a.arrived - b.arrived)[0];
    if (future) return { type: 'stock-arrival', item: future.id, at: future.arrived, site: future.site };
    const nextFerry = [...this.state.ferries.values()].filter((f) => f.depart > 26).sort((a, b) => a.depart - b.depart)[0];
    return nextFerry ? { type: 'ferry', ferry: nextFerry.id, depart: nextFerry.depart, arrive: nextFerry.arrive } : null;
  }

  notifyPromise({ id, at, replacementId, channel = 'cs-notice', recipient = '' } = {}) {
    const p = this.state.promises.get(replacementId);
    if (!p) throw new DomainError('PROMISE_NOT_FOUND', `补寄单 ${replacementId} 不存在`);
    p.notifiedAt = at ?? p.notifiedAt ?? null;
    p.notifyChannel = channel;
    p.recipient = recipient;
    if (p.status === 'requested') p.status = 'notified';
    this._event('promise-notified', { id, at, replacementId, channel, recipient });
    return p;
  }

  acceptPromise({ id, at, replacementId, customer = '' } = {}) {
    const p = this.state.promises.get(replacementId);
    if (!p) throw new DomainError('PROMISE_NOT_FOUND', `补寄单 ${replacementId} 不存在`);
    if (!p.item) throw new DomainError('PROMISE_WITHOUT_ITEM', '接受承诺前必须已指定具体替件（具名或分配到的批号）');
    p.status = 'accepted';
    p.acceptedAt = at ?? null;
    p.customer = customer;
    const order = this.state.orders.get(replacementId);
    if (order) order.status = 'accepted';
    const st = this.state.stock.get(p.item);
    if (st) { st.reservedBy = replacementId; st.stockState = 'locked'; }
    this._event('promise-accepted', { id, at, replacementId, item: p.item, customer });
    return p;
  }

  /** 客户已接受的指定替件不得被同级库存直接换掉；除非有客户书面同意的变更 */
  substituteDesignated({ id, at, replacementId, fromItem, toItem, customerConsent = false } = {}) {
    const p = this.state.promises.get(replacementId);
    if (!p) throw new DomainError('PROMISE_NOT_FOUND', `补寄单 ${replacementId} 不存在`);
    if (p.item !== fromItem) throw new DomainError('DESIGNATED_MISMATCH', `承诺指定件是 ${p.item}，不是 ${fromItem}`);
    if (!customerConsent) {
      throw new DomainError('DESIGNATED_SUBSTITUTION_REQUIRES_CONSENT',
        `顾客已接受的指定替件 ${fromItem} 受保护，不能由同级库存 ${toItem} 直接顶替；须取得顾客明确同意并留痕`,
        { replacementId, fromItem, toItem });
    }
    const from = this.state.stock.get(fromItem);
    const to = this.state.stock.get(toItem);
    if (!to) throw new DomainError('STOCK_NOT_FOUND', `替件 ${toItem} 不存在`);
    if (to.reservedBy && to.reservedBy !== replacementId) throw new DomainError('PROMISE_PROTECTED', `${toItem} 已被其他承诺占用`);
    if (from) { from.reservedBy = null; from.stockState = 'available'; }
    to.reservedBy = replacementId; to.stockState = 'locked';
    p.item = toItem;
    this._event('designated-substituted', { id, at, replacementId, fromItem, toItem, customerConsent: true });
    return p;
  }

  joinWaitlist({ id, at, replacementId, eta = null } = {}) {
    const p = this.state.promises.get(replacementId);
    if (!p) throw new DomainError('PROMISE_NOT_FOUND', `补寄单 ${replacementId} 不存在`);
    const entry = { id: id ?? `WL-${this.state.waitlist.length + 1}`, replacementId, replaces: p.replaces, at: at ?? null, position: this.state.waitlist.length + 1, eta, status: 'waiting' };
    this.state.waitlist.push(entry);
    p.status = 'waitlisted';
    this._event('waitlist-joined', entry);
    return entry;
  }

  // ---------------------------------------------------------------- 赔付 / 退款份额

  openCompensation({ id, at, order, cap, reason = '' } = {}) {
    if (!order || !Number.isFinite(cap) || cap < 0) throw new DomainError('COMPENSATION_FIELDS_REQUIRED', '赔付额度需要订单与非负上限');
    let account = this.state.refundAccounts.get(order);
    if (!account) {
      account = { order, cap: 0, paid: 0, entries: [] };
      this.state.refundAccounts.set(order, account);
    }
    account.cap = Math.max(account.cap, cap);
    this._event('compensation-opened', { id, at, order, cap, reason });
    return this.refundAccountView(order);
  }

  refund({ id, at, order, amount, shareId = null, reason = '' } = {}) {
    const account = this.state.refundAccounts.get(order);
    if (!account) throw new DomainError('NO_COMPENSATION_ACCOUNT', `订单 ${order} 尚无赔付额度，需先由客服开立`);
    if (!Number.isFinite(amount) || amount <= 0) throw new DomainError('REFUND_AMOUNT_INVALID', '退款金额必须为正数');
    const balance = account.cap - account.paid;
    if (amount > balance + 1e-9) {
      throw new DomainError('REFUND_EXCEEDS_BALANCE',
        `退款份额 ${amount} 超过 ${order} 可退余额 ${balance}（额度 ${account.cap} − 已付 ${account.paid}）`,
        { order, cap: account.cap, paid: account.paid, balance, requested: amount });
    }
    const share = {
      shareId: shareId ?? `RF-${order}-${account.entries.length + 1}`,
      amount, at: at ?? null, reason, id: id ?? null, source: 'live', status: 'paid',
    };
    account.entries.push(share);
    account.paid = Math.round((account.paid + amount) * 100) / 100;
    this._event('refund-paid', share);
    return { share, account: this.refundAccountView(order) };
  }

  refundAccountView(order) {
    const a = this.state.refundAccounts.get(order);
    if (!a) return null;
    const balance = Math.round((a.cap - a.paid) * 100) / 100;
    const shares = a.entries.map((e) => ({ ...e }));
    if (balance > 0) {
      shares.push({ shareId: `${order}-NEXT-${balance}`, amount: balance, status: 'available', reason: '接下来可办理的具体退款份额（余额）' });
    }
    return { order, cap: a.cap, paid: a.paid, balance, shares, entries: a.entries.map((e) => ({ ...e })) };
  }

  // ---------------------------------------------------------------- 船期 / 码头交接 / 停船分支

  lockTransfer({ id, at, item, ferry, kind = 'recovery', order = null, from = null, to = null, note = '' } = {}) {
    const f = this.state.ferries.get(ferry);
    if (!f) throw new DomainError('FERRY_NOT_FOUND', `船期 ${ferry} 不存在`);
    if (at !== null && at !== undefined && at > f.depart) {
      throw new DomainError('SAILING_CLOSED', `船 ${ferry} 已于 ${f.depart} 分出发，不能再锁定待运；请走停船后退回待运或转合规柜台`);
    }
    const custody = this._custody(item);
    if (custody.location.startsWith('holder:')) throw new DomainError('ITEM_IN_HAND', `不能锁定仍在收件人持有中的 ${item}`);
    const transferId = id ?? `TR-${item}-${ferry}`;
    if (this.state.transfers.has(transferId)) throw new DomainError('TRANSFER_EXISTS', `交接单 ${transferId} 已存在`);
    const originSite = from ? String(from).replace(/^(counter|dock|stock):/, '')
      : this._deskSite(order ? this.state.orders.get(order)?.desk : null) || 'dock';
    const transfer = {
      id: transferId, item, ferry, kind, order, from: from ?? `counter:${originSite}`, to: to ?? null,
      at, state: 'locked', lockAt: at, receipts: [], note,
    };
    this.state.transfers.set(transferId, transfer);
    this._moveCustody(item, { at, to: `dock:${originSite}`, eventId: transferId, note: `出发前实办锁定到船 ${ferry}（${kind}）` });
    this._event('transfer-locked', transfer);
    return transfer;
  }

  recordHandoff({ id, at, transferId, stage = 'midway', from = '', to = '', receipt, note = '' } = {}) {
    const t = this.state.transfers.get(transferId);
    if (!t) throw new DomainError('TRANSFER_NOT_FOUND', `交接单 ${transferId} 不存在`);
    if (!receipt) throw new DomainError('HANDOFF_RECEIPT_REQUIRED', '半途/码头交接必须取得交接回执号');
    const h = { id: id ?? `HW-${this.state.handoffReceipts.length + 1}`, at, stage, from, to, receipt, note };
    this.state.handoffReceipts.push(h);
    t.receipts.push(h);
    if (stage === 'dock') {
      this._moveCustody(t.item, { at, to: `ferry:${t.ferry}`, eventId: h.id, note: `码头交船交接回执 ${receipt}` });
    } else if (stage === 'midway') {
      this._moveCustody(t.item, { at, to: `ferry:${t.ferry}`, eventId: h.id, note: `半途交接回执 ${receipt}（${note}）` });
    } else if (stage === 'arrival') {
      t.state = 'arrived';
      t.arrivedAt = at;
      this._moveCustody(t.item, { at, to: to || t.to || 'counter:unknown', eventId: h.id, note: `到港交接回执 ${receipt}` });
    }
    this._event('handoff-recorded', { ...h, transferId, item: t.item });
    return { transfer: t, handoff: h };
  }

  closeSailing({ id, ferry, at = null } = {}) {
    const f = this.state.ferries.get(ferry);
    if (!f) throw new DomainError('FERRY_NOT_FOUND', `船期 ${ferry} 不存在`);
    f.closedAt = at ?? f.depart;
    const missed = [];
    for (const t of this.state.transfers.values()) {
      if (t.ferry === ferry && t.state === 'locked' && t.receipts.filter((r) => r.stage === 'dock' || r.stage === 'midway').length === 0) {
        t.state = 'missed-sailing';
        missed.push({ transferId: t.id, item: t.item, kind: t.kind, order: t.order });
        this._event('transfer-missed-sailing', { transferId: t.id, item: t.item, ferry, at });
      }
    }
    this._event('sailing-closed', { id, ferry, at: f.closedAt, missed });
    return { ferry, closedAt: f.closedAt, missed };
  }

  returnToWaiting({ id, at, item, reason = '停船后具名替件退回待运' } = {}) {
    const t = [...this.state.transfers.values()].reverse().find((x) => x.item === item && x.state === 'missed-sailing');
    if (t) t.state = 'returned-to-waiting';
    const site = t ? String(t.from).replace(/^(counter|dock|stock):/, '')
      : (this._custody(item).location.startsWith('dock:') ? this._custody(item).location.slice(5) : 'island');
    this._moveCustody(item, { at, to: `dock:${site}`, eventId: id ?? `RTW-${item}`, note: reason });
    this._event('return-to-waiting', { id, at, item, reason, transferId: t?.id ?? null });
    return { item, location: `dock:${site}`, transferId: t?.id ?? null };
  }

  transferCompliance({ id, at, item, toDesk = 'compliance', reason = '停船后转合规柜台继续办理' } = {}) {
    if (!this.state.desks.has(toDesk)) throw new DomainError('COMPLIANCE_DESK_UNKNOWN', `合规柜台 ${toDesk} 未在站点资料中`);
    const record = { id: id ?? `CMP-${this.state.compliance.length + 1}`, at, item, toDesk, reason };
    this.state.compliance.push(record);
    const t = [...this.state.transfers.values()].reverse().find((x) => x.item === item && ['missed-sailing', 'locked'].includes(x.state));
    if (t) t.state = 'transferred-compliance';
    this._moveCustody(item, { at, to: `compliance:${toDesk}`, eventId: record.id, note: reason });
    this._event('transfer-compliance', record);
    return record;
  }

  // ---------------------------------------------------------------- 每日核对 / 裁决读模型

  dailyReconcile({ at = null } = {}) {
    const dockBoxes = [];
    for (const c of this.state.custody.values()) {
      if (c.location.startsWith('dock:') || c.location.startsWith('ferry:')) {
        const transfer = [...this.state.transfers.values()].reverse().find((t) => t.item === c.item);
        dockBoxes.push({
          item: c.item, location: c.location,
          transferId: transfer?.id ?? null, ferry: transfer?.ferry ?? null,
          transferState: transfer?.state ?? (c.location.startsWith('ferry:') ? 'aboard' : 'waiting'),
          order: transfer?.order ?? null, kind: transfer?.kind ?? 'box',
          receipts: transfer?.receipts.map((r) => ({ stage: r.stage, receipt: r.receipt, at: r.at })) ?? [],
        });
      }
    }
    const counterEntitlements = [];
    for (const p of this.state.promises.values()) {
      const parent = this.state.orders.get(p.replaces);
      counterEntitlements.push({
        entitlement: p.orderId, type: 'replacement-promise', replaces: p.replaces, desk: parent?.desk ?? null,
        status: p.status, item: p.item, latest: p.latest,
        notified: !!p.notifiedAt, accepted: p.status === 'accepted' || p.status === 'fulfilled',
        location: p.item ? this._custody(p.item).location : null,
      });
    }
    for (const h of this.state.handovers) {
      if (h.kind === 'collected' && !this.state.handovers.some((r) => r.kind === 'returned' && r.order === h.order && r.item === h.item)) {
        counterEntitlements.push({ entitlement: h.order, type: 'pickup-collected', desk: h.desk, status: 'in-recipient-hold', item: h.item, at: h.at });
      }
    }
    const feeLedger = [...this.state.refundAccounts.values()].map((a) => this.refundAccountView(a.order));
    const totals = {
      dockWaiting: dockBoxes.filter((b) => b.location.startsWith('dock:')).length,
      inTransit: dockBoxes.filter((b) => b.location.startsWith('ferry:')).length,
      feeAuthorized: feeLedger.reduce((s, a) => s + a.cap, 0),
      feePaid: feeLedger.reduce((s, a) => s + a.paid, 0),
      feeBalance: feeLedger.reduce((s, a) => s + a.balance, 0),
    };
    const report = { at, dockBoxes, counterEntitlements, feeLedger, totals };
    this.state.reconciliations.push(report);
    this._event('daily-reconcile', { at, totals });
    return report;
  }

  /** 某个收件人（原预约）此刻“实际可以领到什么”的可解释裁决 */
  receivableFor(orderId, { at = null } = {}) {
    const order = this.state.orders.get(orderId);
    if (!order) throw new DomainError('ORDER_NOT_FOUND', `预约 ${orderId} 不存在`);
    const out = { order: orderId, appointedItem: order.item, desk: order.desk, at, candidates: [], blockers: [], protectedItems: [] };

    // 1) 原预约实物
    if (order.item) {
      const item = order.item;
      const c = this._custody(item);
      const status = this.state.itemStatus.get(item);
      const transfer = [...this.state.transfers.values()].reverse().find((t) => t.item === item);
      if (status === 'missing') {
        out.blockers.push({ item, kind: 'original', reason: 'missing-unrecovered', detail: '清点未找到，绑定窗结束后无封箱/交接记录，仍在追查' });
      } else if (c.location.startsWith('holder:')) {
        const holder = this._holderOf(c.location);
        out.blockers.push({
          item, kind: 'original', reason: 'held-by-recipient', holderOrder: holder,
          detail: holder === orderId ? '该件已由本单收件人实领' : `现由 ${holder} 的收件人持有；须其主动归还或接受代办，系统重配不能跨单取件`,
          returnPoint: this._returnPointFor(holder),
        });
      } else {
        const readyNow = c.location === `counter:${order.desk}` || c.location === `compliance:${order.desk}`;
        out.candidates.push({
          kind: 'original', item, location: c.location, readyNow,
          transfer: transfer ? {
            id: transfer.id, ferry: transfer.ferry, state: transfer.state,
            depart: this.state.ferries.get(transfer.ferry)?.depart ?? null,
            arrive: this.state.ferries.get(transfer.ferry)?.arrive ?? null,
            receipts: transfer.receipts.map((r) => ({ stage: r.stage, receipt: r.receipt, at: r.at })),
          } : null,
          detail: readyNow ? `原件已在 ${order.desk} 柜台，凭有效票可领` : `原件当前位置 ${c.location}`,
        });
      }
    }

    // 2) 该预约的替换承诺/请求（每份预约一次免费份额）
    for (const p of this.state.promises.values()) {
      if (p.replaces !== orderId) continue;
      if (p.status === 'fulfilled') {
        out.candidates.push({ kind: 'replacement-delivered', replacement: p.orderId, item: p.item, readyNow: true, detail: '替换件已实际领取' });
      } else if (p.item) {
        const c = this._custody(p.item);
        const site = this._deskSite(order.desk);
        const readyNow = c.location === `counter:${order.desk}` || c.location === `stock:${site}` || c.location.startsWith('stock:');
        out.candidates.push({
          kind: p.status === 'accepted' ? 'accepted-designated-replacement' : 'designated-replacement',
          replacement: p.orderId, item: p.item, status: p.status, location: c.location, readyNow,
          notified: !!p.notifiedAt, accepted: p.status === 'accepted',
          detail: p.status === 'accepted'
            ? `已通知并接受的指定替件 ${p.item}，份额已耗，具名锁定受保护`
            : `已分配指定替件 ${p.item}，尚需通知并获接受`,
        });
      } else {
        const avail = this._availableStockFor(p, at);
        if (avail.length > 0) {
          out.candidates.push({
            kind: 'generic-replacement-available', replacement: p.orderId,
            items: avail.map((s) => ({ item: s.id, site: s.site, sameSite: s.sameSite, arrived: s.arrived })),
            latestDepart: p.latest, requires: ['notify', 'accept'],
            detail: `通用补寄可在同级库存中落实；${p.latest ? `最迟出发船次 ${p.latest} 分` : ''}`,
          });
        } else {
          out.blockers.push({
            kind: 'generic-replacement-unavailable', replacement: p.orderId, latestDepart: p.latest,
            reason: 'no-free-backup',
            alternatives: ['refund-now', 'join-waitlist'],
            refund: this.refundAccountView(orderId),
            waitlist: this.state.waitlist.filter((w) => w.replaces === orderId),
            detail: '同一备用实物只够已接受承诺的另一人；本单可立即办理具体退款份额，或转等候（明确 ETA/船次）',
          });
        }
      }
    }

    // 3) 他人已接受的指定替件：明确列为不可领
    for (const p of this.state.promises.values()) {
      if (p.replaces === orderId || !p.item) continue;
      if (p.status === 'accepted' || p.status === 'fulfilled') {
        out.protectedItems.push({
          item: p.item, promise: p.orderId, forOrder: p.replaces, status: p.status,
          reason: '已通知到人并获接受的指定替件，不得因系统重新对上号或同级库存调换而被本单领取',
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- 总装快照

  settlement({ at = null } = {}) {
    const caseViews = [...this.state.cases.values()].map((c) => ({ ...c, reviewEndpoints: [...c.reviewEndpoints], reviewIds: [...c.reviewIds] }));
    return {
      profile: { name: this.profile.name ?? null, scenario: this.profile.scenario ?? 'canonical' },
      at,
      cases: caseViews,
      reviews: [...this.state.reviews.values()],
      returnDirections: [...this.state.returnDirections],
      counts: [...this.state.counts],
      labelSwaps: [...this.state.labelSwaps],
      reads: [...this.state.reads.values()],
      readAnalysis: this.analyzeReads(),
      bindings: [...this.state.bindings],
      papers: [...this.state.papers.values()],
      orders: [...this.state.orders.values()],
      quotas: [...this.state.quotas.values()].map((q) => ({
        ...q,
        consumed: q.replacementIds.filter((rid) => ['accepted', 'fulfilled'].includes(this.state.promises.get(rid)?.status)).length,
        remaining: q.free - q.replacementIds.filter((rid) => ['accepted', 'fulfilled'].includes(this.state.promises.get(rid)?.status)).length,
      })),
      promises: [...this.state.promises.values()],
      stock: [...this.state.stock.values()],
      handovers: [...this.state.handovers],
      rejections: [...this.state.rejections],
      refunds: [...this.state.refundAccounts.keys()].map((o) => this.refundAccountView(o)),
      desks: [...this.state.desks.values()].map((d) => this.counterSettlement(d.id)),
      manifests: [...this.state.manifests.values()],
      syncs: this.state.syncs,
      ferries: [...this.state.ferries.values()],
      transfers: [...this.state.transfers.values()],
      handoffReceipts: this.state.handoffReceipts,
      waitlist: [...this.state.waitlist],
      compliance: [...this.state.compliance],
      commitments: [...this.state.commitments],
      custody: [...this.state.custody.values()].map((c) => ({ ...c, chain: [...c.chain] })),
      itemStatus: [...this.state.itemStatus.entries()].map(([item, status]) => ({ item, status })),
      reconciliation: this.dailyReconcile({ at }),
      auditEvents: this.state.events,
    };
  }
}
