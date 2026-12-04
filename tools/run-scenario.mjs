#!/usr/bin/env node
// 本地演练入口：node tools/run-scenario.mjs [profile.json ...] [--json]
// 默认依次运行根目录 inputs.json（剧本一）与 profiles/contention.json（剧本二）。
import { runProfileFile } from '../src/scenarios.mjs';
import { formatSettlement } from '../src/report.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const explicit = args.filter((a) => !a.startsWith('--'));
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const paths = explicit.length
  ? explicit.map((p) => resolve(process.cwd(), p))
  : [resolve(root, 'inputs.json'), resolve(root, 'profiles', 'contention.json')];

let failed = false;
const summaries = [];
const jsonPayloads = [];

for (const path of paths) {
  try {
    const r = await runProfileFile(path);
    summaries.push({ path, title: r.title, total: r.checks.length, passed: r.checks.length, guardBlocks: r.guardBlocks });
    if (asJson) {
      jsonPayloads.push({
        path, title: r.title,
        checks: r.checks, guardBlocks: r.guardBlocks,
        verdicts: r.verdicts, settlement: r.settlement,
      });
    } else {
      console.log(formatSettlement(r.settlement, {
        title: r.title, verdicts: r.verdicts, guardBlocks: r.guardBlocks, scenarioChecks: r.checks,
      }));
    }
  } catch (error) {
    failed = true;
    console.error(`\n[场景运行失败] ${path}\n${error.stack || error.message}`);
  }
}

if (asJson) {
  console.log(JSON.stringify(paths.length === 1 ? jsonPayloads[0] : jsonPayloads, null, 2));
} else {
  console.log('\n演练核验汇总：');
  for (const s of summaries) console.log(`  - ${s.path}: ${s.passed}/${s.total} 项不变量通过，闸口拦截 ${s.guardBlocks.length} 次`);
}
process.exit(failed ? 1 : 0);
