// Just enough CBOR (RFC 8949) for MCUboot's serial-recovery SMP messages.
//
// Encode: maps with text keys and uint / bstr / text / bool values, which is
// all a request carries. Decode: everything zcbor puts in a reply -- maps,
// arrays (definite or indefinite length, zcbor emits both), ints, byte and
// text strings, bools, null. Floats, tags and big numbers are refused.

export type CborValue = number | boolean | null | string | Uint8Array | CborValue[] | CborMap;
export interface CborMap {
  [key: string]: CborValue;
}

// ---- encode ---------------------------------------------------------------------

function head(major: number, n: number, out: number[]): void {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError(`CBOR length/uint out of range: ${n}`);
  const m = major << 5;
  if (n < 24) out.push(m | n);
  else if (n <= 0xff) out.push(m | 24, n);
  else if (n <= 0xffff) out.push(m | 25, n >> 8, n & 0xff);
  else out.push(m | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

function encodeInto(v: CborValue, out: number[]): void {
  if (typeof v === 'number') {
    if (v < 0) head(1, -1 - v, out);
    else head(0, v, out);
  } else if (typeof v === 'boolean') {
    out.push(v ? 0xf5 : 0xf4);
  } else if (v === null) {
    out.push(0xf6);
  } else if (typeof v === 'string') {
    const b = new TextEncoder().encode(v);
    head(3, b.length, out);
    for (const x of b) out.push(x);
  } else if (v instanceof Uint8Array) {
    head(2, v.length, out);
    for (const x of v) out.push(x);
  } else if (Array.isArray(v)) {
    head(4, v.length, out);
    for (const x of v) encodeInto(x, out);
  } else {
    const keys = Object.keys(v);
    head(5, keys.length, out);
    for (const k of keys) {
      encodeInto(k, out);
      encodeInto(v[k], out);
    }
  }
}

export function cborEncode(v: CborValue): Uint8Array {
  const out: number[] = [];
  encodeInto(v, out);
  return new Uint8Array(out);
}

// ---- decode ---------------------------------------------------------------------

export class CborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CborError';
  }
}

const BREAK = Symbol('break');

class Reader {
  pos = 0;
  constructor(private readonly b: Uint8Array) {}

  byte(): number {
    if (this.pos >= this.b.length) throw new CborError('truncated CBOR');
    return this.b[this.pos++];
  }

  bytes(n: number): Uint8Array {
    if (this.pos + n > this.b.length) throw new CborError('truncated CBOR');
    const out = this.b.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** The argument of an initial byte; -1 for indefinite length. */
  arg(info: number): number {
    if (info < 24) return info;
    if (info === 24) return this.byte();
    if (info === 25) return (this.byte() << 8) | this.byte();
    if (info === 26) return ((this.byte() << 24) | (this.byte() << 16) | (this.byte() << 8) | this.byte()) >>> 0;
    if (info === 27) {
      const hi = ((this.byte() << 24) | (this.byte() << 16) | (this.byte() << 8) | this.byte()) >>> 0;
      const lo = ((this.byte() << 24) | (this.byte() << 16) | (this.byte() << 8) | this.byte()) >>> 0;
      const n = hi * 0x100000000 + lo;
      if (!Number.isSafeInteger(n)) throw new CborError('CBOR integer too large');
      return n;
    }
    if (info === 31) return -1;
    throw new CborError(`reserved CBOR additional info ${info}`);
  }

  item(): CborValue | typeof BREAK {
    const ib = this.byte();
    const major = ib >> 5;
    const info = ib & 0x1f;
    if (ib === 0xff) return BREAK;
    switch (major) {
      case 0:
        return this.definite(info);
      case 1:
        return -1 - this.definite(info);
      case 2:
      case 3: {
        const n = this.arg(info);
        let data: Uint8Array;
        if (n >= 0) data = this.bytes(n);
        else {
          // Indefinite string: definite chunks of the same major type until break.
          const parts: Uint8Array[] = [];
          for (;;) {
            const c = this.item();
            if (c === BREAK) break;
            if (major === 2 && c instanceof Uint8Array) parts.push(c);
            else if (major === 3 && typeof c === 'string') parts.push(new TextEncoder().encode(c));
            else throw new CborError('bad string chunk');
          }
          data = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
          let o = 0;
          for (const p of parts) {
            data.set(p, o);
            o += p.length;
          }
        }
        return major === 2 ? data : new TextDecoder().decode(data);
      }
      case 4: {
        const n = this.arg(info);
        const arr: CborValue[] = [];
        for (let i = 0; n < 0 || i < n; i++) {
          const v = this.item();
          if (v === BREAK) {
            if (n >= 0) throw new CborError('unexpected break');
            break;
          }
          arr.push(v);
        }
        return arr;
      }
      case 5: {
        const n = this.arg(info);
        const map: CborMap = {};
        for (let i = 0; n < 0 || i < n; i++) {
          const k = this.item();
          if (k === BREAK) {
            if (n >= 0) throw new CborError('unexpected break');
            break;
          }
          if (typeof k !== 'string' && typeof k !== 'number') throw new CborError('unsupported CBOR map key');
          const v = this.item();
          if (v === BREAK) throw new CborError('break in place of a map value');
          map[String(k)] = v;
        }
        return map;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        throw new CborError(`unsupported CBOR simple/float 0x${ib.toString(16)}`);
      default:
        throw new CborError(`unsupported CBOR major type ${major}`);
    }
  }

  private definite(info: number): number {
    const n = this.arg(info);
    if (n < 0) throw new CborError('indefinite integer');
    return n;
  }
}

/** One complete CBOR item; trailing bytes are an error. */
export function cborDecode(data: Uint8Array): CborValue {
  const r = new Reader(data);
  const v = r.item();
  if (v === BREAK) throw new CborError('unexpected break');
  if (r.pos !== data.length) throw new CborError(`${data.length - r.pos} trailing bytes after CBOR item`);
  return v;
}
