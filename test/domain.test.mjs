import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CorrectionEngine, DomainError, readProfile } from '../src/domain.mjs';
import { CounterNode } from '../src/counter.mjs';

const root = new URL('../', import.meta.url);
const canonicalPath = fileURLToPath(new URL('inputs.json', root));
const contentionPath = fileURLToPath(new URL('profiles/contention.json', root));
const canonical = await readProfile(canonicalPath);
const contention = await readProfile(contentionPath);

const inlineProfile = {
  name: 'inline',
  policy: { freeReplacements: 1 },
  desks: [
    { id: 'island', mode: 'whole-manifest', site: 'island' },
    { id: 'mainland', mode: 'entry', site: 'mainland' },
    { id: 'compliance', mode: 'entry', site: 'mainland' },
  ],
  reads: [],
  bindings: [],
  orders: [
    { id: 'A', item: 'X', desk: 'island', at: 1 },
    { id: 'B', item: 'Y', desk: 'mainland', at: 2 },
  ],
  handover: [
    { id: 'h-wrong', item: 'Y', order: 'A', kind: 'collected', desk: 'island', at: 10 },
  ],
  manifests: [
    { desk: 'island', version: 1, issued: ['A'], at: 1, kind: 'active' },
  ],
  ferries: [{ id: 'f1', depart: 20, arrive: 26 }],
  stock: [{ id: 'BK', grade: 'replacement', arrived: 1, site: 'island' }],
  refunds: [{ order: 'A', max: 5, paid: 2, at: 3 }],
};

test('资料推导：边界 K 读数按时间窗并案，与文件数组到达次序无关', () => {
  const engine = new CorrectionEngine(canonical);
  const byId = Object.fromEntries(engine.analyzeReads().map((a) => [a.readId, a]));
  assert.equal(byId.r1.classification, 'seal-witness');
  assert.equal(byId.r1.item, 'Y');
  assert.equal(byId.r1.paper, 'P1');
  assert.equal(byId.r1.orderId, 'B');
  assert.equal(byId.r2.classification, 'stale-reused-tag');
  assert.equal(byId.r2.bindingId, 'b1');
  assert.equal(byId.r2.item, 'X');
  assert.equal(byId.r2.orderId, 'A');
  assert.equal(byId.r3.classification, 'unbound-passive');

  const reversed = new CorrectionEngine({ ...canonical, reads: [...canonical.reads].reverse() });
  const revById = Object.fromEntries(reversed.analyzeReads().map((a) => [a.readId, a]));
  assert.deepEqual(
    ['r1', 'r2', 'r3'].map((id) => [revById[id].classification, revById[id].bindingId]),
    ['r1', 'r2', 'r3'].map((id) => [byId[id].classification, byId[id].bindingId]),
  );
});

test('资料推导：承诺份额、赔付余额与柜台模式', () => {
  const engine = new CorrectionEngine(canonical);
  const s = engine.settlement();
  const quotaA = s.quotas.find((q) => q.orderId === 'A');
  const quotaB = s.quotas.find((q) => q.orderId === 'B');
  assert.equal(quotaA.free, 1);
  assert.equal(quotaA.consumed, 1); // A1 accepted
  assert.equal(quotaA.remaining, 0);
  assert.equal(quotaB.consumed, 0); // B1 仅 requested
  assert.equal(quotaB.remaining, 1);

  const a1 = s.promises.find((p) => p.orderId === 'A1');
  assert.equal(a1.status, 'accepted');
  assert.equal(a1.item, 'S');
  assert.equal(s.stock.find((x) => x.id === 'S').reservedBy, 'A1');

  const acctA = engine.refundAccountView('A');
  assert.equal(acctA.cap, 8);
  assert.equal(acctA.paid, 3);
  assert.equal(acctA.balance, 5);
  assert.ok(acctA.shares.some((sh) => sh.shareId === 'A-NEXT-5' && sh.amount === 5));

  assert.equal(s.desks.find((d) => d.desk === 'island').mode, 'whole-manifest');
  assert.equal(s.desks.find((d) => d.desk === 'mainland').mode, 'entry');
});

test('双端独立复核可分别提交，核错前已有送回点', () => {
  const engine = new CorrectionEngine(canonical);
  engine.mergeBoundaryReads({ caseId: 'C1', tag: 'K', at: 22 });
  engine.submitReview({ id: 'rv1', endpoint: 'island-terminal', caseId: 'C1', conclusion: '岛端' });
  let c = engine.state.cases.get('C1');
  assert.equal(c.status, 'single-submitted');
  const dir = engine.issueReturnDirection({ id: 'r1', order: 'A', point: { desk: 'island', name: '岛柜' }, caseId: 'C1' });
  assert.equal(dir.issuedBeforeVerification, true);
  engine.submitReview({ id: 'rv2', endpoint: 'land-pack', caseId: 'C1', conclusion: '陆端' });
  c = engine.state.cases.get('C1');
  assert.equal(c.status, 'dual-submitted');
  assert.deepEqual(c.reviewEndpoints, ['island-terminal', 'land-pack']);
  engine.verifyCase({ caseId: 'C1', at: 22 });
  assert.equal(engine.state.cases.get('C1').status, 'verified');
  assert.throws(() => engine.verifyCase({ caseId: 'missing' }), DomainError);
});

test('已实领件在收件人持有期间，另一单不能凭系统配对领取；归还后才可流转', () => {
  const engine = new CorrectionEngine(inlineProfile);
  // h-wrong: Y 被 A 单在 island 领走（错标）
  assert.equal(engine._custody('Y').location, 'holder:order:A');
  assert.throws(
    () => engine.collect({ desk: 'mainland', ticket: 'B', order: 'B', item: 'Y', at: 11 }),
    (e) => e.code === 'ITEM_IN_RECIPIENT_HOLD',
  );
  // A 主动归还到 island
  engine.returnItem({ desk: 'island', order: 'A', item: 'Y', at: 12, mode: 'self' });
  assert.equal(engine._custody('Y').location, 'counter:island');
  // 陆端新柜台启用 B 条目名单前，B 仍不能领
  assert.throws(
    () => engine.collect({ desk: 'mainland', ticket: 'B', order: 'B', item: 'Y', at: 13 }),
    (e) => e.code === 'TICKET_NOT_ACTIVE',
  );
  engine.receiveManifest({ desk: 'mainland', version: 1, entries: [{ ticket: 'B', op: 'upsert', order: 'B' }] });
  engine.activateManifest({ desk: 'mainland', version: 1 });
  const r = engine.collect({ desk: 'mainland', ticket: 'B', order: 'B', item: 'Y', at: 14, actor: 'B' });
  assert.equal(r.custody, 'holder:order:B');
  // 同一单重复领取被拒
  assert.throws(
    () => engine.collect({ desk: 'mainland', ticket: 'B', order: 'B', item: 'Y', at: 15 }),
    (e) => e.code === 'ALREADY_HANDED',
  );
});

test('代办归还是合法路径，且记录代办人', () => {
  const engine = new CorrectionEngine(inlineProfile);
  engine.returnItem({ desk: 'island', order: 'A', item: 'Y', at: 12, mode: 'agent', agent: { name: '社区代办点' } });
  const h = engine.state.handovers.at(-1);
  assert.equal(h.mode, 'agent');
  assert.match(JSON.stringify(h.agent), /社区代办点/);
  assert.equal(engine._custody('Y').location, 'counter:island');
});

test('老柜台只能整份装名单：revoked 增量不可单独启用，整份新版本可替换', () => {
  const engine = new CorrectionEngine(canonical);
  // 种子 v1 已实启 [A]
  assert.deepEqual(engine.counterSettlement('island').roster, ['A']);
  assert.throws(
    () => engine.activateManifest({ desk: 'island', version: 2 }),
    (e) => e.code === 'WHOLE_LIST_REQUIRED',
  );
  engine.receiveManifest({ desk: 'island', version: 3, issued: ['A1'] });
  const act = engine.activateManifest({ desk: 'island', version: 3 });
  assert.deepEqual(act.roster, ['A1']);
  assert.equal(engine.counterSettlement('island').activeVersion, 3);

  const node = new CounterNode({ desk: { id: 'old2', mode: 'whole-manifest' } });
  node.loadManifest({ version: 1, issued: ['T1'] });
  assert.deepEqual(node.activate(1).roster, ['T1']);
  node.loadManifest({ version: 2, revoked: ['T1'] });
  assert.throws(() => node.activate(2), (e) => e.code === 'WHOLE_LIST_REQUIRED');
});

test('新柜台按条目换名单，只对实际启用版本负责', () => {
  const engine = new CorrectionEngine(contention);
  // 种子 port v1 条目 D 已启用
  assert.ok(engine.counterSettlement('port').entry.some((e) => e.ticket === 'D'));
  // v2 撤回仅收到、未启用 -> D 仍有效
  engine.receiveManifest({ desk: 'port', version: 2, entries: [{ ticket: 'D', op: 'revoke' }] });
  assert.ok(engine._ticketActiveAtDesk('port', 'D'));
  engine.activateManifest({ desk: 'port', version: 2 });
  assert.ok(!engine._ticketActiveAtDesk('port', 'D'));

  const node = new CounterNode({ desk: { id: 'new2', mode: 'entry' } });
  node.loadManifest({ version: 1, entries: [{ ticket: 'T', op: 'upsert' }] });
  node.activate(1);
  assert.equal(node._ticketActive('T'), true);
  node.loadManifest({ version: 2, entries: [{ ticket: 'T', op: 'revoke' }] });
  assert.equal(node._ticketActive('T'), true); // 未激活的版本不负责
  node.activate(2);
  assert.equal(node._ticketActive('T'), false);
});

test('离线动作回连分三类，且客户端幂等；无最终回执动作可被清点/实物记录互证', () => {
  const profile = {
    desks: [{ id: 'old', mode: 'whole-manifest' }],
    orders: [{ id: 'A', item: 'X', desk: 'old', at: 1 }],
    manifests: [{ desk: 'old', version: 1, issued: ['A'], at: 1, kind: 'active' }],
  };
  const engine = new CorrectionEngine(profile);
  const node = new CounterNode({ desk: { id: 'old', mode: 'whole-manifest' } });
  node.loadManifest(profile.manifests[0]);
  node.activate(1);
  node.collect({ clientId: 'c1', ticket: 'A', order: 'A', item: 'X', at: 5 });
  node.reject({ clientId: 'c2', ticket: 'A', order: 'A', item: 'X', at: 6, reason: 'DUP_SCAN' });
  node.returnItem({ clientId: 'c3', order: 'A', item: 'X', at: 7, withFinalReceipt: false });

  const bundle = node.bundle();
  const sync = engine.syncCounter({ desk: 'old', at: 8, actions: bundle.actions });
  assert.equal(sync.collected.length, 1);
  assert.equal(sync.rejected.length, 1);
  assert.equal(sync.unreceipted.length, 1);
  assert.equal(sync.unreceipted[0].reconciliation, 'reconciled-from-counter-local-log');
  assert.equal(engine._custody('X').location, 'counter:old');
  const handoverCount = engine.state.handovers.length;

  const replay = engine.syncCounter({ desk: 'old', at: 9, actions: bundle.actions });
  assert.equal(replay.duplicates.length, 3);
  assert.equal(engine.state.handovers.length, handoverCount);
});

test('回连动作能与现场 handover 指纹互证，不重复落实物账', () => {
  const engine = new CorrectionEngine(canonical);
  const sync = engine.syncCounter({
    desk: 'island', at: 23, actions: [
      { clientId: 'x1', kind: 'collect', ticket: 'A', order: 'A', item: 'Y', at: 15, result: 'done' },
      { clientId: 'x2', kind: 'return', order: 'A', item: 'Y', at: 21, result: 'done' },
      { clientId: 'x3', kind: 'collect', ticket: 'A', order: 'A', item: 'Y', at: 16, result: 'rejected', reason: 'DUP' },
    ],
  });
  assert.equal(sync.collected[0].reconciliation, 'matched-field-fact:h1');
  assert.equal(sync.returned[0].reconciliation, 'matched-field-return:h2');
  assert.equal(sync.rejected.length, 1);
  // 没有新增重复交接（h1/h2 仍各一条）
  assert.equal(engine.state.handovers.filter((h) => h.item === 'Y' && h.order === 'A').length, 2);
});

test('客服清账闸口：未清账拦截同票承诺；清账后已实领票仍不可再发', () => {
  const engine = new CorrectionEngine(canonical);
  assert.throws(
    () => engine.csIssuePromise({ desk: 'island', targetType: 'ticket', targetId: 'A', at: 16 }),
    (e) => e.code === 'COUNTER_UNSETTLED',
  );
  engine.settleCounter({ desk: 'island', at: 23 });
  assert.throws(
    () => engine.csIssuePromise({ desk: 'island', targetType: 'ticket', targetId: 'A' }),
    (e) => e.code === 'TARGET_ALREADY_SETTLED',
  );

  const fresh = new CorrectionEngine({ desks: [{ id: 'd', mode: 'entry' }], orders: [] });
  assert.throws(() => fresh.csIssuePromise({ desk: 'd', targetType: 'ticket', targetId: 'T1' }), (e) => e.code === 'COUNTER_UNSETTLED');
  fresh.settleCounter({ desk: 'd' });
  const c = fresh.csIssuePromise({ desk: 'd', targetType: 'ticket', targetId: 'T1' });
  assert.equal(c.targetId, 'T1');
});

test('替换配额：每份预约一次免费；已接受指定件受保护；通用分配选同站空闲件', () => {
  const engine = new CorrectionEngine(canonical);
  // B1 通用请求可分到同站 S2
  const alloc = engine.allocateReplacement({ at: 19, replacementId: 'B1' });
  assert.equal(alloc.allocated, true);
  assert.equal(alloc.item, 'S2');
  engine.notifyPromise({ replacementId: 'B1', at: 20 });
  engine.acceptPromise({ replacementId: 'B1', at: 20 });
  assert.equal(engine.state.orders.get('B1').status, 'accepted');
  assert.equal(engine.settlement().quotas.find((q) => q.orderId === 'B').consumed, 1);
  // A 已有 A1 用掉免费份额，再建免费替换被拒
  assert.throws(
    () => engine.createReplacement({ id: 'A2', replaces: 'A', at: 25 }),
    (e) => e.code === 'REPLACEMENT_QUOTA_EXHAUSTED',
  );
  const charged = engine.createReplacement({ id: 'A2', replaces: 'A', at: 25, charged: true });
  assert.equal(charged.id, 'A2');
  // 强取 A1 的 S 被保护拦截
  assert.throws(
    () => engine.allocateReplacement({ replacementId: 'B1', item: 'S' }),
    (e) => e.code === 'PROMISE_PROTECTED',
  );
});

test('单备用件争抢：无货返回 waitlisted，强取/偷换被拦；客户同意的指定变更允许', () => {
  const engine = new CorrectionEngine(contention);
  const alloc = engine.allocateReplacement({ at: 19, replacementId: 'D2' });
  assert.equal(alloc.allocated, false);
  assert.equal(alloc.code, 'NO_AVAILABLE_STOCK');
  assert.equal(alloc.waitlistEta.item, 'BK-2');
  assert.throws(() => engine.allocateReplacement({ replacementId: 'D2', item: 'BK-1' }), (e) => e.code === 'PROMISE_PROTECTED');
  assert.throws(
    () => engine.substituteDesignated({ replacementId: 'C2', fromItem: 'BK-1', toItem: 'BK-2' }),
    (e) => e.code === 'DESIGNATED_SUBSTITUTION_REQUIRES_CONSENT',
  );
  // 取得客户明确同意后才可换（留痕）
  const p = engine.substituteDesignated({ replacementId: 'C2', fromItem: 'BK-1', toItem: 'BK-2', customerConsent: true, at: 31 });
  assert.equal(p.item, 'BK-2');
  assert.equal(engine.state.stock.get('BK-1').reservedBy, null);
  assert.equal(engine.state.stock.get('BK-2').reservedBy, 'C2');
});

test('退款台账：余额、具体份额、超额与无账户拦截', () => {
  const engine = new CorrectionEngine(inlineProfile);
  const v = engine.refund({ order: 'A', amount: 3, shareId: 'A-R2', at: 4 });
  assert.equal(v.account.paid, 5);
  assert.equal(v.account.balance, 0);
  assert.throws(() => engine.refund({ order: 'A', amount: 1 }), (e) => e.code === 'REFUND_EXCEEDS_BALANCE');
  assert.throws(() => engine.refund({ order: 'B', amount: 1 }), (e) => e.code === 'NO_COMPENSATION_ACCOUNT');
  engine.openCompensation({ order: 'B', cap: 10 });
  const r = engine.refund({ order: 'B', amount: 10, shareId: 'B-10' });
  assert.equal(r.account.balance, 0);
});

test('船期：出发前锁定+交接回执；关船后锁定被拒，漏装件可退回待运或转合规', () => {
  const engine = new CorrectionEngine(contention);
  engine.lockTransfer({ id: 't1', item: 'BK-7', ferry: 'boat-a', at: 9, from: 'stock:north-island' });
  // 晚于出发时刻不能再锁定
  assert.throws(
    () => engine.lockTransfer({ id: 't-late', item: 'BK-8', ferry: 'boat-a', at: 11, from: 'stock:north-island' }),
    (e) => e.code === 'SAILING_CLOSED',
  );
  // BK-8 仍可在出发前锁定
  engine.lockTransfer({ id: 't2', item: 'BK-8', ferry: 'boat-a', at: 9, from: 'stock:north-island' });
  assert.throws(() => engine.recordHandoff({ transferId: 't1', stage: 'midway' }), (e) => e.code === 'HANDOFF_RECEIPT_REQUIRED');
  const closed = engine.closeSailing({ ferry: 'boat-a', at: 10 });
  assert.equal(closed.missed.length, 2);
  engine.returnToWaiting({ item: 'BK-7', at: 11 });
  assert.equal(engine._custody('BK-7').location, 'dock:north-island');
  engine.transferCompliance({ item: 'BK-8', toDesk: 'compliance', at: 11 });
  assert.equal(engine._custody('BK-8').location, 'compliance:compliance');

  // 正常船链：Y-like 用 R 走 boat-b
  engine.lockTransfer({ id: 'tr-r', item: 'R', ferry: 'boat-b', at: 19, order: 'D', from: 'counter:north', to: 'counter:port' });
  engine.recordHandoff({ transferId: 'tr-r', stage: 'midway', at: 23, receipt: 'MID-1' });
  assert.equal(engine._custody('R').location, 'ferry:boat-b');
  engine.recordHandoff({ transferId: 'tr-r', stage: 'arrival', at: 26, receipt: 'ARR-1', to: 'counter:port' });
  assert.equal(engine._custody('R').location, 'counter:port');
});

test('每日核对三账汇总与裁决读模型稳定', () => {
  const engine = new CorrectionEngine(canonical);
  const rec = engine.dailyReconcile({ at: 23 });
  assert.ok(rec.totals.feeAuthorized === 8);
  assert.ok(rec.totals.feePaid === 3);
  const vB = engine.receivableFor('B', { at: 19 });
  assert.equal(vB.order, 'B');
  assert.ok(Array.isArray(vB.candidates));
  assert.ok(vB.protectedItems.some((p) => p.item === 'S' && p.forOrder === 'A'));
});

test('换签只追加更正、封存生成新绑定并移动 custody，不改写历史绑定', () => {
  const engine = new CorrectionEngine(canonical);
  const before = engine.state.bindings.length;
  const swap = engine.recordLabelSwap({ id: 'sw1', at: 23, endpoint: 'island-terminal', desk: 'island', item: 'Y', tag: 'K', fromPaper: 'P1', toPaper: 'P1-FIX', reason: '纸签重贴更正' });
  assert.equal(swap.preservesHistory, true);
  assert.equal(engine.state.bindings.length, before); // 旧绑定原样保留
  const seal = engine.seal({ id: 'seal1', at: 24, item: 'X2', paper: 'P2', tag: 'K2' });
  assert.equal(seal.active[0], 24);
  assert.equal(engine._custody('X2').location, 'pack');
  assert.ok(engine.state.papers.has('P2'));
  assert.throws(() => engine.seal({ item: 'Z' }), (e) => e.code === 'SEAL_FIELDS_REQUIRED');
});

test('原件回站与有效补寄回执同一时刻到达：两种先后顺序结果一致且互不顶替', () => {
  const run = (returnFirst) => {
    const engine = new CorrectionEngine(inlineProfile);
    const steps = [
      () => engine.returnItem({ id: 'ret-y', at: 12, desk: 'island', order: 'A', item: 'Y' }),
      () => {
        engine.createReplacement({ id: 'A1', replaces: 'A', at: 12 });
        engine.allocateReplacement({ id: 'al-a1', at: 12, replacementId: 'A1', item: 'BK' });
        engine.notifyPromise({ replacementId: 'A1', at: 12 });
        engine.acceptPromise({ replacementId: 'A1', at: 12 });
      },
    ];
    if (!returnFirst) steps.reverse();
    for (const step of steps) step();
    return engine;
  };
  const e1 = run(true);
  const e2 = run(false);
  for (const e of [e1, e2]) {
    assert.equal(e._custody('Y').location, 'counter:island'); // 原件已回站
    assert.equal(e._custody('BK').location, 'stock:island'); // 替件仍在库存（领取前）
    assert.equal(e.state.stock.get('BK').reservedBy, 'A1');
    assert.equal(e.state.promises.get('A1').status, 'accepted'); // 补寄承诺已通知并接受
    assert.equal(e.settlement().quotas.find((q) => q.orderId === 'A').consumed, 1);
    // Y 的回站事实与 A1 补寄回执是两条独立事实
    assert.ok(e.state.handovers.some((h) => h.id === 'h-wrong' && h.kind === 'collected'));
    assert.ok(e.state.handovers.some((h) => h.id === 'ret-y' && h.kind === 'returned'));
  }
});
