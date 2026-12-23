// @vitest-environment happy-dom
// Smoke test: both pages render, in both languages, without a device, and
// neither shows the other: the Modbus tool is ./, the Bluetooth status page ./ble/.
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import App from '../App';
import BleApp from '../BleApp';
import { BlePanel } from '../components/panels/BlePanel';
import { SignalChart } from '../components/panels/SignalChart';
import { senderColors, TimelineChart } from '../components/panels/UplinkTimeline';
import { BleLink } from '../hooks/useBleStatus';
import { I18nProvider } from '../i18n';
import { Tab } from '../types';
import { decodeBleIdentity, decodeBleStatus } from '../utils/bleStatus';
import { emptySample, regSpans } from '../utils/ops/regWatch';
import { timelineRows } from '../utils/ops/uplinkTimeline';
import { h } from './mockLink';

const TABS: Tab[] = ['dashboard', 'link', 'config', 'lora', 'passthrough', 'factory', 'ota', 'tools'];
const LEAKED_KEY = /(?:tab|conn|dash|field|common|mode|ble|fac|ota)\.[a-z]+/;

const render = (node: ReactNode) => renderToString(<I18nProvider>{node}</I18nProvider>);

describe('App', () => {
  for (const lang of ['zh-TW', 'en']) {
    it.each(TABS)(`renders the %s tab (${lang})`, (tab) => {
      localStorage.setItem('hx-lang', lang);
      localStorage.setItem('hx-tab', tab);
      const html = render(<App />);
      expect(html).toContain(lang === 'en' ? 'HX Gateway Tool' : 'HX 閘道器工具');
      expect(html).not.toMatch(/(?:tab|conn|dash|field|common)\.[a-z]+/); // no untranslated key leaked
    });
  }

  it('shows one AT card per nRF9151 on the link tab', () => {
    localStorage.setItem('hx-tab', 'link');
    localStorage.setItem('hx-lang', 'zh-TW');
    let html = render(<App />);
    expect(html).toContain('NTN 模組 AT 指令 (0x9C40)');
    expect(html).toContain('讀 0x9C41/0x9C42');
    expect(html).toContain('NTN2 模組 AT 指令 (0x9E40)');
    expect(html).toContain('讀 0x9E41/0x9E42');
    expect(html).toContain('連接 console 埠（COM17）');
    expect(html).toContain('console：未連接');
    expect(html).not.toMatch(/\{(?:mod|cmd|len|data)\}/);
    localStorage.setItem('hx-lang', 'en');
    html = render(<App />);
    expect(html).toContain('NTN2 modem AT command (0x9E40)');
    expect(html).not.toMatch(/\{(?:mod|cmd|len|data)\}/);
  });

  it('draws the dual-ID timeline in send order, with an empty modem column', () => {
    localStorage.setItem('hx-lang', 'zh-TW');
    const t0 = new Date(2026, 11, 22, 14, 0, 0, 120).getTime();
    const it0 = { rep: 1, who: 'ID1', imsi: '240075909003538', label: 'CP-X-1-01-ID1', bytes: 239, tStart: t0, tDone: t0 + 412, fragments: 2, tFree: t0 + 21_300, result: 'Completed' };
    const it1 = { ...it0, who: 'ID2', label: 'CP-X-1-02-ID2', tStart: t0 + 900, tDone: t0 + 1300, tFree: null, result: null };
    const rows = timelineRows([it0, it1], { matches: [{ times: [t0 + 11_880], judged: true }, { times: [], judged: true }], unmatched: 0 });
    const html = render(<TimelineChart rows={rows} receipts />);
    expect(html).toContain('逐筆時序（依送出順序）');
    expect(html.indexOf('CP-X-1-01-ID1')).toBeLessThan(html.indexOf('CP-X-1-02-ID2'));
    expect(html).toContain('14:00:00.120');
    expect(html).toContain('14:00:12');
    expect(html).toContain('沒到');
    expect(html).not.toMatch(/dtl\.[a-z]/);
  });

  it('leaves the receipt columns out of the dual-module card\'s timeline', () => {
    localStorage.setItem('hx-lang', 'zh-TW');
    const t0 = new Date(2026, 11, 22, 15, 0, 0, 0).getTime();
    const rows = timelineRows([{ rep: 1, who: 'NTN1', imsi: '240075909003538', label: 'W-D0-1-01-N1', bytes: 450, tStart: t0, tDone: t0 + 480, fragments: 4, tFree: null, result: null }], null);
    const html = render(<TimelineChart rows={rows} receipts={false} />);
    expect(html).toContain('MCU 收完 → 雲端收到（NTN1）');
    expect(html).toContain('未對帳');
    expect(html).not.toContain('回條');
  });

  it('draws the signal charts and the at-send column from module queries', () => {
    localStorage.setItem('hx-lang', 'zh-TW');
    const t0 = new Date(2026, 11, 22, 15, 0, 0, 0).getTime();
    const item = { rep: 1, who: 'NTN1', imsi: '240075909003538', label: 'W-D0-1-01-N1', bytes: 450, tStart: t0, tDone: t0 + 480, fragments: 4, tFree: null, result: null };
    const samples = [
      { ...emptySample(t0 - 5000, 'NTN1', 'xmon', null), stat: 5, act: 14, rsrp: -123, snr: -3 },
      { ...emptySample(t0 - 4900, 'NTN2', 'xmon', null), stat: 5, act: 14, rsrp: -118, snr: 1 },
      { ...emptySample(t0 + 5000, 'NTN1', 'xmon', null), stat: 2 },
      { ...emptySample(t0 + 5100, 'NTN2', 'xmon', 'busy (0x06)') },
      { ...emptySample(t0 + 15000, 'NTN1', 'xmon', null), stat: 5, act: 14, rsrp: -125, snr: -5 },
    ];
    const spans = regSpans(samples, []);
    const chart = render(<SignalChart samples={samples} items={[item]} spans={spans} everyS={10} />);
    expect(chart).toContain('訊號強度（每 10 秒查一次');
    expect(chart).toContain('RSRP（dBm）');
    expect(chart).toContain('SNR（dB，換算未驗證）');
    expect(chart).not.toContain('RSRQ（dB');
    expect(chart).toContain('15:00:00');
    expect(chart).not.toMatch(/sig\.[a-z]/);
    const html = render(<TimelineChart rows={timelineRows([item], null, spans, samples)} receipts={false} />);
    expect(html).toContain('送出時 RSRP／SNR');
    expect(html).toContain('-123 / -3');
  });

  it('keeps each module\'s timeline color when it runs alone', () => {
    const both = senderColors(['NTN1', 'NTN2']);
    expect(senderColors(['NTN2'])('NTN2')).toBe(both('NTN2'));
    expect(senderColors(['NTN1'])('NTN1')).toBe(both('NTN1'));
    expect(both('NTN1')).not.toBe(both('NTN2'));
    expect(senderColors(['ID2'])('ID2')).toBe(both('NTN2'));
    const other = senderColors(['ID5', 'ID7']); // any two station ids: sorted order
    expect([other('ID5'), other('ID7')]).toEqual([both('NTN1'), both('NTN2')]);
  });

  it('has no Bluetooth page in it', () => {
    localStorage.setItem('hx-lang', 'en');
    localStorage.setItem('hx-tab', 'dashboard');
    const html = render(<App />);
    expect(html).not.toContain('HX Bluetooth status</h1>');
    expect(html).not.toContain('Connect device');
  });
});

describe('Bluetooth page', () => {
  for (const lang of ['zh-TW', 'en']) {
    it(`renders on its own and explains a browser without Web Bluetooth (${lang})`, () => {
      localStorage.setItem('hx-lang', lang);
      const html = render(<BleApp />);
      expect(html).toContain(lang === 'en' ? 'HX Bluetooth status' : 'HX 藍牙狀態');
      expect(html).toContain('Bluefy');
      expect(html).not.toContain(lang === 'en' ? 'HX Gateway Tool' : 'HX 閘道器工具'); // no serial bar
      expect(html).not.toContain(lang === 'en' ? 'Dashboard' : '儀表板'); // no Modbus tabs
      expect(html).not.toMatch(LEAKED_KEY);
    });
  }

  it('shows a connected snapshot in plain language', () => {
    localStorage.setItem('hx-lang', 'en');
    const status = decodeBleStatus(
      h('01 03 07 00 1F 00 01 00 02 00 00 00 01 00 03 00 92 FF 03 00 03 00 2A 00 00 00 10 0E 00 00 80 1F D7 6A'),
    );
    const id = new Uint8Array(124);
    id[0] = 1;
    id[1] = 1;
    id.set(new TextEncoder().encode('NTN-ADI01001'), 2);
    const ble: BleLink = {
      supported: true,
      phase: 'connected',
      deviceName: 'HX-NTN-ADI01001',
      status,
      statusAt: Date.now(),
      identity: decodeBleIdentity(id),
      notifying: true,
      error: null,
      canReconnect: true,
      connect: async () => {},
      disconnect: () => {},
      refresh: async () => {},
    };
    const html = render(<BlePanel ble={ble} />);
    expect(html).toContain('Online: satellite data can flow');
    expect(html).toContain('-110 dBm');
    expect(html).toContain('Good');
    expect(html).toContain('42 s ago');
    expect(html).not.toContain('Software reset'); // reset cause row removed
    expect(html).toContain('01:00:00'); // uptime 3600 s
    expect(html).toContain('NTN-ADI01001');
    expect(html).not.toMatch(LEAKED_KEY);
  });
});
