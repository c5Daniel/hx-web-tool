// The OTA flow end to end against a simulated gateway: Modbus enter-DFU,
// SMP upload / list / test / reset in MCUboot, then Modbus again.

import { describe, expect, it } from 'vitest';
import { loadMcuImage } from '../utils/mcuImage';
import { OtaProgress, runOta } from '../utils/ops/ota';
import type { OpContext } from '../utils/ops/context';
import { buildImage, FakeGateway, FakeOptions } from './fakeMcuboot';
import { appendCrc, hexDump } from '../utils/modbusRtu';
import { h, opContext } from './mockLink';

const FAST = { rebootWaitMs: 10, bootPollMs: 10 };
const BODY = 5000; // ~10 upload requests at 512 B

async function setup(fake: FakeOptions = {}, overrides: Partial<OpContext> = {}) {
  const dev = new FakeGateway(fake);
  const logs: string[] = [];
  const ctx = { ...opContext(dev, [], logs), ...overrides };
  const image = await loadMcuImage(await buildImage(BODY));
  return { dev, ctx, logs, image };
}

describe('runOta', () => {
  it('enters DFU, uploads, verifies slot 1, marks it for test and sees the new firmware', async () => {
    const { dev, ctx, image } = await setup();
    const stages: string[] = [];
    const r = await runOta(ctx, image, { timing: FAST }, (p: OtaProgress) => {
      if (stages[stages.length - 1] !== p.stage) stages.push(p.stage);
    });
    expect(r).toEqual({ oldVersion: '1.99', newVersion: '2.00', unchanged: false });
    expect(stages).toEqual(['enter', 'probe', 'upload', 'verify', 'test', 'reset', 'boot']);
    // engmode, then 0xD000 = 0xAA55 (USER_MANUAL frame 01 06 D0 00 AA 55 0F 95)
    expect(dev.modbusWrites.filter(([a]) => a !== 0x0000)).toEqual([
      [0xffd0, 0xaa55],
      [0xd000, 0xaa55],
    ]);
    expect(dev.written).toContain('01 06 D0 00 AA 55 0F 95');
    expect(dev.received).toEqual(image.bytes);
    expect(dev.resets).toBe(1);
    expect(dev.maxLine).toBeLessThanOrEqual(128);
    expect(dev.broadcasts).toEqual([]);
  });

  it('with skipEnter talks SMP straight away and sends no Modbus first', async () => {
    const { dev, ctx, image } = await setup({ inRecovery: true });
    const r = await runOta(ctx, image, { skipEnter: true, timing: FAST });
    expect(r.oldVersion).toBeNull();
    expect(r.newVersion).toBe('2.00');
    expect(dev.smpOps[0]).toBe('0/1/0'); // the probe is the first thing on the wire
    expect(dev.modbusWrites.some(([a]) => a === 0xd000)).toBe(false);
  });

  it('re-sends a chunk whose reply was lost, and follows the offset the device asks for', async () => {
    const { dev, ctx, logs, image } = await setup({ dropReplyAt: [1024], redirectAt: { at: 2048, to: 1536 } });
    await runOta(ctx, image, { timing: FAST });
    expect(dev.received).toEqual(image.bytes);
    expect(logs.join('\n')).toMatch(/re-sending \(1\/3\)/);
  }, 15000);

  it('fails when the device does not list the upload (signature), and still releases a muted bus', async () => {
    const { dev, ctx, logs, image } = await setup({ rejectSignature: true });
    await expect(runOta(ctx, image, { muteBus: true, timing: FAST })).rejects.toThrow(/failed validation/);
    const mute = hexDump(appendCrc(h('00 06 D0 00 00 01'))); // every station but id 1 goes silent
    const release = hexDump(appendCrc(h('00 06 D0 00 00 00')));
    expect(dev.broadcasts).toEqual([mute, mute, mute, release, release, release]);
    expect(dev.resets).toBe(0);
    expect(logs.join('\n')).toMatch(/stays in MCUboot serial recovery/);
  });

  it('runs recovery at 115200 and comes back at the host rate the app uses', async () => {
    let baud = 9600;
    const switches: number[] = [];
    const { ctx, image } = await setup(
      {},
      {
        localBaud: () => baud,
        setLocalBaud: async (b: number) => {
          switches.push(b);
          baud = b;
        },
      },
    );
    await runOta(ctx, image, { timing: FAST });
    expect(switches).toEqual([115200, 9600]);
  });

  it('warns, not fails, when the version is unchanged', async () => {
    const { ctx, image } = await setup({ oldVersion: '2.00', newVersion: '2.00' });
    const r = await runOta(ctx, image, { timing: FAST });
    expect(r.unchanged).toBe(true);
  });

  it('stops when the user declines the confirmation, before anything is written', async () => {
    const { dev, ctx, image } = await setup({}, { confirm: async () => false });
    await expect(runOta(ctx, image, { timing: FAST })).rejects.toThrow(/aborted/);
    expect(dev.modbusWrites.filter(([a]) => a !== 0x0000)).toEqual([]);
  });
});
