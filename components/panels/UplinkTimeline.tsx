import React, { useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { hhmmssmmm } from '../../utils/ops/dualUplink';
import {
  CloudEntry,
  CLOUD_RES_MS,
  fmtRange,
  mergeCloudEntries,
  parseCloudLog,
  reconcileCloud,
  mcuTime,
  TimelineItem,
  TimelineRow,
  spanText,
  timelineCsv,
  timelineRows,
} from '../../utils/ops/uplinkTimeline';
import { Button, Field, Hint, TextArea } from '../controls';
import { downloadText, stampedName } from '../download';
import { ModSample, regChanges, regCsv, RegEvent, regSpans, sigText } from '../../utils/ops/regWatch';
import { SignalChart } from './SignalChart';
import { useWidth } from '../useWidth';
import { Outcome, OutcomeView } from './outcome';

// Shared by the dual-module (0xC400) and dual-ID uplink cards. One bar per
// upload, in send order, each from its own Host send (0 s): Host write -> MCU
// has it (last 0xC550 ACK), then MCU -> cloud. The modem step is not readable
// over Modbus, so it has no segment of its own.

const UNIT_COLORS = ['#38bdf8', '#fbbf24']; // sky-400, amber-400
/** Fixed slots, so a run with one module keeps that module's color (NTN2 alone stays amber). */
const FIXED_SLOT: Record<string, number> = { NTN1: 0, NTN2: 1, ID1: 0, ID2: 1 };

/**
 * Each sender's color: NTN1 / ID1 sky, NTN2 / ID2 amber. Other station ids (the
 * dual-ID card can use any two) fall back to their sorted order.
 */
export function senderColors(whos: string[]): (who: string) => string {
  const senders = [...new Set(whos)].sort();
  const fixed = senders.every((w) => w in FIXED_SLOT);
  return (who) => UNIT_COLORS[(fixed ? (FIXED_SLOT[who] ?? 0) : Math.max(0, senders.indexOf(who))) % UNIT_COLORS.length];
}
const HOST_COLOR = '#e2e8f0'; // slate-200
const MODEM_COLOR = '#64748b'; // slate-500
const STEPS = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600];
const COLS = ['n', 'id', 'label', 'delta', 'host', 'mcu', 'modem', 'cloud', 'hostMcu', 'hostModem', 'hostCloud', 'reg', 'sig', 'free', 'result'] as const;
const ms = (from: number, to: number | null | undefined) => (to == null ? '—' : `+${Math.round(to - from)} ms`);

export function clockMs(ms: number | null): string {
  if (ms === null) return '—';
  const s = hhmmssmmm(ms);
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}.${s.slice(6)}`;
}

function clockS(ms: number | null): string {
  return ms === null ? '—' : clockMs(ms).slice(0, 8);
}

/**
 * The chart and the table; `receipts` (or any upload with a result) adds the
 * receipt marker and the receipt / result columns.
 */
export const TimelineChart: React.FC<{ rows: TimelineRow[]; receipts: boolean }> = ({ rows, receipts }) => {
  const { t } = useI18n();
  const [ref, width] = useWidth();
  const senders = [...new Set(rows.map((r) => r.item.who))].sort();
  const color = senderColors(senders);
  const withReceipts = receipts || rows.some((r) => r.item.result !== null);
  const withModem = rows.some((r) => r.tModem !== null);
  const withReg = rows.some((r) => r.unreg !== null);
  const withSig = rows.some((r) => r.sig !== null);
  const cols = COLS.filter((k) => (withReceipts || (k !== 'free' && k !== 'result')) && (withReg || k !== 'reg') && (withSig || k !== 'sig'));

  const W = Math.max(320, width);
  const narrow = W < 560;
  const left = narrow ? 92 : 170;
  const right = 64;
  const top = 6;
  const rowH = 12;
  const gap = 7;
  const repGap = 8;
  const bottom = 24;

  const ends = rows.flatMap((r) => {
    const s = r.item.tStart;
    return [r.item.tDone - s, r.tCloud === null ? 0 : r.tCloud + CLOUD_RES_MS - s, r.tCloud2 === null ? 0 : r.tCloud2 + CLOUD_RES_MS - s, r.item.tFree === null ? 0 : r.item.tFree - s];
  });
  const maxS = Math.max(5, ...ends.map((v) => v / 1000)) * 1.03;
  const fit = Math.max(2, Math.floor((W - left - right) / 64));
  const step = STEPS.find((st) => maxS / st <= fit) ?? 600;
  const domain = Math.ceil(maxS / step) * step;
  const x = (s: number) => left + (Math.max(0, Math.min(domain, s)) / domain) * (W - left - right);
  const ticks: number[] = [];
  for (let v = 0; v <= domain + 1e-9; v += step) ticks.push(v);

  const ys: number[] = [];
  let y = top;
  rows.forEach((r, i) => {
    if (i && rows[i - 1].item.rep !== r.item.rep) y += repGap;
    ys.push(y);
    y += rowH + gap;
  });
  const H = y + bottom;

  return (
    <div className="mt-4 space-y-3">
      <div className="text-sm font-medium text-slate-200">{t('dtl.title')}</div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
        <span>
          <i className="inline-block w-3 h-2.5 mr-1.5 align-[-1px] rounded-sm" style={{ background: HOST_COLOR }} />
          {t('dtl.legend.host')}
        </span>
        {withModem && (
          <span>
            <i className="inline-block w-3 h-2.5 mr-1.5 align-[-1px] rounded-sm" style={{ background: MODEM_COLOR }} />
            {t('dtl.legend.modem')}
          </span>
        )}
        {senders.map((u) => (
          <span key={u}>
            <i className="inline-block w-3 h-2.5 mr-1.5 align-[-1px] rounded-sm" style={{ background: color(u) }} />
            {t(withModem ? 'dtl.legend.cloudModem' : 'dtl.legend.cloud', { who: u })}
          </span>
        ))}
        <span>
          <i className="inline-block w-3 h-2.5 mr-1.5 align-[-1px] rounded-sm bg-sky-400/35" />
          {t('dtl.legend.cloudSec')}
        </span>
        {withReg && (
          <span>
            <b className="text-red-400 mr-1">◆</b>
            {t('dtl.legend.unreg')}
          </span>
        )}
        {withReceipts && (
          <span>
            <i className="inline-block w-0.5 h-3 mr-1.5 align-[-2px] bg-slate-300" />
            {t('dtl.legend.free')}
          </span>
        )}
        <span>
          <i className="inline-block w-2.5 h-2.5 mr-1.5 align-[-1px] rounded-full border-2 border-slate-300" />
          {t('dtl.legend.dup')}
        </span>
        <span>
          <b className="text-red-400 mr-1">×</b>
          {t('dtl.legend.lost')}
        </span>
      </div>
      <div ref={ref} className="w-full">
        <svg width={W} height={H} role="img" aria-label={t('dtl.title')} className="block overflow-visible">
          {ticks.map((v) => (
            <g key={v}>
              <line x1={x(v)} x2={x(v)} y1={top} y2={H - bottom} stroke="#334155" />
              <text x={x(v)} y={H - bottom + 15} textAnchor="middle" fontSize={11} fill="#94a3b8">
                {t('dtl.axis', { s: v })}
              </text>
            </g>
          ))}
          {rows.map((r, i) => {
            const it = r.item;
            const yy = ys[i];
            const s0 = it.tStart;
            const mcu = (mcuTime(it) - s0) / 1000;
            const modem = r.tModem === null ? null : (r.tModem - s0) / 1000;
            const from = modem ?? mcu;
            // The cloud's whole second: solid up to its start (never before `from`), faded across it.
            const cloudLo = r.cloudS === null ? null : Math.max(from, r.cloudS[0]);
            const cloudHi = r.cloudS === null ? null : r.cloudS[1];
            const cloud2 = r.tCloud2 === null ? null : (r.tCloud2 + CLOUD_RES_MS / 2 - s0) / 1000;
            const free = it.tFree === null ? null : (it.tFree - s0) / 1000;
            const lost = r.cloudCount === 0;
            const tip = [
              `#${r.n} ${it.who} ${it.label}`,
              `${t('dtl.col.host')} ${clockMs(it.tStart)}`,
              `${t('dtl.col.mcu')} ${clockMs(mcuTime(it))} (${ms(s0, mcuTime(it))})${it.tMcu == null ? ` ${t('dtl.mcuAck')}` : ''}`,
              ...(it.tMcu != null
                ? [`${t('dtl.tip.atSend')} ${ms(s0, it.tAtSend)}`, `${t('dtl.tip.ok')} ${ms(s0, it.tOk)}`]
                : []),
              `${t('dtl.col.modem')} ${r.tModem === null ? '—' : `${clockMs(r.tModem)} (${ms(s0, r.tModem)})`}`,
              `${t('dtl.col.cloud')} ${
                r.cloudCount === null
                  ? t('dtl.unreconciled')
                  : lost
                    ? t('dtl.lost')
                    : `${clockS(r.tCloud)} (+${fmtRange(r.cloudS!)} s)${r.cloudClockOff ? ` ${t('dtl.clockOff')}` : ''}`
              }`,
              ...(r.tCloud2 !== null ? [`${t('dtl.dup', { n: r.cloudCount ?? 2 })}: ${clockS(r.tCloud2)}`] : []),
              ...(free !== null ? [`${t('dtl.col.free')} ${clockMs(it.tFree)} (+${free.toFixed(1)} s) ${it.result || ''}`] : []),
              ...(r.unreg ?? []).map((u) => t('dtl.tip.unreg', { span: spanText(u) })),
              ...(r.sig ? [t('dtl.tip.sig', { v: sigText(r.sig), age: ((it.tStart - r.sig.t) / 1000).toFixed(1) })] : []),
            ].join('\n');
            const unreg = r.unreg ?? [];
            return (
              <g key={`${it.label}-${it.tStart}`}>
                <title>{tip}</title>
                <rect x={0} y={yy - 3} width={W} height={rowH + 6} fill="transparent" />
                <text x={0} y={yy + rowH - 2} fontSize={11} fill="#cbd5e1">
                  {narrow ? `#${r.n} ${it.who}` : `#${r.n} ${it.who} ${it.label}`}
                </text>
                <rect x={x(0)} y={yy} width={Math.max(2, x(mcu) - x(0))} height={rowH} fill={HOST_COLOR} />
                {modem !== null && <rect x={x(mcu) + 1} y={yy} width={Math.max(2, x(modem) - x(mcu) - 1)} height={rowH} fill={MODEM_COLOR} />}
                {cloudLo !== null && cloudHi !== null && (
                  <>
                    {cloudLo > from && <rect x={x(from) + 1} y={yy} width={Math.max(1, x(cloudLo) - x(from) - 1)} height={rowH} rx={1} fill={color(it.who)} />}
                    <rect x={x(cloudLo) + 1} y={yy} width={Math.max(2, x(cloudHi) - x(cloudLo) - 1)} height={rowH} rx={1} fill={color(it.who)} opacity={0.35} />
                  </>
                )}
                {cloud2 !== null && (
                  <>
                    <line x1={x(cloudHi ?? mcu)} x2={x(cloud2)} y1={yy + rowH / 2} y2={yy + rowH / 2} stroke={color(it.who)} strokeDasharray="2 2" />
                    <circle cx={x(cloud2)} cy={yy + rowH / 2} r={4} fill="#0f172a" stroke={color(it.who)} strokeWidth={2} />
                  </>
                )}
                {free !== null && <line x1={x(free)} x2={x(free)} y1={yy - 2} y2={yy + rowH + 2} stroke="#cbd5e1" strokeWidth={2} />}
                {lost && (
                  <text x={x(from) + 5} y={yy + rowH - 1} fontSize={13} fontWeight={600} fill="#f87171">
                    ×
                  </text>
                )}
                {unreg.map((u, k) => {
                  const a = (u.from - s0) / 1000;
                  const b = ((u.to ?? Math.max(u.from, Date.now())) - s0) / 1000;
                  return <rect key={k} x={x(a)} y={yy + rowH + 1} width={Math.max(3, x(b) - x(a))} height={3} rx={1} fill="#f87171" opacity={u.source === 'console' ? 0.6 : 1} />;
                })}
                <text x={W - right + 6} y={yy + rowH - 2} fontSize={11} fill={lost ? '#f87171' : '#94a3b8'}>
                  {r.cloudS !== null ? t('dtl.total', { s: fmtRange(r.cloudS) }) : lost ? t('dtl.lost') : r.cloudCount === null ? '' : '—'}
                </text>
                {unreg.length > 0 && (
                  <text x={W - 2} y={yy + rowH - 1} textAnchor="end" fontSize={12} fontWeight={600} fill="#f87171">
                    ◆
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="overflow-x-auto rounded-md border border-slate-700">
        <table className="w-full text-xs font-mono tabular-nums">
          <thead className="bg-slate-800 text-slate-400">
            <tr>
              {cols.map((k) => (
                <th key={k} className={`px-2 py-1.5 font-medium whitespace-nowrap ${k === 'label' || k === 'result' ? 'text-left' : 'text-right'}`}>
                  {t(`dtl.col.${k}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const it = r.item;
              const lost = r.cloudCount === 0;
              return (
                <tr key={`${it.label}-${it.tStart}`} className="border-t border-slate-700/60 text-slate-200">
                  <td className="px-2 py-1 text-right">{r.n}</td>
                  <td className="px-2 py-1 text-right" style={{ color: color(it.who) }}>
                    {it.who}
                  </td>
                  <td className="px-2 py-1 text-left whitespace-nowrap">{it.label}</td>
                  <td className="px-2 py-1 text-right">{r.deltaS === null ? '' : r.deltaS.toFixed(3)}</td>
                  <td className="px-2 py-1 text-right">{clockMs(it.tStart)}</td>
                  <td className="px-2 py-1 text-right">
                    {clockMs(mcuTime(it))}
                    {it.tMcu == null && <span className="text-slate-500">*</span>}
                  </td>
                  <td className={`px-2 py-1 text-right ${r.tModem === null ? 'text-slate-500' : ''}`}>{clockMs(r.tModem)}</td>
                  <td className={`px-2 py-1 text-right whitespace-nowrap ${lost ? 'text-red-400' : ''}`}>
                    {r.cloudCount === null
                      ? <span className="text-slate-500">{t('dtl.unreconciled')}</span>
                      : lost
                        ? t('dtl.lost')
                        : `${clockS(r.tCloud)}${r.cloudCount > 1 ? `（${t('dtl.dup', { n: r.cloudCount })}）` : ''}`}
                  </td>
                  <td className="px-2 py-1 text-right">{Math.round(mcuTime(it) - it.tStart)}</td>
                  <td className="px-2 py-1 text-right">{r.tModem === null ? '' : Math.round(r.tModem - it.tStart)}</td>
                  <td className={`px-2 py-1 text-right whitespace-nowrap ${r.cloudClockOff ? 'text-amber-400' : ''}`}>
                    {r.cloudS === null ? '' : `${fmtRange(r.cloudS)}${r.cloudClockOff ? ' ?' : ''}`}
                  </td>
                  {withReg && (
                    <td className={`px-2 py-1 text-right whitespace-nowrap ${r.unreg?.length ? 'text-red-400' : ''}`} title={(r.unreg ?? []).map(spanText).join('\n')}>
                      {r.unreg?.length ? `${t('dtl.reg.yes')}（${[...new Set(r.unreg.map((u) => u.source))].join('+')}）` : ''}
                    </td>
                  )}
                  {withSig && (
                    <td
                      className="px-2 py-1 text-right whitespace-nowrap"
                      title={r.sig ? t('dtl.tip.sig', { v: sigText(r.sig), age: ((it.tStart - r.sig.t) / 1000).toFixed(1) }) : ''}
                    >
                      {r.sig ? `${r.sig.rsrp ?? '—'} / ${r.sig.snr ?? '—'}` : ''}
                    </td>
                  )}
                  {withReceipts && (
                    <>
                      <td className="px-2 py-1 text-right">{it.tFree === null ? t('did.pending') : `+${((it.tFree - it.tStart) / 1000).toFixed(1)}`}</td>
                      <td className="px-2 py-1 text-left whitespace-nowrap">{it.tFree === null ? '' : it.result || t('did.noResult')}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/**
 * The chart plus the cloud-log reconcile and the CSV download. Holds the pasted
 * log itself: give it a new `key` when the record is cleared.
 */
/** The registration watch's data, when the card runs one. */
export interface RegWatchData {
  samples: ModSample[];
  events: RegEvent[];
  everyS: number;
}

const WHO_COLORS: Record<string, string> = { NTN1: UNIT_COLORS[0], NTN2: UNIT_COLORS[1] };

/** Every change of registration state, CEREG samples and console events, by time. */
const RegList: React.FC<{ reg: RegWatchData; csvPrefix: string }> = ({ reg, csvPrefix }) => {
  const { t } = useI18n();
  const changes = regChanges(reg.samples, reg.events);
  const spans = regSpans(reg.samples, reg.events);
  const count = (who: string) => spans.filter((s) => s.who === who && s.source === 'query').length;
  const what = (c: (typeof changes)[number]): [string, boolean] => {
    if ('event' in c) return [t(`reg.ev.${c.event.kind}`), c.event.kind === 'dereg'];
    const s = c.sample;
    if (s.stat === null) return [t('reg.err', { err: s.error ?? '' }), false];
    const ok = s.stat === 1 || s.stat === 5;
    const detail = [
      s.plmn ? `PLMN ${s.plmn}` : '',
      s.tac ? t('reg.detail', { tac: s.tac, ci: s.ci, act: s.act ?? '—' }) : '',
      s.band !== null ? `band ${s.band}` : '',
    ]
      .filter(Boolean)
      .map((x) => `・${x}`)
      .join('');
    const sig = sigText(s);
    return [`${t(ok ? 'reg.ok' : 'reg.notOk', { stat: s.stat })}${detail}${sig ? `・${sig}` : ''}`, !ok];
  };
  return (
    <div className="mt-4 space-y-2">
      <div className="text-sm font-medium text-slate-200">{t('reg.title', { s: reg.everyS })}</div>
      <div className="text-xs text-slate-400">{t('reg.summary', { n: reg.samples.length, n1: count('NTN1'), n2: count('NTN2') })}</div>
      {changes.length > 0 && (
        <div className="overflow-x-auto max-h-64 rounded-md border border-slate-700">
          <table className="w-full text-xs font-mono tabular-nums">
            <thead className="bg-slate-800 text-slate-400 sticky top-0">
              <tr>
                {(['time', 'mod', 'src', 'what'] as const).map((k) => (
                  <th key={k} className="px-2 py-1.5 font-medium text-left whitespace-nowrap">
                    {t(`reg.col.${k}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {changes.map((c, i) => {
                const [text, bad] = what(c);
                return (
                  <tr key={i} className="border-t border-slate-700/60 text-slate-200">
                    <td className="px-2 py-1 whitespace-nowrap">{clockMs(c.t)}</td>
                    <td className="px-2 py-1" style={{ color: WHO_COLORS[c.who] }}>
                      {c.who}
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap text-slate-400">
                      {t('event' in c ? 'reg.src.console' : c.sample.src === 'xmon' ? 'reg.src.xmon' : 'reg.src.cereg')}
                    </td>
                    <td className={`px-2 py-1 whitespace-nowrap ${bad ? 'text-red-400' : ''}`}>{text}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Button variant="secondary" onClick={() => downloadText(stampedName(`${csvPrefix}-reg`, 'csv'), regCsv(reg.samples, reg.events), 'text/csv')} disabled={!changes.length}>
        {t('reg.csv')}
      </Button>
      <Hint>{t('reg.hint', { s: reg.everyS })}</Hint>
    </div>
  );
};

export const UplinkTimeline: React.FC<{ items: TimelineItem[]; receipts: boolean; csvPrefix: string; reg?: RegWatchData }> = ({
  items,
  receipts,
  csvPrefix,
  reg,
}) => {
  const { t } = useI18n();
  const [cloudText, setCloudText] = useState('');
  const [entries, setEntries] = useState<CloudEntry[] | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const cloud = useMemo(() => (entries ? reconcileCloud(items, entries) : null), [items, entries]);
  const spans = useMemo(() => (reg ? regSpans(reg.samples, reg.events) : null), [reg]);
  const rows = useMemo(() => timelineRows(items, cloud, spans, reg?.samples ?? null), [items, cloud, spans, reg]);

  const doReconcile = () => {
    const parsed = parseCloudLog(cloudText);
    if (!parsed.length) return setOutcome({ tone: 'error', text: t('dtl.noCloudLines') });
    const { entries: merged, added } = mergeCloudEntries(entries ?? [], parsed);
    setEntries(merged);
    const r = reconcileCloud(items, merged);
    const judged = r.matches.filter((m) => m.judged);
    setOutcome({
      tone: judged.some((m) => m.times.length !== 1) ? 'warn' : 'ok',
      text: t('dtl.reconciled', {
        added,
        total: merged.length,
        hit: r.matches.filter((m) => m.times.length).length,
        n: items.length,
        lost: judged.filter((m) => !m.times.length).length,
        dup: judged.filter((m) => m.times.length > 1).length,
        skip: r.matches.length - judged.length,
        other: r.unmatched,
      }),
    });
  };

  const doCsv = () => downloadText(stampedName(csvPrefix, 'csv'), timelineCsv(rows), 'text/csv');

  if (!items.length) return null;
  return (
    <>
      <TimelineChart rows={rows} receipts={receipts} />
      <Field label={t('dtl.cloudLog')} className="mt-4">
        <TextArea rows={4} value={cloudText} onChange={(e) => setCloudText(e.target.value)} spellCheck={false} className="font-mono text-xs" />
      </Field>
      <div className="mt-2 flex flex-wrap gap-3">
        <Button variant="secondary" onClick={doReconcile} disabled={cloudText.trim() === ''}>
          {t('dtl.reconcile')}
        </Button>
        <Button variant="secondary" onClick={() => setCloudText('')} disabled={cloudText === ''}>
          {t('dtl.clearText')}
        </Button>
        <Button variant="secondary" onClick={doCsv}>
          {t('dtl.csv')}
        </Button>
      </div>
      <OutcomeView outcome={outcome} />
      <Hint>{t('dtl.hint')}</Hint>
      {reg && <SignalChart samples={reg.samples} items={items} spans={spans ?? []} everyS={reg.everyS} />}
      {reg && <RegList reg={reg} csvPrefix={csvPrefix} />}
    </>
  );
};
