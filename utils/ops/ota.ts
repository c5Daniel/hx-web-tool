// OTA: Modbus enter-DFU + MCUboot serial-recovery upload (ttool ota.py
// run_ota / cmd_ota), with the nrfutil half done in the browser by
// utils/smp.ts. Sequence (docs/OTA_HOST_GUIDE.md):
//   1. login, read 0xEA6B, engmode, FC06 0xD000 = 0xAA55 -> the device ACKs and
//      reboots into MCUboot serial recovery on the same UART
//      (optional: broadcast 0xD000 = <unit> x3 so every other station on an
//      RS-485 bus drops all frames while SMP is on the wire)
//   2. SMP at 115200: image-upload (image 2 -> secondary slot), image-list,
//      image-test <hash>, reset -- MCUboot verifies, swaps, boots the new image
//   3. bus-mute release broadcast x3, also when step 2 failed
//   4. re-login and poll 0xEA6B until the new app answers; it confirms itself
//      after init, and an image that never does is rolled back.
//
// Deliberate differences from ttool, listed in CLAUDE.md: the image hash comes
// from the file (not a regex over image-list text) and must be what the device
// reports for slot 1; one upload chunk is re-sent after a lost reply; the local
// port follows the rate change (recovery is always 115200, the app comes back
// at its stored host rate).

import { ModbusError } from '../modbusRtu';
import { McuImage, toHex } from '../mcuImage';
import { wordsToString } from '../ntnCodec';
import {
  BUS_MUTE_RELEASE_CODE,
  BUS_MUTE_REPEATS,
  BUS_MUTE_TIMEOUT_MIN,
  DFU_CTRL_ADDR,
  ENABLE_CODE,
  FW_VERSION_ADDR,
  MCUBOOT_BAUD,
  OTA_IMAGE_NUMBER,
  SN_ADDR,
} from '../registers';
import { SlotState, SMP_DEFAULT_CHUNK, SmpClient, SmpError } from '../smp';
import { checkCancelled, enableEngmode, login, markRebooted, OpCancelled, OpContext, sleep } from './context';

export interface OtaOptions {
  /** The device is already in serial recovery (ttool --skip-enter): no Modbus before the upload. */
  skipEnter?: boolean;
  /** RS-485 multi-drop: silence the other stations during the transfer (ttool --mute-bus). */
  muteBus?: boolean;
  /** How long to wait for the new app after the reset (ttool --boot-timeout, 90 s). */
  bootTimeoutS?: number;
  chunkSize?: number;
  /** Waits after a reboot and between boot polls; tests shorten them. */
  timing?: { rebootWaitMs?: number; bootPollMs?: number };
}

export type OtaStage = 'enter' | 'probe' | 'upload' | 'verify' | 'test' | 'reset' | 'boot';

export interface OtaProgress {
  stage: OtaStage;
  sent?: number;
  total?: number;
}

export interface OtaResult {
  /** 0xEA6B before ("M.mm"); null with skipEnter. */
  oldVersion: string | null;
  newVersion: string;
  /** Same 0xEA6B before and after: no proof the new image runs (ttool exits 1 here). */
  unchanged: boolean;
}

/** ttool waits this long for the ACK to drain and the reboot into recovery, and again after the reset. */
const REBOOT_WAIT_MS = 2000;
const PROBE_ATTEMPTS = 5;
const PROBE_TIMEOUT_MS = 2000;
/** ttool polls the rebooting device every 2 s. */
const BOOT_POLL_MS = 2000;

async function readVersion(ctx: OpContext): Promise<string> {
  return wordsToString(await ctx.client.readInput(FW_VERSION_ADDR, 2, 'read 0xEA6B fw version'));
}

function slotLine(s: SlotState): string {
  const flags = (['active', 'confirmed', 'pending', 'permanent'] as const).filter((k) => s[k]).join(',');
  return `slot ${s.slot}: version ${s.version}, hash ${s.hash ? toHex(s.hash).slice(0, 16) + '...' : '-'}${flags ? ` [${flags}]` : ''}`;
}

async function broadcastMute(ctx: OpContext, unit: number): Promise<void> {
  ctx.log(`[bus] mute: broadcast FC06 0xD000 = ${unit} x${BUS_MUTE_REPEATS} (other stations silent, ${BUS_MUTE_TIMEOUT_MIN} min auto-release)`);
  for (let i = 0; i < BUS_MUTE_REPEATS; i++) await ctx.client.broadcastWriteSingle(DFU_CTRL_ADDR, unit, 'bus mute broadcast');
}

async function broadcastRelease(ctx: OpContext): Promise<void> {
  ctx.log(`[bus] mute release: broadcast FC06 0xD000 = 0x0000 x${BUS_MUTE_REPEATS}`);
  for (let i = 0; i < BUS_MUTE_REPEATS; i++) {
    await ctx.client.broadcastWriteSingle(DFU_CTRL_ADDR, BUS_MUTE_RELEASE_CODE, 'bus release broadcast');
  }
}

/** Ask MCUboot for its image list until it answers: proves recovery is up. */
async function probeRecovery(ctx: OpContext, smp: SmpClient): Promise<SlotState[]> {
  let last: unknown = null;
  for (let i = 1; i <= PROBE_ATTEMPTS; i++) {
    checkCancelled(ctx);
    try {
      return await smp.imageState(PROBE_TIMEOUT_MS);
    } catch (e) {
      if (!(e instanceof SmpError)) throw e;
      last = e;
      ctx.log(`[ota] serial recovery not answering yet (${i}/${PROBE_ATTEMPTS})`);
    }
  }
  throw new Error(
    `[ota] MCUboot serial recovery did not answer (${(last as Error)?.message ?? 'no reply'}) -- ` +
      'is the device in recovery, on this port, at 115200? On the DK, a stalled host UART (RTS) blocks it too.',
  );
}

/** Reopen Modbus and poll until the (new) app answers: covers signature check + swap + boot. */
async function waitForApp(ctx: OpContext, timeoutS: number, pollMs: number): Promise<string> {
  const deadline = Date.now() + timeoutS * 1000;
  let last: unknown = null;
  while (Date.now() < deadline) {
    checkCancelled(ctx);
    try {
      await login(ctx);
      return await readVersion(ctx);
    } catch (e) {
      if (!(e instanceof ModbusError)) throw e;
      last = e;
      await sleep(ctx, pollMs);
    }
  }
  throw new Error(`[ota] device did not come back within ${timeoutS}s (last error: ${(last as Error)?.message ?? '-'})`);
}

export async function runOta(
  ctx: OpContext,
  image: McuImage,
  opts: OtaOptions = {},
  onProgress: (p: OtaProgress) => void = () => {},
): Promise<OtaResult> {
  const { skipEnter = false, muteBus = false, bootTimeoutS = 90, chunkSize = SMP_DEFAULT_CHUNK } = opts;
  const rebootWaitMs = opts.timing?.rebootWaitMs ?? REBOOT_WAIT_MS;
  const bootPollMs = opts.timing?.bootPollMs ?? BOOT_POLL_MS;
  const unit = ctx.client.unit;
  const appBaud = ctx.localBaud();
  let oldVersion: string | null = null;
  ctx.log(`[ota] image: ${image.size} B, version ${image.version}, hash ${image.hashHex.slice(0, 16)}...`);

  // ---- 1. into serial recovery -------------------------------------------------------
  onProgress({ stage: 'enter' });
  if (skipEnter) {
    const ok = await ctx.confirm({
      key: 'ota.skip',
      vars: { ver: image.version, size: String(image.size), unit: String(unit) },
      title: 'Firmware update (device already in recovery)',
      message: `Upload firmware ${image.version} (${image.size} B) to the device waiting in MCUboot serial recovery on this port?`,
    });
    if (!ok) throw new Error('[ota] aborted by the user');
    ctx.log('[ota] skip enter: assuming the device is already in serial recovery');
  } else {
    await login(ctx);
    oldVersion = await readVersion(ctx);
    const sn = wordsToString(await ctx.client.readInput(SN_ADDR, 6, 'read SN'));
    ctx.log(`[ota] current firmware: '${oldVersion}', SN '${sn}'`);
    const ok = await ctx.confirm({
      key: 'ota',
      vars: { sn, cur: oldVersion, ver: image.version, size: String(image.size), unit: String(unit) },
      title: 'Firmware update',
      message: `Update unit ${unit} (SN '${sn}', firmware ${oldVersion}) to ${image.version} (${image.size} B)? The device reboots into the bootloader; Modbus is silent until the update finishes.`,
    });
    if (!ok) throw new Error('[ota] aborted by the user');
    await enableEngmode(ctx);
    ctx.log(`[ota] enabling bootloader mode: FC06 0x${DFU_CTRL_ADDR.toString(16).toUpperCase()} = 0x${ENABLE_CODE.toString(16).toUpperCase()}`);
    await ctx.client.writeSingle(DFU_CTRL_ADDR, ENABLE_CODE, 'bootloader mode 0xD000');
    markRebooted(ctx);
    ctx.log('[ota] device ACKed, rebooting into MCUboot serial recovery');
  }

  // ---- 2. SMP, with the bus muted around it ----------------------------------------------
  let muted = false;
  let inRecovery = false;
  try {
    if (muteBus) {
      // The target is exempt (value == its id), so it does not matter whether it already rebooted.
      await broadcastMute(ctx, unit);
      muted = true;
    }
    if (appBaud !== MCUBOOT_BAUD) {
      ctx.log(`[ota] serial recovery runs at ${MCUBOOT_BAUD}: switching local port ${appBaud} -> ${MCUBOOT_BAUD}`);
      await ctx.setLocalBaud(MCUBOOT_BAUD);
    }
    if (!skipEnter) await sleep(ctx, rebootWaitMs);

    const smp = new SmpClient(ctx.link, ctx.log);
    onProgress({ stage: 'probe' });
    const before = await probeRecovery(ctx, smp);
    inRecovery = true;
    ctx.log('[ota] MCUboot serial recovery is up');
    for (const s of before) ctx.log(`[ota]   ${slotLine(s)}`);
    const running = before.find((s) => s.slot === 0);
    if (running?.hash && toHex(running.hash) === image.hashHex) {
      ctx.log('[ota] note: slot 0 already holds this exact image; updating anyway');
    }

    ctx.log(`[ota] uploading ${image.size} B to image ${OTA_IMAGE_NUMBER} (secondary slot), ${chunkSize} B per request`);
    onProgress({ stage: 'upload', sent: 0, total: image.size });
    const started = Date.now();
    let nextReport = 10;
    await smp.upload(image.bytes, {
      imageNumber: OTA_IMAGE_NUMBER,
      chunkSize,
      checkCancelled: () => checkCancelled(ctx),
      onProgress: (sent, total) => {
        onProgress({ stage: 'upload', sent, total });
        const pct = Math.floor((sent * 100) / total);
        if (pct >= nextReport) {
          ctx.log(`[ota] upload ${pct}% (${sent}/${total} B)`);
          nextReport = Math.floor(pct / 10) * 10 + 10;
        }
      },
    });
    const secs = (Date.now() - started) / 1000;
    ctx.log(`[ota] upload complete in ${secs.toFixed(1)} s (${Math.round(image.size / secs)} B/s)`);

    onProgress({ stage: 'verify' });
    const after = await smp.imageState();
    const slot1 = after.find((s) => s.slot === 1);
    if (!slot1 || !slot1.hash) {
      throw new Error('[ota] the device does not list the uploaded image: it failed validation (signed with another key?)');
    }
    if (toHex(slot1.hash) !== image.hashHex) {
      throw new Error(`[ota] slot 1 hash ${toHex(slot1.hash).slice(0, 16)}... does not match the file's ${image.hashHex.slice(0, 16)}...`);
    }
    ctx.log(`[ota] slot 1 verified: version ${slot1.version}, hash matches the file`);

    onProgress({ stage: 'test' });
    ctx.log(`[ota] marking image for test boot (hash ${image.hashHex.slice(0, 16)}...)`);
    const tested = (await smp.imageTest(image.hash)).find((s) => s.slot === 1);
    if (!tested?.pending) throw new Error('[ota] image-test accepted but slot 1 is not pending');

    onProgress({ stage: 'reset' });
    try {
      await smp.reset();
      ctx.log('[ota] reset sent; MCUboot verifies, swaps and boots the new image');
    } catch (e) {
      if (!(e instanceof SmpError)) throw e;
      // The test mark is already stored: whether or not the reply made it, a reboot boots the new image.
      ctx.log(`[ota] warning: ${e.message} -- carrying on; the image is marked for test boot`, true);
    }
    inRecovery = false;
  } catch (e) {
    if (inRecovery || e instanceof OpCancelled) {
      ctx.log('[ota] the device stays in MCUboot serial recovery (it has no timeout): run the update again with "already in recovery" ticked', true);
    }
    throw e;
  } finally {
    // Back to the bus rate: the release must reach the other stations, and the app comes back at its stored rate.
    try {
      if (ctx.localBaud() !== appBaud) {
        await ctx.setLocalBaud(appBaud);
        ctx.log(`[ota] local port back to ${appBaud}`);
      }
      if (muted) await broadcastRelease(ctx);
    } catch (err) {
      ctx.log(
        `[ota] warning: restoring the port${muted ? ' / bus-mute release' : ''} failed (${(err as Error).message})` +
          (muted ? `; muted stations auto-release after ${BUS_MUTE_TIMEOUT_MIN} min` : ''),
        true,
      );
    }
  }

  // ---- 3. back to Modbus: swap + new app boot + self-confirm --------------------------------
  markRebooted(ctx);
  onProgress({ stage: 'boot' });
  ctx.log(`[ota] waiting for the new firmware (up to ${bootTimeoutS}s: MCUboot verify + swap + boot)...`);
  await sleep(ctx, rebootWaitMs);
  const newVersion = await waitForApp(ctx, bootTimeoutS, bootPollMs);
  if (oldVersion !== null) ctx.log(`[ota] old firmware: '${oldVersion}'`);
  ctx.log(`[ota] new firmware: '${newVersion}'`);
  const unchanged = oldVersion !== null && newVersion === oldVersion;
  if (unchanged) {
    ctx.log('[ota] WARNING: version unchanged -- the same version was re-flashed, or the image was rolled back', true);
  } else {
    ctx.log('[ota] OTA complete. The app confirms itself after init; if it reverts on a later reset, check the device log.');
  }
  return { oldVersion, newVersion, unchanged };
}
