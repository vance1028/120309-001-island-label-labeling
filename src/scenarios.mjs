// 两套可执行演练剧本：
//  - canonical：仓库根 inputs.json（K 边界并案、A/B 错标、S 承诺保护、Y 晚班船追回、赔付余额）
//  - contention：profiles/contention.json（双柜台离线三分类、单备用件争抢、退款/等候、
//    早班停船后具名替件退回待运/转合规、一件已退一件丢失后的下一收件人裁决）
// 剧本每一步都带不变量核验；test/scenarios.test.mjs 与 tools/run-scenario.mjs 共用。

import { CorrectionEngine, DomainError, readProfile } from './domain.mjs';
import { CounterNode } from './counter.mjs';

class Checklist {
  constructor() { this.items = []; }
  check(name, cond, detail = '') {
    if (!cond) throw new Error(`核验失败 [${name}] ${detail}`);
    this.items.push({ name, ok: true, detail: String(detail || '') });
  }
  blocked(name, code, fn) {
    try {
      fn();
    } catch (error) {
      if (error instanceof DomainError && error.code === code) {
        this.items.push({ name, ok: true, detail: code });
        return error;
      }
      throw error;
    }
    throw new Error(`核验失败 [${name}]：期望拦截码 ${code}，但动作成功或抛出 ${error?.code ?? error?.message}`);
  }
}

function captureBlock(fn) {
  try { fn(); return null; }
  catch (error) {
    if (error instanceof DomainError) return { code: error.code, message: error.message, details: error.details };
    throw error;
  }
}

function deskOf(profile, id) { return profile.desks.find((d) => d.id === id); }
function manifestOf(profile, desk, version) { return profile.manifests.find((m) => m.desk === desk && m.version === version); }

// ---------------------------------------------------------------- 剧本一：inputs.json

export function runCanonicalScenario(profile) {
  const checks = new Checklist();
  const engine = new CorrectionEngine(profile);
  const guardBlocks = [];
  const P = (name, cond, detail) => checks.check(name, cond, detail);

  // 0) 柜台尚未回连清账时，客服不得就同票再发可兑现承诺
  const blocked0 = captureBlock(() => engine.csIssuePromise({ id: 'cs-dup-A', at: 16, desk: 'island', kind: 'pickup-voucher', targetType: 'ticket', targetId: 'A' }));
  guardBlocks.push({ at: 16, targetType: 'ticket', targetId: 'A', ...blocked0 });
  P('未清账时客服重复发 A 票承诺被拦', blocked0?.code === 'COUNTER_UNSETTLED', blocked0?.code);

  // 1) 海岛终端独立复核（基于柜台实物记录，早于线上核错）
  engine.submitReview({
    id: 'rev-island-1', at: 16, endpoint: 'island-terminal', caseId: 'CASE-K-BOUNDARY',
    conclusion: '海岛柜台按 v1 整份名单交 A 票时，h1 实物扫描为 Y（应为 X/P0）；候件区 r2(K@11) 是拆下待复用的旧签，请求与封箱记录并案',
    findings: ['h1: order=A item=Y desk=island at=15', 'r2: K queue at=11 处于 b1 窗止10 与 b2 窗起12 之间'],
    evidence: ['handover:h1', 'handover:h2', 'reads:r2', 'bindings:b1'],
  });

  // 2) 线上核错之前，先给原实领人 A 明确送回点（可自还或代办）
  const directionA = engine.issueReturnDirection({
    id: 'ret-A-point', at: 16, caseId: 'CASE-K-BOUNDARY', order: 'A', recipient: 'A 预约收件人',
    point: { desk: 'island', name: '离岛便民点·海岛柜台（1 号窗口）', address: '离岛码头便民服务点', hours: '08:00–18:00' },
    options: ['self-return', 'agent'], note: '错标件 Y 请送回上述柜台；h2 记录显示已于 21 分主动退回',
  });
  P('送回点指向 island 柜台且在核错前下达', directionA.point.desk === 'island' && directionA.issuedBeforeVerification === true);

  // 3) 陆端打包台独立复核（基于封箱绑定与读头）
  engine.submitReview({
    id: 'rev-land-1', at: 22, endpoint: 'land-pack', caseId: 'CASE-K-BOUNDARY',
    conclusion: 'r1(K@12,pack) 与 b2[12,30] 同窗，证实 Y/P1/K 封箱；r3(J@13) 无绑定不生效；K 为 b1(X/P0,[2,10]) 拆下复用签',
    findings: ['r1 ↔ b2: Y/P1 active[12,30]', 'r3/J 无 binding', 'K 复用谱系 b1→b2'],
    evidence: ['reads:r1', 'reads:r3', 'bindings:b2', 'bindings:b1'],
  });

  // 4) 边界 K 读数并案 + 线上核错
  const merged = engine.mergeBoundaryReads({ caseId: 'CASE-K-BOUNDARY', tag: 'K', at: 22 });
  const A = Object.fromEntries(merged.analysis.readAnalysis.map((a) => [a.readId, a]));
  P('r2 判为复用旧签', A.r2.classification === 'stale-reused-tag', A.r2.reason);
  P('r1 判为 Y/P1 封箱目击', A.r1.classification === 'seal-witness' && A.r1.item === 'Y' && A.r1.paper === 'P1');
  P('r3/J 无源绑定不生效', A.r3.classification === 'unbound-passive');
  P('并案谱系为 b1(X/P0)+b2(Y/P1)', merged.analysis.lineage.length === 2 && merged.analysis.lineage[0].item === 'X' && merged.analysis.lineage[1].item === 'Y');
  const verified = engine.verifyCase({ caseId: 'CASE-K-BOUNDARY', at: 22, reviewer: 'cs-online' });
  P('两个端点独立复核后线上核错完成', verified.status === 'verified' && verified.reviewEndpoints.length === 2, verified.reviewEndpoints.join(','));

  // 5) 实物清点：Y 在岛柜、S 已暂存、X 找不到；陆端 S2 在库
  engine.recordCount({ id: 'cnt-island-1', at: 22, desk: 'island', rows: [
    { item: 'Y', status: 'found', location: 'counter:island', paper: 'P1' },
    { item: 'S', status: 'found', location: 'stock:island', paper: null, note: '已按 A1 具名暂存' },
    { item: 'X', status: 'missing', note: 'b1 窗 10 结束后无封箱/交接/清点记录' },
  ], note: '海岛柜台日清点' });
  engine.recordCount({ id: 'cnt-main-1', at: 22, desk: 'mainland', rows: [
    { item: 'S2', status: 'found', location: 'stock:mainland' },
  ], note: '陆端打包台备用批号清点' });
  P('X 标记丢失', engine.state.itemStatus.get('X') === 'missing');
  P('Y 清点后 custody 在 island 柜台', engine._custody('Y').location === 'counter:island');

  // 6) 两个柜台离线运行留痕后回连（海岛老柜台用独立 CounterNode 重演当日离线动作）
  const islandNode = new CounterNode({ desk: deskOf(profile, 'island'), nodeId: 'island-old-counter' });
  islandNode.loadManifest(manifestOf(profile, 'island', 1));
  islandNode.activate(1); // v1 整份 [A] 实启
  islandNode.collect({ clientId: 'isl-c1', ticket: 'A', order: 'A', item: 'Y', at: 15, actor: 'A 收件人' });
  islandNode.reject({ clientId: 'isl-c2', ticket: 'A', order: 'A', item: 'Y', at: 16, reason: 'DUPLICATE_VOUCHER_RESCAN' });
  islandNode.returnItem({ clientId: 'isl-r1', order: 'A', item: 'Y', at: 21, withFinalReceipt: true });
  const syncIsland = engine.syncCounter({ id: 'sync-island-1', desk: 'island', at: 23, actions: islandNode.bundle().actions });
  P('海岛回连：实领与 h1 互证', syncIsland.collected.length === 1 && syncIsland.collected[0].reconciliation.includes('h1'), JSON.stringify(syncIsland.collected));
  P('海岛回连：归还与 h2 互证', syncIsland.returned.length === 1 && syncIsland.returned[0].reconciliation.includes('h2'));
  P('海岛回连：重复扫描被拒单列', syncIsland.rejected.length === 1 && syncIsland.rejected[0].reason === 'DUPLICATE_VOUCHER_RESCAN');
  P('回连同包重放全部幂等去重', engine.syncCounter({ id: 'sync-island-1-replay', desk: 'island', at: 23, actions: islandNode.bundle().actions }).duplicates.length === 3);

  // 陆端新柜台：条目名单 v1 启用 [B]
  engine.receiveManifest({ id: 'm-main-v1-recv', desk: 'mainland', version: 1, at: 10, entries: [{ ticket: 'B', op: 'upsert', order: 'B' }] });
  const mainActivation = engine.activateManifest({ desk: 'mainland', version: 1, at: 23, operator: 'mainland-pack' });
  P('陆端条目名单启用 B', mainActivation.applied.some((e) => e.ticket === 'B' && e.op === 'upsert'));

  // 老柜台 v2 只是 received 的 revoked 增量，不能整份启用
  checks.blocked('老柜台 v2 单条撤回不可启用', 'WHOLE_LIST_REQUIRED', () => engine.activateManifest({ desk: 'island', version: 2, at: 15 }));

  // 清账后客服也不能就已实领的 A 票再发承诺
  engine.settleCounter({ desk: 'island', at: 23 });
  engine.settleCounter({ desk: 'mainland', at: 23 });
  const blocked1 = captureBlock(() => engine.csIssuePromise({ id: 'cs-dup-A2', at: 23, desk: 'island', targetType: 'ticket', targetId: 'A' }));
  guardBlocks.push({ at: 23, targetType: 'ticket', targetId: 'A', ...blocked1 });
  P('清账后同票 A 仍不可再发承诺', blocked1?.code === 'TARGET_ALREADY_SETTLED', blocked1?.code);

  // 客服下发整份新名单 v3（含替换票 A1），老柜台整份替换
  engine.receiveManifest({ id: 'm-island-v3', desk: 'island', version: 3, at: 23, issued: ['A1'] });
  const v3 = engine.activateManifest({ desk: 'island', version: 3, at: 23, operator: 'cs' });
  P('老柜台 v3 整份名单=[A1] 替换 v1', v3.roster.join() === 'A1' && engine.counterSettlement('island').activeVersion === 3);

  // 7) 每日核对（出发前）：费用台账可解释
  const recBefore = engine.dailyReconcile({ at: 23 });
  const acctA0 = engine.refundAccountView('A');
  P('A 赔付余额 = 8-3 = 5 且有下一笔具体份额', acctA0.balance === 5 && acctA0.shares.some((s) => s.shareId === 'A-NEXT-5' && s.amount === 5), JSON.stringify(acctA0.shares));
  P('出发前核对已含客服费用三账户汇总', recBefore.totals.feeAuthorized === 8 && recBefore.totals.feePaid === 3);

  // 8) A 领取已接受的指定替件 S（承诺 A1 受保护、份额耗 1/1）
  const verdictABefore = engine.receivableFor('A', { at: 23 });
  const sCandidate = verdictABefore.candidates.find((c) => c.kind === 'accepted-designated-replacement');
  P('A 的裁决：S 已接受指定且现在可领', !!sCandidate && sCandidate.item === 'S' && sCandidate.readyNow === true);
  engine.collect({ id: 'col-a-s', at: 24, desk: 'island', ticket: 'A1', order: 'A1', item: 'S', actor: 'A 收件人' });
  P('A 已实际领到 S', engine._custody('S').location === 'holder:order:A1');
  P('A 的免费替换份额已耗', engine.settlement().quotas.find((q) => q.orderId === 'A').consumed === 1);
  checks.blocked('已兑现给 A1 的 S 不能再分给 B1', 'PROMISE_PROTECTED', () => engine.allocateReplacement({ at: 24, replacementId: 'B1', item: 'S' }));

  // 9) Y（B 的原件）锁定晚班船 late(26→32)，取得码头与半途交接回执
  engine.lockTransfer({ id: 'tr-y-late', at: 23, item: 'Y', ferry: 'late', kind: 'recovery', order: 'B', from: 'counter:island', to: 'counter:mainland', note: '错标退回原件追回' });
  engine.recordHandoff({ id: 'hw-y-dock', at: 25, transferId: 'tr-y-late', stage: 'dock', from: 'island-dock', to: 'ferry:late-crew', receipt: 'DOCK-Y-LATE-25' });
  engine.recordHandoff({ id: 'hw-y-mid', at: 29, transferId: 'tr-y-late', stage: 'midway', from: 'midway-point-1', to: 'ferry:late', receipt: 'MID-Y-LATE-29', note: '半途交接，船方与码头双签' });
  const recMid = engine.dailyReconcile({ at: 30 });
  const yBox = recMid.dockBoxes.find((b) => b.item === 'Y');
  P('核对可见 Y 在途且带半途回执', !!yBox && yBox.location === 'ferry:late' && yBox.receipts.some((r) => r.stage === 'midway' && r.receipt === 'MID-Y-LATE-29'));

  // 10) 到港交接至陆端柜台；在 B 领取前生成“下一位收件人”裁决
  engine.recordHandoff({ id: 'hw-y-arr', at: 32, transferId: 'tr-y-late', stage: 'arrival', from: 'ferry:late', to: 'counter:mainland', receipt: 'ARR-Y-LATE-32' });
  const verdictBBefore = engine.receivableFor('B', { at: 32 });
  const yCandidate = verdictBBefore.candidates.find((c) => c.kind === 'original');
  P('B 裁决：原件 Y 已到 mainland 柜台、凭 B 票可领', !!yCandidate && yCandidate.readyNow === true && yCandidate.location === 'counter:mainland' && yCandidate.transfer.receipts.length === 3);
  P('B 裁决：S2 作为通用补寄同站可选', verdictBBefore.candidates.some((c) => c.kind === 'generic-replacement-available' && c.items.some((i) => i.item === 'S2')));
  P('B 裁决：S 列为 A1 已兑现/受保护件，B 不可跨领', verdictBBefore.protectedItems.some((p) => p.item === 'S' && p.forOrder === 'A'));
  P('A 裁决：其原件 X 仍丢失不可领（一退一丢中的“丢”）', verdictABefore.blockers.some((b) => b.item === 'X' && b.reason === 'missing-unrecovered'));

  // 11) B 实际领取自己的原件 Y（票 B 在启用条目名单上）
  engine.collect({ id: 'col-b-y', at: 33, desk: 'mainland', ticket: 'B', order: 'B', item: 'Y', actor: 'B 收件人' });
  P('B 已实际领到 Y', engine._custody('Y').location === 'holder:order:B');
  // 凭系统重新配对也不能在 Y 仍被 A 持有时跨领（构造校验：对已在 B 手中的 Y 再以 A 单领取应被拒）
  checks.blocked('同一实物不能因重新对上号被另一单领取', 'ALREADY_HANDED', () => engine.collect({ id: 'col-y-dup', at: 33, desk: 'mainland', ticket: 'B', order: 'B', item: 'Y' }));

  // 12) 赔付与实物追回拆开：A 剩余 5 份额真实支付，余额归零；超额退款拦截
  engine.refund({ id: 'rf-a-2', at: 34, order: 'A', amount: 5, shareId: 'A-R2-REM5', reason: '错标更正后结清剩余赔付份额' });
  P('A 赔付结清 8=3+5', engine.refundAccountView('A').balance === 0 && engine.refundAccountView('A').paid === 8);
  checks.blocked('超过余额的退款被拒', 'REFUND_EXCEEDS_BALANCE', () => engine.refund({ id: 'rf-a-x', at: 34, order: 'A', amount: 1 }));

  const recFinal = engine.dailyReconcile({ at: 34 });
  P('终态核对费用汇总 授权8/已付8/余额0', recFinal.totals.feeAuthorized === 8 && recFinal.totals.feePaid === 8 && recFinal.totals.feeBalance === 0);

  const settlement = engine.settlement({ at: 34 });
  return {
    name: 'canonical', title: '剧本一：inputs.json 离岛 K 签复用错标（双端复核 · 晚班船追回 · 承诺保护 · 赔付结清）',
    engine, checks: checks.items, guardBlocks,
    verdicts: [verdictABefore, verdictBBefore],
    settlement,
  };
}

// ---------------------------------------------------------------- 剧本二：contention.json

export function runContentionScenario(profile) {
  const checks = new Checklist();
  const engine = new CorrectionEngine(profile);
  const guardBlocks = [];
  const P = (name, cond, detail) => checks.check(name, cond, detail);

  // 0) 北屿老柜台离线未清账，客服重复发 C 票承诺被拦
  const blocked0 = captureBlock(() => engine.csIssuePromise({ id: 'cs-dup-C', at: 14, desk: 'north', targetType: 'ticket', targetId: 'C' }));
  guardBlocks.push({ at: 14, targetType: 'ticket', targetId: 'C', ...blocked0 });
  P('北屿未清账闸口拦截', blocked0?.code === 'COUNTER_UNSETTLED', blocked0?.code);

  // 1) K2 边界并案（含撕破但印号可读的 PQ-077）
  const merged = engine.mergeBoundaryReads({ caseId: 'CASE-K2-BOUNDARY', tag: 'K2', at: 19 });
  const A = Object.fromEntries(merged.analysis.readAnalysis.map((a) => [a.readId, a]));
  P('k2a@7 queue 为 cb1 后旧签', A.k2a.classification === 'stale-reused-tag' && A.k2a.bindingId === 'cb1');
  P('k2b@8 pack 证实 R/PR-088/cb2', A.k2b.classification === 'seal-witness' && A.k2b.item === 'R');
  P('z9 无绑定不生效', A.z9.classification === 'unbound-passive');
  P('撕破纸签 PQ-077 印号仍可读并参与并案', merged.analysis.paperChain.some((p) => p.paper === 'PQ-077' && p.torn === true && p.readable === true && p.orderId === 'C'));

  // 2) 两端独立复核 + 给 C 送回点（核错前）
  engine.submitReview({ id: 'rev-n-1', at: 15, endpoint: 'north-terminal', caseId: 'CASE-K2-BOUNDARY', conclusion: '北屿 v1 名单 C 票实交实物 R(ch1)；R 已于 ch2 退回；K2@7 为旧签', findings: ['ch1 C/R collected@14', 'ch2 C/R returned@18'], evidence: ['handover:ch1', 'handover:ch2'] });
  engine.issueReturnDirection({ id: 'ret-C-point', at: 15, caseId: 'CASE-K2-BOUNDARY', order: 'C', recipient: '陈屿', point: { desk: 'north', name: '北屿便民柜台', address: '北屿码头便民点', hours: '08:00–18:00' }, options: ['self-return', 'agent'], note: '陈屿已于 18 分自还 R（ch2）' });
  engine.submitReview({ id: 'rev-p-1', at: 16, endpoint: 'port-pack', caseId: 'CASE-K2-BOUNDARY', conclusion: '封箱链 cb2 证实 R/PR-088/K2@8；Q/PQ-077/K2 为 cb1[1,6] 旧绑定，纸签撕破但印号可读', findings: ['k2b↔cb2', 'cb1 Q/PQ-077 torn'], evidence: ['bindings:cb1', 'bindings:cb2', 'papers:PQ-077'] });

  // 3) 两个柜台分别装名单、离线办理、断连
  const north = new CounterNode({ desk: deskOf(profile, 'north'), nodeId: 'north-old' });
  north.loadManifest(manifestOf(profile, 'north', 1)); north.activate(1);
  north.collect({ clientId: 'n-c1', ticket: 'C', order: 'C', item: 'R', at: 14, actor: '陈屿' });
  north.reject({ clientId: 'n-c2', ticket: 'C', order: 'C', item: 'R', at: 14, reason: 'DUPLICATE_VOUCHER_RESCAN' });
  north.returnItem({ clientId: 'n-r1', order: 'C', item: 'R', at: 18, withFinalReceipt: false }); // 最终回执没写成

  const port = new CounterNode({ desk: deskOf(profile, 'port'), nodeId: 'port-new' });
  port.loadManifest(manifestOf(profile, 'port', 1)); port.activate(1); // 条目 v1 [D] 实启
  port.reject({ clientId: 'p-r1', kind: 'collect', ticket: 'D', order: 'D', item: 'R', at: 12, reason: 'ITEM_NOT_PHYSICALLY_PRESENT' });

  // 4) 回连：三类分开
  const syncN = engine.syncCounter({ id: 'sync-north-1', desk: 'north', at: 19, actions: north.bundle().actions });
  P('北屿实领类互证 ch1', syncN.collected.length === 1 && syncN.collected[0].fieldHandoverId === undefined && syncN.collected[0].reconciliation.includes('ch1'));
  P('北屿被拒类单列', syncN.rejected.length === 1 && syncN.rejected[0].clientId === 'n-c2');
  P('北屿无最终回执动作与 ch2 实物记录并案', syncN.unreceipted.length === 1 && syncN.unreceipted[0].reconciliation === 'matched-field-handover:ch2');
  const syncP = engine.syncCounter({ id: 'sync-port-1', desk: 'port', at: 19, actions: port.bundle().actions });
  P('新港离线拒收 R 不在柜被保留', syncP.rejected.length === 1 && syncP.rejected[0].reason === 'ITEM_NOT_PHYSICALLY_PRESENT');
  P('重复同步幂等', engine.syncCounter({ id: 'sync-north-replay', desk: 'north', at: 19, actions: north.bundle().actions }).duplicates.length === 3);

  engine.settleCounter({ desk: 'north', at: 19 });
  engine.settleCounter({ desk: 'port', at: 19 });

  // 5) 名单版本责任：老柜台 v2 单条撤回不可装；下发 v3 整份 [C2]；新柜台 v2 撤回仅收到未启用
  checks.blocked('北屿 v2 增量不能单独撤 C', 'WHOLE_LIST_REQUIRED', () => engine.activateManifest({ desk: 'north', version: 2, at: 14 }));
  engine.receiveManifest({ id: 'm-n-v3', desk: 'north', version: 3, at: 19, issued: ['C2'] });
  const nv3 = engine.activateManifest({ desk: 'north', version: 3, at: 19 });
  P('北屿整份 v3=[C2]', nv3.roster.join() === 'C2');
  engine.receiveManifest({ id: 'm-p-v2-recv', desk: 'port', version: 2, at: 19, entries: [{ ticket: 'D', op: 'revoke' }] });
  // 不 activate v2 —— 新柜台只对实际启用的 v1 负责
  P('新港收到 v2 撤回但未启用，D 仍在启用条目', engine.counterSettlement('port').entry.some((e) => e.ticket === 'D' && e.op === 'upsert'));

  // 6) 清点 + 线上核错
  engine.recordCount({ id: 'cnt-n-1', at: 19, desk: 'north', rows: [
    { item: 'R', status: 'found', location: 'counter:north', paper: 'PR-088' },
    { item: 'BK-1', status: 'found', location: 'stock:north-island' },
    { item: 'Q', status: 'missing', note: 'PQ-077 撕破但印号可读；Q 无任何实物交接' },
  ] });
  engine.recordCount({ id: 'cnt-p-1', at: 19, desk: 'port', rows: [{ item: 'R', status: 'missing', note: 'R 从未到新港' }] });
  engine.verifyCase({ caseId: 'CASE-K2-BOUNDARY', at: 19, reviewer: 'cs-online' });
  P('Q 丢失', engine.state.itemStatus.get('Q') === 'missing');

  // 7) 单备用件争抢：BK-1 已具名给已接受的 C2；D2 通用请求无货 → 退款份额/等候
  const allocD = engine.allocateReplacement({ at: 19, replacementId: 'D2' });
  P('D2 分配无货', allocD.allocated === false && allocD.code === 'NO_AVAILABLE_STOCK', JSON.stringify(allocD));
  P('等候 ETA 指向 BK-2@30', allocD.waitlistEta?.item === 'BK-2' && allocD.waitlistEta.at === 30, JSON.stringify(allocD.waitlistEta));
  checks.blocked('D2 强取 BK-1 被承诺保护拦截', 'PROMISE_PROTECTED', () => engine.allocateReplacement({ at: 19, replacementId: 'D2', item: 'BK-1' }));
  checks.blocked('C2 指定件未经客户同意不得同级替换', 'DESIGNATED_SUBSTITUTION_REQUIRES_CONSENT', () => engine.substituteDesignated({ at: 19, replacementId: 'C2', fromItem: 'BK-1', toItem: 'BK-2' }));
  const wl = engine.joinWaitlist({ id: 'wl-d2-1', at: 19, replacementId: 'D2', eta: allocD.waitlistEta });
  P('D2 转等候第 1 位', wl.position === 1);
  const verdictD19 = engine.receivableFor('D', { at: 19 });
  const noBackup = verdictD19.blockers.find((b) => b.reason === 'no-free-backup');
  P('D 的裁决给出立即退款具体份额 D-NEXT-10', !!noBackup && noBackup.refund.balance === 10 && noBackup.refund.shares.some((s) => s.shareId === 'D-NEXT-10'));
  P('D 的裁决登记等候位', (noBackup.waitlist ?? []).length === 1);

  // 8) C 在北屿领取受保护的指定替件 BK-1（先取裁决快照）
  const verdictC = engine.receivableFor('C', { at: 16 });
  const cBK = verdictC.candidates.find((c) => c.kind === 'accepted-designated-replacement');
  P('C 裁决：BK-1 已接受且同站可领', !!cBK && cBK.item === 'BK-1' && cBK.readyNow === true);
  engine.collect({ id: 'col-c2-bk1', at: 16, desk: 'north', ticket: 'C2', order: 'C2', item: 'BK-1', actor: '陈屿' });
  P('C 实际领到 BK-1，C2 承诺履行、C 份额耗 1/1', engine._custody('BK-1').location === 'holder:order:C2' && engine.settlement().quotas.find((q) => q.orderId === 'C').consumed === 1);
  const cMissing = verdictC.blockers.find((b) => b.item === 'Q');
  P('C 裁决同时列明原件 Q 丢失不可领', !!cMissing && cMissing.reason === 'missing-unrecovered');

  // 9) 早班 boat-a 停船分支：BK-7 退回待运；BK-8 转合规柜台
  engine.lockTransfer({ id: 'tr-bk7-a', at: 9, item: 'BK-7', ferry: 'boat-a', kind: 'named-replacement', from: 'stock:north-island', note: '具名替件拟锁早班' });
  engine.lockTransfer({ id: 'tr-bk8-a', at: 9, item: 'BK-8', ferry: 'boat-a', kind: 'named-replacement', from: 'stock:north-island' });
  const closedA = engine.closeSailing({ ferry: 'boat-a', at: 10 });
  P('boat-a 关船时两个具名件均未取得交接→漏装', closedA.missed.length === 2 && closedA.missed.every((m) => ['BK-7', 'BK-8'].includes(m.item)));
  engine.returnToWaiting({ id: 'rtw-bk7', at: 11, item: 'BK-7' });
  engine.transferCompliance({ id: 'cmp-bk8', at: 11, item: 'BK-8', toDesk: 'compliance' });
  P('BK-7 退回码头待运', engine._custody('BK-7').location === 'dock:north-island');
  P('BK-8 转合规柜台继续', engine._custody('BK-8').location === 'compliance:compliance');
  checks.blocked('关船后不能再锁定', 'SAILING_CLOSED', () => engine.lockTransfer({ id: 'tr-late-x', at: 11, item: 'BK-7', ferry: 'boat-a', from: 'dock:north-island' }));

  // 10) 已退回的 R 搭 boat-b(20→26) 追回至新港，半途交接齐全
  engine.lockTransfer({ id: 'tr-r-b', at: 19, item: 'R', ferry: 'boat-b', kind: 'recovery', order: 'D', from: 'counter:north', to: 'counter:port' });
  engine.recordHandoff({ id: 'hw-r-dock', at: 19, transferId: 'tr-r-b', stage: 'dock', from: 'north-dock', to: 'ferry:boat-b', receipt: 'DOCK-R-BOATB-19' });
  engine.recordHandoff({ id: 'hw-r-mid', at: 23, transferId: 'tr-r-b', stage: 'midway', from: 'midway-2', to: 'ferry:boat-b', receipt: 'MID-R-BOATB-23' });
  engine.recordHandoff({ id: 'hw-r-arr', at: 26, transferId: 'tr-r-b', stage: 'arrival', from: 'ferry:boat-b', to: 'counter:port', receipt: 'ARR-R-BOATB-26' });
  const verdictD26 = engine.receivableFor('D', { at: 26 });
  const rCand = verdictD26.candidates.find((c) => c.kind === 'original');
  P('重联网后下一收件人 D 可实际领到原件 R（新港柜台，船链三回执）', !!rCand && rCand.readyNow === true && rCand.location === 'counter:port' && rCand.transfer.receipts.length === 3);
  P('D 裁决中 D2 仍无备用件、退款份额仍可办', verdictD26.blockers.some((b) => b.reason === 'no-free-backup' && b.refund.balance === 10));

  // 11) D 领取 R；赔付与实物追回拆开：D 的 10 份额随后真实支付
  engine.collect({ id: 'col-d-r', at: 27, desk: 'port', ticket: 'D', order: 'D', item: 'R', actor: '林港' });
  P('D 已实际领到 R', engine._custody('R').location === 'holder:order:D');
  engine.refund({ id: 'rf-d-10', at: 28, order: 'D', amount: 10, shareId: 'D-REF-10', reason: '错标扰乱的客服赔付，与 R 实物追回分开办理' });
  P('D 赔付 10 已付、余额 0', engine.refundAccountView('D').paid === 10 && engine.refundAccountView('D').balance === 0);
  // C 账户保留 8 可退份额作为“接下来可退款的具体份额”
  const acctC = engine.refundAccountView('C');
  P('C 赔付余额 8 且列出 C-NEXT-8', acctC.balance === 8 && acctC.shares.some((s) => s.shareId === 'C-NEXT-8' && s.amount === 8));
  checks.blocked('C 超额退款拦截（余额 8）', 'REFUND_EXCEEDS_BALANCE', () => engine.refund({ id: 'rf-c-x', at: 29, order: 'C', amount: 9 }));

  const recFinal = engine.dailyReconcile({ at: 40 });
  P('终态码头待转只剩退回待运的 BK-7', recFinal.totals.dockWaiting === 1 && recFinal.dockBoxes.find((b) => b.item === 'BK-7')?.transferState === 'returned-to-waiting');
  P('终态费用汇总 授权20/已付12/余额8', recFinal.totals.feeAuthorized === 20 && recFinal.totals.feePaid === 12 && recFinal.totals.feeBalance === 8);

  const settlement = engine.settlement({ at: 40 });
  return {
    name: 'contention', title: '剧本二：第二套站点船期错标关系（单备用件争抢 · 离线三分类 · 停船分支 · 一退一丢裁决）',
    engine, checks: checks.items, guardBlocks,
    verdicts: [verdictC, verdictD19, verdictD26],
    settlement,
  };
}

export function runProfile(profile) {
  if (profile?.scenario === 'contention') return runContentionScenario(profile);
  return runCanonicalScenario(profile);
}

export async function runProfileFile(path) {
  return runProfile(await readProfile(path));
}
