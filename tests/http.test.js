import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../serve.js';
import { openRegister } from '../operating/register.js';
import { generatedDraft } from '../operating/capacity.js';
import { findNotice, firstNotice as id } from '../operating/notices.js';
import { example } from '../tooling/sample.js';

const notice = findNotice(id);

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'response-http-'));
  const assets = join(dir, 'public');
  await mkdir(assets);
  await mkdir(join(assets, 'chunks'));
  const file = join(dir, 'test.sqlite3');
  const running = await launch({ assets, file });
  t.after(async () => {
    await running.stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function request(route, query, settings) {
    const params = new URLSearchParams(query);
    const response = await fetch(running.url + '/api/' + route + '?' + params, settings);
    return { code: response.status, data: await response.json(), cache: response.headers.get('cache-control') };
  }

  return {
    assets, file, url: running.url,
    get: (route, query) => request(route, { id, ...query }),
    post: (route, data, query) => request(route, { id, ...query }, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    }),
  };
}

test('两个经办同看初版，真实请求只签发一笔且隔离其他邀约', async t => {
  const api = await setup(t);
  const query = await api.get('notices', { limit: 2, status: 'open' });
  assert.equal(query.data.total, 144);
  assert.equal(query.data.rows.length, 2);
  assert.equal(query.cache, 'no-store');
  const stations = generatedDraft(notice);
  const prepared = await api.post('evaluate', { stations });
  assert.deepEqual(prepared.data.plan.stations, stations.slice().sort((a,b) => a.site.localeCompare(b.site)));
  const { stamp, version } = prepared.data;
  const first = await api.post('draft', { stations, stamp, expected: version, request: 'NEW-DRAFT', note: '准备合成材料' });
  assert.equal(first.code, 201);
  const concurrent = await Promise.all(['SEND-A','SEND-B'].map(request =>
    api.post('dispatch', { expected: 1, request, note: '值班确认' })));
  assert.deepEqual(concurrent.map(row => row.code).sort(), [201, 409]);
  assert.equal(concurrent.find(row => row.code === 409).data.code, 'stale');
  const actual = concurrent.find(row => row.code === 201).data.value;
  assert.equal(actual.version, 2);
  assert.equal((await api.get('notices', { status: 'dispatched' })).data.total, 1);
  assert.equal((await api.get('case', { id: 'LX-018' })).data.progress.sequence, 0);
  const meter = await api.get('meters');
  assert.equal(meter.data.dispatch, actual.version);
  assert.deepEqual(meter.data.stations.map(row => row.revision), [null, null, null]);
  assert.equal((await api.get('settlement')).data.missing.length, 3);
  const noStatement = await api.get('statement', { number: 1 });
  assert.equal(noStatement.code, 404);
});

test('无回执、实测变化和正式更新沿同一业务链改变浏览器数据', async t => {
  const api = await setup(t);
  const stations = generatedDraft(notice);
  const { data: preview } = await api.post('evaluate', { stations });
  await api.post('draft', { stations, stamp: preview.stamp, expected: 0, request: 'DRAFT-INIT', note: '用于演练' });
  const { data: sent } = await api.post('dispatch', { expected: 1, request: 'SEND-INIT', note: '确认合成调度' });
  const { data: missing } = await api.get('settlement');
  assert.equal(missing.missing.length, 3);
  for (const { site, reduction } of stations) {
    const accepted = await api.post('meter', {
      request: 'REPORT-' + site, site, revision: 1, dispatch: 2, source: 'SOURCE-' + site,
      measured: sent.value.baselines[site].map((value, index) => value - reduction[index]),
      note: '来自本站实测',
    });
    assert.equal(accepted.code, 201);
  }
  const { data: ready } = await api.get('settlement');
  assert.equal(ready.penalty, 0);
  assert.ok(ready.net > 0);
  assert.deepEqual(ready.missing, []);
  assert.notEqual(ready.stamp, missing.stamp);
  const { data: done } = await api.post('settle', {
    stamp: ready.stamp, expected: 0, request: 'CONFIRM-1', note: '复核完成',
  });
  const original = await api.get('statement', { number: 1 });
  assert.deepEqual(original.data, done.value);
  const timeline = await api.get('timeline');
  assert.equal(timeline.data.stage, 'settled');
  assert.deepEqual(timeline.data.reports.map(report => report.source), ['SOURCE-EAST','SOURCE-ROLL','SOURCE-WEST']);
});

test('畸形输入和静态入口有可辨结果', async t => {
  const { url, get, assets } = await setup(t);
  const client = async (body, headers) => {
    const response = await fetch(url + '/api/evaluate', { method: 'POST', headers, body });
    return { status: response.status, action: (await response.json()).code };
  };
  const json = { 'Content-Type': 'application/json' };
  assert.deepEqual(await client('data', {}), { status: 415, action: 'media' });
  assert.deepEqual(await client('{', json), { status: 400, action: 'json' });
  assert.deepEqual(await client('[]', json), { status: 400, action: 'json' });
  assert.deepEqual(await client(' '.repeat(100000), json), { status: 413, action: 'payload' });
  assert.equal((await get('notices', { limit: '1e1' })).data.code, 'query');
  assert.equal((await get('case', { id: 'UNKNOWN' })).data.code, 'notice');
  assert.equal((await get('unavailable')).data.code, 'route');
  const name = 'shell-abc.js';
  await writeFile(join(assets, 'index.html'), '<main>负荷响应</main>');
  await writeFile(join(assets, 'chunks', name), 'export default 1');
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.match(await page.text(), /负荷响应/);
  const chunk = await fetch(url + '/chunks/' + name, { method: 'HEAD' });
  assert.equal(chunk.status, 200);
  assert.match(chunk.headers.get('cache-control'), /immutable/);
  assert.equal(Number(chunk.headers.get('content-length')), 16);
  assert.equal(await chunk.text(), '');
  assert.equal((await fetch(url + '/chunks/missing.js')).status, 404);
});

test('分段改价走真实 HTTP：并发旧确认与公布只一笔生效，分段结算与旧版复算可查', async t => {
  const api = await setup(t);
  const seed = openRegister(api.file);
  try {
    example(seed); // LX-017：调度 v2、三站回执、第 1 版旧价结算（sequence=6）
  } finally {
    seed.close();
  }

  const initial = await api.get('reprice');
  assert.equal(initial.code, 200);
  assert.equal(initial.data.dispatch.version, 2);
  assert.equal(initial.data.amendment, null);

  // 站点在原页面确认与经办公布改价同时发生：同一序号下只有一笔能落账。
  const race = await Promise.all([
    api.post('ack', {
      request: 'RACE-ACK', expected: 6, site: 'EAST', dispatch: 2,
      by: '东湾站 · 周敏', note: '原页面确认原调度',
    }),
    api.post('reprice', {
      request: 'RACE-RP', expected: 6, cut: 52, rates: [42, 44, 46], note: '后段新价',
    }),
  ]);
  assert.deepEqual(race.map(row => row.code).sort(), [201, 409]);
  assert.equal(race.find(row => row.code === 409).data.code, 'stale');

  let view = (await api.get('reprice')).data;
  const caseProgress = (await api.get('case')).data.progress;
  let sequence = caseProgress.sequence;
  if (!view.amendment) {
    // 旧确认先赢：用刷新后的序号补办公布；旧 ack 仍只是原调度确认。
    const published = await api.post('reprice', {
      request: 'RP-HTTP-FRESH', expected: sequence, cut: 52, rates: [42, 44, 46], note: '后段新价',
    });
    assert.equal(published.code, 201);
    sequence += 1;
    view = (await api.get('reprice')).data;
  }
  // 关键不变量：并发产生的旧确认绝不会自动变成改价同意。
  assert.equal(view.amendment.confirmedCount, 0);
  assert.deepEqual(view.amendment.consents, {});

  async function consent(site, decision, by) {
    const progress = (await api.get('case')).data.progress;
    const current = (await api.get('reprice')).data;
    const reply = await api.post('consent', {
      request: 'CS-HTTP-' + site, expected: progress.sequence, amendment: 1,
      site, decision, stamp: current.amendment.stamp, by,
    });
    assert.equal(reply.code, 201, JSON.stringify(reply.data));
  }
  await consent('EAST', 'accept', '东湾站 · 周敏');
  await consent('ROLL', 'accept', '南区轧制站 · 陈岚');
  await consent('WEST', 'decline', '西岸运转站 · 李航');

  view = (await api.get('reprice')).data;
  assert.equal(view.gapKw, 180);
  assert.deepEqual(view.gaps.map(row => [row.slot, row.gap]), [[52, 60], [53, 60], [54, 60]]);
  assert.deepEqual(view.stations.map(station => [station.site, station.region]),
    [['EAST', 'confirmed'], ['ROLL', 'confirmed'], ['WEST', 'confirmed']]);
  assert.equal(view.stations.find(station => station.site === 'WEST').released.length, 3);

  // 旧指纹确认被拒，且不消耗新的办理序号。
  const staleConsent = await api.post('consent', {
    request: 'CS-HTTP-BAD', expected: (await api.get('case')).data.progress.sequence,
    amendment: 1, site: 'EAST', decision: 'accept', stamp: 'x'.repeat(64), by: '周敏',
  });
  assert.equal(staleConsent.code, 409);
  assert.equal(staleConsent.data.code, 'amendment-stale');

  const estimate = (await api.get('settlement')).data;
  assert.equal(estimate.missing.length, 0);
  const newTail = estimate.lines.filter(line => line.slot >= 52 && line.priceBasis === 'new');
  assert.equal(newTail.length, 6);
  assert.ok(newTail.every(line => line.consent && line.consent.by));
  const released = estimate.lines.filter(line => line.priceBasis === 'released');
  assert.equal(released.length, 3);
  assert.ok(released.every(line => line.commitment === 0 && line.rewardQuarters === 0 && line.penaltyQuarters === 0));

  const settled = await api.post('settle', {
    request: 'BILL-HTTP-2', expected: estimate.number, stamp: estimate.stamp, note: 'HTTP 分段复核',
  });
  assert.equal(settled.code, 201);
  assert.equal(settled.data.value.number, 2);

  const oldStatement = (await api.get('statement', { number: 1 })).data;
  assert.ok(oldStatement.lines.every(line => line.priceBasis === 'old'));
  assert.ok(!oldStatement.lines.some(line => [42, 44, 46].includes(line.rate)));
  const newStatement = (await api.get('statement', { number: 2 })).data;
  assert.ok(newStatement.lines.some(line => line.priceBasis === 'new' && line.rate === 42));
  assert.ok(newStatement.lines.some(line => line.priceBasis === 'released'));

  const comparison = await api.get('compare', { from: 1, to: 2 });
  assert.equal(comparison.code, 200);
  assert.equal(comparison.data.netDifference, newStatement.net - oldStatement.net);
  assert.ok(comparison.data.stations.some(row => row.site === 'WEST'));

  // 改价读取与办理都只对本机演练开放由既有服务边界保证；未知改价单编号 404。
  const missingAmendment = await api.post('consent', {
    request: 'CS-HTTP-404', expected: (await api.get('case')).data.progress.sequence,
    amendment: 9, site: 'EAST', decision: 'accept', stamp: view.amendment.stamp, by: '周敏',
  });
  assert.equal(missingAmendment.code, 404);
  assert.equal(missingAmendment.data.code, 'amendment-missing');
});
