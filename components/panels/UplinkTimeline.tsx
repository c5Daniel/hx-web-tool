import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { hhmmssmmm } from '../../utils/ops/dualUplink';
import {
  CloudEntry,
  parseCloudLog,
  reconcileCloud,
  TimelineItem,
  TimelineRow,
  timelineCsv,
  timelineRows,
} from '../../utils/ops/uplinkTimeline';
import { Button, Field, Hint, TextArea } from '../controls';
import { Outcome, OutcomeView } from './outcome';

// Shared by the dual-module (0xC400) and dual-ID uplink cards. One bar per
// upload, in send order, each from its own Host send (0 s): Host write -> MCU
// has it (last 0xC550 ACK), then MCU -> cloud. The modem step is not readable
// over Modbus, so it has no segment of its own.

const UNIT_COLORS = ['#38bdf8', '#fbbf24']; // sky-400, amber-400
const HOST_COLOR = '#e2e8f0'; // slate-200
const STEPS = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600];
const COLS = ['n', 'id', 'label', 'delta', 'host', 'mcu', 'modem', 'cloud', 'hostMcu', 'hostCloud', 'free', 'result'] as const;

export function clockMs(ms: number | null): string {
  if (ms === null) return '—';
  const s = hhmmssmmm(ms);
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}.${s.slice(6)}`;
}

function clockS(ms: number | null): string {
  return ms === null ? '—' : clockMs(ms).slice(0, 8);
}

function useWidth(): [React.RefObject<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth || 640);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setW(el.clientWidth || 640));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** The chart and the table; `receipts` adds the 0xEA7D-free marker and the receipt / result columns. */
export const TimelineChart: React.FC<{ rows: TimelineRow[]; receipts: boolean }> = ({ rows, receipts }) => {
  const { t } = useI18n();
  const [ref, width] = useWidth();
  const senders = [...new Set(rows.map((r) => r.item.who))].sort();
  const color = (who: string) => UNIT_COLORS[senders.indexOf(who) % UNIT_COLORS.length];
  const cols = receipts ? COLS : COLS.filter((k) => k !== 'free' && k !== 'result');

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
    return [r.item.tDone - s, r.tCloud === null ? 0 : r.tCloud - s, r.tCloud2 === null ? 0 : r.tCloud2 - s, r.item.tFree === null ? 0 : r.item.tFree - s];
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
        {senders.map((u) => (
          <span key={u}>
            <i className="inline-block w-3 h-2.5 mr-1.5 align-[-1px] rounded-sm" style={{ background: color(u) }} />
            {t('dtl.legend.cloud', { who: u })}
          </span>
        ))}
        {receipts && (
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
            const mcu = (it.tDone - s0) / 1000;
            const cloud = r.tCloud === null ? null : (r.tCloud - s0) / 1000;
            const cloud2 = r.tCloud2 === null ? null : (r.tCloud2 - s0) / 1000;
            const free = it.tFree === null ? null : (it.tFree - s0) / 1000;
            const lost = r.cloudCount === 0;
            const tip = [
              `#${r.n} ${it.who} ${it.label}`,
              `${t('dtl.col.host')} ${clockMs(it.tStart)}`,
              `${t('dtl.col.mcu')} ${clockMs(it.tDone)} (+${it.tDone - it.tStart} ms)`,
              `${t('dtl.col.modem')} —`,
              `${t('dtl.col.cloud')} ${
                r.cloudCount === null ? t('dtl.unreconciled') : lost ? t('dtl.lost') : `${clockS(r.tCloud)} (+${cloud!.toFixed(1)} s)`
              }`,
              ...(r.tCloud2 !== null ? [`${t('dtl.dup', { n: r.cloudCount ?? 2 })}: ${clockS(r.tCloud2)}`] : []),
              ...(free !== null ? [`${t('dtl.col.free')} ${clockMs(it.tFree)} (+${free.toFixed(1)} s) ${it.result || ''}`] : []),
            ].join('\n');
            return (
              <g key={`${it.label}-${it.tStart}`}>
                <title>{tip}</title>
                <rect x={0} y={yy - 3} width={W} height={rowH + 6} fill="transparent" />
                <text x={0} y={yy + rowH - 2} fontSize={11} fill="#cbd5e1">
                  {narrow ? `#${r.n} ${it.who}` : `#${r.n} ${it.who} ${it.label}`}
                </text>
                <rect x={x(0)} y={yy} width={Math.max(2, x(mcu) - x(0))} height={rowH} fill={HOST_COLOR} />
                {cloud !== null && (
                  <rect x={x(mcu) + 1} y={yy} width={Math.max(1, x(cloud) - x(mcu) - 1)} height={rowH} rx={1} fill={color(it.who)} />
                )}
                {cloud2 !== null && (
                  <>
                    <line x1={x(cloud ?? mcu)} x2={x(cloud2)} y1={yy + rowH / 2} y2={yy + rowH / 2} stroke={color(it.who)} strokeDasharray="2 2" />
                    <circle cx={x(cloud2)} cy={yy + rowH / 2} r={4} fill="#0f172a" stroke={color(it.who)} strokeWidth={2} />
                  </>
                )}
                {free !== null && <line x1={x(free)} x2={x(free)} y1={yy - 2} y2={yy + rowH + 2} stroke="#cbd5e1" strokeWidth={2} />}
                {lost && (
                  <text x={x(mcu) + 5} y={yy + rowH - 1} fontSize={13} fontWeight={600} fill="#f87171">
                    ×
                  </text>
                )}
                <text x={W - right + 6} y={yy + rowH - 2} fontSize={11} fill={lost ? '#f87171' : '#94a3b8'}>
                  {cloud !== null ? t('dtl.total', { s: cloud.toFixed(1) }) : lost ? t('dtl.lost') : r.cloudCount === null ? '' : '—'}
                </text>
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
                  <td className="px-2 py-1 text-right">{clockMs(it.tDone)}</td>
                  <td className="px-2 py-1 text-right text-slate-500">—</td>
                  <td className={`px-2 py-1 text-right whitespace-nowrap ${lost ? 'text-red-400' : ''}`}>
                    {r.cloudCount === null
                      ? <span className="text-slate-500">{t('dtl.unreconciled')}</span>
                      : lost
                        ? t('dtl.lost')
                        : `${clockS(r.tCloud)}${r.cloudCount > 1 ? `（${t('dtl.dup', { n: r.cloudCount })}）` : ''}`}
                  </td>
                  <td className="px-2 py-1 text-right">{it.tDone - it.tStart}</td>
                  <td className="px-2 py-1 text-right">{r.tCloud === null ? '' : ((r.tCloud - it.tStart) / 1000).toFixed(1)}</td>
                  {receipts && (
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
export const UplinkTimeline: React.FC<{ items: TimelineItem[]; receipts: boolean; csvPrefix: string }> = ({ items, receipts, csvPrefix }) => {
  const { t } = useI18n();
  const [cloudText, setCloudText] = useState('');
  const [entries, setEntries] = useState<CloudEntry[] | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const cloud = useMemo(() => (entries ? reconcileCloud(items, entries) : null), [items, entries]);
  const rows = useMemo(() => timelineRows(items, cloud), [items, cloud]);

  const doReconcile = () => {
    const parsed = parseCloudLog(cloudText);
    if (!parsed.length) {
      setEntries(null);
      return setOutcome({ tone: 'error', text: t('dtl.noCloudLines') });
    }
    setEntries(parsed);
    const r = reconcileCloud(items, parsed);
    const judged = r.matches.filter((m) => m.judged);
    setOutcome({
      tone: judged.some((m) => m.times.length !== 1) ? 'warn' : 'ok',
      text: t('dtl.reconciled', {
        hit: r.matches.filter((m) => m.times.length).length,
        n: items.length,
        lost: judged.filter((m) => !m.times.length).length,
        dup: judged.filter((m) => m.times.length > 1).length,
        skip: r.matches.length - judged.length,
        other: r.unmatched,
      }),
    });
  };

  const doCsv = () => {
    const blob = new Blob(['\ufeff' + timelineCsv(rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const now = Date.now();
    const d = new Date(now);
    a.href = url;
    a.download = `${csvPrefix}-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${hhmmssmmm(now).slice(0, 6)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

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
        <Button variant="secondary" onClick={doCsv}>
          {t('dtl.csv')}
        </Button>
      </div>
      <OutcomeView outcome={outcome} />
      <Hint>{t('dtl.hint')}</Hint>
    </>
  );
};
