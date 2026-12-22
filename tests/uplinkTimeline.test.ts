// Uplink timeline (dual-module and dual-ID cards): cloud-log parsing, matching to uploads, CSV.
import { describe, expect, it } from 'vitest';
import { DualIdUplinkItem } from '../utils/ops/dualIdUplink';
import { fmtRange, fromDualId, fromDualModule, hostCloudRange, mergeCloudEntries, parseCloudLog, payloadHead, reconcileCloud, timelineCsv, timelineRows } from '../utils/ops/uplinkTimeline';
import { dualUplinkPayload } from '../utils/ops/dualUplink';
import { emptySample } from '../utils/ops/regWatch';

const IMSI1 = '240075909003538';
const IMSI2 = '240075909399111';
const at = (h: number, m: number, s: number, ms = 0) => new Date(2026, 11, 22, h, m, s, ms).getTime();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

const dualId = (unit: number, imsi: string, label: string, tStart: number, rep = 1): DualIdUplinkItem => ({
  rep,
  unit,
  imsi,
  label,
  bytes: 60,
  tStart,
  tDone: tStart + 412,
  fragments: 1,
  tFree: tStart + 21_300,
  result: 'Completed',
});

// The cloud keeps the IMSI in its own field; a payload may or may not still carry it in front.
const line = (time: string, imsi: string, payload: Uint8Array, stripImsi = true) =>
  `2026-12-22 ${time}\tawsiotcore\tSuccess\t{'IMSI': '${imsi}', 'Payload': '${hex(stripImsi ? payload.slice(15) : payload)}'}`;

describe('dual-ID timeline', () => {
  const [a, b, c] = fromDualId([
    dualId(1, IMSI1, 'CP-X-1-01-ID1', at(14, 0, 0, 120)),
    dualId(2, IMSI2, 'CP-X-1-02-ID2', at(14, 0, 1, 40)),
    dualId(1, IMSI1, 'CP-X-2-01-ID1', at(14, 0, 30, 5), 2),
  ]);
  const pa = dualUplinkPayload(IMSI1, a.label, 60, a.tStart);
  const pb = dualUplinkPayload(IMSI2, b.label, 60, b.tStart);

  it('reads the label and send time from a payload head, IMSI or not', () => {
    const text = new TextDecoder().decode(pa);
    expect(payloadHead(text)).toEqual({ label: 'CP-X-1-01-ID1', time: '140000120' });
    expect(payloadHead(text.slice(15))).toEqual({ label: 'CP-X-1-01-ID1', time: '140000120' });
    expect(payloadHead('CP-X-1-01-ID1-1400')).toEqual({ label: 'CP-X-1-01-ID1', time: null });
  });

  it('parses forwarding lines and skips anything else', () => {
    const log = ['header line', line('14:00:12', IMSI1, pa), '', line('14:00:15', IMSI2, pb, false)].join('\n');
    const e = parseCloudLog(log);
    expect(e).toHaveLength(2);
    expect(e[0]).toMatchObject({ t: at(14, 0, 12), imsi: IMSI1 });
    expect(e[1].text.startsWith(IMSI2 + 'CP-X-1-02-ID2-')).toBe(true);
  });

  it('matches by label + send time, counts duplicates, and marks lost only for a judged IMSI', () => {
    const items = [a, b, c];
    const old = { ...a, tStart: at(13, 0, 0, 0) }; // same label, earlier run: not in items
    const pOld = dualUplinkPayload(IMSI1, old.label, 60, old.tStart);
    const log = [
      line('14:00:12', IMSI1, pa),
      line('14:00:40', IMSI1, pa), // a arrives twice
      line('13:00:20', IMSI1, pOld), // other run
    ].join('\n');
    const r = reconcileCloud(items, parseCloudLog(log));
    expect(r.matches[0]).toEqual({ times: [at(14, 0, 12), at(14, 0, 40)], judged: true });
    expect(r.matches[1]).toEqual({ times: [], judged: false }); // IMSI2 not in the log
    expect(r.matches[2]).toEqual({ times: [], judged: true }); // lost
    expect(r.unmatched).toBe(1);

    const rows = timelineRows(items, r);
    expect(rows.map((x) => x.cloudCount)).toEqual([2, null, 0]);
    expect(rows[0]).toMatchObject({ n: 1, tCloud: at(14, 0, 12), tCloud2: at(14, 0, 40), tModem: null, deltaS: null });
    expect(rows[1].deltaS).toBeCloseTo(0.92, 3);
    expect(rows[2].deltaS).toBeNull(); // first of round 2
  });

  it('gives host -> cloud as a range over the cloud\'s whole second, never before the MCU had it (2026-12-22 row 3)', () => {
    // Sent 14:08:16.275, ACK 16.394, cloud log says 14:08:16: plain subtraction gave -0.3 s.
    const [it] = fromDualId([dualId(1, IMSI1, 'W-D0-2-01-N1', at(14, 8, 16, 275))]).map((x) => ({ ...x, tDone: at(14, 8, 16, 394) }));
    const r = hostCloudRange(it, at(14, 8, 16), null);
    expect(r.off).toBe(false);
    expect(fmtRange(r.s)).toBe('0.1–0.7');
    // With the console: no earlier than the modem's OK_sent.
    expect(fmtRange(hostCloudRange({ ...it, tModem: at(14, 8, 16, 500) }, at(14, 8, 16), at(14, 8, 16, 500)).s)).toBe('0.2–0.7');
    // A cloud second wholly before the MCU had it: clocks disagree, raw span flagged.
    const off = hostCloudRange(it, at(14, 8, 15), null);
    expect(off.off).toBe(true);
    expect(fmtRange(off.s)).toBe('-1.3–-0.3');
  });

  it('adds pasted cloud lines up, counting an identical line once', () => {
    const first = parseCloudLog([line('14:00:12', IMSI1, pa)].join('\n'));
    const second = parseCloudLog([line('14:00:12', IMSI1, pa), line('14:00:15', IMSI2, pb)].join('\n'));
    const m1 = mergeCloudEntries([], first);
    const m2 = mergeCloudEntries(m1.entries, second);
    expect([m1.added, m2.added, m2.entries.length]).toEqual([1, 1, 2]);
    const r = reconcileCloud([a, b], m2.entries);
    expect(r.matches.map((m) => m.times.length)).toEqual([1, 1]);
  });

  it('matches a payload cut before its send time to the latest upload with that label', () => {
    const cut = new TextEncoder().encode(`${IMSI2}CP-X-1-02-ID2-14`);
    const r = reconcileCloud([b], parseCloudLog(line('14:00:09', IMSI2, cut)));
    expect(r.matches[0].times).toEqual([at(14, 0, 9)]);
  });

  it('writes one CSV row per upload in send order, modem time empty', () => {
    const r = reconcileCloud([a, b], parseCloudLog([line('14:00:12', IMSI1, pa), line('14:00:15', IMSI2, pb)].join('\n')));
    const csv = timelineCsv(timelineRows([a, b], r)).trim().split('\r\n');
    expect(csv[0]).toBe(
      'n,rep,sender,imsi,label,bytes,fragments,t_host_send,t_mcu_ack,t_mcu_decoded,t_at_send,t_ok,t_to_modem,t_cloud,t_cloud_2,cloud_count,host_mcu_ms,host_to_modem_ms,host_cloud_min_s,host_cloud_max_s,delta_s,t_free,host_free_s,result,unreg_during,unreg_spans,rsrp_dbm,snr_db,rsrq_db,sig_age_s',
    );
    expect(csv[1]).toBe(
      `1,1,ID1,${IMSI1},CP-X-1-01-ID1,60,1,2026-12-22 14:00:00.120,2026-12-22 14:00:00.532,,,,,2026-12-22 14:00:12,,1,412,,11.9,12.9,,2026-12-22 14:00:21.420,21.3,Completed,,,,,,`,
    );
    expect(csv[2].split(',').slice(0, 5)).toEqual(['2', '1', 'ID2', IMSI2, 'CP-X-1-02-ID2']);
    expect(csv).toHaveLength(3);
  });

  it('takes the dual-module card\'s uploads as NTN1 / NTN2 with no receipt', () => {
    const t0 = at(15, 0, 0, 0);
    const [n1, n2] = fromDualModule([
      { rep: 1, module: 1, imsi: IMSI1, label: 'W-D0-1-01-N1', bytes: 450, tStart: t0, tDone: t0 + 480, fragments: 4 },
      { rep: 1, module: 2, imsi: IMSI2, label: 'W-D0-1-02-N2', bytes: 450, tStart: t0 + 600, tDone: t0 + 1080, fragments: 4 },
    ]);
    expect(n1).toMatchObject({ who: 'NTN1', tFree: null, result: null });
    const p2 = dualUplinkPayload(IMSI2, n2.label, 450, n2.tStart);
    const r = reconcileCloud([n1, n2], parseCloudLog(line('15:00:20', IMSI2, p2)));
    expect(timelineRows([n1, n2], r).map((x) => [x.item.who, x.cloudCount, x.tCloud])).toEqual([
      ['NTN1', null, null], // IMSI1 not in the log: not judged
      ['NTN2', 1, at(15, 0, 20)],
    ]);
    expect(timelineCsv(timelineRows([n1, n2], r)).split('\r\n')[1].split(',').slice(0, 3)).toEqual(['1', '1', 'NTN1']);
  });

  it('gives each upload its module\'s latest signal reading before the send', () => {
    const t0 = at(15, 0, 0, 0);
    const [n1, n2] = fromDualModule([
      { rep: 1, module: 1, imsi: IMSI1, label: 'W-D0-1-01-N1', bytes: 450, tStart: t0, tDone: t0 + 480, fragments: 4 },
      { rep: 1, module: 2, imsi: IMSI2, label: 'W-D0-1-02-N2', bytes: 450, tStart: t0 + 600, tDone: t0 + 1080, fragments: 4 },
    ]);
    const samples = [
      { ...emptySample(t0 - 4000, 'NTN1', 'xmon', null), stat: 5, rsrp: -123, snr: -3 },
      { ...emptySample(t0 - 3900, 'NTN2', 'xmon', null), stat: 5, rsrp: -118, snr: 1, rsrq: -12 },
      { ...emptySample(t0 + 300, 'NTN2', 'xmon', 'busy (0x06)') }, // no reading: skipped
      { ...emptySample(t0 + 6000, 'NTN1', 'xmon', null), stat: 5, rsrp: -100 }, // after the send: not used
    ];
    const rows = timelineRows([n1, n2], null, null, samples);
    expect(rows.map((x) => x.sig?.rsrp)).toEqual([-123, -118]);
    const csv = timelineCsv(rows).trim().split('\r\n');
    expect(csv[1].split(',').slice(-4)).toEqual(['-123', '-3', '', '4.0']);
    expect(csv[2].split(',').slice(-4)).toEqual(['-118', '1', '-12', '4.5']);
    expect(timelineRows([n1], null).map((x) => x.sig)).toEqual([null]);
  });
});
