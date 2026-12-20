// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { ReconFormatError } from './errors.js';

/**
 * A value read from a recon file. msgpack maps become plain objects, `bin`
 * becomes a `Uint8Array`, and integers become numbers, or bigints when they are
 * beyond `Number.MAX_SAFE_INTEGER` (CLARIFICATIONS.md 2.2.3).
 */
export type ReconValue = null | boolean | number | bigint | string | Uint8Array | ReconValue[] | ReconMap;

/** A msgpack map, as a plain object. */
export interface ReconMap {
  [key: string]: ReconValue;
}

// Strings that are not valid UTF-8 are decoded with replacement characters
// (CLARIFICATIONS.md 2.1.4): TextDecoder is not fatal by default.
const utf8 = new TextDecoder('utf-8');

/**
 * Reads msgpack values one after another from a byte array. Covers every
 * msgpack format except `ext`, which recon does not use and which is rejected
 * (CLARIFICATIONS.md 2.3.2). Legacy "raw" strings read as `str`.
 */
export class MsgpackReader {
  /** The position of the next byte to read. */
  pos: number;
  private readonly bytes: Uint8Array;
  private readonly view: DataView;

  constructor(bytes: Uint8Array, pos = 0) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = pos;
  }

  /** Whether every byte has been read. */
  get done(): boolean {
    return this.pos >= this.bytes.length;
  }

  /** Reads the next value. */
  read(): ReconValue {
    const b = this.u8();
    if (b <= 0x7f) return b;
    if (b >= 0xe0) return b - 0x100;
    if (b <= 0x8f) return this.map(b & 0x0f);
    if (b <= 0x9f) return this.array(b & 0x0f);
    if (b <= 0xbf) return this.str(b & 0x1f);
    switch (b) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return this.bin(this.u8());
      case 0xc5:
        return this.bin(this.u16());
      case 0xc6:
        return this.bin(this.u32());
      case 0xca:
        return this.view.getFloat32(this.advance(4));
      case 0xcb:
        return this.view.getFloat64(this.advance(8));
      case 0xcc:
        return this.u8();
      case 0xcd:
        return this.u16();
      case 0xce:
        return this.u32();
      case 0xcf:
        return int(this.view.getBigUint64(this.advance(8)));
      case 0xd0:
        return this.view.getInt8(this.advance(1));
      case 0xd1:
        return this.view.getInt16(this.advance(2));
      case 0xd2:
        return this.view.getInt32(this.advance(4));
      case 0xd3:
        return int(this.view.getBigInt64(this.advance(8)));
      case 0xd9:
        return this.str(this.u8());
      case 0xda:
        return this.str(this.u16());
      case 0xdb:
        return this.str(this.u32());
      case 0xdc:
        return this.array(this.u16());
      case 0xdd:
        return this.array(this.u32());
      case 0xde:
        return this.map(this.u16());
      case 0xdf:
        return this.map(this.u32());
      case 0xc1:
        throw this.error('the reserved msgpack byte 0xc1');
      default:
        // 0xc7-0xc9, 0xd4-0xd8: ext
        throw this.error('a msgpack ext value, which recon does not use');
    }
  }

  /**
   * Reads a map header and returns its entry count, or `undefined` if the next
   * value is not a map (the value is then left unread).
   */
  readMapHeader(): number | undefined {
    const b = this.peekByte();
    if (b >= 0x80 && b <= 0x8f) {
      this.pos++;
      return b & 0x0f;
    }
    if (b === 0xde) {
      this.pos++;
      return this.u16();
    }
    if (b === 0xdf) {
      this.pos++;
      return this.u32();
    }
    return undefined;
  }

  /**
   * Reads an array header and returns its length, or `undefined` if the next
   * value is not an array (the value is then left unread).
   */
  readArrayHeader(): number | undefined {
    const b = this.peekByte();
    if (b >= 0x90 && b <= 0x9f) {
      this.pos++;
      return b & 0x0f;
    }
    if (b === 0xdc) {
      this.pos++;
      return this.u16();
    }
    if (b === 0xdd) {
      this.pos++;
      return this.u32();
    }
    return undefined;
  }

  /** Whether the next value is nil. */
  nextIsNil(): boolean {
    return this.peekByte() === 0xc0;
  }

  /**
   * Reads the next value if it is a number a double holds exactly: a float,
   * or an integer within 2^53. Returns `undefined`, leaving the value unread,
   * for anything else, larger integers included. The fast path for numeric columns.
   */
  readNumber(): number | undefined {
    const b = this.peekByte();
    if (b <= 0x7f) {
      this.pos++;
      return b;
    }
    if (b >= 0xe0) {
      this.pos++;
      return b - 0x100;
    }
    switch (b) {
      case 0xca:
      case 0xcb:
      case 0xcc:
      case 0xcd:
      case 0xce:
      case 0xd0:
      case 0xd1:
      case 0xd2:
        return this.read() as number;
      case 0xcf:
      case 0xd3: {
        const at = this.pos;
        const value = this.read();
        if (typeof value === 'number') return value;
        this.pos = at;
        return undefined;
      }
      default:
        return undefined;
    }
  }

  /** Skips the next value without decoding it. */
  skip(): void {
    const b = this.u8();
    if (b <= 0x7f || b >= 0xe0 || (b >= 0xc0 && b <= 0xc3)) {
      if (b === 0xc1) throw this.error('the reserved msgpack byte 0xc1');
      return;
    }
    if (b <= 0x8f) {
      this.skipN(2 * (b & 0x0f));
      return;
    }
    if (b <= 0x9f) {
      this.skipN(b & 0x0f);
      return;
    }
    if (b <= 0xbf) return void this.advance(b & 0x1f);
    switch (b) {
      case 0xc4:
      case 0xd9:
        return void this.advance(this.u8());
      case 0xc5:
      case 0xda:
        return void this.advance(this.u16());
      case 0xc6:
      case 0xdb:
        return void this.advance(this.u32());
      case 0xcc:
      case 0xd0:
        return void this.advance(1);
      case 0xcd:
      case 0xd1:
        return void this.advance(2);
      case 0xca:
      case 0xce:
      case 0xd2:
        return void this.advance(4);
      case 0xcb:
      case 0xcf:
      case 0xd3:
        return void this.advance(8);
      case 0xdc: {
        this.skipN(this.u16());
        return;
      }
      case 0xdd: {
        this.skipN(this.u32());
        return;
      }
      case 0xde: {
        this.skipN(2 * this.u16());
        return;
      }
      case 0xdf: {
        this.skipN(2 * this.u32());
        return;
      }
      default:
        throw this.error('a msgpack ext value, which recon does not use');
    }
  }

  private skipN(n: number): void {
    for (let i = 0; i < n; i++) this.skip();
  }

  private peekByte(): number {
    const b = this.bytes[this.pos];
    if (b === undefined) throw this.end();
    return b;
  }

  /** Moves past n bytes and returns where they start. */
  private advance(n: number): number {
    const at = this.pos;
    if (at + n > this.bytes.length) throw this.end();
    this.pos = at + n;
    return at;
  }

  private u8(): number {
    return this.view.getUint8(this.advance(1));
  }

  private u16(): number {
    return this.view.getUint16(this.advance(2));
  }

  private u32(): number {
    return this.view.getUint32(this.advance(4));
  }

  private str(n: number): string {
    const at = this.advance(n);
    const bytes = this.bytes;
    // Short ASCII strings (most names) without TextDecoder
    if (n <= 32) {
      let s = '';
      for (let i = at; i < at + n; i++) {
        const c = bytes[i] as number;
        if (c > 0x7f) return utf8.decode(bytes.subarray(at, at + n));
        s += String.fromCharCode(c);
      }
      return s;
    }
    return utf8.decode(bytes.subarray(at, at + n));
  }

  private bin(n: number): Uint8Array {
    const at = this.advance(n);
    return this.bytes.slice(at, at + n);
  }

  private array(n: number): ReconValue[] {
    // Each element takes at least one byte: refuse impossible lengths before allocating
    if (n > this.bytes.length - this.pos) throw this.end();
    const out = new Array<ReconValue>(n);
    for (let i = 0; i < n; i++) out[i] = this.read();
    return out;
  }

  private map(n: number): ReconMap {
    if (2 * n > this.bytes.length - this.pos) throw this.end();
    const out: ReconMap = {};
    for (let i = 0; i < n; i++) {
      const key = this.read();
      const value = this.read();
      if (key === null || typeof key !== 'object') {
        setKey(out, String(key), value);
      }
      // Keys that are arrays, maps or binary have no object form: dropped
    }
    return out;
  }

  private end(): ReconFormatError {
    return new ReconFormatError(`msgpack data ends early (at byte ${String(this.pos)})`);
  }

  private error(what: string): ReconFormatError {
    return new ReconFormatError(`Found ${what} at byte ${String(this.pos - 1)}`);
  }
}

/** Sets a key, including "__proto__", as an own property. */
function setKey(map: ReconMap, key: string, value: ReconValue): void {
  if (key === '__proto__') {
    Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    map[key] = value;
  }
}

function int(n: bigint): number | bigint {
  return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
}

/**
 * Decodes one msgpack value that fills `bytes` exactly.
 *
 * @throws {@link ReconFormatError} if the data is not one complete msgpack value
 */
export function decode(bytes: Uint8Array): ReconValue {
  const reader = new MsgpackReader(bytes);
  const value = reader.read();
  if (!reader.done) {
    throw new ReconFormatError(
      `${String(bytes.length - reader.pos)} bytes follow the msgpack value (at byte ${String(reader.pos)})`,
    );
  }
  return value;
}
