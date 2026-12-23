// Registration and signal watch: AT%%XMONITOR / AT+CEREG? / AT+CESQ parsing, not-registered spans, console events.
import { describe, expect, it } from 'vitest';
import {
  emptySample,
  ModSample,
  parseCereg,
  parseCesq,
  parseRegEvent,
  parseXmonitor,
  regChanges,
  regCsv,
  RegEvent,
  regSpans,
  signalAt,
  sigText,
  spansIn,
} from '../utils/ops/regWatch';

const at = (s: number) => new Date(2026, 11, 22, 15, 0, s).getTime();
const smp = (s: number, who: 'NTN1' | 'NTN2', stat: number | null, error: string | null = null, rsrp: number | null = null): ModSample => ({
  ...emptySample(at(s), who, 'cereg', error),
  stat,
  tac: stat === null ? '' : '0BD8',
  ci: stat === null ? '' : '0030DFD8',
  act: stat === null ? null : 14,
  rsrp,
});

describe('registration watch', () => {
  it('parses AT+CEREG? replies, with and without location', () => {
    expect(parseCereg('+CEREG: 5,5,"0BD8","0030DFD8",14,,,,"00000000","00111000"\r\nOK\r\n')).toEqual({ stat: 5, tac: '0BD8', ci: '0030DFD8', act: 14 });
    expect(parseCereg('+CEREG: 5,2\r\nOK\r\n')).toEqual({ stat: 2, tac: '', ci: '', act: null });
    // Measured on the DK 2026-12-22 through 0x9C40 / 0x9E40, both modules on TN.
    expect(parseCereg('+CEREG: 5,5,"2E19","034B2F17",7,,,"11100000","11100000"\r\nOK\r\n')).toEqual({ stat: 5, tac: '2E19', ci: '034B2F17', act: 7 });
    expect(parseCereg('+CEREG: 5,5,"CA59","034C5279",9,,,"11100000","11100000"\r\nOK\r\n')).toEqual({ stat: 5, tac: 'CA59', ci: '034C5279', act: 9 });
    expect(parseCereg('ERROR\r\n')).toBeNull();
  });

  it('parses AT%%XMONITOR replies measured on the DK (docs/DUAL_UPLINK_TEST_PLAN.md 4.2.1, 5.0.3)', () => {
    // NTN1 on TN, 2026-12-03.
    expect(
      parseXmonitor('%XMONITOR: 5,"","","46692","2E19",7,3,"034B2F17",36,1750,60,15,"0000","11100000","11100000","01001001",2,1,1,1\r\n\r\nOK\r\n'),
    ).toEqual({
      stat: 5, plmn: '46692', tac: '2E19', ci: '034B2F17', act: 7, band: 3, earfcn: 1750, pci: 36, rsrp: -81, snr: -9,
      raw: '%XMONITOR: 5,"","","46692","2E19",7,3,"034B2F17",36,1750,60,15,"0000","11100000","11100000","01001001",2,1,1,1',
    });
    // NTN1 on the satellite (AcT 14), 2026-12-03.
    const sat = parseXmonitor('%XMONITOR: 5,"","","90198","0BD8",14,255,"0030DFD8",32,229001,14,18,"1001","11100000","00111000","11100000",6,1,8,16\r\nOK\r\n')!;
    expect({ ...sat, raw: '' }).toEqual({ stat: 5, plmn: '90198', tac: '0BD8', ci: '0030DFD8', act: 14, band: 255, earfcn: 229001, pci: 32, rsrp: -127, snr: -6, raw: '' });
    // 2026-12-22 16:1x through ttool ntn-at, both modules on the satellite, NTN2 on another TAC / cell.
    expect(parseXmonitor('%XMONITOR: 5,"","","90198","0BB9",14,255,"00019259",1,228871,14,22,"1001","11100000","00111000","01011111",8,1,8,16\r\nOK\r\n')).toMatchObject({
      stat: 5, plmn: '90198', tac: '0BB9', ci: '00019259', act: 14, band: 255, pci: 1, earfcn: 228871, rsrp: -127, snr: -2,
    });
    // Not registered: the status alone.
    expect(parseXmonitor('%XMONITOR: 2\r\nOK\r\n')).toMatchObject({ stat: 2, plmn: '', tac: '', act: null, band: null, rsrp: null, snr: null });
    // Unknown RSRP / SNR indexes.
    expect(parseXmonitor('%XMONITOR: 5,"","","90198","0BD8",14,255,"0030DFD8",32,229001,255,127')).toMatchObject({ rsrp: null, snr: null });
    expect(parseXmonitor('ERROR\r\n')).toBeNull();
  });

  it('parses AT+CESQ', () => {
    expect(parseCesq('+CESQ: 99,99,255,255,6,14\r\nOK\r\n')).toEqual({ rsrq: -17, rsrp: -127, raw: '+CESQ: 99,99,255,255,6,14' });
    expect(parseCesq('+CESQ: 99,99,255,255,10,14\r\nOK\r\n')).toMatchObject({ rsrq: -15, rsrp: -127 }); // NTN1, 2026-12-22
    expect(parseCesq('+CESQ: 99,99,255,255,255,255\r\nOK\r\n')).toMatchObject({ rsrq: null, rsrp: null });
    expect(parseCesq('ERROR')).toBeNull();
  });

  it('takes the latest reading at or before a send, and formats it', () => {
    const samples = [smp(0, 'NTN1', 5, null, -100), smp(10, 'NTN1', 5, null, -95), smp(12, 'NTN2', 5, null, -110), smp(20, 'NTN1', 2)];
    expect(signalAt(samples, 'NTN1', at(15))?.rsrp).toBe(-95);
    expect(signalAt(samples, 'NTN1', at(25))?.rsrp).toBe(-95); // the not-registered sample has no reading
    expect(signalAt(samples, 'NTN2', at(5))).toBeNull();
    expect(sigText({ ...samples[1], snr: -6, rsrq: -17 })).toBe('RSRP -95 dBm・SNR -6 dB・RSRQ -17 dB');
    expect(sigText(samples[3])).toBe('');
  });

  it('reads the firmware\'s registration lines (NTN1 is "NTN" there)', () => {
    expect(parseRegEvent('<wrn> ntn_boot: NTN link: CNWSTA not registered (-116)')).toEqual({ who: 'NTN1', kind: 'dereg' });
    expect(parseRegEvent('<inf> ntn_boot: NTN2 RF restart: AT!CNWATT=0')).toEqual({ who: 'NTN2', kind: 'rfRestart' });
    expect(parseRegEvent('<inf> ntn_boot: NTN2 RF restart OK (cleared link bits 2-4)')).toEqual({ who: 'NTN2', kind: 'rfOk' });
    expect(parseRegEvent('<inf> ntn_boot: NTN link: reconnect complete')).toEqual({ who: 'NTN1', kind: 'reconnected' });
    expect(parseRegEvent('<inf> ntn_boot: NTN link: bit2 satellite registered')).toBeNull();
  });

  it('builds not-registered spans per module and source, ignoring samples without a result', () => {
    const samples = [smp(0, 'NTN1', 5), smp(0, 'NTN2', 5), smp(10, 'NTN1', 2), smp(10, 'NTN2', null, 'busy (0x06)'), smp(20, 'NTN1', 4), smp(30, 'NTN1', 5), smp(40, 'NTN2', 2)];
    const events: RegEvent[] = [
      { t: at(25), who: 'NTN1', kind: 'dereg' },
      { t: at(26), who: 'NTN1', kind: 'rfRestart' },
      { t: at(50), who: 'NTN1', kind: 'reconnected' },
    ];
    const spans = regSpans(samples, events);
    expect(spans).toEqual([
      { who: 'NTN1', source: 'query', from: at(10), to: at(30), lastOk: at(0), stats: [2, 4] },
      { who: 'NTN1', source: 'console', from: at(25), to: at(50), lastOk: null, stats: [] },
      { who: 'NTN2', source: 'query', from: at(40), to: null, lastOk: at(0), stats: [2] },
    ]);
    expect(spansIn(spans, 'NTN1', at(31), at(45)).map((s) => s.source)).toEqual(['console']);
    expect(spansIn(spans, 'NTN1', at(51), at(60))).toEqual([]);
    expect(spansIn(spans, 'NTN2', at(100), at(110))).toHaveLength(1); // still open
  });

  it('lists only changes, and writes everything to CSV', () => {
    const samples = [smp(0, 'NTN1', 5), smp(10, 'NTN1', 5), smp(20, 'NTN1', 2), smp(30, 'NTN1', null, 'busy (0x06)')];
    const events: RegEvent[] = [{ t: at(25), who: 'NTN1', kind: 'dereg' }];
    expect(regChanges(samples, events).map((c) => ('event' in c ? c.event.kind : c.sample.stat ?? c.sample.error))).toEqual([5, 2, 'dereg', 'busy (0x06)']);
    // A band or PLMN change alone is listed too.
    const b = [{ ...samples[0], band: 255 }, { ...samples[1], band: 3 }, { ...samples[1], t: at(15), band: 3, plmn: '46692' }];
    expect(regChanges(b, [])).toHaveLength(3);
    const csv = regCsv(samples, events).trim().split('\r\n');
    expect(csv[0]).toBe('t_pc,module,source,stat,registered,plmn,tac,cell_id,act,band,earfcn,pci,rsrp_dbm,snr_db,rsrq_db,cesq_rsrp_dbm,error,raw');
    expect(csv).toHaveLength(6);
    expect(csv[3]).toBe('2026-12-22 15:00:20.000,NTN1,cereg,2,0,,0BD8,0030DFD8,14,,,,,,,,,');
    expect(csv[4]).toBe('2026-12-22 15:00:25.000,NTN1,console:dereg,,,,,,,,,,,,,,,');
    const x = regCsv([{ ...emptySample(at(1), 'NTN2', 'xmon', null), stat: 5, plmn: '90198', act: 14, band: 255, earfcn: 229001, pci: 32, rsrp: -123, snr: -3, raw: '%XMONITOR: 5,"",""' }], []);
    expect(x.trim().split('\r\n')[1]).toBe('2026-12-22 15:00:01.000,NTN2,xmonitor,5,1,90198,,,14,255,229001,32,-123,-3,,,,"%XMONITOR: 5,"""","""""');
  });
});
