import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runProfileFile } from '../src/scenarios.mjs';

const root = new URL('../', import.meta.url);
const canonicalPath = fileURLToPath(new URL('inputs.json', root));
const contentionPath = fileURLToPath(new URL('profiles/contention.json', root));

test('剧本一（inputs.json）33 项不变量全部通过并给出关键裁决', async () => {
  const r = await runProfileFile(canonicalPath);
  assert.equal(r.name, 'canonical');
  assert.equal(r.checks.length, 33);
  assert.ok(r.checks.every((c) => c.ok), r.checks.filter((c) => !c.ok).map((c) => c.name).join('; '));

  const s = r.settlement;
  // 并案
  const caseK = s.cases.find((c) => c.id === 'CASE-K-BOUNDARY');
  assert.equal(caseK.status, 'verified');
  assert.deepEqual(caseK.reviewEndpoints.sort(), ['island-terminal', 'land-pack']);
  // 旧实领永久保留
  assert.ok(s.handovers.some((h) => h.id === 'h1' && h.item === 'Y' && h.order === 'A' && h.kind === 'collected'));
  assert.ok(s.handovers.some((h) => h.id === 'h2' && h.kind === 'returned'));
  // 赔付余额轨迹
  const acctA = s.refunds.find((a) => a.order === 'A');
  assert.equal(acctA.cap, 8);
  assert.equal(acctA.paid, 8);
  assert.equal(acctA.balance, 0);
  assert.ok(acctA.entries.some((e) => e.shareId === 'SEED-A-18' && e.amount === 3));
  assert.ok(acctA.entries.some((e) => e.shareId === 'A-R2-REM5' && e.amount === 5));
  // 最终实物归属
  const custody = Object.fromEntries(s.custody.map((c) => [c.item, c.location]));
  assert.equal(custody.Y, 'holder:order:B');
  assert.equal(custody.S, 'holder:order:A1');
  // 两个柜台清账 + 老柜台 v3 整份
  const island = s.desks.find((d) => d.desk === 'island');
  assert.equal(island.cleared, true);
  assert.equal(island.activeVersion, 3);
  assert.deepEqual(island.roster, ['A1']);
  // 闸口拦截记录
  assert.ok(r.guardBlocks.some((g) => g.code === 'COUNTER_UNSETTLED'));
  assert.ok(r.guardBlocks.some((g) => g.code === 'TARGET_ALREADY_SETTLED'));
  // B 的重联网裁决快照（领取前）：Y 可领、S 受保护
  const verdictB = r.verdicts[1];
  const y = verdictB.candidates.find((c) => c.kind === 'original');
  assert.equal(y.item, 'Y');
  assert.equal(y.readyNow, true);
  assert.equal(y.transfer.receipts.length, 3);
  assert.ok(verdictB.protectedItems.some((p) => p.item === 'S'));
});

test('剧本二（contention）36 项不变量全部通过：争抢/离线三分类/停船分支/一退一丢', async () => {
  const r = await runProfileFile(contentionPath);
  assert.equal(r.name, 'contention');
  assert.equal(r.checks.length, 36);
  assert.ok(r.checks.every((c) => c.ok), r.checks.filter((c) => !c.ok).map((c) => c.name).join('; '));

  const s = r.settlement;
  // 离线三分类
  const syncN = s.syncs.find((x) => x.syncId === 'sync-north-1');
  assert.equal(syncN.collected.length, 1);
  assert.equal(syncN.rejected.length, 1);
  assert.equal(syncN.unreceipted.length, 1);
  assert.equal(syncN.unreceipted[0].reconciliation, 'matched-field-handover:ch2');
  // 单备用件承诺保护 + 等候
  const d2 = s.promises.find((p) => p.orderId === 'D2');
  assert.equal(d2.status, 'waitlisted');
  assert.equal(d2.item, null);
  assert.equal(s.waitlist[0].position, 1);
  // 停船分支
  assert.equal(s.custody.find((c) => c.item === 'BK-7').location, 'dock:north-island');
  assert.equal(s.custody.find((c) => c.item === 'BK-8').location, 'compliance:compliance');
  // 一退一丢后的最终归属
  const custody = Object.fromEntries(s.custody.map((c) => [c.item, c.location]));
  assert.equal(custody.R, 'holder:order:D');
  assert.equal(custody['BK-1'], 'holder:order:C2');
  assert.equal(s.itemStatus.find((x) => x.item === 'Q').status, 'missing');
  // 赔付拆开
  const acctD = s.refunds.find((a) => a.order === 'D');
  assert.equal(acctD.paid, 10);
  const acctC = s.refunds.find((a) => a.order === 'C');
  assert.equal(acctC.balance, 8);
  assert.ok(acctC.shares.some((sh) => sh.shareId === 'C-NEXT-8'));
  // D 在 R 到港后、领取前的裁决
  const verdictD26 = r.verdicts[2];
  const rCand = verdictD26.candidates.find((c) => c.kind === 'original');
  assert.equal(rCand.readyNow, true);
  assert.equal(rCand.location, 'counter:port');
});
