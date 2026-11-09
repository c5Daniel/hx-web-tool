// mcumgr SMP over MCUboot's serial-recovery console framing -- the part of
// `nrfutil mcu-manager serial` that ttool's OTA uses (image-upload,
// image-list, image-test, reset), over the same ByteLink the Modbus client
// sits on. Plain TypeScript: no React, no DOM.
//
// Wire format (mcuboot boot/boot_serial/src/boot_serial.c):
//   packet = [total len, u16 BE][SMP header 8 B][CBOR][CRC16-XMODEM, u16 BE]
//            where total len counts header + CBOR + CRC, and the CRC covers
//            header + CBOR (seed 0, so CRC over all of it including the CRC is 0).
//   line   = 2-byte marker (06 09 first line, 04 14 continuation) + base64 + '\n'
// The device keeps at most 128 bytes of a line (marker and '\n' included)
// and base64-decodes every line on its own, so a line carries a multiple of 4
// base64 characters: 124, the device's own output line length.
// SMP header: op, flags, len (CBOR bytes, BE), group (BE), seq, id. The reply
// carries op + 1 and the request's group / seq / id.

import { CborMap, CborValue, cborDecode, cborEncode } from './cbor';
import type { ByteLink } from './serialTransport';

export const SMP_OP_READ = 0;
export const SMP_OP_WRITE = 2;
export const SMP_GROUP_DEFAULT = 0;
export const SMP_GROUP_IMAGE = 1;
export const SMP_ID_IMAGE_STATE = 0;
export const SMP_ID_IMAGE_UPLOAD = 1;
export const SMP_ID_RESET = 5;

const MARK_START = [0x06, 0x09];
const MARK_CONT = [0x04, 0x14];
/** Base64 characters per line: 2 + 124 + '\n' = 127 <= BOOT_MAX_LINE_INPUT_LEN (128). */
export const SMP_LINE_B64 = 124;
/** Decoded packet limit: the device's decode buffer is BOOT_SERIAL_MAX_RECEIVE_SIZE (1024) + 1. */
export const SMP_MAX_PACKET = 1024;
/** Image data per upload request; the packet stays near half the limit. */
export const SMP_DEFAULT_CHUNK = 512;

/** mcumgr MGMT_ERR_* names. */
export const SMP_RC_NAMES: Record<number, string> = {
  1: 'EUNKNOWN',
  2: 'ENOMEM',
  3: 'EINVAL',
  4: 'ETIMEOUT',
  5: 'ENOENT',
  6: 'EBADSTATE',
  7: 'EMSGSIZE',
  8: 'ENOTSUP',
};

export class SmpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmpError';
  }
}

export class SmpTimeout extends SmpError {
  constructor(message: string) {
    super(message);
    this.name = 'SmpTimeout';
  }
}

/** The device answered with a non-zero rc. */
export class SmpRcError extends SmpError {
  constructor(
    readonly rc: number,
    what: string,
  ) {
    super(`${what}: device returned rc ${rc} (${SMP_RC_NAMES[rc] ?? 'unknown'})`);
    this.name = 'SmpRcError';
  }
}

/** CRC-16/XMODEM (poly 0x1021, not reflected): Zephyr's crc16_itu_t with seed 0. */
export function crc16Xmodem(data: Uint8Array, crc = 0): number {
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function toBase64(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** [len][header][cbor][crc], before base64. */
export function encodeSmpPacket(op: number, group: number, id: number, seq: number, cbor: Uint8Array): Uint8Array {
  const body = new Uint8Array(8 + cbor.length);
  body.set([op, 0, (cbor.length >> 8) & 0xff, cbor.length & 0xff, (group >> 8) & 0xff, group & 0xff, seq & 0xff, id], 0);
  body.set(cbor, 8);
  const crc = crc16Xmodem(body);
  const total = body.length + 2;
  const out = new Uint8Array(2 + total);
  out.set([(total >> 8) & 0xff, total & 0xff], 0);
  out.set(body, 2);
  out.set([(crc >> 8) & 0xff, crc & 0xff], 2 + body.length);
  return out;
}

/** The console lines carrying one packet, concatenated. */
export function frameSmpPacket(packet: Uint8Array): Uint8Array {
  const b64 = toBase64(packet);
  const out: number[] = [];
  for (let i = 0; i < b64.length; i += SMP_LINE_B64) {
    out.push(...(i === 0 ? MARK_START : MARK_CONT));
    for (const ch of b64.slice(i, i + SMP_LINE_B64)) out.push(ch.charCodeAt(0));
    out.push(0x0a);
  }
  return new Uint8Array(out);
}

export interface SmpMessage {
  op: number;
  group: number;
  seq: number;
  id: number;
  body: CborValue;
}

/**
 * Reassembles packets from console lines. Bytes that are not part of a
 * framed line (a boot banner, line noise, a Modbus frame on a shared bus)
 * are skipped; a packet that decodes but fails its CRC is reported.
 */
export class SmpLineDecoder {
  private line: number[] = [];
  private packet: number[] | null = null;

  feed(bytes: Uint8Array): { messages: SmpMessage[]; errors: string[] } {
    const messages: SmpMessage[] = [];
    const errors: string[] = [];
    for (const b of bytes) {
      if (b !== 0x0a) {
        if (this.line.length < 512) this.line.push(b);
        continue;
      }
      const line = this.line;
      this.line = [];
      const start = line[0] === MARK_START[0] && line[1] === MARK_START[1];
      const cont = line[0] === MARK_CONT[0] && line[1] === MARK_CONT[1];
      if (!start && !(cont && this.packet)) continue;
      let chunk: Uint8Array;
      try {
        chunk = fromBase64(String.fromCharCode(...line.slice(2)).replace(/\r$/, ''));
      } catch {
        this.packet = null;
        errors.push('bad base64 in an SMP line');
        continue;
      }
      if (start) this.packet = [];
      this.packet!.push(...chunk);
      const p = this.packet!;
      if (p.length < 2) continue;
      const total = (p[0] << 8) | p[1];
      if (p.length - 2 < total) continue;
      this.packet = null;
      if (p.length - 2 > total || total < 10) {
        errors.push(`SMP packet length mismatch (header says ${total}, got ${p.length - 2})`);
        continue;
      }
      const body = new Uint8Array(p.slice(2));
      if (crc16Xmodem(body) !== 0) {
        errors.push('SMP packet CRC mismatch');
        continue;
      }
      const cborLen = (body[2] << 8) | body[3];
      if (8 + cborLen + 2 !== body.length) {
        errors.push(`SMP header length ${cborLen} does not match the packet`);
        continue;
      }
      try {
        messages.push({
          op: body[0],
          group: (body[4] << 8) | body[5],
          seq: body[6],
          id: body[7],
          body: cborDecode(body.slice(8, 8 + cborLen)),
        });
      } catch (e) {
        errors.push(`bad CBOR in SMP reply: ${(e as Error).message}`);
      }
    }
    return { messages, errors };
  }
}

export interface SlotState {
  slot: number;
  version: string;
  hash: Uint8Array | null;
  bootable: boolean;
  pending: boolean;
  confirmed: boolean;
  active: boolean;
  permanent: boolean;
}

function asMap(v: CborValue, what: string): CborMap {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || v instanceof Uint8Array) {
    throw new SmpError(`${what}: reply is not a CBOR map`);
  }
  return v;
}

/** The rc of a reply map; a reply without one succeeded. */
function checkRc(m: CborMap, what: string): void {
  const rc = m.rc;
  if (rc === undefined || rc === 0) return;
  if (typeof rc !== 'number') throw new SmpError(`${what}: bad rc in reply`);
  throw new SmpRcError(rc, what);
}

export function parseImageList(m: CborMap): SlotState[] {
  const images = m.images;
  if (!Array.isArray(images)) throw new SmpError('image list: no "images" array in the reply');
  return images.map((x) => {
    const e = asMap(x, 'image list');
    return {
      slot: typeof e.slot === 'number' ? e.slot : -1,
      version: typeof e.version === 'string' ? e.version : '?',
      hash: e.hash instanceof Uint8Array ? e.hash : null,
      bootable: e.bootable === true,
      pending: e.pending === true,
      confirmed: e.confirmed === true,
      active: e.active === true,
      permanent: e.permanent === true,
    };
  });
}

export interface UploadOptions {
  imageNumber: number;
  chunkSize?: number;
  /** Per-request reply timeout. */
  timeoutMs?: number;
  /** Re-sends of one chunk after a lost or corrupted reply (offset-based, so a re-send is harmless). */
  retries?: number;
  /** Throws to stop between chunks. */
  checkCancelled?: () => void;
  onProgress?: (sent: number, total: number) => void;
}

export class SmpClient {
  private seq = 0;

  constructor(
    private readonly link: ByteLink,
    private readonly log: (msg: string, isError?: boolean) => void = () => {},
  ) {}

  /** One request, one reply (matched by op + 1, group, id, seq). */
  async request(op: number, group: number, id: number, body: CborMap, timeoutMs: number, what: string): Promise<CborMap> {
    const seq = this.seq;
    this.seq = (this.seq + 1) & 0xff;
    const packet = encodeSmpPacket(op, group, id, seq, cborEncode(body));
    if (packet.length > SMP_MAX_PACKET) throw new SmpError(`${what}: packet of ${packet.length} B exceeds the device's ${SMP_MAX_PACKET} B`);
    // A fresh decoder too: half a line left over from a timed-out reply would
    // otherwise swallow the marker of this one.
    this.link.flushInput();
    const decoder = new SmpLineDecoder();
    await this.link.write(frameSmpPacket(packet));

    const deadline = Date.now() + timeoutMs;
    let lastError = '';
    while (Date.now() < deadline) {
      if (!(await this.link.waitForData(deadline - Date.now()))) continue;
      const { messages, errors } = decoder.feed(this.link.takeAvailable());
      if (errors.length) lastError = errors[errors.length - 1];
      const reply = messages.find((m) => m.op === op + 1 && m.group === group && m.id === id && m.seq === seq);
      if (reply) return asMap(reply.body, what);
      if (lastError) throw new SmpError(`${what}: ${lastError}`);
    }
    throw new SmpTimeout(`${what}: no reply within ${timeoutMs} ms`);
  }

  /** image-list. */
  async imageState(timeoutMs = 3000): Promise<SlotState[]> {
    const m = await this.request(SMP_OP_READ, SMP_GROUP_IMAGE, SMP_ID_IMAGE_STATE, {}, timeoutMs, 'image list');
    checkRc(m, 'image list');
    return parseImageList(m);
  }

  /** image-test: mark the slot holding `hash` for a test boot (confirm=false). The device validates the image first. */
  async imageTest(hash: Uint8Array, timeoutMs = 10000): Promise<SlotState[]> {
    const m = await this.request(SMP_OP_WRITE, SMP_GROUP_IMAGE, SMP_ID_IMAGE_STATE, { confirm: false, hash }, timeoutMs, 'image test');
    checkRc(m, 'image test');
    return parseImageList(m);
  }

  /** reset: the device answers, then reboots 250 ms later. */
  async reset(timeoutMs = 3000): Promise<void> {
    const m = await this.request(SMP_OP_WRITE, SMP_GROUP_DEFAULT, SMP_ID_RESET, {}, timeoutMs, 'reset');
    checkRc(m, 'reset');
  }

  /**
   * image-upload. The first request carries image number and total length
   * (and restarts the device's upload state); every reply names the offset it
   * wants next, which is followed even when it is not where this side was.
   */
  async upload(data: Uint8Array, opts: UploadOptions): Promise<void> {
    const { imageNumber, chunkSize = SMP_DEFAULT_CHUNK, timeoutMs = 5000, retries = 3, checkCancelled, onProgress } = opts;
    const total = data.length;
    let off = 0;
    let stalls = 0;
    while (off < total) {
      checkCancelled?.();
      const piece = data.slice(off, Math.min(total, off + chunkSize));
      const body: CborMap = off === 0 ? { image: imageNumber, len: total, off: 0, data: piece } : { off, data: piece };
      let reply: CborMap | null = null;
      for (let attempt = 0; !reply; attempt++) {
        try {
          reply = await this.request(SMP_OP_WRITE, SMP_GROUP_IMAGE, SMP_ID_IMAGE_UPLOAD, body, timeoutMs, `upload @${off}`);
        } catch (e) {
          if (!(e instanceof SmpError) || e instanceof SmpRcError || attempt >= retries) throw e;
          this.log(`[ota] ${(e as Error).message} -- re-sending (${attempt + 1}/${retries})`, true);
          checkCancelled?.();
        }
      }
      checkRc(reply, `upload @${off}`);
      const next = reply.off;
      if (typeof next !== 'number') throw new SmpError(`upload @${off}: reply has no offset`);
      if (next > total) throw new SmpError(`upload @${off}: device asks for offset ${next}, past the ${total} B image`);
      if (next <= off) {
        if (++stalls > retries) throw new SmpError(`upload: device keeps asking for offset ${next}, no progress`);
      } else {
        stalls = 0;
      }
      off = next;
      onProgress?.(off, total);
    }
  }
}
