import { createHash } from 'node:crypto';
import { requireFact, integer, identifier, word } from './contract.js';
import { findNotice, plantOf, timeLabel } from './notices.js';

// 分段改价：一笔已发出的调度可针对窗口后段（连续时段）公布新费率，
// 各 assigned 站点再对改价单作 accept/decline 确认。
// 未改价时段永远按冻结的原调度与旧费率办理；accept 的后段沿用原承诺量、按新费率；
// decline 的后段承诺解除，计入解除范围与后段缺口；未确认站点仍按原生效约定（旧价）处置。

function requireSequence(file, submitted) {
  requireFact(Number.isSafeInteger(submitted) && submitted >= 0 && submitted <= 999999,
    'number', '当前操作版本须为整数');
  requireFact(submitted === file.sequence, 'stale', '另一位经办已更新演练，请刷新后再办理', 409);
}

function optionalNote(value, limit = 160) {
  if (value === undefined || value === null) return '';
  requireFact(typeof value === 'string', 'text', '说明须为文本');
  const note = value.trim();
  requireFact(note.length <= limit, 'text', '说明不能超过 ' + limit + ' 字');
  return note;
}

function person(value) {
  requireFact(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 40,
    'text', '请填写站点确认人');
  return value.trim();
}

export function amendmentDigest(notice, dispatchVersion, amendment) {
  return createHash('sha256').update(JSON.stringify({
    kind: 'partial-rate-change', id: notice.id, noticeRevision: notice.revision,
    dispatch: dispatchVersion, cut: amendment.cut, rates: amendment.rates,
  })).digest('hex');
}

export function publishReprice(file, notice, payload, at) {
  requireSequence(file, payload.expected);
  requireFact(file.dispatch, 'not-sent', '正式调度发出后才能办理改价', 409);
  requireFact(!file.reprice, 'reprice-exists', '同一笔调度已登记改价单，不能重复公布', 409);
  const cut = integer(payload.cut, notice.start, notice.end - 1, '改价起始时段');
  const span = notice.end - cut;
  requireFact(Array.isArray(payload.rates) && payload.rates.length === span,
    'length', '新费率须按改价后的 ' + span + ' 个时段逐项填写');
  const rates = payload.rates.map((rate, index) =>
    integer(rate, 1, 999, '第 ' + (index + 1) + ' 个改价时段费率'));
  const amendment = {
    number: 1,
    cut,
    rates,
    note: word(payload.note, '改价说明', 160),
    at,
    dispatchVersion: file.dispatch.version,
    noticeRevision: notice.revision,
    consents: {},
  };
  amendment.stamp = amendmentDigest(notice, file.dispatch.version, amendment);
  file.reprice = amendment;
  return amendment;
}

export function recordConsent(file, _notice, payload, at) {
  requireSequence(file, payload.expected);
  const amendment = file.reprice;
  requireFact(amendment, 'no-reprice', '改价单尚未公布', 409);
  const number = integer(payload.amendment, 1, 9999, '改价单编号');
  requireFact(number === amendment.number, 'amendment-missing', '改价单不存在或已换单', 404);
  requireFact(typeof payload.stamp === 'string' && payload.stamp === amendment.stamp,
    'amendment-stale', '改价费率依据已变化，请刷新后再登记站点确认', 409);
  const site = identifier(payload.site, '站点');
  plantOf(site);
  requireFact(file.dispatch.plan.stations.some(row => row.site === site),
    'unassigned', '该站点没有正式调度承诺', 409);
  requireFact(payload.decision === 'accept' || payload.decision === 'decline',
    'decision', '站点确认须为同意或不同意');
  const consent = {
    site,
    amendment: amendment.number,
    decision: payload.decision,
    by: person(payload.by),
    note: optionalNote(payload.note),
    at,
  };
  amendment.consents[site] = consent;
  return consent;
}

// 站点在原页面（针对冻结的原调度）作出的确认。它只记录原约定，
// 永远不会被改价单当作新费率下的同意；并发时由序号锁拒绝旧页面的过期提交。
export function recordAck(file, _notice, payload, at) {
  requireSequence(file, payload.expected);
  requireFact(file.dispatch, 'not-sent', '正式调度发出后才能登记原页面确认', 409);
  const site = identifier(payload.site, '站点');
  plantOf(site);
  requireFact(file.dispatch.plan.stations.some(row => row.site === site),
    'unassigned', '该站点没有正式调度承诺', 409);
  integer(payload.dispatch, 1, 999999, '调度版本');
  requireFact(payload.dispatch === file.dispatch.version, 'dispatch-stale',
    '原页面引用的调度已不是当前版本，请刷新', 409);
  const ack = {
    site,
    dispatch: file.dispatch.version,
    by: person(payload.by),
    note: optionalNote(payload.note),
    at,
  };
  file.acks ??= {};
  file.acks[site] = ack;
  return ack;
}

function publicConsent(consent) {
  return consent ? { ...consent } : null;
}

// 某站点在整个调度窗口上的分段履约口径。结算与范围视图共用此函数，
// 保证页面看到的旧价/新价/解除口径与按真实回执出账完全一致。
export function termsForStation(file, site) {
  const dispatch = file.dispatch;
  requireFact(dispatch, 'not-sent', '发出调度后才能查看分段口径', 409);
  const assignment = dispatch.plan.stations.find(row => row.site === site);
  requireFact(assignment, 'unassigned', '该站点没有正式调度承诺', 409);
  const amendment = file.reprice ?? null;
  return assignment.reduction.map((promised, index) => {
    const slot = dispatch.start + index;
    const frozenRate = dispatch.plan.slots[index].rate;
    const affected = Boolean(amendment && slot >= amendment.cut);
    const consent = affected ? amendment.consents[site] ?? null : null;
    if (affected && consent?.decision === 'accept') {
      return {
        slot, index, promised, commitment: promised,
        rate: amendment.rates[slot - amendment.cut],
        basis: 'new', consent: publicConsent(consent),
      };
    }
    if (affected && consent?.decision === 'decline') {
      return {
        slot, index, promised, commitment: 0,
        rate: frozenRate, basis: 'released', consent: publicConsent(consent),
      };
    }
    return { slot, index, promised, commitment: promised, rate: frozenRate, basis: 'old', consent: null };
  });
}

export function repriceView(file) {
  const notice = findNotice(file.id);
  const dispatch = file.dispatch;
  const amendment = file.reprice ?? null;
  const acks = file.acks ?? {};

  if (!dispatch) {
    return {
      id: file.id, sequence: file.sequence, target: notice.target,
      start: notice.start, end: notice.end, dispatch: null,
      window: [], amendment: null, acks: {}, stations: [], gaps: [], gapSlots: 0, gapKw: 0,
      receipts: {},
    };
  }

  const windowRows = dispatch.plan.slots.map((row, index) => ({
    slot: row.slot, label: timeLabel(row.slot), oldRate: row.rate, offset: index,
  }));

  const stationViews = dispatch.plan.stations.map(assignment => {
    const site = assignment.site;
    const plant = plantOf(site);
    const terms = termsForStation(file, site);
    const consent = amendment?.consents[site] ?? null;
    const ack = acks[site] ?? null;
    const tailStartOffset = amendment ? amendment.cut - dispatch.start : assignment.reduction.length;
    return {
      site,
      title: plant.title,
      group: plant.group,
      region: consent ? 'confirmed' : 'pending',
      consent: publicConsent(consent),
      ack: ack ? { ...ack } : null,
      tail: terms.slice(tailStartOffset).map(term => ({
        slot: term.slot, label: timeLabel(term.slot), promised: term.promised,
        oldRate: dispatch.plan.slots[term.index].rate,
        newRate: term.basis === 'new' ? term.rate : null,
        basis: term.basis,
      })),
      performing: terms.filter(term => term.basis !== 'released').map(term => ({
        slot: term.slot, label: timeLabel(term.slot), basis: term.basis,
        rate: term.rate, promised: term.promised, commitment: term.commitment,
        by: term.consent?.by ?? null,
      })),
      released: terms.filter(term => term.basis === 'released').map(term => ({
        slot: term.slot, label: timeLabel(term.slot), promised: term.promised,
        rate: term.rate, by: term.consent?.by ?? null,
      })),
      terms,
    };
  });

  const gaps = windowRows.map(row => {
    const detail = {};
    let committed = 0;
    for (const station of stationViews) {
      const term = station.terms.find(item => item.slot === row.slot);
      detail[station.site] = term.commitment;
      committed += term.commitment;
    }
    return {
      slot: row.slot, label: row.label, target: notice.target,
      committed, gap: Math.max(0, notice.target - committed), detail,
    };
  }).filter(row => row.gap > 0);
  const gapKw = gaps.reduce((sum, row) => sum + row.gap, 0);

  const amendmentView = amendment ? {
    number: amendment.number,
    cut: amendment.cut,
    cutLabel: timeLabel(amendment.cut),
    at: amendment.at,
    note: amendment.note,
    stamp: amendment.stamp,
    dispatchVersion: amendment.dispatchVersion,
    noticeRevision: amendment.noticeRevision,
    confirmedCount: Object.keys(amendment.consents).length,
    affected: amendment.rates.map((newRate, index) => {
      const slot = amendment.cut + index;
      const oldRate = dispatch.plan.slots[slot - dispatch.start].rate;
      return { slot, label: timeLabel(slot), oldRate, newRate };
    }),
    unchanged: windowRows.filter(row => row.slot < amendment.cut),
    consents: Object.fromEntries(Object.entries(amendment.consents)
      .map(([site, consent]) => [site, publicConsent(consent)])),
  } : null;

  const receipts = Object.fromEntries(dispatch.plan.stations.map(({ site }) => {
    const latest = file.meters[site]?.at(-1) ?? null;
    return [site, latest ? { revision: latest.revision, source: latest.source } : null];
  }));

  return {
    id: file.id,
    sequence: file.sequence,
    target: notice.target,
    start: dispatch.start,
    end: dispatch.end,
    dispatch: { version: dispatch.version, at: dispatch.at, note: dispatch.note },
    window: windowRows,
    amendment: amendmentView,
    acks: Object.fromEntries(Object.entries(acks).map(([site, ack]) => [site, { ...ack }])),
    stations: stationViews,
    gaps,
    gapSlots: gaps.length,
    gapKw,
    receipts,
  };
}
