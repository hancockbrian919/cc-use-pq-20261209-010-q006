import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserRun } from './observe.js';
import { checkJourney, repriceJourney } from './browser.js';
import { repriceSeed } from './sample.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = process.argv[2] ?? join(root, 'reports', 'reprice-narrow.json');
const LIMIT = 13 * 1024;

function requestRows(resources) {
  return resources.rows.map(row => ({
    path: row.path,
    query: row.name,
    bodyBytes: row.bytes,
    transferredBytes: row.transferred,
    startMs: row.start,
    finishMs: row.finish,
    durationMs: Math.round((row.finish - row.start) * 100) / 100,
  }));
}

const check = await browserRun({ small: true, journey: checkJourney });
const repriced = await browserRun({ small: true, seed: repriceSeed, journey: repriceJourney });

const budget = {
  limitKiB: 13,
  limitBytes: LIMIT,
  scriptBodyBytesToCapacity: check.observed.scriptBytesToCapacity,
  scriptBodyKiB: Math.round(check.observed.scriptBytesToCapacity / 1024 * 1024) / 1024,
  headroomBytes: LIMIT - check.observed.scriptBytesToCapacity,
  pass: check.observed.scriptBytesToCapacity <= LIMIT,
  scriptRows: check.observed.scriptRows,
};
assert.ok(budget.pass, '脚本响应体 ' + budget.scriptBodyBytesToCapacity + ' B 超过 13 KiB');
assert.equal(repriced.observed.ok, true, '改价实测旅程未完成');

const report = {
  generatedAt: new Date().toISOString(),
  condition: {
    viewport: '390x844',
    network: '45 ms 额外延迟，下行 220000 B/s，上行 110000 B/s',
    cpuThrottlingRate: 3,
    cacheDisabled: true,
    chromium: check.browser,
  },
  budget,
  normalCheck: {
    observed: check.observed,
    scriptResources: requestRows(check.all.scripts),
    apiRequests: requestRows(check.all.service),
    marks: check.marks,
    counters: check.counters,
  },
  repriceProcessing: {
    observed: repriced.observed,
    scriptResources: requestRows(repriced.all.scripts),
    apiRequests: requestRows(repriced.all.service),
    marks: repriced.marks,
    counters: repriced.counters,
  },
};

await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + '\n');

const line = row =>
  '  ' + row.path.padEnd(18) + (row.query ? row.query.padEnd(28) : ''.padEnd(28)) +
  ' body=' + String(row.bodyBytes).padStart(6) + 'B  ' + row.durationMs + 'ms';

console.log('窄屏降速实测报告已写入 ' + output);
console.log('\n[预算] 冷缓存 → 站点限额可查，脚本响应体合计 ' +
  budget.scriptBodyBytesToCapacity + ' B = ' + budget.scriptBodyKiB + ' KiB（限 13 KiB，余 ' +
  budget.headroomBytes + ' B）' + (budget.pass ? ' ✓' : ' ✗'));
console.log('\n[正常核对] 脚本资源：');
for (const row of report.normalCheck.scriptResources) console.log(line(row));
console.log('  关键 API 请求：');
for (const row of report.normalCheck.apiRequests.filter(r => r.path === '/api/capacity' || r.path === '/api/evaluate')) {
  console.log(line(row));
}
console.log('  核对结果：' + check.observed.feasibleText + '（evaluate HTTP ' + check.observed.evaluateStatus + '）');

console.log('\n[真实改价处理] 关键 API 请求：');
for (const row of report.repriceProcessing.apiRequests.filter(r =>
  ['/api/reprice', '/api/ack', '/api/consent', '/api/settlement', '/api/settle', '/api/statement', '/api/compare'].includes(r.path))) {
  console.log(line(row));
}
console.log('  调用状态序列：' + repriced.observed.calls.filter(c => c.path !== '/api/case' && c.path !== '/api/notices' && c.path !== '/api/timeline')
  .map(c => c.method + ' ' + c.path + '→' + c.status).join('；'));
console.log('  缺口：' + repriced.observed.gapText);
console.log('  口径汇总：' + repriced.observed.basisText);
console.log('  旧结算保持旧价：' + repriced.observed.oldOnlyOldPrice);
