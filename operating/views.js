import { generatedDraft, timetable } from './capacity.js';
import { findNotice } from './notices.js';
import { delivered } from './delivery.js';
import { requireFact } from './contract.js';
import { stateOf } from './settlement.js';

export function capacityView(id) {
  const notice = findNotice(id);
  return {
    sites: timetable(notice),
    recommended: generatedDraft(notice),
    start: notice.start, end: notice.end,
    target: notice.target,
  };
}

export function timelineView(id, file) {
  const notice = findNotice(id);
  const dispatch = file.dispatch;
  const reports = dispatch ? delivered(dispatch, file.meters) : [];
  const amendment = file.reprice ?? null;
  const overlayRates = {};
  if (amendment) {
    amendment.rates.forEach((rate, offset) => { overlayRates[amendment.cut + offset] = rate; });
  }
  return {
    id, revision: notice.revision, stage: stateOf(file),
    start: notice.start, end: notice.end,
    target: notice.target,
    series: notice.marks,
    reports,
    reprice: amendment ? {
      number: amendment.number,
      cut: amendment.cut,
      rates: overlayRates,
      consents: Object.fromEntries(Object.entries(amendment.consents)
        .map(([site, consent]) => [site, { decision: consent.decision, by: consent.by }])),
    } : null,
  };
}

export function meterView(file) {
  const dispatch = file.dispatch;
  requireFact(dispatch, 'not-sent', '还未发出正式调度', 409);
  const reports = delivered(dispatch, file.meters);
  return {
    dispatch: dispatch.version,
    stations: reports.map(report => ({
      ...report,
      history: (file.meters[report.site] ?? []).slice().reverse().map(row => ({
        revision: row.revision, source: row.source, note: row.note, at: row.at,
      })),
    })),
  };
}
