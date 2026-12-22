// Dual-station (two dongles, Modbus id 1 / 2) cross uplink test, against a scripted bus.
import { describe, expect, it } from 'vitest';
import { appendCrc } from '../utils/modbusRtu';
import { asciiBytes, bytesToWords, uplinkWireBytes } from '../utils/ntnCodec';
import { DUAL_ID_A2_MAX_BYTES, DUAL_ID_MAX_PAYLOAD_BYTES, dualIdLabel, dualIdUplink, DualIdUplinkItem, parseImsiField } from '../utils/ops/dualIdUplink';
import { dualUplinkPayload } from '../utils/ops/dualUplink';
import { MockLink, opContext, Step } from './mockLink';

const u16 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
const fc10 = (unit: number, addr: number, words: number[]): Step => {
  const body = words.flatMap(u16);
  return {
    expect: appendCrc(new Uint8Array([unit, 0x10, ...u16(addr), ...u16(words.length), body.length, ...body])),
    reply: appendCrc(new Uint8Array([unit, 0x10, ...u16(addr), ...u16(words.length)])),
  };
};
const read4 = (unit: number, addr: number, values: number[]): Step => ({
  expect: appendCrc(new Uint8Array([unit, 0x04, ...u16(addr), ...u16(values.length)])),
  reply: appendCrc(new Uint8Array([unit, 0x04, values.length * 2, ...values.flatMap(u16)])),
});
const login = (unit: number) => fc10(unit, 0x0000, [0, 0, 0, 0]);
const imsiRead = (unit: number, imsi: string) => {
  const b = new Uint8Array(16);
  b.set(asciiBytes(imsi));
  return read4(unit, 0xeb00, bytesToWords(b));
};
const ea7d = (unit: number, v: number) => read4(unit, 0xea7d, [v]);

const IMSI1 = '240075909003538';
const IMSI2 = '240075909399111';
const T0 = new Date(2026, 11, 21, 10, 0, 0, 0).getTime();
const SIZE = 45;

const upload = (unit: number, imsi: string, label: string): Step[] => [
  ea7d(unit, 0), // writeUplink's own 0xEA7D gate
  fc10(unit, 0xc550, bytesToWords(uplinkWireBytes(dualUplinkPayload(imsi, label, SIZE, T0), false))),
];
const result = (unit: number, text: string): Step[] => {
  if (!text) return [read4(unit, 0xf060, [0])];
  const words = bytesToWords(asciiBytes(text.length % 2 ? text + '\0' : text));
  return [read4(unit, 0xf060, [words.length]), read4(unit, 0xf061, words)];
};

describe('dual-id uplink', () => {
  it('labels with the station id and finds the IMSI in 0xEB00', () => {
    expect(dualIdLabel('CP-X', 3, 2, 2)).toBe('CP-X-3-02-ID2');
    expect(parseImsiField(IMSI1)).toBe(IMSI1);
    expect(parseImsiField('')).toBeNull();
  });

  it('sends id 1 then id 2, polls both, reads each result, and restores the client id', async () => {
    const steps: Step[] = [
      login(1),
      imsiRead(1, IMSI1),
      login(2),
      imsiRead(2, IMSI2),
      ea7d(1, 0),
      ...upload(1, IMSI1, 'CP-X-1-01-ID1'),
      ea7d(1, 1), // id 1 still waiting for its receipt
      ea7d(2, 0),
      ...upload(2, IMSI2, 'CP-X-1-02-ID2'),
      // round 2: id 1 must come free first; id 2 is polled alongside
      ea7d(2, 1),
      ea7d(1, 1),
      ea7d(2, 1),
      ea7d(1, 0),
      ...result(1, 'Completed'),
      ...upload(1, IMSI1, 'CP-X-2-01-ID1'),
      // id 2's round-1 flight ends while waiting to send its round 2 (id 1's new one polled first)
      ea7d(1, 1),
      ea7d(2, 0),
      ...result(2, 'Completed'),
      ...upload(2, IMSI2, 'CP-X-2-02-ID2'),
      // wait for the last receipts
      ea7d(1, 0),
      ...result(1, 'ACK Time out'),
      ea7d(2, 1),
      ea7d(2, 0),
      ...result(2, ''),
    ];
    const link = new MockLink(steps);
    const ctx = opContext(link);
    ctx.client.unit = 7;
    const updates: DualIdUplinkItem[] = [];
    const r = await dualIdUplink(ctx, {
      units: [1, 2],
      sizeBytes: SIZE,
      prefix: 'CP-X',
      rep: 1,
      rounds: 2,
      deltaS: 0,
      freeWaitS: 5,
      waitLast: true,
      now: () => T0,
      onItem: (it) => updates.push({ ...it }),
    });
    link.done();
    expect(ctx.client.unit).toBe(7);
    expect(r.imsi).toEqual({ 1: IMSI1, 2: IMSI2 });
    expect(r.items.map((i) => [i.unit, i.label, i.result])).toEqual([
      [1, 'CP-X-1-01-ID1', 'Completed'],
      [2, 'CP-X-1-02-ID2', 'Completed'],
      [1, 'CP-X-2-01-ID1', 'ACK Time out'],
      [2, 'CP-X-2-02-ID2', ''],
    ]);
    expect(r.items.every((i) => i.tFree === T0)).toBe(true);
    // 4 "written" updates + 4 "result" updates
    expect(updates).toHaveLength(8);
  });

  it('refuses a payload past the 450-byte cap, before anything is sent', async () => {
    const link = new MockLink([]);
    await expect(
      dualIdUplink(opContext(link), {
        units: [1, 2],
        sizeBytes: DUAL_ID_MAX_PAYLOAD_BYTES + 1,
        prefix: 'CP-X',
        rep: 1,
        deltaS: 0,
        freeWaitS: 5,
        waitLast: false,
        now: () => T0,
      }),
    ).rejects.toThrow(/max 450/);
    link.done();
    // A2: 239 B is hex 478 + CRLF = 240 words: two fragments, the second ending at 0xC63F.
    expect(uplinkWireBytes(new Uint8Array(DUAL_ID_A2_MAX_BYTES), false).length / 2).toBe(240);
  });

  it('sends through one id only, reusing a known IMSI, without waiting for the receipt', async () => {
    const link = new MockLink([login(2), ea7d(2, 0), ...upload(2, IMSI2, 'CP-B-4-01-ID2')]);
    const r = await dualIdUplink(opContext(link), {
      units: [2],
      sizeBytes: SIZE,
      prefix: 'CP-B',
      rep: 4,
      deltaS: 0,
      freeWaitS: 5,
      waitLast: false,
      imsi: { 2: IMSI2 },
      now: () => T0,
    });
    link.done();
    expect(r.items.map((i) => [i.unit, i.label, i.tFree, i.result])).toEqual([[2, 'CP-B-4-01-ID2', null, null]]);
  });

  it('gives up when a station stays busy, and still restores the client id', async () => {
    const link = new MockLink([login(1), ea7d(1, 1)]);
    const ctx = opContext(link);
    await expect(
      dualIdUplink(ctx, {
        units: [1],
        sizeBytes: SIZE,
        prefix: 'CP-A',
        rep: 1,
        deltaS: 0,
        freeWaitS: 0,
        waitLast: false,
        imsi: { 1: IMSI1 },
        now: () => T0,
      }),
    ).rejects.toThrow(/id 1: 0xEA7D still busy/);
    link.done();
    expect(ctx.client.unit).toBe(1);
  });

  it('refuses the same id twice and an empty 0xEB00', async () => {
    const base = { sizeBytes: SIZE, prefix: 'CP-X', rep: 1, deltaS: 0, freeWaitS: 5, waitLast: false, now: () => T0 };
    await expect(dualIdUplink(opContext(new MockLink([])), { ...base, units: [1, 1] })).rejects.toThrow(/differ/);
    const link = new MockLink([login(1), read4(1, 0xeb00, new Array(8).fill(0))]);
    await expect(dualIdUplink(opContext(link), { ...base, units: [1] })).rejects.toThrow(/no 15-digit IMSI/);
    link.done();
  });
});
