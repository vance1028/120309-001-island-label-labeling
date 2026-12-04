#!/usr/bin/env node
// 本地收寄与错标纠正服务（Node.js 内置 http，零外部依赖）。
// 用法：node tools/correction-service.mjs <资料.json> [端口]
//   端口省略或 0 时由系统分配；启动后首行输出 {"port":n}，与 tools/local-site.mjs 一致。
//
// 主要接口：
//   GET  /api/health
//   GET  /api/settlement[?at=分钟]        全量结算读模型（并案/ custody / 承诺/份额/台账/名单/船期）
//   GET  /api/receivable/<order>[?at=]    某收件人“现在实际可领什么”裁决
//   GET  /api/reconcile[?at=]             运营每日三账核对
//   GET  /api/audit                       追加式事件审计流
//   POST /api/command   { "method": "<引擎方法>", "args": { ... } }
//        可录：submitReview / mergeBoundaryReads / verifyCase / issueReturnDirection /
//        recordCount / recordLabelSwap / seal / receiveManifest / activateManifest /
//        syncCounter / settleCounter / csIssuePromise / collect / returnItem /
//        createReplacement / allocateReplacement / notifyPromise / acceptPromise /
//        substituteDesignated / joinWaitlist / openCompensation / refund /
//        lockTransfer / recordHandoff / closeSailing / returnToWaiting / transferCompliance /
//        dailyReconcile
import { createServer } from 'node:http';
import { CorrectionEngine, DomainError, readProfile } from '../src/domain.mjs';

const [filename, setting = '0'] = process.argv.slice(2);
const port = Number(setting);
if (!filename || !Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('用法: node tools/correction-service.mjs <资料路径> [端口]');
}

const profile = await readProfile(filename);
const engine = new CorrectionEngine(profile);

const ALLOWED_COMMANDS = new Set([
  'submitReview', 'mergeBoundaryReads', 'verifyCase', 'issueReturnDirection',
  'recordCount', 'recordLabelSwap', 'seal',
  'receiveManifest', 'activateManifest', 'syncCounter', 'settleCounter', 'csIssuePromise',
  'collect', 'returnItem',
  'createReplacement', 'allocateReplacement', 'notifyPromise', 'acceptPromise',
  'substituteDesignated', 'joinWaitlist',
  'openCompensation', 'refund',
  'lockTransfer', 'recordHandoff', 'closeSailing', 'returnToWaiting', 'transferCompliance',
  'dailyReconcile',
]);

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readJsonBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('报文超过 1MB');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const atParam = url.searchParams.get('at');
  const at = atParam === null ? null : Number(atParam);
  try {
    if (request.method === 'GET' && url.pathname === '/') {
      reply(response, 200, {
        service: 'island-label-correction',
        profile: profile.name ?? filename,
        scenario: profile.scenario ?? 'canonical',
        endpoints: ['/api/health', '/api/settlement', '/api/receivable/:order', '/api/reconcile', '/api/audit', 'POST /api/command'],
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/health') {
      reply(response, 200, { ok: true, service: 'island-label-correction', profile: profile.name ?? filename, events: engine.state.seq });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/settlement') {
      reply(response, 200, { ok: true, settlement: engine.settlement(Number.isFinite(at) ? { at } : {}) });
      return;
    }
    const receivableMatch = url.pathname.match(/^\/api\/receivable\/([^/]+)$/);
    if (request.method === 'GET' && receivableMatch) {
      reply(response, 200, { ok: true, verdict: engine.receivableFor(decodeURIComponent(receivableMatch[1]), Number.isFinite(at) ? { at } : {}) });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/reconcile') {
      reply(response, 200, { ok: true, reconciliation: engine.dailyReconcile(Number.isFinite(at) ? { at } : {}) });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/audit') {
      reply(response, 200, { ok: true, events: engine.state.events });
      return;
    }
    if (request.method === 'POST' && (url.pathname === '/api/command' || url.pathname === '/api/commands')) {
      const body = await readJsonBody(request);
      const method = body?.method;
      const args = body?.args ?? {};
      if (typeof method !== 'string' || !ALLOWED_COMMANDS.has(method) || typeof engine[method] !== 'function') {
        reply(response, 400, { ok: false, error: { code: 'UNKNOWN_COMMAND', message: `不允许的命令: ${String(method)}` } });
        return;
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        reply(response, 400, { ok: false, error: { code: 'BAD_ARGS', message: 'args 必须是对象' } });
        return;
      }
      const result = engine[method](args);
      reply(response, 200, { ok: true, method, result });
      return;
    }
    reply(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: `无此地址: ${request.method} ${url.pathname}` } });
  } catch (error) {
    if (error instanceof DomainError) {
      reply(response, 409, { ok: false, error: { code: error.code, message: error.message, details: error.details } });
      return;
    }
    if (error instanceof SyntaxError) {
      reply(response, 400, { ok: false, error: { code: 'BAD_JSON', message: error.message } });
      return;
    }
    console.error(error);
    reply(response, 500, { ok: false, error: { code: 'INTERNAL', message: error.message } });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ port: server.address().port, service: 'correction' }));
});
