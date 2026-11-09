import { describe, expect, it } from 'vitest';
import { cborDecode, cborEncode } from '../utils/cbor';
import { buildImage } from './fakeMcuboot';
import { ImageError, loadMcuImage, parseMcuImage } from '../utils/mcuImage';
import {
  crc16Xmodem,
  encodeSmpPacket,
  frameSmpPacket,
  SMP_DEFAULT_CHUNK,
  SMP_MAX_PACKET,
  SmpLineDecoder,
} from '../utils/smp';
import { h } from './mockLink';

const ascii = (s: string) => new TextEncoder().encode(s);

describe('CBOR', () => {
  it('round-trips what SMP requests and replies carry', () => {
    const v = { image: 2, len: 275200, off: 0, data: new Uint8Array([1, 2, 3]), confirm: false, rc: -3, s: 'x', a: [1, null, true] };
    expect(cborDecode(cborEncode(v))).toEqual(v);
  });

  it('encodes the canonical short forms', () => {
    expect(cborEncode({ rc: 0 })).toEqual(h('A1 62 72 63 00'));
    expect(cborEncode(500)).toEqual(h('19 01 F4'));
    expect(cborEncode(275200)).toEqual(h('1A 00 04 33 00'));
  });

  it("decodes zcbor's indefinite-length maps and lists", () => {
    // {"images": [{"slot": 0}]} with every container indefinite
    expect(cborDecode(h('BF 66 69 6D 61 67 65 73 9F BF 64 73 6C 6F 74 00 FF FF FF'))).toEqual({ images: [{ slot: 0 }] });
  });

  it('refuses trailing bytes and truncation', () => {
    expect(() => cborDecode(h('A0 00'))).toThrow(/trailing/);
    expect(() => cborDecode(h('62 72'))).toThrow(/truncated/);
  });
});

describe('SMP framing', () => {
  it('uses CRC-16/XMODEM (crc16_itu_t, seed 0)', () => {
    expect(crc16Xmodem(ascii('123456789'))).toBe(0x31c3);
  });

  it('builds [len][header][cbor][crc] with the CRC over header + CBOR', () => {
    // image list (read, group 1, id 0, seq 7), empty map
    const p = encodeSmpPacket(0, 1, 0, 7, cborEncode({}));
    expect(Array.from(p.slice(0, 11))).toEqual([0x00, 0x0b, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x07, 0x00, 0xa0]);
    expect(crc16Xmodem(p.slice(2))).toBe(0);
  });

  it('splits into marked lines the device can hold (<= 128 B, whole base64 quanta)', () => {
    const packet = encodeSmpPacket(2, 1, 1, 0, cborEncode({ off: 512, data: new Uint8Array(SMP_DEFAULT_CHUNK).fill(0xa5) }));
    expect(packet.length).toBeLessThanOrEqual(SMP_MAX_PACKET);
    const lines: number[][] = [];
    let cur: number[] = [];
    for (const b of frameSmpPacket(packet)) {
      cur.push(b);
      if (b === 0x0a) {
        lines.push(cur);
        cur = [];
      }
    }
    expect(cur).toEqual([]);
    expect(lines.length).toBeGreaterThan(1);
    lines.forEach((l, i) => {
      expect(l.length).toBeLessThanOrEqual(128);
      expect(l.slice(0, 2)).toEqual(i === 0 ? [0x06, 0x09] : [0x04, 0x14]);
      expect((l.length - 3) % 4).toBe(0);
    });
  });

  it('decodes a reply split anywhere, skipping noise around it', () => {
    const framed = frameSmpPacket(encodeSmpPacket(3, 1, 1, 9, cborEncode({ rc: 0, off: 1024 })));
    const stream = new Uint8Array([...ascii('*** Booting MCUboot ***\r\n'), ...framed]);
    const d = new SmpLineDecoder();
    const got = [];
    for (let i = 0; i < stream.length; i += 5) got.push(...d.feed(stream.slice(i, i + 5)).messages);
    expect(got).toEqual([{ op: 3, group: 1, seq: 9, id: 1, body: { rc: 0, off: 1024 } }]);
  });

  it('reports a corrupted reply', () => {
    const framed = frameSmpPacket(encodeSmpPacket(1, 1, 0, 0, cborEncode({ rc: 0 })));
    framed[5] = framed[5] === 0x41 ? 0x42 : 0x41; // flip one base64 char
    const r = new SmpLineDecoder().feed(framed);
    expect(r.messages).toEqual([]);
    expect(r.errors.join()).toMatch(/CRC|length|CBOR/);
  });
});

describe('MCUboot image file', () => {
  it('parses version, size and the SHA-512 hash TLV, and checks the hash', async () => {
    const bytes = await buildImage(3000, [2, 1, 3, 0]);
    const img = await loadMcuImage(bytes);
    expect(img.version).toBe('2.1.3');
    expect(img.size).toBe(bytes.length);
    expect(img.hash.length).toBe(64);
    expect((await loadMcuImage(await buildImage(100, [1, 0, 0, 42]))).version).toBe('1.0.0+42');
  });

  it('refuses an unsigned binary (zephyr.bin)', () => {
    expect(() => parseMcuImage(new Uint8Array(4096).fill(0x20))).toThrow(/zephyr.signed.bin/);
  });

  it('refuses a truncated or padded file', async () => {
    const bytes = await buildImage(3000);
    expect(() => parseMcuImage(bytes.slice(0, bytes.length - 10))).toThrow(ImageError);
    const padded = new Uint8Array(bytes.length + 4);
    padded.set(bytes);
    expect(() => parseMcuImage(padded)).toThrow(/ends at/);
  });

  it('catches a corrupted body by the hash', async () => {
    const bytes = await buildImage(3000);
    bytes[100] ^= 0xff;
    await expect(loadMcuImage(bytes)).rejects.toThrow(/corrupted/);
  });

  it('refuses an image larger than the update slot', async () => {
    expect(() => parseMcuImage(new Uint8Array(0))).toThrow(ImageError);
    const big = await buildImage(0xe1000);
    expect(() => parseMcuImage(big)).toThrow(/update slot/);
  });
});
