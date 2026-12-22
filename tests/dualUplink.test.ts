// Dual-module uplink test (0xC400 route + 0xC550), against a scripted device.
import { describe, expect, it } from 'vitest';
import { appendCrc } from '../utils/modbusRtu';
import { asciiBytes, bytesToWords, uplinkWireBytes } from '../utils/ntnCodec';
import { dualUplink, dualUplinkLabel, dualUplinkPayload, hhmmssmmm, parseCimi, queryModule } from '../utils/ops/dualUplink';
import { sendUplink, UPLINK_ROUTE } from '../utils/ops/link';
import { MockLink, opContext, Step } from './mockLink';

const u16 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
const fc10 = (addr: number, words: number[]): Step => {
  const body = words.flatMap(u16);
  return {
    expect: appendCrc(new Uint8Array([1, 0x10, ...u16(addr), ...u16(words.length), body.length, ...body])),
    reply: appendCrc(new Uint8Array([1, 0x10, ...u16(addr), ...u16(words.length)])),
  };
};
const fc06 = (addr: number, v: number): Step => {
  const f = appendCrc(new Uint8Array([1, 0x06, ...u16(addr), ...u16(v)]));
  return { expect: f, reply: f };
};
const read = (fn: 3 | 4, addr: number, values: number[]): Step => ({
  expect: appendCrc(new Uint8Array([1, fn, ...u16(addr), ...u16(values.length)])),
  reply: appendCrc(new Uint8Array([1, fn, values.length * 2, ...values.flatMap(u16)])),
});

const LOGIN = fc10(0x0000, [0, 0, 0, 0]);
const ENG = fc06(0xffd0, 0xaa55);
const IMSI1 = '240075909003538';
const IMSI2 = '240075909399111';
const T0 = new Date(2026, 11, 11, 14, 5, 9, 7).getTime();
/** An AT reply as its mailbox words (odd byte counts padded with 0x00). */
const replyWords = (text: string) => bytesToWords(asciiBytes(text.length % 2 ? text + '\0' : text));

describe('ul --route (0xC400 on the uplink card)', () => {
  const AB = fc10(0xc550, bytesToWords(asciiBytes('4142\r\n')));

  it('sets NTN2, skips the 0xEA71 gate, and leaves 0xC400 set', async () => {
    const link = new MockLink([LOGIN, ENG, fc06(0xc400, 2), read(3, 0xc400, [2]), read(4, 0xea7d, [0]), AB]);
    const r = await sendUplink(opContext(link), asciiBytes('AB'), false, UPLINK_ROUTE.ntn2);
    link.done();
    expect(r.route).toBe(2);
    expect(r.fragments).toHaveLength(1);
  });

  it('keeps the 0xEA71 gate for NTN1', async () => {
    const link = new MockLink([LOGIN, ENG, fc06(0xc400, 1), read(3, 0xc400, [1]), read(4, 0xea71, [0x1f]), read(4, 0xea7d, [0]), AB]);
    expect((await sendUplink(opContext(link), asciiBytes('AB'), false, UPLINK_ROUTE.ntn1)).route).toBe(1);
    link.done();
  });

  it('fails on a read-back mismatch without sending', async () => {
    const link = new MockLink([LOGIN, ENG, fc06(0xc400, 2), read(3, 0xc400, [0])]);
    await expect(sendUplink(opContext(link), asciiBytes('AB'), false, UPLINK_ROUTE.ntn2)).rejects.toThrow(/mismatch/);
    link.done();
  });

  it('takes 0xEA71 = 0x007F (old RMM-T1 dongle) as online, and still refuses other values', async () => {
    const ok = new MockLink([LOGIN, read(4, 0xea71, [0x7f]), read(4, 0xea7d, [0]), AB]);
    expect((await sendUplink(opContext(ok), asciiBytes('AB'), false)).fragments).toHaveLength(1);
    ok.done();
    const bad = new MockLink([LOGIN, read(4, 0xea71, [0x3f])]);
    await expect(sendUplink(opContext(bad), asciiBytes('AB'), false)).rejects.toThrow(/0x003F not online \(need 0x001F or 0x007F\)/);
    bad.done();
  });

  it('does not touch 0xC400 when left alone', async () => {
    const link = new MockLink([LOGIN, read(4, 0xea71, [0x1f]), read(4, 0xea7d, [0]), AB]);
    expect((await sendUplink(opContext(link), asciiBytes('AB'), false)).route).toBeNull();
    link.done();
  });
});

describe('dual uplink', () => {
  it('builds the plan 1.4 payload', () => {
    expect(dualUplinkLabel('W-S2', 4, 1, 2)).toBe('W-S2-4-01-N2');
    const label = dualUplinkLabel('W-D0', 3, 2, 2);
    expect(label).toBe('W-D0-3-02-N2');
    expect(hhmmssmmm(T0)).toBe('140509007');
    const p = new TextDecoder().decode(dualUplinkPayload(IMSI2, label, 60, T0));
    expect(p).toBe(`${IMSI2}W-D0-3-02-N2-140509007-` + 'x'.repeat(60 - 38));
    expect(p).toHaveLength(60);
    expect(() => dualUplinkPayload(IMSI2, label, 30, T0)).toThrow(/head/);
    expect(() => dualUplinkPayload(IMSI2, label, 498, T0)).toThrow(/max 497/);
    expect(() => dualUplinkPayload('123', label, 60, T0)).toThrow(/15 digits/);
  });

  it('parses an nRF9151 AT+CIMI reply', () => {
    expect(parseCimi(`${IMSI1}\r\nOK\r\n\r\n`)).toBe(IMSI1);
    expect(parseCimi('ERROR\r\n')).toBeNull();
  });

  it('reads both IMSIs, routes NTN1 then NTN2, and restores 0xC400', async () => {
    const size = 45;
    const payload = (imsi: string, mod: 1 | 2) => dualUplinkPayload(imsi, dualUplinkLabel('T', 1, mod, mod), size, T0);
    const cimi = (cmd: number, len: number, data: number, imsi: string): Step[] => {
      const reply = asciiBytes(`${imsi}\r\nOK\r\n\r\n`); // 23 B -> 12 words, NUL-padded
      const padded = new Uint8Array(24);
      padded.set(reply);
      // ntnAtSend logs in itself, polls the length, then the mailbox read re-reads it.
      return [LOGIN, fc10(cmd, bytesToWords(asciiBytes('AT+CIMI\r\n'))), read(4, len, [12]), read(4, len, [12]), read(4, data, bytesToWords(padded))];
    };
    // writeUplink's own 0xEA7D gate read, then the fragment.
    const ul = (imsi: string, mod: 1 | 2) => [read(4, 0xea7d, [0]), fc10(0xc550, bytesToWords(uplinkWireBytes(payload(imsi, mod), false)))];

    const steps: Step[] = [
      LOGIN,
      ...cimi(0x9c40, 0x9c41, 0x9c42, IMSI1),
      ...cimi(0x9e40, 0x9e41, 0x9e42, IMSI2),
      ENG,
      read(3, 0xc400, [0]),
      ENG,
      fc06(0xc400, 1),
      read(4, 0xea7d, [0]),
      ...ul(IMSI1, 1),
      ENG,
      fc06(0xc400, 2),
      read(4, 0xea7d, [1]), // NTN1's flight still holds the one OpenSIM pipeline
      read(4, 0xea7d, [0]),
      ...ul(IMSI2, 2),
      ENG,
      fc06(0xc400, 0),
    ];
    const link = new MockLink(steps);
    const r = await dualUplink(opContext(link), { sizeBytes: size, prefix: 'T', rep: 1, deltaS: 0, freeWaitS: 5, now: () => T0 });
    link.done();
    expect(r.imsi).toEqual({ 1: IMSI1, 2: IMSI2 });
    expect(r.items.map((i) => [i.module, i.label, i.bytes])).toEqual([
      [1, 'T-1-01-N1', size],
      [2, 'T-1-02-N2', size],
    ]);
    expect(r.routeRestored).toBe(0);
  });

  it('sends consecutive rounds, counting the round up, and restores 0xC400 once', async () => {
    const size = 45;
    const ul = (imsi: string, rep: number, mod: 1 | 2) => [
      read(4, 0xea7d, [0]),
      fc10(0xc550, bytesToWords(uplinkWireBytes(dualUplinkPayload(imsi, dualUplinkLabel('T', rep, mod, mod), size, T0), false))),
    ];
    const pair = (rep: number): Step[] => [
      ENG,
      fc06(0xc400, 1),
      read(4, 0xea7d, [0]),
      ...ul(IMSI1, rep, 1),
      ENG,
      fc06(0xc400, 2),
      read(4, 0xea7d, [0]),
      ...ul(IMSI2, rep, 2),
    ];
    const link = new MockLink([LOGIN, ENG, read(3, 0xc400, [1]), ...pair(5), ...pair(6), ENG, fc06(0xc400, 1)]);
    const seen: string[] = [];
    const r = await dualUplink(opContext(link), {
      sizeBytes: size,
      prefix: 'T',
      rep: 5,
      rounds: 2,
      deltaS: 0,
      freeWaitS: 5,
      imsi: { 1: IMSI1, 2: IMSI2 },
      now: () => T0,
      onItem: (it) => seen.push(it.label),
    });
    link.done();
    expect(seen).toEqual(['T-5-01-N1', 'T-5-02-N2', 'T-6-01-N1', 'T-6-02-N2']);
    expect(r.items.map((i) => i.rep)).toEqual([5, 5, 6, 6]);
    expect(r.routeRestored).toBe(1);
  });

  it('single module: reads only that IMSI, sends one upload per round through it', async () => {
    const size = 45;
    const reply = new Uint8Array(24);
    reply.set(asciiBytes(`${IMSI2}\r\nOK\r\n\r\n`));
    const ul = (rep: number) => [
      read(4, 0xea7d, [0]),
      fc10(0xc550, bytesToWords(uplinkWireBytes(dualUplinkPayload(IMSI2, dualUplinkLabel('T', rep, 1, 2), size, T0), false))),
    ];
    const one = (rep: number): Step[] => [ENG, fc06(0xc400, 2), read(4, 0xea7d, [0]), ...ul(rep)];
    const link = new MockLink([
      LOGIN,
      LOGIN, // ntnAtSend's own login; only NTN2's AT+CIMI, no 0x9C40 traffic
      fc10(0x9e40, bytesToWords(asciiBytes('AT+CIMI\r\n'))),
      read(4, 0x9e41, [12]),
      read(4, 0x9e41, [12]),
      read(4, 0x9e42, bytesToWords(reply)),
      ENG,
      read(3, 0xc400, [0]),
      ...one(1),
      ...one(2),
      ENG,
      fc06(0xc400, 0),
    ]);
    const r = await dualUplink(opContext(link), { sizeBytes: size, prefix: 'T', rep: 1, rounds: 2, modules: [2], deltaS: 5, freeWaitS: 5, now: () => T0 });
    link.done();
    expect(r.imsi).toEqual({ 2: IMSI2 });
    expect(r.items.map((i) => i.label)).toEqual(['T-1-01-N2', 'T-2-01-N2']);
    expect(r.routeRestored).toBe(0);
  });

  it('queries both modules with AT%%XMONITOR in its waits, recording a busy module instead of failing', async () => {
    const size = 45;
    const text = '%XMONITOR: 5,"","","90198","0BD8",14,255,"0030DFD8",32,229001,18,21,"1001"\r\nOK\r\n';
    const words = replyWords(text);
    const exc = (addr: number, words: number[]): Step => ({
      expect: fc10(addr, words).expect,
      reply: appendCrc(new Uint8Array([1, 0x90, 0x06])),
    });
    const cmd = bytesToWords(asciiBytes('AT%%XMONITOR\r\n'));
    const link = new MockLink([
      LOGIN,
      ENG,
      read(3, 0xc400, [0]),
      ENG,
      fc06(0xc400, 1),
      // first wait: the query is due
      LOGIN,
      fc10(0x9c40, cmd),
      read(4, 0x9c41, [words.length]),
      read(4, 0x9c41, [words.length]),
      read(4, 0x9c42, words),
      LOGIN,
      exc(0x9e40, cmd), // NTN2 busy with its own AT command
      read(4, 0xea7d, [0]),
      read(4, 0xea7d, [0]),
      fc10(0xc550, bytesToWords(uplinkWireBytes(dualUplinkPayload(IMSI1, dualUplinkLabel('T', 1, 1, 1), size, T0), false))),
      ENG,
      fc06(0xc400, 0),
    ]);
    const seen: string[] = [];
    const r = await dualUplink(opContext(link), {
      sizeBytes: size,
      prefix: 'T',
      rep: 1,
      modules: [1],
      deltaS: 0,
      freeWaitS: 5,
      imsi: { 1: IMSI1 },
      now: () => T0, // the clock stands still: the query is due once only
      pollEveryS: 10,
      watchAfterS: 0,
      onSample: (c) => seen.push(`${c.who}:${c.src}:${c.stat ?? c.error}:${c.act ?? ''}:${c.rsrp ?? ''}:${c.snr ?? ''}`),
    });
    link.done();
    expect(seen).toEqual(['NTN1:xmon:5:14:-123:-3', 'NTN2:xmon:busy (0x06):::']);
    expect(r.items).toHaveLength(1);
  });

  it('falls back to AT+CEREG? when a module answers XMONITOR with ERROR, and adds AT+CESQ when asked', async () => {
    const steps = (cmd: string, text: string): Step[] => {
      const w = replyWords(text);
      return [LOGIN, fc10(0x9e40, bytesToWords(asciiBytes(`${cmd}\r\n`))), read(4, 0x9e41, [w.length]), read(4, 0x9e41, [w.length]), read(4, 0x9e42, w)];
    };
    const link = new MockLink([
      ...steps('AT%%XMONITOR', 'ERROR\r\n'),
      ...steps('AT+CEREG?', '+CEREG: 5,5,"0BD8","0030DFD8",14\r\nOK\r\n'),
      ...steps('AT+CESQ', '+CESQ: 99,99,255,255,6,14\r\nOK\r\n'),
    ]);
    const { sample, xmonRefused } = await queryModule(opContext(link), 2, { xmon: true, cesq: true }, () => T0);
    link.done();
    expect(xmonRefused).toBe(true);
    expect(sample).toMatchObject({ who: 'NTN2', src: 'cereg', stat: 5, act: 14, rsrp: -127, rsrq: -17, cesqRsrp: -127, snr: null, error: null });
    expect(sample.raw).toBe('+CEREG: 5,5,"0BD8","0030DFD8",14 | +CESQ: 99,99,255,255,6,14');
  });

  it('restores 0xC400 when a module never frees', async () => {
    const link = new MockLink([LOGIN, ENG, read(3, 0xc400, [2]), ENG, fc06(0xc400, 1), read(4, 0xea7d, [1]), ENG, fc06(0xc400, 2)]);
    const run = dualUplink(opContext(link), {
      sizeBytes: 45,
      prefix: 'T',
      rep: 1,
      deltaS: 0,
      freeWaitS: 0,
      imsi: { 1: IMSI1, 2: IMSI2 },
    });
    await expect(run).rejects.toThrow(/NTN1: 0xEA7D still busy/);
    link.done();
  });
});
