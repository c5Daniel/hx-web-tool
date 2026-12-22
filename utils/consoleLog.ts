// Gateway console (COM17 on the DK) capture for the dual-module uplink card:
// the uplink steps the Modbus side cannot see. Port of the console half of the
// firmware repo's ttool/dual_uplink_test.py (Tracker), matched on these lines
// (measured on the DK 2026-12-22, VPN build):
//
//   [2026-12-21 20:56:39.749,000] <inf> ntn_uplink: Modbus uplink #9: decoded 96 hex chars -> 48 bytes, on NTN1
//   [2026-12-21 20:56:39.749,000] <inf> ntn_uplink: Sending Modbus uplink #9 (48 bytes) on NTN1 socket 0 (ack: server ACK)
//   [2026-12-21 20:56:39.750,000] <inf> ntn_modbus: TX 8 bytes, hex: 01 10 c5 50 00 31 3d 00
//   [2026-12-21 20:56:39.763,000] <inf> main: NTN: ASCII: OK..
//   [2026-12-21 20:56:39.784,000] <inf> main: NTN: ASCII: OK_sent..
//   [2026-12-21 20:56:42.801,000] <inf> ntn_uplink: Modbus uplink #9 on NTN1: completed
//
// Times. A line reaches the PC late and in bursts (0.8 s apart for lines
// logged in the same millisecond, measured), so each line's own log time
// (CONFIG_LOG_OUTPUT_FORMAT_DATE_TIMESTAMP, ms) is used and moved onto the
// PC clock by one offset. The log clock is the gateway's wall clock (about
// 16 h off the PC's on the DK), so the offset is learned, not assumed:
// pc - log is an upper bound of it for every line (a line arrives after it
// was logged) and for every uplink's ACK (the "ntn_modbus: TX" line vs the PC
// time the ACK was read). The smallest arrival gives a coarse offset that a
// mismatch cannot spoil; matches are checked against it, and only the checked
// uploads' ACKs tighten it (USB latency only). The gateway resets its clock from
// the module (CNWTIME), so a jump of more than CLOCK_JUMP_MS starts a new offset.
// The firmware drops log messages when the console is busy (a 4 KB buffer
// against every Modbus frame hex-logged), so any line can be missing.

import { parseRegEvent, RegEvent } from './ops/regWatch';

export interface ConsoleLine {
  /** PC time the line's newline arrived (ms since epoch). */
  pc: number;
  /** The line's own log time (log clock, ms), or null for a line without one. */
  log: number | null;
  /** The line without ANSI colour codes, trailing CR or the time prefix. */
  text: string;
}

const ANSI = /\x1b\[[0-9;]*m/g;
const LOG_TIME = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3}),(\d{3})\]\s*/;
export const CLOCK_JUMP_MS = 5000;

/** Strip colours, read the `[YYYY-MM-DD hh:mm:ss.mmm,uuu]` prefix. */
export function parseConsoleLine(raw: string, pc: number): ConsoleLine {
  const s = raw.replace(ANSI, '').replace(/\r+$/, '');
  const m = LOG_TIME.exec(s);
  if (!m) return { pc, log: null, text: s };
  const [y, mo, d, h, mi, sec, ms, us] = m.slice(1).map(Number);
  return { pc, log: Date.UTC(y, mo - 1, d, h, mi, sec, ms) + us / 1000, text: s.slice(m[0].length) };
}

/** Bytes in, whole lines out; a line is stamped with the PC time its newline arrived. */
export class LineSplitter {
  private rest = '';
  private decoder = new TextDecoder('utf-8', { fatal: false });

  feed(chunk: Uint8Array, pc: number): ConsoleLine[] {
    const text = this.rest + this.decoder.decode(chunk, { stream: true });
    const parts = text.split('\n');
    this.rest = parts.pop() ?? '';
    // A runaway line without a newline (binary noise) is cut, not kept forever.
    if (this.rest.length > 8192) {
      parts.push(this.rest);
      this.rest = '';
    }
    return parts.map((p) => parseConsoleLine(p, pc));
  }
}

// The uplink lines name the module NTN1 / NTN2; the RX log names the port NTN / NTN2.
const RE_DECODED = /ntn_uplink: Modbus uplink #(\d+): decoded \d+ hex chars -> (\d+) bytes, on (NTN[12])\b/;
const RE_SENDING = /ntn_uplink: Sending Modbus uplink #(\d+) \(\d+ bytes\) on (NTN[12])\b/;
const RE_RESULT = /ntn_uplink: Modbus uplink #(\d+) on (NTN[12]): (.*)$/;
const RE_ASCII = /main: (NTN2?): ASCII: (.*)$/;
const RE_ACK_TX = /ntn_modbus: TX \d+ bytes, hex: [0-9a-f]{2} 10 /;

/** What the console says about one Host uplink; times are on the PC clock. */
export interface ConsoleUplink {
  seq: number;
  /** MCU decoded the whole payload (it has received it). */
  tMcu: number;
  /** MCU started AT+ESOSEND. */
  tAtSend: number | null;
  /** The module's OK (command taken). */
  tOk: number | null;
  /** The module's OK_sent: it has handed the data to its modem (not: the modem transmitted it). */
  tModem: number | null;
  /** The firmware's verdict line (server receipt in the VPN build, "done" in OpenSIM). */
  tResult: number | null;
  result: string | null;
  /** OK_ERROR seen. */
  okError: boolean;
}

export interface ConsoleUpload {
  /** `NTN1` / `NTN2`. */
  who: string;
  bytes: number;
  tStart: number;
  tDone: number;
}

interface Seg {
  /** Smallest pc - log over the segment's lines: an upper bound of the clock gap no mismatch can spoil. */
  coarse: number;
  /** coarse, tightened by the matched uploads' ACKs. */
  fine: number;
}

/** A decode may map this far before the upload's start (rounding). */
const MATCH_BEFORE_MS = 50;
/**
 * ... and this far after its ACK reached the PC: the coarse offset maps a line
 * late by the segment's smallest arrival latency, normally tens of ms. A decode
 * a whole upload later (its own line dropped, the next one taken) is refused.
 */
const MATCH_AFTER_MS = 500;
/** An ACK may tighten the offset by at most this much; more means a wrong pairing. */
const ACK_REFINE_MAX_MS = 500;
/** The ACK's TX line follows the decode by a few ms (measured 1 ms). */
const ACK_AFTER_DECODE_MS = 100;

/**
 * Match console lines to the card's uploads (in send order) and put their times
 * on the PC clock. An upload takes the first unused `decoded` line of its module
 * with the same byte count whose time falls between its start and its ACK;
 * null = none (the firmware dropped the line, or the console was not attached).
 *
 * The clock offset is built in two steps so a mismatch cannot shift every time:
 * first from arrivals alone (a line always arrives after it was logged), then
 * tightened by the ACKs of uploads that passed that check, never by more than
 * ACK_REFINE_MAX_MS.
 */
export function matchConsole(uploads: ConsoleUpload[], lines: ConsoleLine[]): (ConsoleUplink | null)[] {
  return analyzeConsole(uploads, lines).uplinks;
}

/**
 * Replies to queries that share the module's AT channel with ESOSEND (the
 * card's own AT+CEREG? every 10 s, the firmware's link monitor and CSQ/GNSS
 * poll). A query can still hold the channel when an uplink logs `Sending`, so
 * its reply's OK may follow that line: an OK that closes one of these is not
 * the uplink's.
 */
const FOREIGN_REPLY = ['+CEREG', '+CSCON', '+CESQ', '%XMONITOR', '+CIMI', '!NVER', '!CNWSTA', '!CSQSTA', '!CNWTIME', '+ENVDMEX'];

/** matchConsole plus the firmware's registration events, on the same PC clock. */
export function analyzeConsole(uploads: ConsoleUpload[], lines: ConsoleLine[]): { uplinks: (ConsoleUplink | null)[]; events: RegEvent[] } {
  const segOf = new Int32Array(lines.length).fill(-1);
  const segs: Seg[] = [];
  let cur: Seg | null = null;
  lines.forEach((l, i) => {
    if (l.log === null) return;
    const delta = l.pc - l.log;
    if (!cur || Math.abs(delta - cur.coarse) > CLOCK_JUMP_MS) {
      cur = { coarse: delta, fine: delta };
      segs.push(cur);
    } else if (delta < cur.coarse) cur.coarse = cur.fine = delta;
    segOf[i] = segs.length - 1;
  });
  const coarseOf = (i: number) => lines[i].log! + segs[segOf[i]].coarse;

  const used = new Set<number>();
  const found = uploads.map((u) => {
    const mod = u.who === 'NTN2' ? 'NTN2' : 'NTN1';
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (used.has(i) || l.log === null || l.pc < u.tStart) continue;
      const m = RE_DECODED.exec(l.text);
      if (!m || m[3] !== mod || Number(m[2]) !== u.bytes) continue;
      const t = coarseOf(i);
      if (t < u.tStart - MATCH_BEFORE_MS || t > u.tDone + MATCH_AFTER_MS) continue;
      used.add(i);
      return { i, seq: Number(m[1]), mod };
    }
    return null;
  });

  // Tighten each segment's offset with the uploads' ACKs: tDone vs the ACK's TX line.
  found.forEach((f, k) => {
    if (!f) return;
    const decodedLog = lines[f.i].log!;
    for (let i = f.i + 1; i < lines.length && i < f.i + 200; i++) {
      const l = lines[i];
      if (l.log === null || !RE_ACK_TX.test(l.text)) continue;
      const s = segs[segOf[i]];
      const sample = uploads[k].tDone - l.log;
      if (s && segOf[i] === segOf[f.i] && l.log - decodedLog <= ACK_AFTER_DECODE_MS && sample < s.fine && sample >= s.coarse - ACK_REFINE_MAX_MS) {
        s.fine = sample;
      }
      break;
    }
  });
  const pcOf = (i: number) => {
    const l = lines[i];
    return l.log === null || segOf[i] < 0 ? l.pc : l.log + segs[segOf[i]].fine;
  };

  const events: RegEvent[] = [];
  lines.forEach((l, i) => {
    const e = l.log === null ? null : parseRegEvent(l.text);
    if (e) events.push({ t: pcOf(i), ...e });
  });

  const uplinks = found.map((f) => {
    if (!f) return null;
    const out: ConsoleUplink = {
      seq: f.seq,
      tMcu: pcOf(f.i),
      tAtSend: null,
      tOk: null,
      tModem: null,
      tResult: null,
      result: null,
      okError: false,
    };
    // The OK scan starts at this uplink's Sending line, or at the decode when that line was dropped.
    let start = f.i;
    for (let i = f.i + 1; i < lines.length; i++) {
      const s = RE_SENDING.exec(lines[i].text);
      if (s && Number(s[1]) === f.seq) {
        start = i;
        break;
      }
      const r = RE_RESULT.exec(lines[i].text);
      if (r && Number(r[1]) === f.seq) break;
    }
    let scanOk = true;
    let foreign = false;
    for (let i = f.i + 1; i < lines.length; i++) {
      const text = lines[i].text;
      const s = RE_SENDING.exec(text);
      if (s) {
        if (Number(s[1]) === f.seq) {
          if (out.tAtSend === null) out.tAtSend = pcOf(i);
        } else if (s[2] === f.mod) {
          // The next uplink on this module: whatever OK comes now is its.
          scanOk = false;
        }
        continue;
      }
      const d = RE_DECODED.exec(text);
      if (d) {
        if (d[3] === f.mod) scanOk = false;
        continue;
      }
      const r = RE_RESULT.exec(text);
      if (r && Number(r[1]) === f.seq) {
        out.tResult = pcOf(i);
        out.result = r[3].trim();
        break;
      }
      if (i <= start || !scanOk || out.tModem !== null || out.okError) continue;
      const a = RE_ASCII.exec(text);
      if (!a || (a[1] === 'NTN2' ? 'NTN2' : 'NTN1') !== f.mod) continue;
      const body = a[2];
      if (!body.includes('OK_sent') && !body.includes('OK_ERROR')) {
        if (FOREIGN_REPLY.some((k) => body.includes(k))) {
          // A query's reply; it is over once its OK / ERROR is in.
          foreign = !/(^|\.)(OK|ERROR)(\.|$)/.test(body);
          continue;
        }
        if (foreign) {
          if (/(^|\.)(OK|ERROR)(\.|$)/.test(body)) foreign = false;
          continue;
        }
      }
      if (body.includes('OK_ERROR')) out.okError = true;
      else if (body.includes('OK_sent')) {
        out.tModem = pcOf(i);
        if (out.tOk === null) out.tOk = out.tModem;
      } else if (out.tOk === null && /(^|\.)OK(\.|$)/.test(body)) out.tOk = pcOf(i);
    }
    return out;
  });
  return { uplinks, events };
}

const RE_DROPPED = /---\s*(\d+)\s+messages? dropped\s*---/;

/** How many log messages the firmware reported dropping in these lines. */
export function droppedMessages(lines: ConsoleLine[]): number {
  let n = 0;
  for (const l of lines) {
    const m = RE_DROPPED.exec(l.text);
    if (m) n += Number(m[1]);
  }
  return n;
}

/** The capture as text, one line each: PC arrival time, then the line as received (colours stripped). */
export function consoleLogText(lines: ConsoleLine[]): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return lines
    .map((l) => {
      const d = new Date(l.pc);
      const head = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
      if (l.log === null) return `${head} ${l.text}`;
      const g = new Date(l.log);
      const lt = `${g.getUTCFullYear()}-${p(g.getUTCMonth() + 1)}-${p(g.getUTCDate())} ${p(g.getUTCHours())}:${p(g.getUTCMinutes())}:${p(g.getUTCSeconds())}.${p(g.getUTCMilliseconds(), 3)}`;
      return `${head} [${lt}] ${l.text}`;
    })
    .join('\r\n');
}
