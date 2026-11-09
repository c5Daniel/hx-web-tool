// MCUboot image file (zephyr.signed.bin) parser. The OTA op checks a file
// here before anything is sent: a wrong file (zephyr.bin, a hex, a truncated
// download) is refused locally instead of after minutes of upload.
//
// Layout (bootutil/image.h): 32-byte header padded to hdr_size, the image
// body (img_size), the protected TLV area (protect_tlv_size, starts with its
// own 0x6908 info header) and the TLV area (0x6907 info, tlv_tot includes the
// 4-byte info). The hash TLV covers header + body + protected TLVs, and is
// what MCUboot's image list reports for a slot, so it doubles as the id the
// upload is verified and marked for test boot by.

import { MCUBOOT_SLOT_SIZE } from './registers';

export const IMAGE_MAGIC = 0x96f3b83d;
const IMAGE_HEADER_SIZE = 32;
const TLV_INFO_MAGIC = 0x6907;
const TLV_PROT_INFO_MAGIC = 0x6908;
const TLV_SHA256 = 0x10;
const TLV_SHA384 = 0x11;
const TLV_SHA512 = 0x12;
/** RSA2048-PSS, ECDSA, RSA3072-PSS, ED25519. */
const SIGNATURE_TLVS = new Set([0x20, 0x22, 0x23, 0x24]);
const IMAGE_F_ENCRYPTED = 0x0000000c;
/** The device's MCUboot is built with SHA-512 (BOOT_IMG_HASH_ALG_SHA512): a 64-byte image hash. */
export const DEVICE_HASH_LEN = 64;

export interface McuImage {
  bytes: Uint8Array;
  size: number;
  /** "major.minor.revision" plus "+build" when the build number is not 0. */
  version: string;
  hash: Uint8Array;
  hashHex: string;
}

export class ImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageError';
  }
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function imageVersionString(major: number, minor: number, revision: number, build: number): string {
  return `${major}.${minor}.${revision}${build ? `+${build}` : ''}`;
}

/** Structure only, no hashing: header, sizes, TLVs. */
export function parseMcuImage(bytes: Uint8Array): McuImage {
  if (bytes.length < IMAGE_HEADER_SIZE) throw new ImageError(`file too short for an MCUboot image (${bytes.length} B)`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== IMAGE_MAGIC) {
    throw new ImageError(
      `not a signed MCUboot image (magic 0x${magic.toString(16).padStart(8, '0')}, expected 0x${IMAGE_MAGIC.toString(16)}); ` +
        'upload zephyr.signed.bin, not zephyr.bin or merged.hex',
    );
  }
  const hdrSize = dv.getUint16(8, true);
  const protSize = dv.getUint16(10, true);
  const imgSize = dv.getUint32(12, true);
  const flags = dv.getUint32(16, true);
  const version = imageVersionString(dv.getUint8(20), dv.getUint8(21), dv.getUint16(22, true), dv.getUint32(24, true));
  if (hdrSize < IMAGE_HEADER_SIZE) throw new ImageError(`bad header size ${hdrSize}`);
  if (flags & IMAGE_F_ENCRYPTED) throw new ImageError('encrypted images are not supported by this device');

  const end = (what: string, off: number) => {
    if (off > bytes.length) throw new ImageError(`file truncated in the ${what} (needs ${off} B, has ${bytes.length} B)`);
  };
  const protOff = hdrSize + imgSize;
  end('image body', protOff);
  const tlvs: Array<{ type: number; value: Uint8Array }> = [];
  const readArea = (off: number, wantMagic: number, what: string): number => {
    end(what, off + 4);
    const m = dv.getUint16(off, true);
    if (m !== wantMagic) throw new ImageError(`bad ${what} magic 0x${m.toString(16)} at 0x${off.toString(16)}`);
    const tot = dv.getUint16(off + 2, true);
    end(what, off + tot);
    for (let p = off + 4; p < off + tot; ) {
      end(what, p + 4);
      const type = dv.getUint16(p, true);
      const len = dv.getUint16(p + 2, true);
      end(what, p + 4 + len);
      tlvs.push({ type, value: bytes.slice(p + 4, p + 4 + len) });
      p += 4 + len;
    }
    return tot;
  };
  if (protSize) {
    const tot = readArea(protOff, TLV_PROT_INFO_MAGIC, 'protected TLV area');
    if (tot !== protSize) throw new ImageError(`protected TLV size ${tot} does not match the header (${protSize})`);
  }
  const tlvOff = protOff + protSize;
  const total = tlvOff + readArea(tlvOff, TLV_INFO_MAGIC, 'TLV area');
  if (total !== bytes.length) {
    throw new ImageError(`file is ${bytes.length} B but the image ends at ${total} B -- not a single signed image`);
  }
  if (bytes.length > MCUBOOT_SLOT_SIZE) {
    throw new ImageError(`image is ${bytes.length} B, larger than the ${MCUBOOT_SLOT_SIZE} B update slot`);
  }

  const hashTlv = tlvs.find((t) => t.type === TLV_SHA512);
  if (!hashTlv) {
    const other = tlvs.find((t) => t.type === TLV_SHA256 || t.type === TLV_SHA384);
    throw new ImageError(
      other
        ? 'image is hashed with SHA-256/384, but this device\'s MCUboot uses SHA-512 -- built for another bootloader?'
        : 'image has no hash TLV',
    );
  }
  if (hashTlv.value.length !== DEVICE_HASH_LEN) throw new ImageError(`bad SHA-512 TLV length ${hashTlv.value.length}`);
  if (!tlvs.some((t) => SIGNATURE_TLVS.has(t.type))) throw new ImageError('image is not signed (no signature TLV)');

  return { bytes, size: bytes.length, version, hash: hashTlv.value, hashHex: toHex(hashTlv.value) };
}

/**
 * Parse, then recompute the SHA-512 over header + body + protected TLVs and
 * compare it with the hash TLV: a corrupted copy is caught before upload.
 * The signature itself is the device's job (it holds the key).
 */
export async function loadMcuImage(bytes: Uint8Array): Promise<McuImage> {
  const img = parseMcuImage(bytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const covered = dv.getUint16(8, true) + dv.getUint32(12, true) + dv.getUint16(10, true);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = new Uint8Array(await subtle.digest('SHA-512', bytes.slice(0, covered)));
    if (toHex(digest) !== img.hashHex) throw new ImageError('image hash does not match its contents -- the file is corrupted');
  }
  return img;
}
