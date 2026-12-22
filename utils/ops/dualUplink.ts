// Dual-module uplink test: one 0xC550 uplink through NTN1 and one through
// NTN2, in one click -- or, with `modules`, one through a single chosen
// module per round. Same send path as the firmware repo's
// ttool/dual_uplink_test.py (docs/DUAL_UPLINK_TEST_PLAN.md 1.3 / 1.4):
// for each upload write 0xC400 = module, wait for 0xEA7D == 0, then write
// 0xC550. Each payload starts with the sending module's own IMSI (the VPN
// receipt carries the payload's first 15 digits back, and the cloud splits
// its imsi column on them), then the label and the PC time.
//
// Not a ttool command of its own: the script runs whole test blocks with
// RRC / AcT checks and CSV output; this is the single "send one pair" step.

import { asciiBytes, NtnModule, UPLINK_MAX_PAYLOAD_BYTES, UPLINK_STATUS_ADDR, UplinkNotReady, writeUplink } from '../ntnCodec';
import { ROUTE_ADDR } from '../registers';
import { checkCancelled, enableEngmode, login, OpContext, sleep } from './context';
import { ntnAtSend } from './ntnAt';
import { ModbusException } from '../modbusRtu';
import { emptySample, ModSample, ModWho, parseCereg, parseCesq, parseXmonitor } from './regWatch';

export const DUAL_UL_DEFAULT_BYTES = 450;
const FREE_POLL_MS = 100;

export interface DualUplinkOpts {
  /** Payload size in bytes (the plan's 450). */
  sizeBytes: number;
  /** Label prefix, e.g. `W-D0`; the label is `<prefix>-<rep>-<seq>-N<module>`. */
  prefix: string;
  /** Round of the first pair; each further round adds one. */
  rep: number;
  /** How many rounds to send back to back (default 1). A round waits only for 0xEA7D, not for RRC idle. */
  rounds?: number;
  /**
   * Which modules send, in this order, once per round: [1, 2] (default) is the
   * dual test, [1] or [2] a single-module run (the plan's S1 / S2 send path).
   */
  modules?: NtnModule[];
  /** NTN2's first fragment this many seconds after NTN1's (plan 3.1 Δ); 0 = right after. Dual only. */
  deltaS: number;
  /** How long to wait for 0xEA7D to read Free before each upload. */
  freeWaitS: number;
  /** IMSIs already known; a missing one is read with AT+CIMI through 0x9C40 / 0x9E40. */
  imsi?: Partial<Record<NtnModule, string>>;
  /** PC clock (tests pin it so the payload time stamp is known). */
  now?: () => number;
  /** Called after each upload, so the caller shows progress and keeps what was sent if a later round fails. */
  onItem?: (item: DualUplinkItem) => void;
  /**
   * Query both modules (0x9C40 / 0x9E40) this often while the test runs, in its
   * waits; 0 / absent = never. AT%%XMONITOR (registration + signal); a module
   * that answers it with ERROR is asked AT+CEREG? instead for the rest of the
   * run. A module busy with its own AT command (exception 0x06) or silent is
   * recorded as such, not failed.
   */
  pollEveryS?: number;
  /** Also ask AT+CESQ after each query, for RSRQ (one more AT round trip per module). */
  cesq?: boolean;
  /** After the last upload, keep querying for this long (the modem may still hold data). */
  watchAfterS?: number;
  onSample?: (sample: ModSample) => void;
}

export interface DualUplinkItem {
  rep: number;
  module: NtnModule;
  imsi: string;
  label: string;
  bytes: number;
  /** Date.now() right before the first 0xC550 fragment (the plan's t_host_start). */
  tStart: number;
  /** Date.now() after the last fragment's ACK (t_host_done). */
  tDone: number;
  fragments: number;
}

export interface DualUplinkResult {
  items: DualUplinkItem[];
  /** The IMSIs used: the ones passed in plus any read with AT+CIMI. */
  imsi: Partial<Record<NtnModule, string>>;
  /** 0xC400 before the test, written back at the end; null when it could not be restored. */
  routeRestored: number | null;
}

/** HHMMSSmmm in local time, as in the plan's payload (1.4). */
export function hhmmssmmm(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
}

/** `<prefix>-<rep>-<seq>-N<module>`; seq is the upload's place in its round, from 1 (plan 4.3). */
export function dualUplinkLabel(prefix: string, rep: number, seq: number, module: NtnModule): string {
  return `${prefix}-${rep}-${String(seq).padStart(2, '0')}-N${module}`;
}

/** `<IMSI><label>-<HHMMSSmmm>-xxx…`, exactly sizeBytes of ASCII. Throws when the head does not fit. */
export function dualUplinkPayload(imsi: string, label: string, sizeBytes: number, now: number): Uint8Array {
  if (!/^\d{15}$/.test(imsi)) throw new Error(`IMSI must be 15 digits, got "${imsi}"`);
  if (!/^[\x21-\x7e]*$/.test(label)) throw new Error('label must be printable ASCII without spaces');
  if (sizeBytes > UPLINK_MAX_PAYLOAD_BYTES) throw new Error(`payload is ${sizeBytes} bytes, max ${UPLINK_MAX_PAYLOAD_BYTES}`);
  const head = `${imsi}${label}-${hhmmssmmm(now)}-`;
  if (sizeBytes < head.length) throw new Error(`payload of ${sizeBytes} bytes cannot hold its ${head.length}-byte head`);
  return asciiBytes(head + 'x'.repeat(sizeBytes - head.length));
}

/** The 15-digit IMSI in an AT+CIMI reply, or null. */
export function parseCimi(text: string): string | null {
  return /\b(\d{15})\b/.exec(text)?.[1] ?? null;
}

async function readImsi(ctx: OpContext, module: NtnModule): Promise<string> {
  const reply = await ntnAtSend(ctx, 'AT+CIMI', { read: true, waitS: 8, crlf: true, module });
  const imsi = reply ? parseCimi(reply.text) : null;
  if (!imsi) throw new Error(`NTN${module}: no IMSI in the AT+CIMI reply${reply ? ` ${JSON.stringify(reply.text)}` : ' (none within 8 s)'}`);
  ctx.log(`[dual-ul] NTN${module} IMSI ${imsi}`);
  return imsi;
}

/** Poll 0xEA7D until Free (it follows the module 0xC400 selects); `idle` runs between polls. */
async function waitFree(ctx: OpContext, module: NtnModule, waitS: number, idle?: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + waitS * 1000;
  for (;;) {
    checkCancelled(ctx);
    await idle?.();
    const v = (await ctx.client.readInput(UPLINK_STATUS_ADDR, 1, `0xEA7D (route NTN${module})`))[0];
    if (v === 0) return;
    if (Date.now() >= deadline) {
      throw new UplinkNotReady(
        `NTN${module}: 0xEA7D still busy after ${waitS}s (module not online, or its previous uplink still running)`,
      );
    }
    await sleep(ctx, FREE_POLL_MS);
  }
}

const QUERY_REPLY_WAIT_S = 3;
/** Sent verbatim: the nRF9151 needs the doubled % through 0x9C40 / 0x9E40 (plan 4.2.1). */
export const XMONITOR_CMD = 'AT%%XMONITOR';

/** One AT command through a module's passthrough: its reply text, or why there is none (busy, silent). */
async function atQuery(ctx: OpContext, module: NtnModule, cmd: string): Promise<{ text: string } | { error: string }> {
  try {
    const reply = await ntnAtSend(ctx, cmd, { read: true, waitS: QUERY_REPLY_WAIT_S, crlf: true, module });
    return reply ? { text: reply.text } : { error: 'no reply' };
  } catch (e) {
    if (e instanceof ModbusException && e.code === 0x06) return { error: 'busy (0x06)' };
    throw e;
  }
}

const unparsed = (text: string) => `unparsed: ${text.trim().slice(0, 40)}`;

/**
 * One module query: AT%%XMONITOR (or AT+CEREG? when `xmon` is false), then
 * AT+CESQ when `cesq`. Never throws for a busy or silent module.
 * `xmonRefused`: the module answered XMONITOR with ERROR, and AT+CEREG? was
 * asked in its place.
 */
export async function queryModule(
  ctx: OpContext,
  module: NtnModule,
  opts: { xmon: boolean; cesq: boolean },
  now: () => number = Date.now,
): Promise<{ sample: ModSample; xmonRefused: boolean }> {
  const who: ModWho = module === 2 ? 'NTN2' : 'NTN1';
  let sample: ModSample | null = null;
  let xmonRefused = false;
  if (opts.xmon) {
    const r = await atQuery(ctx, module, XMONITOR_CMD);
    const t = now();
    if ('error' in r) sample = emptySample(t, who, 'xmon', r.error);
    else {
      const x = parseXmonitor(r.text);
      if (x) sample = { ...emptySample(t, who, 'xmon', null), ...x };
      else if (/\bERROR\b/.test(r.text)) xmonRefused = true;
      else sample = emptySample(t, who, 'xmon', unparsed(r.text));
    }
  }
  if (!sample) {
    const r = await atQuery(ctx, module, 'AT+CEREG?');
    const t = now();
    const c = 'text' in r ? parseCereg(r.text) : null;
    const line = 'text' in r ? (/\+CEREG:[^\r\n]*/.exec(r.text)?.[0] ?? '') : '';
    sample = c
      ? { ...emptySample(t, who, 'cereg', null), ...c, raw: line }
      : emptySample(t, who, 'cereg', 'error' in r ? r.error : unparsed(r.text));
  }
  if (opts.cesq) {
    const r = await atQuery(ctx, module, 'AT+CESQ');
    const c = 'text' in r ? parseCesq(r.text) : null;
    if (c) {
      sample.rsrq = c.rsrq;
      sample.cesqRsrp = c.rsrp;
      sample.rsrp ??= c.rsrp;
      sample.raw = sample.raw ? `${sample.raw} | ${c.raw}` : c.raw;
    } else {
      const why = 'error' in r ? r.error : unparsed(r.text);
      sample.raw = `${sample.raw}${sample.raw ? ' | ' : ''}CESQ ${why}`;
    }
  }
  return { sample, xmonRefused };
}

/** One line for the log: `NTN1 XMONITOR 5 act 14 tac 0BD8 ci 0030DFD8 rsrp -123 snr -6`. */
export function sampleLogText(s: ModSample): string {
  const head = `${s.who} ${s.src === 'xmon' ? 'XMONITOR' : 'CEREG'} ${s.stat ?? s.error}`;
  const cell = s.tac ? ` act ${s.act} tac ${s.tac} ci ${s.ci}` : '';
  const sig = [
    s.rsrp !== null ? ` rsrp ${s.rsrp}` : '',
    s.snr !== null ? ` snr ${s.snr}` : '',
    s.rsrq !== null ? ` rsrq ${s.rsrq}` : '',
  ].join('');
  return head + cell + sig;
}

export async function dualUplink(ctx: OpContext, opts: DualUplinkOpts): Promise<DualUplinkResult> {
  const now = opts.now ?? Date.now;
  const everyMs = Math.max(0, (opts.pollEveryS ?? 0) * 1000);
  let pollDue = 0;
  /** Modules that answered XMONITOR with ERROR: asked AT+CEREG? from then on. */
  const noXmon = new Set<NtnModule>();
  /** Both modules' query when due (checked in every wait). */
  const pollModules = async () => {
    if (!everyMs || now() < pollDue) return;
    pollDue = now() + everyMs;
    for (const m of [1, 2] as NtnModule[]) {
      const { sample, xmonRefused } = await queryModule(ctx, m, { xmon: !noXmon.has(m), cesq: !!opts.cesq }, now);
      if (xmonRefused) {
        noXmon.add(m);
        ctx.log(`[dual-ul] NTN${m} answered ${XMONITOR_CMD} with ERROR; asking AT+CEREG? from now on`, true);
      }
      ctx.log(`[dual-ul] ${sampleLogText(sample)}`);
      opts.onSample?.(sample);
    }
  };
  /** Sleep in short steps, querying the modules when due. */
  const wait = async (ms: number) => {
    const until = now() + ms;
    for (;;) {
      checkCancelled(ctx);
      await pollModules();
      const left = until - now();
      if (left <= 0) return;
      await sleep(ctx, Math.min(left, 200));
    }
  };
  await login(ctx);
  const modules = opts.modules?.length ? opts.modules : ([1, 2] as NtnModule[]);
  const imsi: Partial<Record<NtnModule, string>> = { ...opts.imsi };
  for (const m of modules) {
    if (!imsi[m]) imsi[m] = await readImsi(ctx, m);
  }
  const rounds = Math.max(1, Math.floor(opts.rounds ?? 1));
  // Check the payloads (the last round has the longest label) before anything is sent.
  modules.forEach((m, j) => {
    dualUplinkPayload(imsi[m]!, dualUplinkLabel(opts.prefix, opts.rep + rounds - 1, j + 1, m), opts.sizeBytes, now());
  });
  ctx.log(`[dual-ul] ${rounds} round(s) of ${modules.map((m) => `NTN${m}`).join(' + ')}`);

  await enableEngmode(ctx);
  const routeBefore = (await ctx.client.readHolding(ROUTE_ADDR, 1, 'uplink route 0xC400'))[0];
  ctx.log(`[dual-ul] 0xC400 was ${routeBefore}`);

  const items: DualUplinkItem[] = [];
  let routeRestored: number | null = null;
  try {
    for (let i = 0; i < rounds; i++) {
      const rep = opts.rep + i;
      let t1Start: number | null = null;
      if (rounds > 1) ctx.log(`[dual-ul] round ${i + 1}/${rounds} (rep ${rep})`);
      for (const [j, m] of modules.entries()) {
        // Δ only means something when NTN2 follows NTN1 in the same round.
        if (m === 2 && t1Start !== null && opts.deltaS > 0) {
          const left = t1Start + opts.deltaS * 1000 - now();
          if (left > 0) await wait(left);
        }
        await enableEngmode(ctx);
        await ctx.client.writeSingle(ROUTE_ADDR, m, `uplink route 0xC400 = ${m}`);
        await waitFree(ctx, m, opts.freeWaitS, pollModules);
        const label = dualUplinkLabel(opts.prefix, rep, j + 1, m);
        const tStart = now();
        const payload = dualUplinkPayload(imsi[m]!, label, opts.sizeBytes, tStart);
        // Link gate off (0xEA71 is NTN1's); writeUplink still re-reads 0xEA7D, like the ttool script.
        const frags = await writeUplink(ctx.client, payload, ctx.log, false, false);
        const tDone = now();
        const item: DualUplinkItem = { rep, module: m, imsi: imsi[m]!, label, bytes: payload.length, tStart, tDone, fragments: frags.length };
        items.push(item);
        opts.onItem?.(item);
        ctx.log(`[dual-ul] ${label} on NTN${m}: start ${hhmmssmmm(tStart)}, done ${hhmmssmmm(tDone)} (${tDone - tStart} ms)`);
        if (m === 2 && t1Start !== null) {
          ctx.log(`[dual-ul] rep ${rep} delta (NTN2 start - NTN1 start) ${((tStart - t1Start) / 1000).toFixed(3)} s`);
        }
        if (m === 1) t1Start = tStart;
      }
    }
    const watchS = opts.watchAfterS ?? 0;
    if (everyMs && watchS > 0) {
      ctx.log(`[dual-ul] last upload sent; querying the modules for ${watchS} s more`);
      await wait(watchS * 1000);
    }
  } finally {
    try {
      await enableEngmode(ctx);
      await ctx.client.writeSingle(ROUTE_ADDR, routeBefore, `uplink route 0xC400 back to ${routeBefore}`);
      routeRestored = routeBefore;
    } catch (e) {
      ctx.log(`[dual-ul] could not restore 0xC400 to ${routeBefore}: ${(e as Error).message}`, true);
    }
  }
  return { items, imsi, routeRestored };
}
