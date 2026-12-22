// Dual-station uplink test: two whole dongles on one RS-485 bus, told apart by
// their Modbus station id, instead of one dongle with two NTN modules. Built
// for the 2026-12 experiment with two old RMM-T1 (Compal) dongles at ids 1 and
// 2; its results are not evidence about the nRF9151 (user's call).
//
// The send path per upload is the plain uplink card's (ttool `ul`): switch the
// client to that station, wait for its 0xEA7D == 0, write 0xC550. No 0xC400
// and no engineering mode: each station has a single module. In cross mode the
// stations take turns, id A -> id B -> id A ...; a single run uses one station.
//
// The dongles run the VPN build (server-ACK mode): 0xEA7D stays Busy until the
// server's receipt, and the outcome lands in that station's 0xF060/0xF061. So
// while waiting for a station to come free, every station with an uplink still
// in flight is polled, and the first Free read after a send is taken as that
// uplink's end: its result is read there and timed (poll granularity).
//
// Not a ttool command; the payload follows the dual-module card's
// (`<IMSI><label>-<HHMMSSmmm>-xxx…`) with an `ID<n>` suffix in place of `N<n>`,
// so its rows cannot be mistaken for the nRF9151 runs.

import { readUplinkResult, UPLINK_STATUS_ADDR, UplinkNotReady, wordsToString, writeUplink } from '../ntnCodec';
import { IMSI_ADDR } from '../registers';
import { checkCancelled, login, OpContext, sleep } from './context';
import { dualUplinkPayload, hhmmssmmm } from './dualUplink';

export const DUAL_ID_FREE_POLL_MS = 100;
/** Upper bound of this card's payload size (user's call). */
export const DUAL_ID_MAX_PAYLOAD_BYTES = 450;
/**
 * Largest payload the A2 dongles take; the card's default, shown beside the size field but
 * not enforced. Measured 2026-12-22 on the M147 firmware: a 450 B uplink's third fragment
 * (0xC640) got exception 0x02 after 0xC550 and 0xC5C8 (x120 each) were accepted, so the
 * window is known good up to 0xC63F = 240 words = 480 wire bytes, i.e. 239 payload bytes
 * as hex + CRLF. The real end may lie further; not probed.
 */
export const DUAL_ID_A2_MAX_BYTES = 239;
/** 0xEB00 IMSI field, 8 words (ttool / factory verify read the same). */
const IMSI_WORDS = 8;

export interface DualIdUplinkOpts {
  /** Station ids that send, in this order, once per round: [A, B] cross, [A] or [B] single. */
  units: number[];
  /** Payload size in bytes. */
  sizeBytes: number;
  /** Label prefix; the label is `<prefix>-<rep>-<seq>-ID<unit>`. */
  prefix: string;
  /** Round of the first upload; each further round adds one. */
  rep: number;
  /** How many rounds to send back to back (default 1). */
  rounds?: number;
  /** The second station's first fragment this many seconds after the first's, within a round; 0 = right after. */
  deltaS: number;
  /** How long to wait for a station's 0xEA7D to read Free before its upload (and for the last results). */
  freeWaitS: number;
  /** After the last upload, keep polling until every station has finished (or freeWaitS runs out). */
  waitLast: boolean;
  /** IMSIs already known per station id; a missing one is read from 0xEB00. */
  imsi?: Record<number, string>;
  /** PC clock (tests pin it). */
  now?: () => number;
  /** Called when an upload has been written, and again when its result is known. */
  onItem?: (item: DualIdUplinkItem) => void;
}

export interface DualIdUplinkItem {
  rep: number;
  unit: number;
  imsi: string;
  label: string;
  bytes: number;
  /** Date.now() right before the first 0xC550 fragment. */
  tStart: number;
  /** Date.now() after the last fragment's ACK. */
  tDone: number;
  fragments: number;
  /** First Free 0xEA7D read after the upload (end of the server-ACK wait), or null while unknown. */
  tFree: number | null;
  /** 0xF060/0xF061 at that moment ('' = none was written), or null while unknown. */
  result: string | null;
}

export interface DualIdUplinkResult {
  items: DualIdUplinkItem[];
  imsi: Record<number, string>;
}

/** `<prefix>-<rep>-<seq>-ID<unit>`; seq is the upload's place in its round, from 1. */
export function dualIdLabel(prefix: string, rep: number, seq: number, unit: number): string {
  return `${prefix}-${rep}-${String(seq).padStart(2, '0')}-ID${unit}`;
}

/** The 15-digit IMSI in a 0xEB00 read, or null. */
export function parseImsiField(text: string): string | null {
  return /(\d{15})/.exec(text)?.[1] ?? null;
}

export async function dualIdUplink(ctx: OpContext, opts: DualIdUplinkOpts): Promise<DualIdUplinkResult> {
  const now = opts.now ?? Date.now;
  const units = opts.units;
  if (!units.length) throw new Error('no station id to send from');
  for (const u of units) {
    if (!Number.isInteger(u) || u < 1 || u > 247) throw new Error(`station id must be 1..247, got ${u}`);
  }
  if (new Set(units).size !== units.length) throw new Error('the two station ids must differ');
  if (opts.sizeBytes > DUAL_ID_MAX_PAYLOAD_BYTES) {
    throw new Error(
      `payload is ${opts.sizeBytes} bytes, max ${DUAL_ID_MAX_PAYLOAD_BYTES} (A2 dongles take ${DUAL_ID_A2_MAX_BYTES})`,
    );
  }
  const rounds = Math.max(1, Math.floor(opts.rounds ?? 1));
  const imsi: Record<number, string> = { ...opts.imsi };
  const items: DualIdUplinkItem[] = [];
  /** The last upload per station whose end has not been seen yet. */
  const inFlight = new Map<number, DualIdUplinkItem>();
  const unitBefore = ctx.client.unit;

  const use = (u: number) => {
    ctx.client.unit = u;
  };

  /** One 0xEA7D read on station u; a Free read also closes that station's in-flight upload. */
  const pollStation = async (u: number): Promise<boolean> => {
    use(u);
    const free = (await ctx.client.readInput(UPLINK_STATUS_ADDR, 1, `0xEA7D (id ${u})`))[0] === 0;
    const it = inFlight.get(u);
    if (free && it) {
      it.tFree = now();
      it.result = await readUplinkResult(ctx.client, ctx.log);
      inFlight.delete(u);
      opts.onItem?.(it);
      ctx.log(
        `[dual-id] ${it.label} on id ${u}: free at ${hhmmssmmm(it.tFree)} (+${((it.tFree - it.tStart) / 1000).toFixed(1)} s), ` +
          `result ${it.result ? JSON.stringify(it.result) : '(none)'}`,
      );
    }
    return free;
  };

  /** Poll until station `target` reads Free, closing other stations' uploads on the way. */
  const waitFree = async (target: number): Promise<void> => {
    const deadline = now() + opts.freeWaitS * 1000;
    for (;;) {
      checkCancelled(ctx);
      for (const u of inFlight.keys()) {
        if (u !== target) await pollStation(u);
      }
      if (await pollStation(target)) return;
      if (now() >= deadline) {
        throw new UplinkNotReady(
          `id ${target}: 0xEA7D still busy after ${opts.freeWaitS}s (module not online, or its previous uplink still waiting for the server receipt)`,
        );
      }
      await sleep(ctx, DUAL_ID_FREE_POLL_MS);
    }
  };

  try {
    for (const u of units) {
      use(u);
      await login(ctx);
      if (!imsi[u]) {
        const field = wordsToString(await ctx.client.readInput(IMSI_ADDR, IMSI_WORDS, `IMSI 0xEB00 (id ${u})`));
        const found = parseImsiField(field);
        if (!found) throw new Error(`id ${u}: no 15-digit IMSI in 0xEB00 (${JSON.stringify(field)}); is the module up?`);
        imsi[u] = found;
        ctx.log(`[dual-id] id ${u} IMSI ${found}`);
      }
    }
    // Check the payloads (the last round has the longest label) before anything is sent.
    units.forEach((u, j) => {
      dualUplinkPayload(imsi[u], dualIdLabel(opts.prefix, opts.rep + rounds - 1, j + 1, u), opts.sizeBytes, now());
    });
    ctx.log(`[dual-id] ${rounds} round(s) of ${units.map((u) => `id ${u}`).join(' -> ')}`);

    for (let i = 0; i < rounds; i++) {
      const rep = opts.rep + i;
      let firstStart: number | null = null;
      if (rounds > 1) ctx.log(`[dual-id] round ${i + 1}/${rounds} (rep ${rep})`);
      for (const [j, u] of units.entries()) {
        if (firstStart !== null && opts.deltaS > 0) {
          const left = firstStart + opts.deltaS * 1000 - now();
          if (left > 0) await sleep(ctx, left);
        }
        await waitFree(u);
        use(u);
        const label = dualIdLabel(opts.prefix, rep, j + 1, u);
        const tStart = now();
        const payload = dualUplinkPayload(imsi[u], label, opts.sizeBytes, tStart);
        // No 0xEA71 gate (ul --no-link-gate): 0xEA7D already reads Busy while the link is not up.
        const frags = await writeUplink(ctx.client, payload, ctx.log, false, false);
        const tDone = now();
        const item: DualIdUplinkItem = {
          rep,
          unit: u,
          imsi: imsi[u],
          label,
          bytes: payload.length,
          tStart,
          tDone,
          fragments: frags.length,
          tFree: null,
          result: null,
        };
        items.push(item);
        inFlight.set(u, item);
        opts.onItem?.(item);
        ctx.log(`[dual-id] ${label} on id ${u}: start ${hhmmssmmm(tStart)}, done ${hhmmssmmm(tDone)} (${tDone - tStart} ms)`);
        if (firstStart === null) firstStart = tStart;
        else ctx.log(`[dual-id] rep ${rep} delta (id ${u} start - first start) ${((tStart - firstStart) / 1000).toFixed(3)} s`);
      }
    }

    if (opts.waitLast) {
      const deadline = now() + opts.freeWaitS * 1000;
      while (inFlight.size) {
        checkCancelled(ctx);
        for (const u of [...inFlight.keys()]) await pollStation(u);
        if (!inFlight.size) break;
        if (now() >= deadline) {
          ctx.log(`[dual-id] still waiting after ${opts.freeWaitS}s: ${[...inFlight.values()].map((it) => it.label).join(', ')}`, true);
          break;
        }
        await sleep(ctx, DUAL_ID_FREE_POLL_MS);
      }
    }
  } finally {
    use(unitBefore);
  }
  return { items, imsi };
}
