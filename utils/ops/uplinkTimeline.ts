// Per-upload timeline shared by the two uplink test cards (dual-module 0xC400
// and dual-ID): Host send, MCU received, modem sent, cloud received, in the
// order the uploads were sent.
//
// - Host send:     PC clock right before the first 0xC550 fragment (tStart).
// - MCU received:  PC clock after the last fragment's ACK (tDone): the MCU has
//                  the whole payload. Modbus round trip included.
// - modem sent:    not readable over Modbus (the nRF9151's OK_sent is only in
//                  the MCU console; the Compal dongles have no 0x9C40 and in
//                  server-ACK mode 0xEA7D frees on the server receipt, not on
//                  the module's OK); left empty (user's call).
// - cloud:         from a pasted cloud forwarding log (the lines
//                  ttool/reconcile_cloud.py reads), matched by the payload's
//                  `<label>-<HHMMSSmmm>-` head. Cloud time has 1 s resolution
//                  and is read as PC local time.

import { hhmmssmmm } from './dualUplink';
import type { DualIdUplinkItem } from './dualIdUplink';
import type { DualUplinkItem } from './dualUplink';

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
  /** 0xF060/0xF061 at tFree, or null. */
  result: string | null;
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
  /** Modem sent: not available on these dongles. */
  tModem: number | null;
  /** First cloud arrival, or null. */
  tCloud: number | null;
  /** Second cloud arrival (duplicate), or null. */
  tCloud2: number | null;
  /** Cloud arrivals; null while no log is reconciled or the IMSI is not in it. */
  cloudCount: number | null;
}

export function timelineRows(items: TimelineItem[], cloud: CloudReconcile | null): TimelineRow[] {
  return items.map((item, i) => {
    const prev = items[i - 1];
    const m = cloud?.matches[i];
    return {
      item,
      n: i + 1,
      deltaS: prev && prev.rep === item.rep ? (item.tStart - prev.tStart) / 1000 : null,
      tModem: null,
      tCloud: m?.times[0] ?? null,
      tCloud2: m?.times[1] ?? null,
      cloudCount: m && m.judged ? m.times.length : null,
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
  't_host_send', 't_mcu_rx', 't_modem_sent', 't_cloud', 't_cloud_2', 'cloud_count',
  'host_mcu_ms', 'host_cloud_s', 'delta_s', 't_free', 'host_free_s', 'result',
];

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
      stamp(it.tStart, true), stamp(it.tDone, true), stamp(r.tModem, true), stamp(r.tCloud, false), stamp(r.tCloud2, false),
      r.cloudCount === null ? '' : String(r.cloudCount),
      String(it.tDone - it.tStart),
      r.tCloud === null ? '' : ((r.tCloud - it.tStart) / 1000).toFixed(1),
      r.deltaS === null ? '' : r.deltaS.toFixed(3),
      stamp(it.tFree, true),
      it.tFree === null ? '' : ((it.tFree - it.tStart) / 1000).toFixed(1),
      it.result ?? '',
    ];
    lines.push(vals.map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
