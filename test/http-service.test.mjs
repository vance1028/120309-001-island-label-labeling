import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const filename = fileURLToPath(new URL('../inputs.json', import.meta.url));
const program = fileURLToPath(new URL('../tools/correction-service.mjs', import.meta.url));

test('纠正服务 HTTP：结算/复核/同步/闸口/退款全链路与错误码', { timeout: 15000 }, async (t) => {
  const child = spawn(process.execPath, [program, filename], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill();
    await exit;
  });

  const first = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('服务退出'); })]);
  const root = 'http://127.0.0.1:' + JSON.parse(first[0]).port;
  const call = async (path, options = {}) => {
    const res = await fetch(root + path, {
      headers: { connection: 'close', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(5000),
      ...options,
    });
    let body = null;
    try { body = await res.json(); } catch { /* 非 JSON */ }
    return { status: res.status, body };
  };
  const command = (method, args = {}) => call('/api/command', { method: 'POST', body: JSON.stringify({ method, args }) });

  const health = await call('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);

  const state0 = await call('/api/settlement');
  assert.equal(state0.status, 200);
  assert.equal(state0.body.settlement.readAnalysis.length, 3);
  assert.equal(state0.body.settlement.profile.scenario, 'canonical');

  const verdictA = await call('/api/receivable/A?at=23');
  assert.equal(verdictA.status, 200);
  assert.equal(verdictA.body.verdict.order, 'A');
  assert.ok(verdictA.body.verdict.candidates.some((c) => c.item === 'S'));

  const merged = await command('mergeBoundaryReads', { caseId: 'CASE-K-BOUNDARY', tag: 'K', at: 22 });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.result.analysis.readAnalysis.length, 3);
  assert.match(merged.body.result.analysis.verdict, /错标交付点/);

  const rv1 = await command('submitReview', { id: 'http-rv-1', at: 16, endpoint: 'island-terminal', conclusion: '岛端复核' });
  assert.equal(rv1.status, 200);
  const rv2 = await command('submitReview', { id: 'http-rv-2', at: 22, endpoint: 'land-pack', conclusion: '陆端复核' });
  assert.equal(rv2.status, 200);
  const state1 = await call('/api/settlement');
  const caseK = state1.body.settlement.cases.find((c) => c.id === 'CASE-K-BOUNDARY');
  assert.deepEqual(caseK.reviewEndpoints.sort(), ['island-terminal', 'land-pack']);

  const dir = await command('issueReturnDirection', { id: 'http-ret', order: 'A', point: { desk: 'island', name: '离岛便民点' } });
  assert.equal(dir.status, 200);
  assert.equal(dir.body.result.point.desk, 'island');

  // 未清账闸口
  const blocked = await command('csIssuePromise', { desk: 'island', targetType: 'ticket', targetId: 'A' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'COUNTER_UNSETTLED');

  // 回连同步：与 h1/h2 指纹互证
  const sync = await command('syncCounter', {
    desk: 'island', at: 23,
    actions: [
      { clientId: 'http-c1', kind: 'collect', ticket: 'A', order: 'A', item: 'Y', at: 15, result: 'done' },
      { clientId: 'http-c2', kind: 'return', order: 'A', item: 'Y', at: 21, result: 'done' },
    ],
  });
  assert.equal(sync.status, 200);
  assert.equal(sync.body.result.collected[0].reconciliation, 'matched-field-fact:h1');
  assert.equal(sync.body.result.returned[0].reconciliation, 'matched-field-return:h2');

  await command('settleCounter', { desk: 'island', at: 23 });
  // 老柜台 v2 单条撤回不可启用
  const badActivate = await command('activateManifest', { desk: 'island', version: 2 });
  assert.equal(badActivate.status, 409);
  assert.equal(badActivate.body.error.code, 'WHOLE_LIST_REQUIRED');

  // 退款份额
  const refund = await command('refund', { order: 'A', amount: 5, shareId: 'HTTP-A-REM5' });
  assert.equal(refund.status, 200);
  assert.equal(refund.body.result.account.balance, 0);
  const over = await command('refund', { order: 'A', amount: 1 });
  assert.equal(over.status, 409);
  assert.equal(over.body.error.code, 'REFUND_EXCEEDS_BALANCE');

  // 命令白名单与坏报文
  const unknown = await command('evilMethod', {});
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, 'UNKNOWN_COMMAND');

  const badJson = await call('/api/command', { method: 'POST', body: '{not-json' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error.code, 'BAD_JSON');

  const notFound = await call('/nope');
  assert.equal(notFound.status, 404);

  const audit = await call('/api/audit');
  assert.equal(audit.status, 200);
  assert.ok(audit.body.events.length > 10);
});
