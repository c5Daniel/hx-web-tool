// Registration and signal watch for the dual-module uplink card: did a module
// lose its network registration while uploads were in flight, and what was its
// signal? Two sources:
//
// - a module query through 0x9C40 / 0x9E40 every few seconds while the test
//   runs: AT%%XMONITOR (registration and signal in one reply; the nRF9151 needs
//   the doubled %, docs/DUAL_UPLINK_TEST_PLAN.md 4.2.1), or AT+CEREG? for a
//   module that answers XMONITOR with ERROR; optionally AT+CESQ for RSRQ.
//   <stat> 1 (home) / 5 (roaming) = registered; anything else is not. A change
//   is only known to lie between two samples.
// - the gateway console (utils/consoleLog.ts): the firmware's own link monitor,
//   which asks AT!CNWSTA? only every 60 s per module, so it notices late and
//   misses a loss that comes back between two checks. Its lines:
//     ntn_boot: NTN2 link: CNWSTA not registered (-116)   firmware noticed
//     ntn_boot: NTN2 RF restart: AT!CNWATT=0              RF restart begins
//     ntn_boot: NTN2 RF restart OK (cleared link bits 2-4)
//     ntn_boot: NTN2 link: reconnect complete             socket up again
//   (the firmware names NTN1 "NTN" in these lines).

export type ModWho = 'NTN1' | 'NTN2';

/** One module query: AT%%XMONITOR, or AT+CEREG? where XMONITOR is not answered; plus AT+CESQ when asked for. */
export interface ModSample {
  /** PC time the reply was read. */
  t: number;
  who: ModWho;
  /** Which command gave the registration fields. */
  src: 'xmon' | 'cereg';
  /** <stat>, or null when there was no usable reply. */
  stat: number | null;
  /** <plmn> (MCC+MNC), XMONITOR only. */
  plmn: string;
  tac: string;
  ci: string;
  /** <AcT>: 14 = NTN (satellite), 7 LTE-M / 9 NB-IoT = TN. */
  act: number | null;
  // XMONITOR only (null from CEREG, or when the module did not report it).
  band: number | null;
  earfcn: number | null;
  pci: number | null;
  /** RSRP, dBm (index - 141; from AT+CESQ when XMONITOR is not answered). */
  rsrp: number | null;
  /** SNR, dB (index - 24: Nordic's definition, not checked against this module firmware). */
  snr: number | null;
  /** AT+CESQ (only when asked for): RSRQ, dB (index * 0.5 - 20), and its own RSRP, dBm. */
  rsrq: number | null;
  cesqRsrp: number | null;
  /** The reply lines the fields came from, for the CSV. */
  raw: string;
  /** Why there is no stat (module busy, no reply, unparsed), else null. */
  error: string | null;
}

/** A sample with every field empty, for a failed query. */
export function emptySample(t: number, who: ModWho, src: ModSample['src'], error: string | null): ModSample {
  return { t, who, src, stat: null, plmn: '', tac: '', ci: '', act: null, band: null, earfcn: null, pci: null, rsrp: null, snr: null, rsrq: null, cesqRsrp: null, raw: '', error };
}

export type RegEventKind = 'dereg' | 'rfRestart' | 'rfOk' | 'reconnected';

export interface RegEvent {
  /** PC clock (mapped from the log time). */
  t: number;
  who: ModWho;
  kind: RegEventKind;
}

/** A stretch a module was not registered. */
export interface RegSpan {
  who: ModWho;
  source: 'query' | 'console';
  /** query: first sample not registered; console: the firmware noticing. */
  from: number;
  /** query: first sample registered again; console: reconnect complete; null = still open at the end. */
  to: number | null;
  /** query: the last sample still registered before `from` (the loss lies after it). */
  lastOk: number | null;
  /** query: the <stat> values seen in the span. */
  stats: number[];
}

const RE_CEREG = /\+CEREG:\s*\d+,(\d+)(?:,"([0-9A-Fa-f]*)","([0-9A-Fa-f]*)",(\d+))?/;

/** `+CEREG: <n>,<stat>[,"<tac>","<ci>",<AcT>…]`, or null. */
export function parseCereg(text: string): { stat: number; tac: string; ci: string; act: number | null } | null {
  const m = RE_CEREG.exec(text);
  if (!m) return null;
  return { stat: Number(m[1]), tac: m[2] ?? '', ci: m[3] ?? '', act: m[4] === undefined ? null : Number(m[4]) };
}

/** Split a reply's parameter list on commas outside double quotes; quotes are dropped. */
function splitParams(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (const ch of s) {
    if (ch === '"') q = !q;
    else if (ch === ',' && !q) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const int = (v: string | undefined): number | null => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);

/** 3GPP RSRP index (AT+CESQ / %XMONITOR): 0-97 -> index - 141 dBm (the plan's 4.2 rule), 255 = unknown. */
export function rsrpDbm(idx: number | null): number | null {
  return idx === null || idx > 97 ? null : idx - 141;
}

/** %XMONITOR SNR index: 0-49 -> index - 24 dB (Nordic's definition), 127 = unknown. */
export function snrDb(idx: number | null): number | null {
  return idx === null || idx > 49 ? null : idx - 24;
}

/** 3GPP RSRQ index (AT+CESQ): 0-34 -> index * 0.5 - 20 dB, 255 = unknown. */
export function rsrqDb(idx: number | null): number | null {
  return idx === null || idx > 34 ? null : idx * 0.5 - 20;
}

export interface Xmonitor {
  stat: number;
  plmn: string;
  tac: string;
  ci: string;
  act: number | null;
  band: number | null;
  earfcn: number | null;
  pci: number | null;
  rsrp: number | null;
  snr: number | null;
  /** The %XMONITOR line itself. */
  raw: string;
}

/**
 * `%XMONITOR: <reg_status>[,<full_name>,<short_name>,<plmn>,<tac>,<AcT>,<band>,<cell_id>,<phys_cell_id>,<EARFCN>,<rsrp>,<snr>,…]`
 * (Nordic's field order; on this module firmware only TAC, cell ID, AcT and RSRP were checked against
 * CEREG / CESQ, plan 4.2.1). A module that is not registered may answer with the status alone. Null when
 * there is no such line.
 */
export function parseXmonitor(text: string): Xmonitor | null {
  const m = /%XMONITOR:\s*([^\r\n]*)/.exec(text);
  if (!m) return null;
  const f = splitParams(m[1]);
  const stat = int(f[0]);
  if (stat === null) return null;
  return {
    stat,
    plmn: f[3] ?? '',
    tac: f[4] ?? '',
    ci: f[7] ?? '',
    act: int(f[5]),
    band: int(f[6]),
    earfcn: int(f[9]),
    pci: int(f[8]),
    rsrp: rsrpDbm(int(f[10])),
    snr: snrDb(int(f[11])),
    raw: m[0].trim(),
  };
}

/** `+CESQ: <rxlev>,<ber>,<rscp>,<ecno>,<rsrq>,<rsrp>` -> RSRQ dB and RSRP dBm (null = unknown), or null. */
export function parseCesq(text: string): { rsrq: number | null; rsrp: number | null; raw: string } | null {
  const m = /\+CESQ:\s*\d+,\d+,\d+,\d+,(\d+),(\d+)/.exec(text);
  if (!m) return null;
  return { rsrq: rsrqDb(Number(m[1])), rsrp: rsrpDbm(Number(m[2])), raw: m[0] };
}

export function ceregRegistered(stat: number): boolean {
  return stat === 1 || stat === 5;
}

const RE_EVENT = /ntn_boot: (NTN2?) (?:(link: CNWSTA not registered)|(RF restart: AT!CNWATT=0)|(RF restart OK)|(link: reconnect complete))/;

/** The firmware's registration lines in console text (already stripped of the time prefix), or null. */
export function parseRegEvent(text: string): { who: ModWho; kind: RegEventKind } | null {
  const m = RE_EVENT.exec(text);
  if (!m) return null;
  const who: ModWho = m[1] === 'NTN2' ? 'NTN2' : 'NTN1';
  const kind: RegEventKind = m[2] ? 'dereg' : m[3] ? 'rfRestart' : m[4] ? 'rfOk' : 'reconnected';
  return { who, kind };
}

/** Not-registered stretches from both sources, each source on its own, by start time. */
export function regSpans(samples: ModSample[], events: RegEvent[]): RegSpan[] {
  const out: RegSpan[] = [];
  for (const who of ['NTN1', 'NTN2'] as ModWho[]) {
    let open: RegSpan | null = null;
    let lastOk: number | null = null;
    for (const s of samples.filter((x) => x.who === who && x.stat !== null).sort((a, b) => a.t - b.t)) {
      if (ceregRegistered(s.stat!)) {
        if (open) {
          open.to = s.t;
          open = null;
        }
        lastOk = s.t;
      } else if (open) {
        if (!open.stats.includes(s.stat!)) open.stats.push(s.stat!);
      } else {
        open = { who, source: 'query', from: s.t, to: null, lastOk, stats: [s.stat!] };
        out.push(open);
      }
    }
    let ev: RegSpan | null = null;
    for (const e of events.filter((x) => x.who === who).sort((a, b) => a.t - b.t)) {
      if (e.kind === 'dereg' && !ev) {
        ev = { who, source: 'console', from: e.t, to: null, lastOk: null, stats: [] };
        out.push(ev);
      } else if (e.kind === 'reconnected' && ev) {
        ev.to = e.t;
        ev = null;
      }
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

/** `RSRP -98 dBm・SNR 6 dB・RSRQ -11 dB`, only the values present; '' when none. */
export function sigText(s: ModSample): string {
  return [
    s.rsrp !== null ? `RSRP ${s.rsrp} dBm` : '',
    s.snr !== null ? `SNR ${s.snr} dB` : '',
    s.rsrq !== null ? `RSRQ ${s.rsrq} dB` : '',
  ]
    .filter(Boolean)
    .join('・');
}

/** Module `who`'s latest sample with a signal reading taken at or before `t`, or null. */
export function signalAt(samples: ModSample[], who: string, t: number): ModSample | null {
  let best: ModSample | null = null;
  for (const s of samples) {
    if (s.who !== who || s.t > t || (s.rsrp === null && s.snr === null && s.rsrq === null)) continue;
    if (!best || s.t > best.t) best = s;
  }
  return best;
}

/** The spans of module `who` that overlap [t0, t1]. */
export function spansIn(spans: RegSpan[], who: string, t0: number, t1: number): RegSpan[] {
  return spans.filter((s) => s.who === who && s.from <= t1 && (s.to ?? Infinity) >= t0);
}

/** What to list: every console event, the first sample per module and every sample whose registration, PLMN, cell, AcT or band changed. */
export function regChanges(samples: ModSample[], events: RegEvent[]): ({ t: number; who: ModWho } & ({ sample: ModSample } | { event: RegEvent }))[] {
  const rows: ({ t: number; who: ModWho } & ({ sample: ModSample } | { event: RegEvent }))[] = [];
  const last = new Map<ModWho, string>();
  for (const s of [...samples].sort((a, b) => a.t - b.t)) {
    const key = s.stat === null ? `err:${s.error}` : `${s.stat}|${s.plmn}|${s.tac}|${s.ci}|${s.act}|${s.band}`;
    if (last.get(s.who) === key) continue;
    last.set(s.who, key);
    rows.push({ t: s.t, who: s.who, sample: s });
  }
  for (const e of events) rows.push({ t: e.t, who: e.who, event: e });
  return rows.sort((a, b) => a.t - b.t);
}

function stamp(ms: number | null): string {
  if (ms === null) return '';
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

const REG_CSV_COLS = [
  't_pc', 'module', 'source', 'stat', 'registered', 'plmn', 'tac', 'cell_id', 'act', 'band', 'earfcn', 'pci',
  'rsrp_dbm', 'snr_db', 'rsrq_db', 'cesq_rsrp_dbm', 'error', 'raw',
];

/** Every module query and console event, by time (UTF-8 CSV, local times). */
export function regCsv(samples: ModSample[], events: RegEvent[]): string {
  const n = (v: number | null) => (v === null ? '' : String(v));
  const rows: [number, string[]][] = [
    ...samples.map((s): [number, string[]] => [
      s.t,
      [
        stamp(s.t), s.who, s.src === 'xmon' ? 'xmonitor' : 'cereg', n(s.stat), s.stat === null ? '' : ceregRegistered(s.stat) ? '1' : '0',
        s.plmn, s.tac, s.ci, n(s.act), n(s.band), n(s.earfcn), n(s.pci), n(s.rsrp), n(s.snr), n(s.rsrq), n(s.cesqRsrp), s.error ?? '', s.raw,
      ],
    ]),
    ...events.map((e): [number, string[]] => [e.t, [stamp(e.t), e.who, `console:${e.kind}`, ...REG_CSV_COLS.slice(3).map(() => '')]]),
  ];
  rows.sort((a, b) => a[0] - b[0]);
  const head = REG_CSV_COLS.join(',');
  return [head, ...rows.map(([, v]) => v.map((x) => (/[",\r\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x)).join(','))].join('\r\n') + '\r\n';
}
