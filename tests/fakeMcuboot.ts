// A simulated gateway for the OTA flow: a minimal Modbus slave while the app
// runs, and MCUboot serial recovery (boot_serial.c behaviour) after 0xD000.
// The SMP request side is parsed the way the C code does it -- line by line,
// each line base64-decoded on its own, at most 128 bytes per line -- so a
// framing mistake in utils/smp.ts fails here instead of on the bench.

import { appendCrc, crc16, hexDump } from '../utils/modbusRtu';
import { cborDecode, cborEncode, CborMap } from '../utils/cbor';
import { parseMcuImage } from '../utils/mcuImage';
import { crc16Xmodem, encodeSmpPacket, frameSmpPacket } from '../utils/smp';
import type { ByteLink } from '../utils/serialTransport';

export interface FakeOptions {
  /** 0xEA6B before / after the update, as 4 ASCII chars. */
  oldVersion?: string;
  newVersion?: string;
  sn?: string;
  unit?: number;
  /** Start in serial recovery (as after a failed earlier attempt). */
  inRecovery?: boolean;
  /** Upload offsets whose first reply is lost. */
  dropReplyAt?: number[];
  /** Answer the first upload at this offset with rc 0 and this offset instead (what MCUboot does on a jump). */
  redirectAt?: { at: number; to: number };
  /** The uploaded image fails validation (wrong key): slot 1 is not listed. */
  rejectSignature?: boolean;
}

const enc = new TextEncoder();

function words(text: string, n: number): number[] {
  const b = new Uint8Array(n * 2);
  b.set(enc.encode(text).slice(0, n * 2));
  const out: number[] = [];
  for (let i = 0; i < b.length; i += 2) out.push((b[i] << 8) | b[i + 1]);
  return out;
}

export class FakeGateway implements ByteLink {
  mode: 'app' | 'recovery';
  /** Every write, hex. */
  readonly written: string[] = [];
  /** Modbus writes the app received: [address, first value]. */
  readonly modbusWrites: Array<[number, number]> = [];
  readonly broadcasts: string[] = [];
  readonly smpOps: string[] = [];
  received = new Uint8Array(0);
  resets = 0;
  pending = false;
  maxLine = 0;

  private buffer = new Uint8Array(0);
  private waiters: Array<() => void> = [];
  private regs = new Map<number, number>();
  private line: number[] = [];
  private dec: number[] = [];
  private curOff = 0;
  private imgSize = 0;
  private dropped = new Set<number>();
  private redirected = false;
  private slot0Hash = new Uint8Array(64).fill(0x11);

  constructor(private readonly opt: FakeOptions = {}) {
    this.mode = opt.inRecovery ? 'recovery' : 'app';
    this.setVersion(opt.oldVersion ?? '1.99');
    words(opt.sn ?? 'SN0001', 6).forEach((w, i) => this.regs.set(0xea60 + i, w));
    this.regs.set(0xea6f, opt.unit ?? 1);
  }

  private setVersion(v: string) {
    words(v, 2).forEach((w, i) => this.regs.set(0xea6b + i, w));
  }

  // ---- ByteLink ----------------------------------------------------------------------

  async write(data: Uint8Array): Promise<void> {
    this.written.push(hexDump(data));
    if (data[0] === 0x06 || data[0] === 0x04) this.smpBytes(data);
    else this.modbus(data);
  }

  flushInput(): void {
    this.buffer = new Uint8Array(0);
  }

  takeAvailable(): Uint8Array {
    const out = this.buffer;
    this.buffer = new Uint8Array(0);
    return out;
  }

  waitForData(timeoutMs: number): Promise<boolean> {
    if (this.buffer.length) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== wake);
        resolve(this.buffer.length > 0);
      }, Math.max(0, timeoutMs));
      const wake = () => {
        clearTimeout(t);
        resolve(true);
      };
      this.waiters.push(wake);
    });
  }

  private reply(b: Uint8Array): void {
    setTimeout(() => {
      const m = new Uint8Array(this.buffer.length + b.length);
      m.set(this.buffer);
      m.set(b, this.buffer.length);
      this.buffer = m;
      const ws = this.waiters;
      this.waiters = [];
      ws.forEach((w) => w());
    }, 1);
  }

  // ---- Modbus (app) ------------------------------------------------------------------

  private modbus(f: Uint8Array): void {
    const crc = crc16(f.subarray(0, f.length - 2));
    if ((f[f.length - 2] | (f[f.length - 1] << 8)) !== crc) throw new Error(`bad Modbus CRC ${hexDump(f)}`);
    const [unit, fc] = f;
    const addr = (f[2] << 8) | f[3];
    const val = (f[4] << 8) | f[5];
    if (unit === 0) {
      // On the bus for the other stations, whatever mode this one is in.
      this.broadcasts.push(hexDump(f));
      return;
    }
    if (this.mode !== 'app') return; // MCUboot ignores it
    if (fc === 0x04) {
      const out = [unit, fc, val * 2];
      for (let i = 0; i < val; i++) {
        const w = this.regs.get(addr + i) ?? 0;
        out.push(w >> 8, w & 0xff);
      }
      this.reply(appendCrc(new Uint8Array(out)));
    } else if (fc === 0x06) {
      this.modbusWrites.push([addr, val]);
      this.reply(f.slice());
      if (addr === 0xd000 && val === 0xaa55) setTimeout(() => (this.mode = 'recovery'), 2);
    } else if (fc === 0x10) {
      this.modbusWrites.push([addr, (f[7] << 8) | f[8]]);
      this.reply(appendCrc(f.slice(0, 6)));
    }
  }

  // ---- MCUboot serial recovery ---------------------------------------------------------

  private smpBytes(data: Uint8Array): void {
    for (const b of data) {
      if (b !== 0x0a) {
        this.line.push(b);
        continue;
      }
      const line = this.line;
      this.line = [];
      this.maxLine = Math.max(this.maxLine, line.length + 1);
      if (line.length + 1 > 128) throw new Error(`SMP line of ${line.length + 1} B exceeds the 128-B line buffer`);
      const start = line[0] === 0x06 && line[1] === 0x09;
      const cont = line[0] === 0x04 && line[1] === 0x14;
      if (!start && !cont) continue;
      const b64 = String.fromCharCode(...line.slice(2));
      if (b64.length % 4) throw new Error('SMP line is not a whole number of base64 quanta');
      if (start) this.dec = [];
      for (const c of atob(b64)) this.dec.push(c.charCodeAt(0));
      if (this.dec.length > 1025) throw new Error('SMP packet exceeds the 1025-B decode buffer');
      if (this.dec.length < 2) continue;
      const len = (this.dec[0] << 8) | this.dec[1];
      if (len !== this.dec.length - 2) continue;
      const pkt = new Uint8Array(this.dec.slice(2));
      if (crc16Xmodem(pkt) !== 0) throw new Error('SMP request CRC mismatch');
      if (this.mode === 'recovery') this.smpPacket(pkt.slice(0, pkt.length - 2));
    }
  }

  private smpPacket(p: Uint8Array): void {
    const op = p[0];
    const nhLen = (p[2] << 8) | p[3];
    const group = (p[4] << 8) | p[5];
    const seq = p[6];
    const id = p[7];
    if (nhLen !== p.length - 8) throw new Error('SMP nh_len does not match the CBOR');
    const req = cborDecode(p.slice(8)) as CborMap;
    let rsp: CborMap | null;
    if (group === 1 && id === 0 && op === 0) rsp = this.list();
    else if (group === 1 && id === 0 && op === 2) rsp = this.test(req);
    else if (group === 1 && id === 1 && op === 2) rsp = this.upload(req);
    else if (group === 0 && id === 5 && op === 2) {
      rsp = { rc: 0 };
      setTimeout(() => this.reboot(), 5);
    } else rsp = { rc: 8 };
    this.smpOps.push(`${op}/${group}/${id}`);
    if (rsp) this.reply(frameSmpPacket(encodeSmpPacket(op + 1, group, id, seq, cborEncode(rsp))));
  }

  private slot1(): { version: string; hash: Uint8Array } | null {
    if (this.opt.rejectSignature || this.imgSize === 0 || this.curOff !== this.imgSize) return null;
    try {
      const img = parseMcuImage(this.received.slice(0, this.imgSize));
      return { version: img.version, hash: img.hash };
    } catch {
      return null;
    }
  }

  private list(): CborMap {
    const images: CborMap[] = [{ slot: 0, version: '1.99.0', hash: this.slot0Hash, bootable: true, confirmed: true, active: true }];
    const s1 = this.slot1();
    if (s1) images.push({ slot: 1, version: s1.version, hash: s1.hash, bootable: true, ...(this.pending ? { pending: true } : {}) });
    return { images };
  }

  private test(req: CborMap): CborMap {
    const s1 = this.slot1();
    const h = req.hash as Uint8Array;
    if (req.confirm !== false || !(h instanceof Uint8Array) || h.length !== 64) return { rc: 3 };
    if (!s1 || hexDump(s1.hash) !== hexDump(h)) return { rc: 5 };
    this.pending = true;
    return this.list();
  }

  private upload(req: CborMap): CborMap | null {
    const off = req.off as number;
    const data = req.data as Uint8Array;
    if (typeof off !== 'number' || !(data instanceof Uint8Array)) return { rc: 3 };
    if (off === 0) {
      if (req.image !== 2) throw new Error(`upload went to image ${String(req.image)}, not 2 (secondary slot)`);
      this.imgSize = req.len as number;
      this.curOff = 0;
      this.received = new Uint8Array(this.imgSize);
    } else if (off !== this.curOff) {
      return { rc: 0, off: this.curOff };
    }
    const r = this.opt.redirectAt;
    if (r && off === r.at && !this.redirected) {
      this.redirected = true;
      this.curOff = r.to;
      return { rc: 0, off: r.to };
    }
    this.received.set(data, off);
    this.curOff = off + data.length;
    if (this.opt.dropReplyAt?.includes(off) && !this.dropped.has(off)) {
      this.dropped.add(off);
      return null; // written, but the reply is lost
    }
    return { rc: 0, off: this.curOff };
  }

  private reboot(): void {
    this.resets++;
    if (this.pending) this.setVersion(this.opt.newVersion ?? '2.00');
    this.pending = false;
    this.mode = 'app';
  }
}

/** A synthetic signed image: header, body, SHA-512 TLV over header + body, a dummy ED25519 TLV. */
export async function buildImage(bodyLen: number, ver: [number, number, number, number] = [2, 0, 0, 0]): Promise<Uint8Array> {
  const hdrSize = 32;
  const tlvTot = 4 + (4 + 64) + (4 + 64);
  const out = new Uint8Array(hdrSize + bodyLen + tlvTot);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x96f3b83d, true);
  dv.setUint16(8, hdrSize, true);
  dv.setUint16(10, 0, true);
  dv.setUint32(12, bodyLen, true);
  dv.setUint8(20, ver[0]);
  dv.setUint8(21, ver[1]);
  dv.setUint16(22, ver[2], true);
  dv.setUint32(24, ver[3], true);
  for (let i = 0; i < bodyLen; i++) out[hdrSize + i] = (i * 7 + 3) & 0xff;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-512', out.slice(0, hdrSize + bodyLen)));
  let p = hdrSize + bodyLen;
  dv.setUint16(p, 0x6907, true);
  dv.setUint16(p + 2, tlvTot, true);
  dv.setUint16(p + 4, 0x12, true);
  dv.setUint16(p + 6, 64, true);
  out.set(hash, p + 8);
  p += 8 + 64;
  dv.setUint16(p, 0x24, true);
  dv.setUint16(p + 2, 64, true);
  out.fill(0xee, p + 4, p + 68);
  return out;
}
