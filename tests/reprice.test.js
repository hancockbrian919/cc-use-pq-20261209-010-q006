import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRegister } from '../operating/register.js';
import { findNotice, firstNotice as id } from '../operating/notices.js';
import { publishReprice, repriceView } from '../operating/reprice.js';
import { previewSettlement, selectStatement, compareStatements } from '../operating/settlement.js';
import { example } from '../tooling/sample.js';

const notice = findNotice(id);
const at = '2026-12-09T12:00:00.000Z';
const CUT = 52;
const NEW_RATES = [42, 44, 46]; // 对应槽位 52/53/54，原费率 29/39/40

function dispatchedRegister() {
  const register = openRegister(':memory:');
  example(register, { settled: false }); // 草案 1、调度 2、三站回执 3/4/5
  return register;
}

function publish(register, expected = 5, request = 'RP-1') {
  return register.perform('reprice', id, {
    request, expected, cut: CUT, rates: NEW_RATES, note: '午后后段费率调整',
  });
}

test('改价单只覆盖后段连续时段，未确认时各站仍按原承诺，不留缺口', () => {
  const register = dispatchedRegister();
  try {
    const before = repriceView(register.current(id));
    assert.equal(before.dispatch.version, 2);
    assert.equal(before.amendment, null);
    assert.equal(before.stations.length, 3);

    const pub = publish(register);
    assert.equal(pub.sequence, 6);
    assert.equal(pub.value.number, 1);
    assert.equal(pub.value.cut, CUT);

    const view = repriceView(register.current(id));
    assert.deepEqual(view.amendment.affected.map(row => [row.slot, row.oldRate, row.newRate]),
      [[52, 29, 42], [53, 39, 44], [54, 40, 46]]);
    assert.deepEqual(view.amendment.unchanged.map(row => row.slot), [49, 50, 51]);
    assert.equal(view.amendment.stamp.length, 64);
    assert.deepEqual(view.gaps, []);
    assert.equal(view.gapKw, 0);
    assert.ok(view.stations.every(station => station.region === 'pending' && station.consent === null));

    // 同一笔调度不能重复公布改价单。
    assert.throws(() => publish(register, 6, 'RP-2'), { code: 'reprice-exists' });

    // 入参校验直接作用于领域动作。
    const fresh = dispatchedRegister();
    const file = fresh.current(id);
    assert.throws(() => publishReprice(file, notice,
      { expected: 5, cut: notice.start - 1, rates: [1], note: 'x' }, at), { code: 'number' });
    assert.throws(() => publishReprice(file, notice,
      { expected: 5, cut: notice.end, rates: [], note: 'x' }, at), { code: 'number' });
    assert.throws(() => publishReprice(file, notice,
      { expected: 5, cut: CUT, rates: [42, 44], note: 'x' }, at), { code: 'length' });
    assert.throws(() => publishReprice(file, notice,
      { expected: 5, cut: CUT, rates: [0, 44, 46], note: 'x' }, at), { code: 'number' });
    assert.throws(() => publishReprice(file, notice,
      { expected: 4, cut: CUT, rates: NEW_RATES, note: 'x' }, at), { code: 'stale' });
    assert.equal(file.reprice, null);
    fresh.close();
  } finally {
    register.close();
  }
});

test('旧页面确认与改价并发时，旧确认永不被当作新费率同意', () => {
  // 顺序一：原页面确认先落账，改价用旧序号被拒，刷新后公布；ack 与 consent 各自独立。
  const left = dispatchedRegister();
  try {
    left.perform('ack', id, { request: 'ACK-FIRST', expected: 5, site: 'EAST', dispatch: 2, by: '周敏', note: '原页面' });
    assert.throws(() => publish(left, 5, 'RP-RACE-OLD'), { code: 'stale' });
    publish(left, 6, 'RP-AFTER-ACK');
    const view = repriceView(left.current(id));
    assert.equal(view.acks.EAST.by, '周敏');
    assert.equal(view.acks.EAST.dispatch, 2);
    assert.deepEqual(view.amendment.consents, {});
    assert.equal(view.stations.find(station => station.site === 'EAST').region, 'pending');
    const stamp = view.amendment.stamp;
    left.perform('consent', id, {
      request: 'CS-EAST', expected: 7, amendment: 1, site: 'EAST',
      decision: 'accept', stamp, by: '周敏', note: '单独登记的改价同意',
    });
    const after = repriceView(left.current(id));
    assert.equal(after.amendment.consents.EAST.decision, 'accept');
    assert.equal(after.acks.EAST.site, 'EAST');
    assert.equal(after.acks.EAST.by, '周敏');
    assert.equal('decision' in after.acks.EAST, false);
    assert.notDeepEqual(after.acks.EAST, after.amendment.consents.EAST);
  } finally {
    left.close();
  }

  // 顺序二：改价先公布，旧页面确认用旧序号被拒，刷新后登记仍只是 ack。
  const right = dispatchedRegister();
  try {
    publish(right, 5, 'RP-FIRST');
    assert.throws(() => right.perform('ack', id, {
      request: 'ACK-STALE', expected: 5, site: 'ROLL', dispatch: 2, by: '陈岚',
    }), { code: 'stale' });
    right.perform('ack', id, { request: 'ACK-FRESH', expected: 6, site: 'ROLL', dispatch: 2, by: '陈岚' });
    const view = repriceView(right.current(id));
    assert.deepEqual(Object.keys(view.amendment.consents), []);
    assert.equal(view.acks.ROLL.by, '陈岚');
    // 携带错误指纹的站点确认被拒绝（序号已是 7）。
    assert.throws(() => right.perform('consent', id, {
      request: 'CS-BAD-STAMP', expected: 7, amendment: 1, site: 'ROLL',
      decision: 'accept', stamp: '0'.repeat(64), by: '陈岚',
    }), { code: 'amendment-stale' });
    assert.throws(() => right.perform('consent', id, {
      request: 'CS-BAD-DECISION', expected: 7, amendment: 1, site: 'ROLL',
      decision: 'maybe', stamp: view.amendment.stamp, by: '陈岚',
    }), { code: 'decision' });
    assert.throws(() => right.perform('consent', id, {
      request: 'CS-UNKNOWN-SITE', expected: 7, amendment: 1, site: 'NOPE',
      decision: 'accept', stamp: view.amendment.stamp, by: 'x',
    }), { code: 'missing', status: 404 });
  } finally {
    right.close();
  }
});

test('接受/不同意决定分段口径、缺口与结算行，旧结算冻结可复算并可比较', () => {
  const register = openRegister(':memory:');
  try {
    example(register); // 完整演练：第 1 版旧价结算已确认，sequence=6
    const file0 = register.current(id);
    const first = structuredClone(selectStatement(file0, 1));
    assert.equal(first.number, 1);

    publish(register, 6, 'RP-MAIN'); // sequence 6 -> 7
    let file = register.current(id);
    const stamp = repriceView(file).amendment.stamp;
    register.perform('ack', id, { request: 'ACK-E', expected: 7, site: 'EAST', dispatch: 2, by: '东湾站 · 周敏' });
    register.perform('consent', id, {
      request: 'CS-E', expected: 8, amendment: 1, site: 'EAST', decision: 'accept', stamp, by: '东湾站 · 周敏',
    });
    register.perform('consent', id, {
      request: 'CS-R', expected: 9, amendment: 1, site: 'ROLL', decision: 'accept', stamp, by: '南区轧制站 · 陈岚',
    });
    // 两张同意之后的预览若被旧页面拿去结算，会因 WEST 确认改变依据而拒绝。
    const midPreview = previewSettlement(register.current(id));
    register.perform('consent', id, {
      request: 'CS-W', expected: 10, amendment: 1, site: 'WEST', decision: 'decline', stamp, by: '西岸运转站 · 李航',
      note: '后段不再承担原减载',
    });

    const view = repriceView(register.current(id));
    assert.deepEqual(view.gaps.map(row => [row.slot, row.committed, row.gap]),
      [[52, 120, 60], [53, 120, 60], [54, 120, 60]]);
    assert.equal(view.gapKw, 180);
    const west = view.stations.find(station => station.site === 'WEST');
    assert.equal(west.region, 'confirmed');
    assert.equal(west.released.length, 3);
    assert.deepEqual(west.released.map(row => row.slot), [52, 53, 54]);
    assert.equal(west.performing.length, 3); // 只剩前段 49/50/51
    const east = view.stations.find(station => station.site === 'EAST');
    assert.equal(east.performing.filter(row => row.basis === 'new').length, 3);

    assert.throws(() => register.perform('settle', id, {
      request: 'BILL-STALE', expected: midPreview.number, stamp: midPreview.stamp, note: '旧依据',
    }), { code: 'settlement-stale' });

    const preview = previewSettlement(register.current(id));
    const at = (site, slot) => preview.lines.find(line => line.site === site && line.slot === slot);
    for (const slot of [49, 50, 51]) {
      for (const site of ['EAST', 'ROLL', 'WEST']) {
        const line = at(site, slot);
        assert.equal(line.priceBasis, 'old');
        assert.equal(line.rate, notice.rates[slot]);
        assert.equal(line.commitment, 60);
        assert.equal(line.consent, null);
      }
    }
    const expectedNew = { 52: 42, 53: 44, 54: 46 };
    for (const site of ['EAST', 'ROLL']) {
      for (const slot of [52, 53, 54]) {
        const line = at(site, slot);
        assert.equal(line.priceBasis, 'new');
        assert.equal(line.rate, expectedNew[slot]);
        assert.equal(line.commitment, 60);
        assert.equal(line.consent.decision, 'accept');
        assert.ok(line.consent.by.includes(site === 'EAST' ? '周敏' : '陈岚'));
        assert.equal(line.rewardQuarters, line.eligible * expectedNew[slot]);
      }
    }
    for (const slot of [52, 53, 54]) {
      const line = at('WEST', slot);
      assert.equal(line.priceBasis, 'released');
      assert.equal(line.commitment, 0);
      assert.equal(line.eligible, 0);
      assert.equal(line.missed, 0);
      assert.equal(line.rewardQuarters, 0);
      assert.equal(line.penaltyQuarters, 0);
      assert.equal(line.consent.decision, 'decline');
    }
    const recomputedNet = preview.lines.reduce((sum, line) => sum + line.rewardQuarters - line.penaltyQuarters, 0);
    assert.equal(recomputedNet, preview.net);

    const bill = register.perform('settle', id, {
      request: 'BILL-2', expected: preview.number, stamp: preview.stamp, note: '分段改价后复核',
    });
    assert.equal(bill.value.number, 2);
    assert.equal(bill.value.previous, 1);
    assert.equal(bill.value.net, preview.net);

    // 早先确认的第 1 版结算原样保留：全部旧价、无新费率，仍可按编号复算。
    const frozen = selectStatement(register.current(id), 1);
    assert.deepEqual(structuredClone(frozen), first);
    assert.ok(frozen.lines.every(line => line.priceBasis === 'old'));
    assert.deepEqual(frozen.lines.filter(line => line.slot >= 52).map(line => line.rate)
      .sort((a, b) => a - b), [29, 29, 29, 39, 39, 39, 40, 40, 40]);
    assert.ok(!frozen.lines.some(line => NEW_RATES.includes(line.rate)));

    const second = selectStatement(register.current(id), 2);
    const comparison = compareStatements(register.current(id), 1, 2);
    assert.equal(comparison.netDifference, second.net - frozen.net);
    assert.ok(comparison.stations.some(row => row.site === 'WEST'));
  } finally {
    register.close();
  }
});

test('改价单、确认与分段结算随 SQLite 账本重启保留，旧结算仍可读取', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'load-reprice-'));
  const path = join(folder, 'ledger.sqlite3');
  t.after(async () => rm(folder, { recursive: true, force: true }));
  const register = openRegister(path);
  try {
    example(register);
    register.perform('reprice', id, { request: 'RP-PERSIST', expected: 6, cut: CUT, rates: NEW_RATES, note: '持久化改价' });
    const stamp = repriceView(register.current(id)).amendment.stamp;
    register.perform('consent', id, {
      request: 'CS-PERSIST', expected: 7, amendment: 1, site: 'WEST',
      decision: 'decline', stamp, by: '西岸运转站 · 李航',
    });
  } finally {
    register.close();
  }
  const reopened = openRegister(path);
  try {
    const view = repriceView(reopened.current(id));
    assert.equal(view.amendment.cut, CUT);
    assert.equal(view.amendment.consents.WEST.decision, 'decline');
    assert.equal(view.gapSlots, 3);
    assert.equal(view.gapKw, 180);
    assert.equal(selectStatement(reopened.current(id), 1).number, 1);
  } finally {
    reopened.close();
  }
});
