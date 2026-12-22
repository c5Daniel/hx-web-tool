// Per-upload timeline shared by the two uplink test cards (dual-module 0xC400
// and dual-ID): Host send, MCU received, handed to modem, cloud received, in the
// order the uploads were sent.
//
// - Host send:     PC clock right before the first 0xC550 fragment (tStart).
// - MCU received:  the console's "decoded" line when the gateway console is
//                  captured (dual-module card, utils/consoleLog.ts), else the
//                  PC clock after the last fragment's ACK (tDone; Modbus round
//                  trip included).
// - to modem:      the console's OK_sent line: the nRF9151 has passed the data
//                  to its modem, NOT that the modem transmitted it (when it does
//                  is up to the modem and not observable). Not readable over Modbus, so
//                  empty without the console, and always on the dual-ID card
//                  (the Compal dongles' console is not captured).
// - cloud:         from a pasted cloud forwarding log (the lines
//                  ttool/reconcile_cloud.py reads), matched by the payload's
//                  `<label>-<HHMMSSmmm>-` head. Cloud time has 1 s resolution
//                  and is read as PC local time.

import { hhmmssmmm } from './dualUplink';
import type { DualIdUplinkItem } from './dualIdUplink';
import type { DualUplinkItem } from './dualUplink';
import type { ConsoleUplink } from '../consoleLog';
import { ModSample, RegSpan, signalAt, spansIn } from './regWatch';

/** One upload as the timeline sees it, from either card. */
export interface TimelineItem {
  rep: number;
  /** Who sent it: `ID1` / `ID2` (dual-ID card) or `NTN1` / `NTN2` (dual-module card). */
  who: string;
  imsi: string;
  label: string;
  bytes: number;
  fragments: number;
  tStart: number;
  tDone: number;
  /** First 0xEA7D Free after the upload (dual-ID card only), or null. */
  tFree: number | null;
  /** 0xF060/0xF061 at tFree, or the console's verdict line; null when unknown. */
  result: string | null;
  // From the gateway console (dual-module card with COM17 attached), PC clock; absent / null = not seen.
  /** MCU decoded the whole payload. */
  tMcu?: number | null;
  /** MCU started AT+ESOSEND. */
  tAtSend?: number | null;
  /** Module answered OK. */
  tOk?: number | null;
  /** Module answered OK_sent: handed to the modem. */
  tModem?: number | null;
}

export function fromDualId(items: DualIdUplinkItem[]): TimelineItem[] {
  return items.map(({ unit, ...it }) => ({ ...it, who: `ID${unit}` }));
}

export function fromDualModule(items: DualUplinkItem[]): TimelineItem[] {
  return items.map(({ module, ...it }) => ({ ...it, who: `NTN${module}`, tFree: null, result: null }));
}

export interface CloudEntry {
  /** Arrival time, ms since the epoch (log time read as local time). */
  t: number;
  /** IMSI field of the line, or null when the line has none. */
  imsi: string | null;
  /** Decoded payload (ASCII; may be cut short by the log). */
  text: string;
}

const LINE_TIME = /^\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;
const LINE_IMSI = /['"]IMSI['"]\s*:\s*['"](\d{6,15})['"]/;
const LINE_PAYLOAD = /['"]Payload['"]\s*:\s*['"]([0-9a-fA-F]+)/;
const LABEL_HEAD = /^(.*?)-(\d{9})-/;

function hexToAscii(hex: string): string {
  let s = '';
  for (let i = 0; i + 1 < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return s;
}

/** Cloud forwarding-log lines with a time and a hex payload; anything else is skipped. */
export function parseCloudLog(text: string): CloudEntry[] {
  const out: CloudEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const tm = LINE_TIME.exec(line);
    const pm = LINE_PAYLOAD.exec(line);
    if (!tm || !pm) continue;
    const [, y, mo, d, h, mi, s] = tm.map(Number);
    out.push({
      t: new Date(y, mo - 1, d, h, mi, s).getTime(),
      imsi: LINE_IMSI.exec(line)?.[1] ?? null,
      text: hexToAscii(pm[1]),
    });
  }
  return out;
}

/**
 * Add newly pasted cloud lines to the ones already reconciled; a line identical
 * to one already held (same time, IMSI and payload) counts once, so pasting an
 * overlapping stretch of the log twice does not make a duplicate arrival.
 */
export function mergeCloudEntries(prev: CloudEntry[], next: CloudEntry[]): { entries: CloudEntry[]; added: number } {
  const key = (e: CloudEntry) => `${e.t}|${e.imsi ?? ''}|${e.text}`;
  const seen = new Set(prev.map(key));
  const entries = [...prev];
  for (const e of next) {
    const k = key(e);
    if (seen.has(k)) continue;
    seen.add(k);
    entries.push(e);
  }
  return { entries, added: entries.length - prev.length };
}

/** `<label>` and `<HHMMSSmmm>` at the head of a payload (an IMSI in front is skipped), or null. */
export function payloadHead(text: string): { label: string; time: string | null } | null {
  const body = /^\d{15}\D/.test(text) ? text.slice(15) : text;
  const m = LABEL_HEAD.exec(body);
  if (m) return { label: m[1], time: m[2] };
  // Cut before the time: take what precedes a trailing `-<digits>`.
  const cut = /^(.*?)-\d{0,9}$/.exec(body);
  return cut && cut[1] ? { label: cut[1], time: null } : null;
}

export interface CloudMatch {
  /** Cloud arrival times of this upload, ascending; empty = none seen. */
  times: number[];
  /** True when the log holds lines from this upload's IMSI, so "none seen" means lost. */
  judged: boolean;
}

export interface CloudReconcile {
  /** One per item, same order. */
  matches: CloudMatch[];
  /** Log lines with a payload head that matched no upload (another run, another device). */
  unmatched: number;
}

/**
 * Match cloud lines to uploads. A line whose head carries the send time matches only
 * the upload with that label and start time; a line cut before the time matches the
 * latest upload with that label sent at or before the line's time.
 */
export function reconcileCloud(items: TimelineItem[], entries: CloudEntry[]): CloudReconcile {
  const byKey = new Map<string, number>();
  items.forEach((it, i) => byKey.set(`${it.label}|${hhmmssmmm(it.tStart)}`, i));
  const times: number[][] = items.map(() => []);
  const imsis = new Set(entries.map((e) => e.imsi).filter((x): x is string => !!x));
  let unmatched = 0;
  for (const e of entries) {
    const head = payloadHead(e.text);
    let idx: number | undefined;
    if (head?.time) idx = byKey.get(`${head.label}|${head.time}`);
    else if (head) {
      let best = -1;
      items.forEach((it, i) => {
        if (it.label === head.label && it.tStart <= e.t + 1000 && (best < 0 || it.tStart > items[best].tStart)) best = i;
      });
      if (best >= 0) idx = best;
    }
    if (idx === undefined) unmatched++;
    else times[idx].push(e.t);
  }
  return {
    matches: items.map((it, i) => ({
      times: times[i].sort((a, b) => a - b),
      judged: times[i].length > 0 || imsis.has(it.imsi) || (imsis.size === 0 && entries.length > 0),
    })),
    unmatched,
  };
}

export interface TimelineRow {
  item: TimelineItem;
  /** Place in send order, from 1. */
  n: number;
  /** Start minus the previous upload's start in the same round, s; null for a round's first. */
  deltaS: number | null;
  /** Handed to the modem (console OK_sent; not the modem transmitting), or null when not seen / no console. */
  tModem: number | null;
  /** First cloud arrival, or null. */
  tCloud: number | null;
  /** Second cloud arrival (duplicate), or null. */
  tCloud2: number | null;
  /** Cloud arrivals; null while no log is reconciled or the IMSI is not in it. */
  cloudCount: number | null;
  /** Host send → first cloud arrival, s, as [min, max] (see hostCloudRange); null without one. */
  cloudS: [number, number] | null;
  /** The cloud time lies before the upload even reached the MCU / modem: the two clocks disagree. */
  cloudClockOff: boolean;
  /** Not-registered spans of this upload's module within its flight (see flightEnd); null = no watch. */
  unreg: RegSpan[] | null;
  /** The module's latest signal reading at or before the Host send, or null (none yet / no watch). */
  sig: ModSample | null;
}

/** An upload with no cloud time and no receipt is watched this long after its send (the 12-03 report's rule). */
export const FLIGHT_FALLBACK_MS = 120_000;

/** Where an upload's flight ends for the registration check: the end of its cloud second, else its receipt, else send + 120 s. */
export function flightEnd(it: TimelineItem, tCloud: number | null): number {
  if (tCloud !== null) return tCloud + CLOUD_RES_MS;
  return it.tFree ?? it.tStart + FLIGHT_FALLBACK_MS;
}

/**
 * Cloud log times have whole seconds. Read as truncated (not rounded; an
 * assumption): an arrival logged hh:mm:ss happened in [ss, ss + 1 s).
 */
export const CLOUD_RES_MS = 1000;

/**
 * Host send → cloud as a range, s: the cloud second's span minus the send time,
 * its lower end raised to when the upload was with the modem (else the MCU),
 * since it cannot have arrived earlier. A cloud second that ends before that
 * means the PC and cloud clocks disagree: the raw span is returned, flagged.
 */
export function hostCloudRange(it: TimelineItem, tCloud: number, tModem: number | null): { s: [number, number]; off: boolean } {
  const floor = (tModem ?? mcuTime(it)) - it.tStart;
  const lo = tCloud - it.tStart;
  const hi = lo + CLOUD_RES_MS;
  if (hi < floor) return { s: [lo / 1000, hi / 1000], off: true };
  return { s: [Math.max(lo, floor) / 1000, hi / 1000], off: false };
}

/** `0.1–0.7` (s, one decimal). */
export function fmtRange([lo, hi]: [number, number]): string {
  return `${lo.toFixed(1)}–${hi.toFixed(1)}`;
}

export function timelineRows(
  items: TimelineItem[],
  cloud: CloudReconcile | null,
  spans: RegSpan[] | null = null,
  samples: ModSample[] | null = null,
): TimelineRow[] {
  return items.map((item, i) => {
    const prev = items[i - 1];
    const m = cloud?.matches[i];
    const tCloud = m?.times[0] ?? null;
    const range = tCloud === null ? null : hostCloudRange(item, tCloud, item.tModem ?? null);
    return {
      item,
      n: i + 1,
      deltaS: prev && prev.rep === item.rep ? (item.tStart - prev.tStart) / 1000 : null,
      tModem: item.tModem ?? null,
      tCloud,
      tCloud2: m?.times[1] ?? null,
      cloudCount: m && m.judged ? m.times.length : null,
      cloudS: range?.s ?? null,
      cloudClockOff: range?.off ?? false,
      unreg: spans ? spansIn(spans, item.who, item.tStart, flightEnd(item, tCloud)) : null,
      sig: samples ? signalAt(samples, item.who, item.tStart) : null,
    };
  });
}

function stamp(ms: number | null, withMs: boolean): string {
  if (ms === null) return '';
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return withMs ? `${base}.${p(d.getMilliseconds(), 3)}` : base;
}

const CSV_COLS = [
  'n', 'rep', 'sender', 'imsi', 'label', 'bytes', 'fragments',
  't_host_send', 't_mcu_ack', 't_mcu_decoded', 't_at_send', 't_ok', 't_to_modem', 't_cloud', 't_cloud_2', 'cloud_count',
  'host_mcu_ms', 'host_to_modem_ms', 'host_cloud_min_s', 'host_cloud_max_s', 'delta_s', 't_free', 'host_free_s', 'result',
  'unreg_during', 'unreg_spans', 'rsrp_dbm', 'snr_db', 'rsrq_db', 'sig_age_s',
];

/** An upload with what the gateway console says about it (null = nothing matched). */
export function withConsole(it: TimelineItem, c: ConsoleUplink | null): TimelineItem {
  if (!c) return it;
  const result = c.result ?? (c.okError ? 'OK_ERROR' : null);
  return {
    ...it,
    tMcu: c.tMcu,
    tAtSend: c.tAtSend,
    tOk: c.tOk,
    tModem: c.tModem,
    // OpenSIM's "done" follows OK_sent at once: no receipt to mark.
    tFree: c.result && c.result !== 'done' ? c.tResult : it.tFree,
    result: result ?? it.result,
  };
}

/** When the MCU had the upload: the console's decode line if there is one, else the ACK's arrival. */
export function mcuTime(it: TimelineItem): number {
  return it.tMcu ?? it.tDone;
}

function hms(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** `query 14:08:20–14:08:40 stat 2` / `console 14:08:30–…`. */
export function spanText(u: RegSpan): string {
  const stats = u.stats.length ? ` stat ${u.stats.join('/')}` : '';
  return `${u.source} ${hms(u.from)}–${u.to === null ? '…' : hms(u.to)}${stats}`;
}

function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** CSV of the timeline (UTF-8, local times, cloud to the second). */
export function timelineCsv(rows: TimelineRow[]): string {
  const lines = [CSV_COLS.join(',')];
  for (const r of rows) {
    const it = r.item;
    const vals = [
      String(r.n), String(it.rep), it.who, it.imsi, it.label, String(it.bytes), String(it.fragments),
      stamp(it.tStart, true), stamp(it.tDone, true), stamp(it.tMcu ?? null, true), stamp(it.tAtSend ?? null, true),
      stamp(it.tOk ?? null, true), stamp(r.tModem, true), stamp(r.tCloud, false), stamp(r.tCloud2, false),
      r.cloudCount === null ? '' : String(r.cloudCount),
      String(Math.round(mcuTime(it) - it.tStart)),
      r.tModem === null ? '' : String(Math.round(r.tModem - it.tStart)),
      r.cloudS === null ? '' : r.cloudS[0].toFixed(1),
      r.cloudS === null ? '' : r.cloudS[1].toFixed(1),
      r.deltaS === null ? '' : r.deltaS.toFixed(3),
      stamp(it.tFree, true),
      it.tFree === null ? '' : ((it.tFree - it.tStart) / 1000).toFixed(1),
      it.result ?? '',
      r.unreg === null ? '' : r.unreg.length ? [...new Set(r.unreg.map((u) => u.source))].join('+') : '0',
      r.unreg === null ? '' : r.unreg.map(spanText).join('; '),
      r.sig?.rsrp == null ? '' : String(r.sig.rsrp),
      r.sig?.snr == null ? '' : String(r.sig.snr),
      r.sig?.rsrq == null ? '' : String(r.sig.rsrq),
      r.sig === null ? '' : ((it.tStart - r.sig.t) / 1000).toFixed(1),
    ];
    lines.push(vals.map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
