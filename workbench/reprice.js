import { button, disclosure, el, field, paragraph, table, tasks, time } from './elements.js';

const BASIS_TEXT = {
  old: '原调度旧价',
  new: '改价新价 · 已同意',
  released: '已解除 · 不同意',
};

function goButton(text, tab, go) {
  return button(text, () => go(tab), { 'data-go-tab': tab, class: 'go-action' });
}

function nextActions(region, go) {
  const text = region === 'pending'
    ? '未确认站点在确认前仍按已生效的原调度处置：未改价时段走旧价，改价后段也暂按原承诺与旧价。接下来仍可办理原有动作：'
    : '已确认站点的分段口径已经确定：同意站后段从约定时段起按新价继续原减载；不同意站的后段承诺已解除，缺口与解除范围见上。接下来仍可办理原有动作：';
  return el('div', { class: 'next-actions', 'data-guidance': region },
    paragraph(text),
    el('div', { class: 'go-row' },
      goButton('去站点实测收录回执', 'meter', go),
      goButton('去结算复核（分段计价）', 'bill', go),
      goButton('查看日内曲线', 'trace', go)));
}

function tailTable(station) {
  return table(['后段时段', '原承诺', '旧费率', '当前口径'], station.tail.map(row => [
    row.label, row.promised + ' kW', row.oldRate + ' 分/kWh',
    row.basis === 'new' ? row.newRate + ' 分/kWh（新价）'
      : row.basis === 'released' ? '已解除'
        : '旧价（待确认）',
  ]), station.title + '后段口径');
}

function ackNote(ack) {
  return el('p', { class: 'ack-note', 'data-old-ack': ack.site ?? '' },
    '原页面确认：' + ack.by + ' 于 ' + ack.at + ' 确认原调度 v' + ack.dispatch +
    '（整窗旧价口径）。该旧确认只对应原费率，不能算作本次改价的同意。' +
    (ack.note ? ' 说明：' + ack.note : ''));
}

function consentRecord(consent) {
  return el('p', {
    class: 'consent-record ' + (consent.decision === 'accept' ? 'is-accept' : 'is-decline'),
    'data-consent-decision': consent.decision,
    'data-consent-by': consent.by,
  },
    (consent.decision === 'accept' ? '已同意改价，后段按新价继续' : '已不同意，后段承诺解除') +
    ' · 确认人 ' + consent.by + ' · ' + consent.at +
    (consent.note ? ' · 说明：' + consent.note : ''));
}

function consentForm(station, data, progress, write, report, correction) {
  const form = tasks(correction ? '更正确认' : '登记站点确认', [
    el('label', {}, '站点决定',
      el('select', { name: 'decision' },
        el('option', { value: 'accept' }, '同意改价：后段按新价继续原减载'),
        el('option', { value: 'decline' }, '不同意：解除该站后段减载承诺'))),
    field('站点确认人', 'by', { maxlength: 40, placeholder: '如：东湾站 · 周敏' }),
    field('确认说明（可选）', 'note', { maxlength: 160, required: null }),
  ], async values => {
    const ok = await write('consent', {
      expected: progress.sequence,
      amendment: data.amendment.number,
      site: station.site,
      decision: values.decision,
      stamp: data.amendment.stamp,
      by: values.by,
      note: values.note ?? '',
    }, result => {
      const label = result.decision === 'accept' ? '已登记同意改价' : '已登记不同意并解除后段';
      return station.title + ' · ' + label + ' · ' + result.by;
    });
    if (!ok) report(new Error('站点确认未被账本接受，请按最新版本重试'));
  });
  form.dataset.consentForm = station.site;
  if (correction && station.consent) {
    form.elements.decision.value = station.consent.decision;
    form.elements.by.value = station.consent.by;
    form.elements.note.value = station.consent.note ?? '';
  }
  return form;
}

function ackForm(station, data, progress, write, report) {
  const form = tasks('登记原页面确认（旧调度口径）', [
    field('原页面确认人', 'by', { maxlength: 40, placeholder: '站点在原页面的确认人' }),
    field('确认说明（可选）', 'note', { maxlength: 160, required: null }),
  ], async values => {
    const ok = await write('ack', {
      expected: progress.sequence,
      site: station.site,
      dispatch: data.dispatch.version,
      by: values.by,
      note: values.note ?? '',
    }, result => station.title + ' · 原调度 v' + result.dispatch + ' 的页面确认已登记（不计入改价同意）');
    if (!ok) report(new Error('原页面确认未被账本接受，请刷新后重试'));
  });
  form.dataset.ackForm = station.site;
  return form;
}

function stationCard(station, data, ctx) {
  const card = el('fieldset', { class: 'station-card', 'data-site': station.site },
    el('legend', {}, station.title + '（' + station.site + '）'),
    tailTable(station),
    station.ack ? ackNote(station.ack) : null,
    station.consent ? consentRecord(station.consent) : null,
    station.consent
      ? disclosure('更正该站的改价确认', consentForm(station, data, ctx.progress, ctx.write, ctx.report, true))
      : consentForm(station, data, ctx.progress, ctx.write, ctx.report, false),
    disclosure('登记该站在原页面的旧确认', ackForm(station, data, ctx.progress, ctx.write, ctx.report)),
  );
  return card;
}

function regionSection(key, title, stations, data, ctx) {
  const list = stations.filter(station => station.region === key);
  return el('section', { class: 'reprice-region', 'data-region': key, 'aria-label': title },
    el('h4', {}, title + ' · ' + list.length + ' 站'),
    nextActions(key, ctx.go),
    list.length
      ? el('div', { class: 'station-cards' }, ...list.map(station => stationCard(station, data, ctx)))
      : el('p', { class: 'region-empty' },
          key === 'pending' ? '所有站点都已登记改价确认；下方已确认区保留全部结论与范围。'
            : '还没有站点登记改价确认，全部站点暂列在未确认区。'));
}

function publishForm(data, progress, write, report) {
  const defaultCut = data.start + Math.ceil((data.end - data.start) / 2);
  const defaultRate = Math.max(...data.window.filter(row => row.slot >= defaultCut).map(row => row.oldRate)) + 2;
  const cutOptions = data.window.filter(row => row.slot > data.start && row.slot < data.end)
    .map(row => [String(row.slot), time(row.slot) + ' 起（' + (data.end - row.slot) + ' 个时段）']);
  const form = el('form', { class: 'work reprice-publish', 'data-reprice-publish': '' },
    paragraph('新价只作用于选定的连续后段；起点之前的时段仍按原调度与旧费率办理。公布后同一笔调度继续办理，不另开调度。'),
    el('label', {}, '改价起始时段（该时段起执行新费率）',
      el('select', { name: 'cut' }, ...cutOptions.map(([value, label]) =>
        el('option', { value, selected: Number(value) === defaultCut ? '' : null }, label)))),
    field('后段统一新费率（分/kWh）', 'rate', { type: 'number', min: 1, max: 999, step: 1, value: defaultRate }),
    field('改价说明', 'note', { maxlength: 160, placeholder: '如：午后高峰后段费率调整' }),
    paragraph('也可在公布后按站点逐站登记确认；服务器按逐时段费率留痕。'),
  );
  const preview = el('div', { class: 'publish-preview', 'data-publish-preview': '' });
  form.append(preview);
  const submitter = el('button', { type: 'submit' }, '公布改价单');
  form.append(submitter);

  function refreshPreview() {
    const cut = Number(form.elements.cut.value);
    const rate = Number(form.elements.rate.value);
    const rows = data.window.filter(row => row.slot >= cut);
    preview.replaceChildren(
      paragraph('涉及 ' + time(cut) + '—' + time(data.end) + ' 共 ' + rows.length +
        ' 个时段；统一新费率 ' + (Number.isFinite(rate) ? rate : '—') + ' 分/kWh：'),
      table(['时段', '原费率', '新费率'], rows.map(row => [
        row.label, row.oldRate + ' 分', Number.isFinite(rate) ? rate + ' 分' : '—',
      ]), '改价预览'),
    );
  }
  form.addEventListener('input', refreshPreview);
  form.addEventListener('change', refreshPreview);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    const cut = Number(values.cut);
    const rate = Number(values.rate);
    if (!Number.isInteger(cut) || cut < data.start || cut >= data.end ||
      !Number.isInteger(rate) || rate < 1 || rate > 999) {
      report(new Error('请选择有效的改价起始时段并填写 1–999 的新费率'));
      return;
    }
    submitter.disabled = true;
    try {
      const span = data.end - cut;
      await write('reprice', {
        expected: progress.sequence,
        cut,
        rates: Array.from({ length: span }, () => rate),
        note: values.note,
      }, result => '改价单 #' + result.number + ' 已公布：' + span + ' 个后段时段执行新价，请逐站登记确认');
    } finally {
      submitter.disabled = false;
    }
  });
  refreshPreview();
  return form;
}

function amendmentSummary(data) {
  const a = data.amendment;
  return el('section', { class: 'amendment-summary', 'data-reprice-amendment': String(a.number) },
    el('h4', {}, '改价单 #' + a.number + ' · ' + a.cutLabel + ' 起的后段'),
    paragraph('公布时间 ' + a.at + ' · 依据调度 v' + a.dispatchVersion + ' · ' + a.note,
      { 'data-amendment-at': a.at }),
    paragraph('改价涉及 ' + a.affected.length + ' 个时段：' +
      a.affected.map(row => row.label + '（旧 ' + row.oldRate + ' → 新 ' + row.newRate + ' 分）').join('；')),
    table(['改价时段', '原费率（旧价）', '新费率'], a.affected.map(row => [
      row.label, row.oldRate + ' 分/kWh', row.newRate + ' 分/kWh',
    ]), '改价时段费率对照'),
    disclosure('未改价时段（按原调度旧价办理）',
      table(['时段', '原费率'], a.unchanged.map(row => [row.label, row.oldRate + ' 分/kWh']), '未改价时段')),
    paragraph('改价依据指纹 ' + a.stamp.slice(0, 12) + '…；站点确认必须携带该依据，旧页面的确认不会并入。',
      { class: 'stamp-line', 'data-stamp': a.stamp }));
}

function gapBanner(data) {
  if (data.gapKw > 0) {
    return el('p', {
      class: 'gap-banner',
      'data-gap': String(data.gapKw),
      'data-gap-slots': String(data.gapSlots),
      'data-gap-kw': String(data.gapKw),
    }, '后半段缺口：' + data.gapSlots + ' 个时段合计 ' + data.gapKw + ' kW —— ' +
      data.gaps.map(row => row.label + ' 目标 ' + row.target + '、有效承诺 ' + row.committed + '、缺 ' + row.gap).join('；') +
      '。不同意站点解除的后段不再计入覆盖。');
  }
  return el('p', { class: 'gap-ok', 'data-gap': '0', 'data-gap-slots': '0', 'data-gap-kw': '0' },
    '当前各时段有效承诺均达到邀约目标，无后半段缺口。');
}

function scopeDisclosure(data) {
  const rows = data.stations.flatMap(station => [
    ...station.performing.map(term => [
      station.title, term.label, BASIS_TEXT[term.basis] + (term.by ? '（' + term.by + '）' : ''),
      term.rate + ' 分/kWh', term.commitment + ' kW',
    ]),
    ...station.released.map(term => [
      station.title, term.label, '已解除 · 不同意（' + term.by + '）',
      term.rate + ' 分/kWh（旧价参照）', '0 kW',
    ]),
  ]);
  return disclosure('履约范围与解除范围明细（' + rows.length + ' 个站·时段）',
    table(['站点', '时段', '范围口径', '适用费率', '有效承诺'], rows, '履约与解除范围'));
}

function receiptLine(data) {
  const text = data.stations.map(station => {
    const receipt = data.receipts[station.site];
    return station.title + '：' + (receipt ? '回执 ' + receipt.source + ' v' + receipt.revision : '尚无回执');
  }).join(' · ');
  return paragraph('真实回执覆盖：' + text, { class: 'receipt-line', 'data-receipts': '' });
}

export async function render({ notice, progress, read, write, report, go }) {
  const data = await read('reprice');
  const ctx = { progress, write, report, go };
  const content = [el('h3', {}, '分段改价办理')];
  if (!data.dispatch) {
    content.push(paragraph('正式调度发出后才能办理分段改价。请先在「调度申报」完成核对、保存草案并发出调度。'));
    content.push(el('div', { class: 'go-row' }, goButton('前往调度申报', 'plan', go)));
    return { content };
  }
  content.push(paragraph(
    '本页在同一笔调度上办理后段费率调整：先公布新价与涉及时段，再逐站登记确认。' +
    '未改价时段按原调度办；同意的站点从改价起点继续原减载并按新价结算；不同意的站点后段解除，前段与未改价时段仍按原约定履约。'));
  content.push(receiptLine(data));
  if (!data.amendment) {
    content.push(publishForm(data, progress, write, report));
    content.push(disclosure('查看邀约窗口原费率',
      table(['时段', '原费率'], data.window.map(row => [row.label, row.oldRate + ' 分/kWh']), '邀约窗口原费率')));
    return { content };
  }
  content.push(amendmentSummary(data));
  content.push(gapBanner(data));
  content.push(regionSection('pending', '未确认区', data.stations, data, ctx));
  content.push(regionSection('confirmed', '已确认区', data.stations, data, ctx));
  content.push(scopeDisclosure(data));
  content.push(paragraph('结算复核会按上述口径逐时段列示旧价/新价/解除与当时确认人；已确认的历史结算保持冻结，仍可查看与比较。',
    { class: 'hint-line' }));
  return { content };
}
