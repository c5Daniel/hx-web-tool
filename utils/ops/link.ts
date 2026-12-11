// Satellite data path: uplink (0xC550), uplink result (0xF060), downlink (0xEC60).

import { DownlinkResult, readDownlink, readUplinkResult, UplinkFragment, writeUplink } from '../ntnCodec';
import { ROUTE_ADDR } from '../registers';
import { checkCancelled, enableEngmode, login, OpContext, sleep } from './context';

/** 0xC400 values (ttool UPLINK_ROUTES). */
export const UPLINK_ROUTE = { auto: 0, ntn1: 1, ntn2: 2 } as const;
export type UplinkRoute = (typeof UPLINK_ROUTE)[keyof typeof UPLINK_ROUTE];

export interface UplinkSent {
  fragments: UplinkFragment[];
  /** 0xC400 read back after the write; null when the route was left alone. */
  route: number | null;
}

/**
 * ttool `ul [--route auto|ntn1|ntn2]`. With a route: login + engmode, write
 * 0xC400, read it back (a mismatch fails), and leave it set afterwards. The
 * 0xEA71 gate is NTN1's link, so it is skipped for ntn2 and auto (which may
 * pick NTN2); 0xEA7D, which follows the selected module, still gates.
 */
export async function sendUplink(ctx: OpContext, payload: Uint8Array, raw: boolean, route: UplinkRoute | null = null): Promise<UplinkSent> {
  await login(ctx);
  let got: number | null = null;
  if (route !== null) {
    await enableEngmode(ctx);
    await ctx.client.writeSingle(ROUTE_ADDR, route, 'uplink route 0xC400');
    got = (await ctx.client.readHolding(ROUTE_ADDR, 1, 'uplink route 0xC400'))[0];
    ctx.log(`[ul] route 0xC400 = ${got}`);
    if (got !== route) throw new Error(`0xC400 mismatch: wrote ${route}, read back ${got}`);
  }
  const linkGate = route !== UPLINK_ROUTE.ntn2 && route !== UPLINK_ROUTE.auto;
  const fragments = await writeUplink(ctx.client, payload, ctx.log, raw, linkGate);
  return { fragments, route: got };
}

/**
 * Poll 0xF060 until a result appears. waitS 0 = one read. Returns the
 * message, or null when nothing arrived in time. Only the VPN firmware build
 * (server-ACK mode) writes it, worst case about 10.5 minutes after the write,
 * hence ttool's `--wait 660`; the OpenSIM build never does.
 */
export async function waitUplinkResult(ctx: OpContext, waitS: number, intervalS = 1): Promise<string | null> {
  await login(ctx);
  const deadline = Date.now() + waitS * 1000;
  for (;;) {
    checkCancelled(ctx);
    const msg = await readUplinkResult(ctx.client, ctx.log);
    if (msg) return msg;
    if (Date.now() >= deadline) return null;
    await sleep(ctx, intervalS * 1000);
  }
}

export async function fetchDownlink(ctx: OpContext): Promise<DownlinkResult> {
  await login(ctx);
  return readDownlink(ctx.client, ctx.log);
}

/** ttool `watch`: poll 0xEC60 until cancelled, handing every downlink to onDownlink. */
export async function watchDownlink(
  ctx: OpContext,
  intervalS: number,
  onDownlink: (d: DownlinkResult) => void,
): Promise<void> {
  await login(ctx);
  for (;;) {
    checkCancelled(ctx);
    const d = await readDownlink(ctx.client, ctx.log);
    if (d.lengthWords) onDownlink(d);
    await sleep(ctx, intervalS * 1000);
  }
}
