// Gateway console capture: line parsing, clock mapping, matching to uploads.
// The lines are the DK's console (COM17) for one NTN1 uplink, captured 2026-12-22
// (VPN build): the log clock runs ~16 h behind the PC's.
import { describe, expect, it } from 'vitest';
import { analyzeConsole, ConsoleLine, consoleLogText, droppedMessages, LineSplitter, matchConsole, parseConsoleLine } from '../utils/consoleLog';
import { fromDualModule, timelineCsv, timelineRows, withConsole } from '../utils/ops/uplinkTimeline';

const E = '\x1b[0m';
const pc = (s: number, ms: number) => new Date(2026, 11, 22, 12, 56, s, ms).getTime();
const logT = (s: number, ms: number) => Date.UTC(2026, 11, 21, 20, 56, s, ms);
const raw = (s: number, ms: number, text: string) =>
  `[2026-12-21 20:56:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')},000] ${E}${text}${E}\r`;

// [PC arrival, raw line] as captured (PC times rounded to the capture's ms).
const CAPTURE: [number, string][] = [
  [pc(41, 515), raw(39, 749, '<inf> main: HOST: received 107 bytes, hex: 01 10 c5 50 00 31 62 33 32 ... 0d 0a 81 33 ')],
  [pc(41, 515), raw(39, 749, '<inf> ntn_uplink: Modbus uplink #9: decoded 96 hex chars -> 48 bytes, on NTN1')],
  [pc(41, 515), raw(39, 749, '<inf> ntn_uplink: Sending Modbus uplink #9 (48 bytes) on NTN1 socket 0 (ack: server ACK)')],
  [pc(41, 515), raw(39, 750, '<inf> ntn_modbus: TX 8 bytes, hex: 01 10 c5 50 00 31 3d 00 ')],
  [pc(41, 515), raw(39, 763, '<inf> main: NTN: received 4 bytes, hex: 4f 4b 0d 0a ')],
  [pc(41, 515), raw(39, 763, '<inf> main: NTN: ASCII: OK..')],
  [pc(41, 515), raw(39, 784, '<inf> main: NTN: ASCII: OK_sent..')],
  [pc(45, 425), raw(42, 800, '<inf> main: NTN: ASCII: +ESONMI=0,22,32343030373539303930303335333841434b695dd29c..')],
  [pc(45, 551), raw(42, 801, '<inf> ntn_parser: ESONMI consumed as uplink ACK: socket=0 data_len=22')],
  [pc(45, 551), raw(42, 801, '<inf> ntn_uplink: Modbus uplink #9 on NTN1: completed')],
];
const lines = (): ConsoleLine[] => CAPTURE.map(([t, r]) => parseConsoleLine(r, t));

// True clock gap: at most what the fastest line shows (OK_sent: arrived 1731 ms
// after its log time), say 6 ms less; the ACK then reached the PC 4 ms (USB)
// after the gateway logged sending it, so the mapping should learn OFFSET + 4.
const OFFSET = pc(41, 515) - logT(39, 784) - 6;
const upload = { who: 'NTN1', bytes: 48, tStart: pc(41, 380), tDone: logT(39, 750) + OFFSET + 4 };

describe('console capture', () => {
  it('reads the log time and strips colours and the CR', () => {
    const l = parseConsoleLine(CAPTURE[1][1], 7);
    expect(l).toEqual({ pc: 7, log: logT(39, 749), text: '<inf> ntn_uplink: Modbus uplink #9: decoded 96 hex chars -> 48 bytes, on NTN1' });
    expect(parseConsoleLine('*** Booting nRF Connect SDK ***\r', 9)).toEqual({ pc: 9, log: null, text: '*** Booting nRF Connect SDK ***' });
  });

  it('splits a stream into lines stamped with the arrival of their newline', () => {
    const sp = new LineSplitter();
    const enc = new TextEncoder();
    expect(sp.feed(enc.encode('[2026-12-21 20:56:39.749,000] <inf> a: one\r\n[2026'), 100)).toHaveLength(1);
    const got = sp.feed(enc.encode('-12-21 20:56:39.750,000] <inf> b: two\r\n'), 200);
    expect(got).toEqual([{ pc: 200, log: logT(39, 750), text: '<inf> b: two' }]);
  });

  it('times one uplink from its own log lines, on the PC clock via the ACK line', () => {
    const [c] = matchConsole([upload], lines());
    // The ACK (tDone vs its TX line) beats every arrival.
    expect(c).toEqual({
      seq: 9,
      tMcu: logT(39, 749) + OFFSET + 4,
      tAtSend: logT(39, 749) + OFFSET + 4,
      tOk: logT(39, 763) + OFFSET + 4,
      tModem: logT(39, 784) + OFFSET + 4,
      tResult: logT(42, 801) + OFFSET + 4,
      result: 'completed',
      okError: false,
    });
    expect(c!.tModem! - c!.tMcu).toBe(35);
  });

  it('needs the same module, the same byte count and a decode after the start', () => {
    expect(matchConsole([{ ...upload, who: 'NTN2' }], lines())).toEqual([null]);
    expect(matchConsole([{ ...upload, bytes: 450 }], lines())).toEqual([null]);
    expect(matchConsole([{ ...upload, tStart: pc(41, 600) }], lines())).toEqual([null]);
  });

  it('falls back to the earliest arrival without an ACK line, and restarts the offset on a clock jump', () => {
    const ls = lines().filter((l) => !l.text.includes('ntn_modbus: TX'));
    const [c] = matchConsole([upload], ls);
    expect(c!.tMcu).toBe(logT(39, 749) + (pc(41, 515) - logT(39, 784))); // min arrival delta: the OK_sent line
    // The gateway re-syncs its clock 1 h forward: later lines get their own offset.
    const jumped = [...ls, parseConsoleLine(raw(50, 0, '<inf> x: y').replace('20:56', '21:56'), pc(52, 0))];
    expect(matchConsole([upload], jumped)[0]!.tMcu).toBe(c!.tMcu);
  });

  it('stops looking for OK at the next uplink on the same module, and reads OK_ERROR', () => {
    const ls = lines().filter((l) => !l.text.includes('ASCII: OK'));
    ls.splice(7, 0, parseConsoleLine(raw(40, 0, '<inf> ntn_uplink: Sending Modbus uplink #10 (48 bytes) on NTN1 socket 0 (ack: server ACK)'), pc(41, 800)));
    ls.splice(8, 0, parseConsoleLine(raw(40, 20, '<inf> main: NTN: ASCII: OK_sent..'), pc(41, 800)));
    expect(matchConsole([upload], ls)[0]).toMatchObject({ tOk: null, tModem: null, result: 'completed' });

    const err = lines().map((l) => (l.text.endsWith('OK_sent..') ? { ...l, text: l.text.replace('OK_sent', 'OK_ERROR') } : l));
    expect(matchConsole([upload], err)[0]).toMatchObject({ okError: true, tModem: null });
  });

  it('does not hand an upload whose decode line was dropped the next upload\'s line (2026-12-22, negative times)', () => {
    // Three NTN1 uploads 1.2 s apart; the firmware dropped the first one's decode and Sending lines.
    const GAP = 60_000_000; // log clock vs PC clock
    const ups = [0, 1200, 2400].map((d) => ({ who: 'NTN1', bytes: 450, tStart: pc(10, 0) + d, tDone: pc(10, 0) + d + 125 }));
    const at = (t: number, text: string, late = 30) => ({ pc: t + late, log: t - GAP, text });
    const ls: ConsoleLine[] = [];
    ups.forEach((u, k) => {
      const t = u.tStart + 120; // decode, ACK sent at +121, ACK read on the PC at +125
      if (k > 0) {
        ls.push(at(t, `<inf> ntn_uplink: Modbus uplink #${20 + k}: decoded 902 hex chars -> 450 bytes, on NTN1`, 900));
        ls.push(at(t, `<inf> ntn_uplink: Sending Modbus uplink #${20 + k} (450 bytes) on NTN1 socket 0 (ack: server ACK)`, 900));
      }
      ls.push(at(t + 1, '<inf> ntn_modbus: TX 8 bytes, hex: 01 10 c6 b8 00 06 00 00 ', 900));
      ls.push(at(t + 14, '<inf> main: NTN: ASCII: OK..'));
      ls.push(at(t + 25, '<inf> main: NTN: ASCII: OK_sent..'));
      ls.push(at(t + 900, `<inf> ntn_uplink: Modbus uplink #${20 + k} on NTN1: completed`));
    });
    const res = matchConsole(ups, ls);
    expect(res[0]).toBeNull();
    res.slice(1).forEach((c, k) => {
      const u = ups[k + 1];
      expect(c).toMatchObject({ seq: 21 + k, result: 'completed' });
      // On the PC clock within 4 ms (the ACK's USB latency), never before the upload started.
      expect(c!.tMcu - (u.tStart + 120)).toBeGreaterThanOrEqual(0);
      expect(c!.tMcu - (u.tStart + 120)).toBeLessThanOrEqual(4);
      expect(c!.tModem! - c!.tMcu).toBe(25);
    });
  });

  it('does not take the OK of a query reply that lands after Sending as the uplink\'s', () => {
    // The card's AT+CEREG? held the channel when the uplink logged Sending; its reply, OK in a chunk of its own, comes first.
    const ls = lines();
    const i = ls.findIndex((l) => l.text.endsWith('ASCII: OK..'));
    ls.splice(i, 0,
      parseConsoleLine(raw(39, 752, '<inf> main: NTN: ASCII: +CEREG: 5,5,"0BD8","0030DFD8",14..'), pc(41, 515)),
      parseConsoleLine(raw(39, 753, '<inf> main: NTN: ASCII: OK..'), pc(41, 515)));
    const [c] = matchConsole([upload], ls);
    expect(c!.tOk).toBe(logT(39, 763) + OFFSET + 4); // the uplink's own OK, not 39.753
    expect(c!.tModem).toBe(logT(39, 784) + OFFSET + 4);
  });

  it('reports the firmware\'s registration events on the PC clock', () => {
    const ls = [...lines(), parseConsoleLine(raw(43, 0, '<wrn> ntn_boot: NTN2 link: CNWSTA not registered (-116)'), pc(45, 600))];
    const { events } = analyzeConsole([upload], ls);
    expect(events).toEqual([{ t: logT(43, 0) + OFFSET + 4, who: 'NTN2', kind: 'dereg' }]);
  });

  it('counts the messages the firmware dropped', () => {
    const ls = ['--- 26 messages dropped ---', '<inf> a: b', '--- 3 messages dropped ---'].map((t) => parseConsoleLine(t, 0));
    expect(droppedMessages(ls)).toBe(29);
  });

  it('feeds the timeline: MCU = decode, modem = OK_sent, receipt = the verdict line', () => {
    const [item] = fromDualModule([{ rep: 1, module: 1, imsi: '240075909003538', label: 'CONSOLE-TEST-1-01-N1', bytes: 48, tStart: upload.tStart, tDone: upload.tDone, fragments: 1 }]);
    const it2 = withConsole(item, matchConsole([upload], lines())[0]);
    expect(it2).toMatchObject({ tModem: logT(39, 784) + OFFSET + 4, result: 'completed', tFree: logT(42, 801) + OFFSET + 4 });
    const rows = timelineRows([it2], null);
    expect(rows[0].tModem).toBe(it2.tModem);
    const csv = timelineCsv(rows).split('\r\n');
    const col = (name: string) => csv[1].split(',')[csv[0].split(',').indexOf(name)];
    expect(col('host_to_modem_ms')).toBe(String(Math.round(it2.tModem! - upload.tStart)));
    expect(col('t_to_modem')).toMatch(/^2026-12-22 12:56:41\.\d{3}$/);
    expect(col('result')).toBe('completed');
  });

  it('writes the capture with both clocks', () => {
    const text = consoleLogText(lines().slice(1, 2));
    expect(text).toBe('12:56:41.515 [2026-12-21 20:56:39.749] <inf> ntn_uplink: Modbus uplink #9: decoded 96 hex chars -> 48 bytes, on NTN1');
  });
});
