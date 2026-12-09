import { button, cash, choices, disclosure, el, field, number, paragraph, table, tasks, time } from './elements.js';

function basisCell(row) {
  const who = row.consent?.by ? ' · ' + row.consent.by : '';
  if (row.priceBasis === 'new') return '新价 ' + row.rate + ' 分/kWh · 已同意' + who;
  if (row.priceBasis === 'released') return '后段解除 · ' + who.replace(' · ', '');
  return '旧价 ' + row.rate + ' 分/kWh';
}

function lineTable(data, plants, label) {
  return table(['站点', '时段', '费率口径', '实测凭据', '认可 kW', '缺额 kW', '收益', '扣减'], data.map(row => [
    plants[row.site].title, time(row.slot), basisCell(row), row.source ?? '待回执', number(row.eligible),
    number(row.missed), row.rewardQuarters === null ? '—' : cash(row.rewardQuarters),
    row.penaltyQuarters === null ? '—' : cash(row.penaltyQuarters),
  ]), label);
}

function basisSummary(estimate) {
  const counts = { old: 0, new: 0, released: 0 };
  const accepted = new Set();
  const declined = new Set();
  for (const line of estimate.lines) {
    const basis = line.priceBasis ?? 'old';
    counts[basis] = (counts[basis] ?? 0) + 1;
    if (basis === 'new' && line.consent?.by) accepted.add(line.consent.by);
    if (basis === 'released' && line.consent?.by) declined.add(line.consent.by);
  }
  let text = '分段口径：旧价 ' + counts.old + ' 行';
  if (counts.new) text += ' · 新价 ' + counts.new + ' 行（' + [...accepted].join('、') + ' 接受）';
  if (counts.released) text += ' · 解除 ' + counts.released + ' 行（' + [...declined].join('、') + ' 不同意）';
  return paragraph(text, { 'data-basis-summary': '' });
}

async function archived(path, read, args, view, report, produce) {
  try {
    const entry = await read(path, args);
    view.replaceChildren(...produce(entry));
  } catch (error) {
    report(error);
  }
}

export async function render({ notice, progress, read, write, report }) {
  const title = el('h3', {}, '结算复核');
  if (!progress.dispatch) return { content: [title, paragraph('调度发出后才能结算。')] };
  const estimate = await read('settlement');
  const balance = paragraph('当前估算 ' + cash(estimate.net) + ' · 收益 ' + cash(estimate.reward) +
    ' · 扣减 ' + cash(estimate.penalty), { 'data-net': estimate.net });
  const content = [title, balance, basisSummary(estimate)];
  if (estimate.missing.length) {
    content.push(paragraph('待回执：' + estimate.missing.map(site => notice.plants[site].title).join('、'),
      { 'data-missing': estimate.missing.length }));
  } else if (!progress.number || progress.changed) {
    content.push(tasks('确认结算', [field('结算说明', 'note', { maxlength: 160 })], values =>
      write('settle', { ...values, stamp: estimate.stamp, expected: estimate.number },
        statement => '第 ' + statement.number + ' 版结算已经确认')));
  }
  content.push(disclosure('查看当前核算明细', lineTable(estimate.lines, notice.plants, '核算明细')));
  if (!progress.statements.length) return { content };

  const ticket = el('div', { 'aria-live': 'polite' });
  for (const entry of progress.statements.slice().reverse()) {
    content.push(button('查看结算第 ' + entry.number + ' 版', () =>
      archived('statement', read, { number: entry.number }, ticket, report, statement => [
        paragraph('结算第 ' + statement.number + ' 版 · ' + cash(statement.net) + ' · ' + statement.note,
          { 'data-statement': statement.number }),
        lineTable(statement.lines, notice.plants, '冻结结算明细'),
      ])));
  }
  if (progress.statements.length > 1) {
    const versions = progress.statements.map(item => [item.number, '第 ' + item.number + ' 版']);
    content.push(tasks('比较结算', [
      choices('原结算', 'from', versions), choices('对照结算', 'to', versions.slice().reverse()),
    ], values => archived('compare', read, values, ticket, report, result => [
      paragraph('净额变化 ' + cash(result.netDifference)),
      table(['站点', '原凭据', '对照凭据', '当前净额'], result.stations.map(row =>
        [notice.plants[row.site].title, row.before.basis, row.after.basis, cash(row.nowNet)]), '结算比较'),
    ])));
  }
  content.push(ticket);
  return { content };
}
