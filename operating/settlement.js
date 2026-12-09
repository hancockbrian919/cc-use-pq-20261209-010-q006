import { createHash } from 'node:crypto';
import { integer, requireFact, total, word } from './contract.js';
import { delivered } from './delivery.js';
import { termsForStation } from './reprice.js';

export function previewSettlement(file) {
  const dispatch = file.dispatch;
  requireFact(dispatch, 'not-sent', '发出调度后才能核算', 409);
  const entries = delivered(dispatch, file.meters);
  const missing = entries.filter(entry => entry.source === null).map(entry => entry.site);
  const termsBySite = new Map(entries.map(entry => [entry.site, termsForStation(file, entry.site)]));
  const lines = entries.flatMap(entry => entry.rows.map((row, offset) => {
    const term = termsBySite.get(entry.site)[offset];
    const commitment = term.commitment;
    // 认可量按该时段当前有效的合成承诺封顶：改价接受段沿用原承诺，
    // 解除段承诺为 0，未确认段仍按原调度承诺与旧价。
    const eligible = row.eligible === null ? null : Math.min(commitment, row.response);
    const missed = eligible === null ? null : commitment - eligible;
    return {
      site: entry.site, source: entry.source, revision: entry.revision,
      ...row,
      promised: row.promised,
      commitment,
      eligible,
      missed,
      rate: term.rate,
      priceBasis: term.basis,
      consent: term.consent,
      rewardQuarters: eligible === null ? null : eligible * term.rate,
      penaltyQuarters: missed === null ? null : missed * term.rate,
    };
  }));
  const reward = total(lines.map(line => line.rewardQuarters ?? 0));
  const penalty = total(lines.map(line => line.penaltyQuarters ?? 0));
  const revision = file.statements.length;
  const stamp = createHash('sha256').update(JSON.stringify({
    id: file.id, dispatch: dispatch.version, revision,
    meter: entries.map(row => [row.site, row.source, row.revision]), lines,
  })).digest('hex');
  return { number: revision, missing, lines, reward, penalty, net: reward - penalty, stamp };
}

export function stateOf(file) {
  if (!file) return 'open';
  if (file.statements.length) return 'settled';
  return file.dispatch ? 'dispatched' : 'draft';
}

function basisSignature(lines) {
  return lines.map(line => [
    line.slot, line.site, line.revision, line.source ?? '-',
    line.commitment, line.rate, line.priceBasis,
    line.consent?.decision ?? '-', line.consent?.by ?? '-',
  ].join(':')).join('|');
}

export function debtOf(file) {
  if (!file.dispatch) return { changed: false, missing: [], number: 0 };
  const preview = previewSettlement(file);
  const latest = file.statements.at(-1);
  if (!latest) return { changed: false, missing: preview.missing, number: preview.number };
  const seen = latest.lines.filter(line => line.slot === file.dispatch.start);
  const current = preview.lines.filter(line => line.slot === file.dispatch.start);
  const meterChanged = current.some((line, index) =>
    line.revision !== seen[index]?.revision || line.source !== seen[index]?.source);
  const basisChanged = basisSignature(latest.lines) !== basisSignature(preview.lines);
  return { changed: meterChanged || basisChanged, missing: preview.missing, number: preview.number };
}

export function postSettlement(file, input, at) {
  const plan = previewSettlement(file);
  requireFact(!plan.missing.length, 'unreported', '仍有站点未提交实测回执', 409);
  requireFact(integer(input.expected, 0, 9999, '最近结算编号') === plan.number && input.stamp === plan.stamp,
    'settlement-stale', '结算依据已改变，请重新复核', 409);
  requireFact(!file.statements.length || debtOf(file).changed,
    'same-statement', '目前计量依据已经结算', 409);
  const statement = {
    ...plan, number: plan.number + 1, previous: plan.number || null,
    basis: file.dispatch.version, note: word(input.note, '结算说明'), at,
  };
  file.statements.push(statement);
  return statement;
}

export function selectStatement(file, number) {
  integer(number, 1, 9999, '结算编号');
  const statement = file.statements.find(record => record.number === number);
  requireFact(statement, 'statement', '结算不存在', 404);
  return statement;
}

function byStation(statement) {
  const amounts = new Map();
  for (const row of statement.lines) {
    const old = amounts.get(row.site) ?? { reward: 0, penalty: 0, basis: row.source };
    old.reward += row.rewardQuarters;
    old.penalty += row.penaltyQuarters;
    amounts.set(row.site, old);
  }
  return amounts;
}

export function compareStatements(file, from, to) {
  const first = selectStatement(file, from);
  const second = selectStatement(file, to);
  requireFact(from !== to, 'same', '请选择两份不同结算');
  const before = byStation(first);
  const after = byStation(second);
  return {
    from, to,
    stations: [...before.keys()].map(site => ({
      site, before: before.get(site), after: after.get(site),
      nowNet: after.get(site).reward - after.get(site).penalty,
    })),
    netDifference: second.net - first.net,
  };
}
