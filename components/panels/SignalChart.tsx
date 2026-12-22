import React, { useState } from 'react';
import { useI18n } from '../../i18n';
import { hhmmssmmm } from '../../utils/ops/dualUplink';
import { ModSample, ModWho, RegSpan, sigText } from '../../utils/ops/regWatch';
import type { TimelineItem } from '../../utils/ops/uplinkTimeline';
import { Hint } from '../controls';
import { useWidth } from '../useWidth';

// The dual-module card's signal readings over time: one small chart per
// measure (RSRP, SNR, and RSRQ when AT+CESQ was asked), one line per module,
// on one shared PC time axis. Never two y-scales in one chart. Upload sends are
// ticks along each chart's foot, not-registered stretches a faint red band.

const MOD_COLORS: Record<ModWho, string> = { NTN1: '#38bdf8', NTN2: '#fbbf24' }; // same as the timeline
const SURFACE = '#1e293b'; // slate-800, the card
const GRID = '#334155';
const AXIS_TEXT = '#94a3b8';
const LABEL_TEXT = '#cbd5e1';
const X_STEPS_S = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const Y_STEPS = [1, 2, 5, 10, 20];

type Metric = 'rsrp' | 'snr' | 'rsrq';
const MODS: ModWho[] = ['NTN1', 'NTN2'];

function clock(ms: number, withMs = false): string {
  const s = hhmmssmmm(ms);
  const base = `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
  return withMs ? `${base}.${s.slice(6)}` : base;
}

/** Samples that carry a reading for this measure, or a known gap: errors (busy, no reply) are skipped, not gaps. */
function series(samples: ModSample[], who: ModWho, key: Metric): { t: number; v: number | null }[] {
  return samples
    .filter((s) => s.who === who && (s.error === null || s[key] !== null))
    .sort((a, b) => a.t - b.t)
    .map((s) => ({ t: s.t, v: s[key] }));
}

function yScale(values: number[]): { lo: number; hi: number; step: number } {
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi - lo < 4) {
    const mid = (lo + hi) / 2;
    lo = mid - 2;
    hi = mid + 2;
  }
  const step = Y_STEPS.find((st) => (hi - lo) / st <= 4) ?? 20;
  return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
}

export const SignalChart: React.FC<{ samples: ModSample[]; items: TimelineItem[]; spans: RegSpan[]; everyS: number }> = ({
  samples,
  items,
  spans,
  everyS,
}) => {
  const { t } = useI18n();
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);

  const metrics = (['rsrp', 'snr', 'rsrq'] as Metric[]).filter((k) => samples.some((s) => s[k] !== null));
  const mods = MODS.filter((m) => samples.some((s) => s.who === m));
  if (!metrics.length) return <div ref={ref} />;

  const W = Math.max(320, width);
  const left = 44;
  const right = 48;
  const panelH = 92;
  const titleH = 18;
  const panelGap = 12;
  const axisH = 22;

  const times = [...samples.map((s) => s.t), ...items.map((it) => it.tStart)];
  let t0 = Math.min(...times);
  let t1 = Math.max(...times);
  if (t1 - t0 < 10_000) t1 = t0 + 10_000;
  const pad = (t1 - t0) * 0.02;
  t0 -= pad;
  t1 += pad;
  const x = (ms: number) => left + ((ms - t0) / (t1 - t0)) * (W - left - right);
  const fit = Math.max(2, Math.floor((W - left - right) / 80));
  const stepS = X_STEPS_S.find((st) => (t1 - t0) / 1000 / st <= fit) ?? 3600;
  const xTicks: number[] = [];
  for (let v = Math.ceil(t0 / (stepS * 1000)) * stepS * 1000; v <= t1; v += stepS * 1000) xTicks.push(v);

  const panelTop = (i: number) => i * (titleH + panelH + panelGap) + titleH;
  const H = metrics.length * (titleH + panelH + panelGap) - panelGap + axisH;
  const unreg = spans.filter((s) => s.source === 'query');
  const lastT = Math.max(...samples.map((s) => s.t));

  // Hover: the sample of each module nearest the pointer.
  const nearest = (who: ModWho, at: number): ModSample | null => {
    let best: ModSample | null = null;
    for (const s of samples) if (s.who === who && (!best || Math.abs(s.t - at) < Math.abs(best.t - at))) best = s;
    return best;
  };
  const hoverT = hover === null ? null : t0 + ((hover - left) / (W - left - right)) * (t1 - t0);
  const hoverRows = hoverT === null ? [] : mods.map((m) => ({ who: m, s: nearest(m, hoverT) })).filter((r) => r.s !== null);
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    setHover(px >= left && px <= W - right ? px : null);
  };

  return (
    <div className="mt-4 space-y-2">
      <div className="text-sm font-medium text-slate-200">{t('sig.title', { s: everyS })}</div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
        {mods.map((m) => (
          <span key={m}>
            <i className="inline-block w-3 h-0.5 mr-1.5 align-middle" style={{ background: MOD_COLORS[m] }} />
            {m}
          </span>
        ))}
        <span>{t('sig.upload')}</span>
        {unreg.length > 0 && (
          <span>
            <i className="inline-block w-3 h-2.5 mr-1.5 align-[-1px] rounded-sm bg-red-400/25" />
            {t('sig.unreg')}
          </span>
        )}
        <span>{t('sig.gap')}</span>
      </div>
      <div ref={ref} className="relative w-full">
        <svg width={W} height={H} role="img" aria-label={t('sig.title', { s: everyS })} className="block" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          {metrics.map((key, i) => {
            const top = panelTop(i);
            const bottom = top + panelH;
            const vals = samples.map((s) => s[key]).filter((v): v is number => v !== null);
            const { lo, hi, step } = yScale(vals);
            const y = (v: number) => bottom - ((v - lo) / (hi - lo)) * panelH;
            const yTicks: number[] = [];
            for (let v = lo; v <= hi + 1e-9; v += step) yTicks.push(v);
            // Direct labels at each line's last value, nudged apart when they would collide.
            const ends = mods
              .map((m) => {
                const pts = series(samples, m, key).filter((p) => p.v !== null);
                const last = pts[pts.length - 1];
                return last ? { m, y: y(last.v!) } : null;
              })
              .filter((e): e is { m: ModWho; y: number } => e !== null)
              .sort((a, b) => a.y - b.y);
            for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 11) ends[k].y = ends[k - 1].y + 11;
            return (
              <g key={key}>
                <text x={left} y={top - 6} fontSize={11} fill={LABEL_TEXT}>
                  {t(`sig.${key}`)}
                </text>
                {unreg.map((u, k) => {
                  const w = Math.max(3, x(u.to ?? lastT) - x(u.from));
                  return (
                    <g key={k}>
                      <rect x={x(u.from)} y={top} width={w} height={panelH} fill="#f87171" opacity={0.14}>
                        <title>{`${u.who} ${clock(u.from)}–${u.to === null ? '…' : clock(u.to)}`}</title>
                      </rect>
                      {w > 30 && (
                        <text x={x(u.from) + 4} y={top + 11} fontSize={10} fill="#fca5a5">
                          {u.who}
                        </text>
                      )}
                    </g>
                  );
                })}
                {yTicks.map((v) => (
                  <g key={v}>
                    <line x1={left} x2={W - right} y1={y(v)} y2={y(v)} stroke={GRID} />
                    <text x={left - 6} y={y(v) + 4} textAnchor="end" fontSize={10} fill={AXIS_TEXT}>
                      {v}
                    </text>
                  </g>
                ))}
                {mods.map((m) => {
                  const pts = series(samples, m, key);
                  // One path, a new subpath after every gap.
                  let d = '';
                  let pen = false;
                  for (const p of pts) {
                    if (p.v === null) {
                      pen = false;
                      continue;
                    }
                    d += `${pen ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
                    pen = true;
                  }
                  return (
                    <g key={m}>
                      <path d={d} fill="none" stroke={MOD_COLORS[m]} strokeWidth={2} strokeLinejoin="round" />
                      {pts.map((p) =>
                        p.v === null ? null : (
                          <circle key={p.t} cx={x(p.t)} cy={y(p.v)} r={3} fill={MOD_COLORS[m]} stroke={SURFACE} strokeWidth={1.5} />
                        ),
                      )}
                    </g>
                  );
                })}
                {items.map((it) => (
                  <line
                    key={`${it.label}-${it.tStart}`}
                    x1={x(it.tStart)}
                    x2={x(it.tStart)}
                    y1={bottom + 1}
                    y2={bottom + 7}
                    stroke={MOD_COLORS[it.who as ModWho] ?? AXIS_TEXT}
                    strokeWidth={2}
                  />
                ))}
                {ends.map((e) => (
                  <text key={e.m} x={W - right + 6} y={e.y + 4} fontSize={11} fill={LABEL_TEXT}>
                    {e.m}
                  </text>
                ))}
                {hover !== null && <line x1={hover} x2={hover} y1={top} y2={bottom} stroke={AXIS_TEXT} strokeDasharray="3 3" />}
                {hoverRows.map(({ who, s }) =>
                  s![key] === null ? null : (
                    <circle key={who} cx={x(s!.t)} cy={y(s![key]!)} r={5} fill={MOD_COLORS[who]} stroke={SURFACE} strokeWidth={2} />
                  ),
                )}
              </g>
            );
          })}
          {xTicks.map((v) => (
            <text key={v} x={x(v)} y={H - 6} textAnchor="middle" fontSize={10} fill={AXIS_TEXT}>
              {clock(v)}
            </text>
          ))}
        </svg>
        {hover !== null && hoverRows.length > 0 && (
          <div
            className="pointer-events-none absolute top-0 z-10 rounded-md border border-slate-600 bg-slate-900/95 px-2 py-1.5 text-xs font-mono text-slate-200 shadow"
            style={hover > W / 2 ? { right: W - hover + 10 } : { left: hover + 10 }}
          >
            {hoverRows.map(({ who, s }) => (
              <div key={who} className="whitespace-nowrap">
                <i className="inline-block w-2 h-2 mr-1.5 rounded-full" style={{ background: MOD_COLORS[who] }} />
                {who} {clock(s!.t, true)}{' '}
                {s!.error ?? (sigText(s!) || t('sig.none'))}
                {s!.stat !== null && ` (stat ${s!.stat}${s!.act !== null ? `, AcT ${s!.act}` : ''})`}
              </div>
            ))}
          </div>
        )}
      </div>
      <Hint>{t('sig.hint', { s: everyS })}</Hint>
    </div>
  );
};
