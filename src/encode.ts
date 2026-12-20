// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * A msgpack encoder for the writers.
 *
 * A JavaScript `number` is a double, so it is always written as float 64,
 * even when its value is whole: a column of doubles stays doubles for readers
 * in every language. Integers are written from `bigint`, in the smallest
 * integer format that holds them. Strings use the shortest `str` format
 * (str 8 included, 2.1.3), `Uint8Array` is `bin`, arrays and numeric typed
 * arrays are arrays, and plain objects are maps.
 *
 * @module
 */
import { ReconError } from './errors.js';
import type { ReconMap, ReconValue } from './msgpack.js';
import type { NumericArray } from './transform.js';

/** What the writers accept as a value: a {@link ReconValue}, or a numeric typed array (written as an array of doubles). */
export type WritableValue =
  ReconValue | NumericArray | readonly WritableValue[] | { readonly [key: string]: WritableValue };

const utf8 = new TextEncoder();
const UINT64_MAX = (1n << 64n) - 1n;
const INT64_MIN = -(1n << 63n);

/** @internal Builds msgpack bytes in a growing buffer. */
export class MsgpackWriter {
  private buffer: Uint8Array;
  private view: DataView;
  length = 0;

  constructor(capacity = 256) {
    this.buffer = new Uint8Array(capacity);
    this.view = new DataView(this.buffer.buffer);
  }

  /** The bytes written so far (a view: copy it before writing more). */
  bytes(): Uint8Array {
    return this.buffer.subarray(0, this.length);
  }

  /** Forgets what was written, keeping the buffer. */
  reset(): void {
    this.length = 0;
  }

  private ensure(extra: number): void {
    if (this.length + extra <= this.buffer.length) return;
    const grown = new Uint8Array(Math.max(this.buffer.length * 2, this.length + extra));
    grown.set(this.buffer.subarray(0, this.length));
    this.buffer = grown;
    this.view = new DataView(grown.buffer);
  }

  byte(b: number): void {
    this.ensure(1);
    this.buffer[this.length++] = b;
  }

  raw(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;
  }

  uint32At(position: number, value: number): void {
    this.view.setUint32(position, value);
  }

  nil(): void {
    this.byte(0xc0);
  }

  float64(value: number): void {
    this.ensure(9);
    this.buffer[this.length] = 0xcb;
    this.view.setFloat64(this.length + 1, value);
    this.length += 9;
  }

  /** An unsigned integer as uint 64 whatever its size: 9 bytes, for offsets rewritten in place (6.1). */
  uint64(value: number): void {
    this.ensure(9);
    this.buffer[this.length] = 0xcf;
    this.view.setBigUint64(this.length + 1, BigInt(value));
    this.length += 9;
  }

  integer(value: bigint): void {
    this.ensure(9);
    const at = this.length;
    if (value >= 0n) {
      if (value > UINT64_MAX) throw new ReconError(`${value.toString()} is beyond the 64-bit range (2.2.3)`);
      if (value < 128n) {
        this.buffer[at] = Number(value);
        this.length += 1;
      } else if (value < 0x100n) {
        this.buffer[at] = 0xcc;
        this.buffer[at + 1] = Number(value);
        this.length += 2;
      } else if (value < 0x10000n) {
        this.buffer[at] = 0xcd;
        this.view.setUint16(at + 1, Number(value));
        this.length += 3;
      } else if (value < 0x100000000n) {
        this.buffer[at] = 0xce;
        this.view.setUint32(at + 1, Number(value));
        this.length += 5;
      } else {
        this.buffer[at] = 0xcf;
        this.view.setBigUint64(at + 1, value);
        this.length += 9;
      }
      return;
    }
    if (value < INT64_MIN) throw new ReconError(`${value.toString()} is beyond the 64-bit range (2.2.3)`);
    if (value >= -32n) {
      this.buffer[at] = Number(value) & 0xff;
      this.length += 1;
    } else if (value >= -0x80n) {
      this.buffer[at] = 0xd0;
      this.view.setInt8(at + 1, Number(value));
      this.length += 2;
    } else if (value >= -0x8000n) {
      this.buffer[at] = 0xd1;
      this.view.setInt16(at + 1, Number(value));
      this.length += 3;
    } else if (value >= -0x80000000n) {
      this.buffer[at] = 0xd2;
      this.view.setInt32(at + 1, Number(value));
      this.length += 5;
    } else {
      this.buffer[at] = 0xd3;
      this.view.setBigInt64(at + 1, value);
      this.length += 9;
    }
  }

  private header(
    n: number,
    fix: number,
    fixMax: number,
    c8: number | undefined,
    c16: number,
    c32: number,
  ): void {
    this.ensure(5);
    const at = this.length;
    if (n <= fixMax) {
      this.buffer[at] = fix | n;
      this.length += 1;
    } else if (c8 !== undefined && n < 0x100) {
      this.buffer[at] = c8;
      this.buffer[at + 1] = n;
      this.length += 2;
    } else if (n < 0x10000) {
      this.buffer[at] = c16;
      this.view.setUint16(at + 1, n);
      this.length += 3;
    } else if (n <= 0xffffffff) {
      this.buffer[at] = c32;
      this.view.setUint32(at + 1, n);
      this.length += 5;
    } else {
      throw new ReconError(`${String(n)} elements are more than msgpack can hold`);
    }
  }

  arrayHeader(n: number): void {
    this.header(n, 0x90, 15, undefined, 0xdc, 0xdd);
  }

  mapHeader(n: number): void {
    this.header(n, 0x80, 15, undefined, 0xde, 0xdf);
  }

  string(value: string): void {
    // At most 3 bytes per UTF-16 unit
    this.ensure(5 + value.length * 3);
    const start = this.length;
    // Guess the header size, encode after it, then move if the guess was wrong
    const guess =
      value.length * 3 < 32 ? 1 : value.length * 3 < 0x100 ? 2 : value.length * 3 < 0x10000 ? 3 : 5;
    const { written } = utf8.encodeInto(value, this.buffer.subarray(start + guess));
    const size = written < 32 ? 1 : written < 0x100 ? 2 : written < 0x10000 ? 3 : 5;
    if (size !== guess) this.buffer.copyWithin(start + size, start + guess, start + guess + written);
    this.length = start;
    this.header(written, 0xa0, 31, 0xd9, 0xda, 0xdb);
    this.length = start + size + written;
  }

  binary(value: Uint8Array): void {
    this.header(value.length, 0, -1, 0xc4, 0xc5, 0xc6);
    this.raw(value);
  }

  /** A column of doubles. */
  float64Array(values: ArrayLike<number>): void {
    this.arrayHeader(values.length);
    this.ensure(values.length * 9);
    for (let i = 0; i < values.length; i++) {
      this.buffer[this.length] = 0xcb;
      this.view.setFloat64(this.length + 1, values[i] as number);
      this.length += 9;
    }
  }

  value(value: WritableValue): void {
    if (value === null) this.nil();
    else if (value === true) this.byte(0xc3);
    else if (value === false) this.byte(0xc2);
    else if (typeof value === 'number') this.float64(value);
    else if (typeof value === 'bigint') this.integer(value);
    else if (typeof value === 'string') this.string(value);
    else if (value instanceof Uint8Array) this.binary(value);
    else if (ArrayBuffer.isView(value)) this.float64Array(value);
    else if (Array.isArray(value)) {
      this.arrayHeader(value.length);
      for (const v of value as readonly WritableValue[]) this.value(v);
    } else if (typeof value === 'object' && isPlainObject(value)) {
      this.map(value as { readonly [key: string]: WritableValue });
    } else {
      throw new ReconError(`Cannot write ${describe(value)} in a recon file`);
    }
  }

  map(map: { readonly [key: string]: WritableValue }): void {
    const keys = Object.keys(map);
    this.mapHeader(keys.length);
    for (const k of keys) {
      const v = map[k];
      if (v === undefined) throw new ReconError(`Cannot write undefined (key ${JSON.stringify(k)})`);
      this.string(k);
      this.value(v);
    }
  }
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function describe(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'object') return `a ${(value as object).constructor.name}`;
  return `a ${typeof value}`;
}

/**
 * Encodes one value as msgpack, by the rules above: numbers as float 64,
 * bigints as integers.
 *
 * @throws {@link ReconError} for values msgpack cannot hold: `undefined`,
 * functions, class instances, integers beyond 64 bits
 */
export function encode(value: WritableValue): Uint8Array {
  const writer = new MsgpackWriter();
  writer.value(value);
  return writer.bytes().slice();
}

/** @internal A metadata map, checked: a plain object. */
export function checkMetadata(metadata: ReconMap | undefined, what: string): ReconMap {
  if (metadata === undefined) return {};
  if (typeof metadata !== 'object' || Array.isArray(metadata) || !isPlainObject(metadata)) {
    throw new ReconError(`The metadata of ${what} must be a plain object`);
  }
  // Fail now rather than when the header is written
  new MsgpackWriter().map(metadata);
  return metadata;
}
