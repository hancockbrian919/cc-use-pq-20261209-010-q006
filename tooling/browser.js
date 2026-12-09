import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { browserRun } from './observe.js';
import { example, repriceSeed } from './sample.js';

export async function openTab(page, tab) {
  await page.locator('[data-tab="' + tab + '"]').click();
  const view = page.locator('#stage[data-ready="' + tab + '"]');
  await view.waitFor();
  return view;
}

export async function intake(page, view, site, revision = 1, correction = 0) {
  const card = view.locator('fieldset[data-site="' + site + '"]');
  await card.getByLabel('计量版本').fill(String(revision));
  await card.getByLabel('计量凭据').fill('B-' + site + '-' + revision);
  const values = card.getByLabel('各时段实测负荷（kW）');
  if (correction) {
    const current = (await values.inputValue()).split(' ').map(Number);
    current[0] += correction;
    await values.fill(current.join(' '));
  }
  await card.getByLabel('回执说明').fill('柜台收录该站来件');
  const notice = page.waitForResponse(reply => reply.request().method() === 'POST' && new URL(reply.url()).pathname === '/api/meter');
  const sequence = Number(await page.locator('[data-sequence]').getAttribute('data-sequence'));
  await card.getByRole('button', { name: /^收录/ }).click();
  assert.equal((await notice).status(), 201);
  await page.locator('[data-sequence="' + (sequence + 1) + '"]').waitFor();
  await view.waitFor();
}

export async function complete(page) {
  const plan = await openTab(page, 'plan');
  await plan.getByRole('button', { name: '核对减载' }).click();
  await plan.locator('[data-feasible="true"]').waitFor();
  await plan.getByLabel('草案说明').fill('按示例安排站点');
  await plan.getByRole('button', { name: '保存草案' }).click();
  await plan.getByLabel('发出说明').fill('已复核邀约目标');
  await plan.getByRole('button', { name: '发出调度' }).click();
  await page.getByRole('status').filter({ hasText: '调度 2 已发出' }).waitFor();
  const emptyBill = await openTab(page, 'bill');
  assert.equal(await emptyBill.locator('[data-missing]').getAttribute('data-missing'), '3');
  const reports = await openTab(page, 'meter');
  for (const site of ['EAST', 'ROLL', 'WEST']) await intake(page, reports, site);
  const bills = await openTab(page, 'bill');
  const available = Number(await bills.locator('[data-net]').getAttribute('data-net'));
  await bills.getByLabel('结算说明').fill('确认真实回执');
  await bills.getByRole('button', { name: '确认结算' }).click();
  await bills.getByRole('button', { name: '查看结算第 1 版' }).click();
  await bills.locator('[data-statement="1"]').waitFor();
  const oldText = await bills.getByRole('region', { name: '冻结结算明细' }).innerText();
  assert.match(oldText, /B-EAST-1/);
  await intake(page, await openTab(page, 'meter'), 'EAST', 2, 15);
  await openTab(page, 'bill');
  await bills.getByLabel('结算说明').fill('补计量后的复核');
  await bills.getByRole('button', { name: '确认结算' }).click();
  await bills.getByRole('button', { name: '比较结算' }).click();
  const difference = await bills.getByRole('region', { name: '结算比较' }).innerText();
  assert.match(difference, /B-EAST-2/);
  return { available, difference, retained: oldText.includes('B-EAST-1') };
}

export async function graph(page) {
  const view = await openTab(page, 'trace');
  const output = view.locator('[data-chart]');
  const begin = Number(await output.getAttribute('data-selected'));
  const slider = view.getByRole('slider', { name: '曲线时点' });
  await slider.press('ArrowRight');
  assert.equal(Number(await output.getAttribute('data-selected')), begin + 1);
  const remote = await view.getByRole('region', { name: '所选时段实测依据' }).innerText();
  assert.match(remote, /M-1-EAST/);
  await slider.press('Home');
  assert.match(await output.innerText(), /邀约之外/);
  await view.getByRole('button', { name: '回到邀约起点' }).click();
  assert.equal(Number(await output.getAttribute('data-selected')), begin);
  return { begin, remote };
}

export async function checkJourney(page) {
  // 普通未改价邀约：冷缓存落地后进入调度申报，直到站点限额可查，再做一次真实核对。
  const calls = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/api/')) {
      calls.push({ method: response.request().method(), path: url.pathname, status: response.status() });
    }
  });
  await page.locator('[data-tab="plan"]').click();
  const plan = page.locator('#stage[data-ready="plan"]');
  await plan.waitFor();
  const scriptRows = await page.evaluate(() =>
    performance.getEntriesByType('resource')
      .filter(entry => new URL(entry.name).pathname.startsWith('/chunks/'))
      .map(entry => ({ path: new URL(entry.name).pathname, bytes: entry.encodedBodySize })));
  const scriptBytesToCapacity = scriptRows.reduce((sum, row) => sum + row.bytes, 0);
  await plan.locator('details summary', { hasText: '查看站点限额' }).click();
  await plan.getByRole('region', { name: '站点限额' }).waitFor({ state: 'visible' });

  const evaluateReply = page.waitForResponse(reply =>
    reply.request().method() === 'POST' && new URL(reply.url()).pathname === '/api/evaluate');
  await plan.getByRole('button', { name: '核对减载' }).click();
  const evaluate = await evaluateReply;
  assert.equal(evaluate.status(), 200);
  await plan.locator('[data-feasible="true"]').waitFor();
  const feasibleText = await plan.locator('[data-feasible]').innerText();
  return {
    kind: 'check',
    ok: true,
    scriptBytesToCapacity,
    scriptRows,
    evaluateStatus: evaluate.status(),
    feasibleText,
    calls,
  };
}

async function registerConsent(page, site, decision, by) {
  const card = page.locator('[data-region="pending"] fieldset[data-site="' + site + '"]');
  await card.locator('select[name="decision"]').selectOption(decision);
  await card.getByLabel('站点确认人').fill(by);
  const reply = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/consent');
  await card.getByRole('button', { name: '登记站点确认' }).click();
  assert.equal((await reply).status(), 201);
  await page.locator('[data-region="confirmed"] fieldset[data-site="' + site + '"]').waitFor();
}

export async function repriceJourney(page) {
  // 种子：LX-017 已发出、三站回执齐全、第 1 版旧价结算已确认。
  const calls = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/api/')) {
      calls.push({ method: response.request().method(), path: url.pathname, status: response.status() });
    }
  });

  const repriceGet = page.waitForResponse(reply =>
    reply.request().method() === 'GET' && new URL(reply.url()).pathname === '/api/reprice');
  await page.locator('[data-tab="reprice"]').click();
  const view = page.locator('#stage[data-ready="reprice"]');
  await view.waitFor();
  assert.equal((await repriceGet).status(), 200);
  const form = view.locator('[data-reprice-publish]');
  await form.waitFor();
  await form.locator('select[name="cut"]').selectOption('52');
  await form.getByLabel('后段统一新费率（分/kWh）').fill('42');
  await form.getByLabel('改价说明').fill('午后后段费率统一调整为 42 分/kWh');
  const publishReply = page.waitForResponse(reply =>
    reply.request().method() === 'POST' && new URL(reply.url()).pathname === '/api/reprice');
  await form.getByRole('button', { name: '公布改价单' }).click();
  assert.equal((await publishReply).status(), 201);
  await view.locator('[data-reprice-amendment="1"]').waitFor();

  const pending = page.locator('[data-region="pending"]');
  const confirmed = page.locator('[data-region="confirmed"]');
  assert.equal(await pending.locator('fieldset[data-site]').count(), 3);
  assert.equal(await confirmed.locator('fieldset[data-site]').count(), 0);
  assert.ok(await pending.getByRole('button', { name: /去站点实测/ }).count() >= 1);
  assert.ok(await confirmed.getByRole('button', { name: /去结算复核/ }).count() >= 1);

  // 先在 EAST 卡片登记“原页面确认”（旧调度口径）：它必须与随后的改价同意分开留痕。
  const eastCard = pending.locator('fieldset[data-site="EAST"]');
  await eastCard.locator('details summary', { hasText: '登记该站在原页面的旧确认' }).click();
  await eastCard.getByLabel('原页面确认人').fill('东湾站 · 周敏（原页面）');
  const ackReply = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/ack');
  await eastCard.getByRole('button', { name: '登记原页面确认（旧调度口径）' }).click();
  assert.equal((await ackReply).status(), 201);
  await view.locator('[data-old-ack="EAST"]').waitFor();
  assert.match(await view.locator('[data-old-ack="EAST"]').innerText(), /不能算作本次改价的同意/);

  await registerConsent(page, 'EAST', 'accept', '东湾站 · 周敏');
  assert.equal(await pending.locator('fieldset[data-site]').count(), 2);
  assert.equal(await confirmed.locator('fieldset[data-site]').count(), 1);
  // 未确认区与已确认区同时给出原有动作入口。
  assert.equal(await pending.locator('[data-go-tab]').count(), 3);
  assert.equal(await confirmed.locator('[data-go-tab]').count(), 3);

  await registerConsent(page, 'ROLL', 'accept', '南区轧制站 · 陈岚');
  assert.equal(await pending.locator('fieldset[data-site]').count(), 1);
  assert.equal(await confirmed.locator('fieldset[data-site]').count(), 2);

  await registerConsent(page, 'WEST', 'decline', '西岸运转站 · 李航');
  const gap = view.locator('[data-gap]');
  await gap.evaluate(node => node.dataset.gap === '180' && node.dataset.gapSlots === '3');
  const gapText = await gap.innerText();
  assert.match(gapText, /13:00/);
  assert.match(gapText, /缺 60/);
  assert.equal(await confirmed.locator('[data-consent-decision="accept"]').count(), 2);
  assert.equal(await confirmed.locator('[data-consent-decision="decline"]').count(), 1);
  assert.match(await confirmed.locator('[data-consent-by="西岸运转站 · 李航"]').innerText(), /解除/);
  assert.equal(await pending.locator('fieldset[data-site]').count(), 0);
  assert.ok(await pending.getByRole('button', { name: /去结算复核/ }).count() >= 1);

  const scopeRegion = page.getByRole('region', { name: '履约与解除范围' });
  await view.locator('details summary', { hasText: '履约范围与解除范围明细' }).click();
  await scopeRegion.waitFor({ state: 'visible' });
  const scopeText = await scopeRegion.innerText();
  assert.match(scopeText, /李航/);
  assert.match(scopeText, /已解除/);
  assert.match(scopeText, /改价新价 · 已同意（东湾站 · 周敏）/);

  // 指导按钮真实跳转到原有曲线动作，并能在曲线上读到旧价→新价。
  await confirmed.locator('[data-go-tab="trace"]').first().click();
  await page.locator('#stage[data-ready="trace"]').waitFor();
  const slider = page.getByRole('slider', { name: '曲线时点' });
  for (let i = 0; i < 3; i++) await slider.press('ArrowRight');
  const chartReadout = await page.locator('[data-chart]').innerText();
  assert.match(chartReadout, /13:00/);
  assert.match(chartReadout, /旧价 29 分 → 新价 42 分/);
  await page.locator('[data-tab="reprice"]').click();
  await page.locator('#stage[data-ready="reprice"]').waitFor();
  await view.locator('[data-reprice-amendment="1"]').waitFor();

  // 进入结算复核：分段口径汇总 + 第 2 版结算，旧第 1 版保持旧价冻结。
  await page.locator('[data-tab="bill"]').click();
  const bills = page.locator('#stage[data-ready="bill"]');
  await bills.waitFor();
  const summary = bills.locator('[data-basis-summary]');
  await summary.waitFor();
  const basisText = await summary.innerText();
  assert.match(basisText, /旧价 9 行/);
  assert.match(basisText, /新价 6 行/);
  assert.match(basisText, /解除 3 行/);
  assert.match(basisText, /周敏/);
  assert.match(basisText, /李航/);
  const currentNet = Number(await bills.locator('[data-net]').getAttribute('data-net'));
  await bills.getByLabel('结算说明').fill('分段改价并逐站确认后的真实回执复核');
  const settleReply = page.waitForResponse(reply =>
    reply.request().method() === 'POST' && new URL(reply.url()).pathname === '/api/settle');
  await bills.getByRole('button', { name: '确认结算' }).click();
  assert.equal((await settleReply).status(), 201);
  await page.getByRole('status').filter({ hasText: '第 2 版结算已经确认' }).waitFor();

  await bills.getByRole('button', { name: '查看结算第 1 版' }).click();
  await bills.locator('[data-statement="1"]').waitFor();
  const oldDetail = bills.getByRole('region', { name: '冻结结算明细' });
  const oldText = await oldDetail.innerText();
  assert.match(oldText, /M-1-EAST/);
  assert.match(oldText, /旧价 29 分\/kWh/);
  assert.match(oldText, /旧价 40 分\/kWh/);
  assert.ok(!oldText.includes('新价'));
  const oldHead = await bills.locator('[data-statement="1"]').innerText();

  await bills.getByRole('button', { name: '查看结算第 2 版' }).click();
  await bills.locator('[data-statement="2"]').waitFor();
  const newText = await bills.getByRole('region', { name: '冻结结算明细' }).innerText();
  assert.match(newText, /新价 42 分\/kWh · 已同意 · 东湾站 · 周敏/);
  assert.match(newText, /后段解除 · 西岸运转站 · 李航/);
  const newHead = await bills.locator('[data-statement="2"]').innerText();

  await bills.getByRole('button', { name: '比较结算' }).click();
  const compare = bills.getByRole('region', { name: '结算比较' });
  await compare.waitFor();
  const compareText = await compare.innerText();
  assert.match(compareText, /M-1-EAST/);

  return {
    kind: 'reprice',
    ok: true,
    gapText,
    basisText,
    currentNet,
    oldHead,
    newHead,
    oldOnlyOldPrice: !oldText.includes('新价'),
    compareSnippet: compareText.slice(0, 200),
    calls,
  };
}

export async function acceptance() {
  const clean = await browserRun({ journey: complete });
  const inline = await browserRun({ mode: 'inline', journey: complete });
  const small = await browserRun({ small: true, seed: example, journey: graph });
  assert.deepEqual(clean.observed, inline.observed);
  assert.ok(clean.initial.scripts.body < inline.initial.scripts.body);
  assert.ok(clean.all.scripts.count > clean.initial.scripts.count);
  assert.equal(inline.all.scripts.count, inline.initial.scripts.count);
  assert.equal(small.all.scripts.count, small.initial.scripts.count + 1);
  assert.ok(small.all.scripts.body > small.initial.scripts.body);

  const check = await browserRun({ small: true, journey: checkJourney });
  assert.ok(check.observed.scriptBytesToCapacity <= 13 * 1024,
    '冷缓存到站点限额脚本响应体 ' + check.observed.scriptBytesToCapacity + ' 字节超过 13 KiB');
  const repriced = await browserRun({ small: true, seed: repriceSeed, journey: repriceJourney });
  assert.equal(repriced.observed.ok, true);

  return {
    clean, inline, small,
    check: { observed: check.observed, initialScripts: check.initial.scripts },
    reprice: { observed: repriced.observed },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await acceptance(), null, 2));
}
