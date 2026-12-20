// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { decode, MsgpackReader, ReconFormatError } from '../src/index.js';

/** Builds bytes from numbers, byte arrays and strings (as UTF-8). */
function b(...parts: (number | number[] | string | Uint8Array)[]): Uint8Array {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === 'number') out.push(p);
    else if (typeof p === 'string') out.push(...new TextEncoder().encode(p));
    else out.push(...p);
  }
  return new Uint8Array(out);
}

function be(n: number | bigint, bytes: number): number[] {
  let v = BigInt.asUintN(bytes * 8, BigInt(n));
  const out = new Array<number>(bytes);
  for (let i = bytes - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

describe('decode: integers (CLARIFICATIONS.md 2.2.3)', () => {
  it.each([
    [b(0x00), 0],
    [b(0x7f), 127],
    [b(0xe0), -32],
    [b(0xff), -1],
    [b(0xcc, 0xff), 255],
    [b(0xcd, be(65535, 2)), 65535],
    [b(0xce, be(4294967295, 4)), 4294967295],
    [b(0xd0, 0x80), -128],
    [b(0xd1, be(-32768, 2)), -32768],
    [b(0xd2, be(-2147483648, 4)), -2147483648],
    [b(0xcf, be(2 ** 53 - 1, 8)), 2 ** 53 - 1],
    [b(0xd3, be(-(2 ** 53 - 1), 8)), -(2 ** 53 - 1)],
    [b(0xcf, be(5, 8)), 5],
  ])('%o is %d', (bytes, value) => {
    expect(decode(bytes)).toBe(value);
  });

  it('keeps integers beyond 2^53 exact, as bigints', () => {
    expect(decode(b(0xcf, be(2n ** 53n, 8)))).toBe(2n ** 53n);
    expect(decode(b(0xcf, be(2n ** 64n - 1n, 8)))).toBe(2n ** 64n - 1n);
    expect(decode(b(0xd3, be(-(2n ** 63n), 8)))).toBe(-(2n ** 63n));
    expect(decode(b(0xd3, be(-(2n ** 53n) - 1n, 8)))).toBe(-(2n ** 53n) - 1n);
  });
});

describe('decode: other types', () => {
  it('reads float 32 and float 64 (2.2.1)', () => {
    const f32 = new Uint8Array(5);
    f32[0] = 0xca;
    new DataView(f32.buffer).setFloat32(1, 0.1);
    expect(decode(f32)).toBe(Math.fround(0.1));
    const f64 = new Uint8Array(9);
    f64[0] = 0xcb;
    new DataView(f64.buffer).setFloat64(1, 0.1);
    expect(decode(f64)).toBe(0.1);
  });

  it('reads nil, booleans and binary', () => {
    expect(decode(b(0xc0))).toBeNull();
    expect(decode(b(0xc2))).toBe(false);
    expect(decode(b(0xc3))).toBe(true);
    expect(decode(b(0xc4, 3, [1, 2, 255]))).toEqual(new Uint8Array([1, 2, 255]));
    expect(decode(b(0xc5, be(0, 2)))).toEqual(new Uint8Array(0));
    expect(decode(b(0xc6, be(1, 4), 9))).toEqual(new Uint8Array([9]));
  });

  it('reads every str format, legacy raw included (2.1.2, 2.1.3)', () => {
    expect(decode(b(0xa3, 'abc'))).toBe('abc');
    expect(decode(b(0xd9, 5, 'héé'))).toBe('héé');
    expect(decode(b(0xda, be(3, 2), 'xyz'))).toBe('xyz');
    expect(decode(b(0xdb, be(4, 4), 'Ω=1'))).toBe('Ω=1');
    const long = 'x'.repeat(300) + 'é';
    const bytes = new TextEncoder().encode(long);
    expect(decode(b(0xda, be(bytes.length, 2), bytes))).toBe(long);
  });

  it('decodes invalid UTF-8 with replacement characters rather than failing (2.1.4)', () => {
    expect(decode(b(0xa3, [0x61, 0xff, 0x62]))).toBe('a�b');
    expect(decode(b(0xa2, [0xc3, 0x28]))).toBe('�(');
  });

  it('reads arrays and maps of mixed, nested values (2.3.1)', () => {
    expect(decode(b(0x93, 0x01, 0xa1, 'a', 0x91, 0xc0))).toEqual([1, 'a', [null]]);
    expect(decode(b(0xdc, be(2, 2), 0xc3, 0xc2))).toEqual([true, false]);
    expect(decode(b(0xdd, be(0, 4)))).toEqual([]);
    expect(decode(b(0x82, 0xa1, 'k', 0x80, 0xa1, 'l', 0x90))).toEqual({ k: {}, l: [] });
    expect(decode(b(0xde, be(1, 2), 0xa1, 'a', 0x01))).toEqual({ a: 1 });
    expect(decode(b(0xdf, be(1, 4), 0xa1, 'a', 0x02))).toEqual({ a: 2 });
  });

  it('keeps a "__proto__" key as an ordinary key', () => {
    const value = decode(b(0x81, 0xa9, '__proto__', 0x01)) as Record<string, unknown>;
    expect(Object.keys(value)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(value, '__proto__')?.value).toBe(1);
  });

  it('turns number and boolean keys into strings, and drops keys with no object form', () => {
    expect(decode(b(0x83, 0x01, 0xa1, 'a', 0xc3, 0x02, 0x90, 0x03))).toEqual({ '1': 'a', true: 2 });
  });
});

describe('decode: errors', () => {
  it.each([
    ['truncated data', b(0xcd, 0x01)],
    ['a truncated string', b(0xa5, 'ab')],
    ['an impossible array length', b(0xdd, be(1_000_000, 4), 1)],
    ['an impossible map length', b(0xdf, be(1_000_000, 4), 1)],
    ['empty data', b()],
    ['the reserved byte', b(0xc1)],
    ['ext (2.3.2)', b(0xd4, 1, 2)],
    ['bytes after the value', b(0x01, 0x02)],
  ])('refuses %s', (_, bytes) => {
    expect(() => decode(bytes)).toThrow(ReconFormatError);
  });
});

describe('MsgpackReader', () => {
  it('reads values in sequence, from an offset', () => {
    const r = new MsgpackReader(b(0xff, 0x01, 0xa1, 'x', 0xc0), 1);
    expect(r.read()).toBe(1);
    expect(r.read()).toBe('x');
    expect(r.nextIsNil()).toBe(true);
    expect(r.read()).toBeNull();
    expect(r.done).toBe(true);
  });

  it('reads headers, leaving other values unread', () => {
    const r = new MsgpackReader(b(0x92, 0x81, 0xa1, 'a', 0x01, 0xde, be(0, 2), 0x05));
    expect(r.readMapHeader()).toBeUndefined();
    expect(r.readArrayHeader()).toBe(2);
    expect(r.readArrayHeader()).toBeUndefined();
    expect(r.readMapHeader()).toBe(1);
    expect(r.read()).toBe('a');
    expect(r.read()).toBe(1);
    expect(r.readMapHeader()).toBe(0);
    expect(r.read()).toBe(5);
  });

  it('reads numbers a double holds exactly, and nothing else', () => {
    const f = new Uint8Array(5);
    f[0] = 0xca;
    new DataView(f.buffer).setFloat32(1, 1.5);
    const r = new MsgpackReader(
      b(0x05, 0xf0, 0xd1, be(-300, 2), f, 0xcf, be(2 ** 53 - 1, 8), 0xd3, be(2n ** 60n, 8), 0xc0, 0xa1, 'a'),
    );
    expect([r.readNumber(), r.readNumber(), r.readNumber(), r.readNumber(), r.readNumber()]).toEqual([
      5,
      -16,
      -300,
      1.5,
      2 ** 53 - 1,
    ]);
    // 2^60 is not exact as a double: left unread, for read() to give a bigint
    expect(r.readNumber()).toBeUndefined();
    expect(r.read()).toBe(2n ** 60n);
    expect(r.readNumber()).toBeUndefined();
    expect(r.read()).toBeNull();
    expect(r.readNumber()).toBeUndefined();
    expect(r.read()).toBe('a');
  });

  it('skips every kind of value', () => {
    const values = [
      b(0x05),
      b(0xe0),
      b(0xc0),
      b(0xc3),
      b(0xcc, 1),
      b(0xcd, 1, 2),
      b(0xce, 1, 2, 3, 4),
      b(0xcf, be(1, 8)),
      b(0xd0, 1),
      b(0xd1, 1, 2),
      b(0xd2, 1, 2, 3, 4),
      b(0xd3, be(1, 8)),
      b(0xca, 0, 0, 0, 0),
      b(0xcb, be(0, 8)),
      b(0xa2, 'ab'),
      b(0xd9, 1, 'a'),
      b(0xda, be(1, 2), 'a'),
      b(0xdb, be(1, 4), 'a'),
      b(0xc4, 1, 0),
      b(0xc5, be(1, 2), 0),
      b(0xc6, be(1, 4), 0),
      b(0x92, 0x01, 0x91, 0x02),
      b(0xdc, be(1, 2), 0x01),
      b(0xdd, be(1, 4), 0x01),
      b(0x81, 0xa1, 'a', 0x82, 0x01, 0x02, 0x03, 0x04),
      b(0xde, be(1, 2), 0x01, 0x02),
      b(0xdf, be(1, 4), 0x01, 0x02),
    ];
    const all = b(...values.map((v) => Array.from(v)), 0x2a);
    const r = new MsgpackReader(all);
    for (const v of values) {
      const start = r.pos;
      r.skip();
      expect(r.pos - start).toBe(v.length);
    }
    expect(r.read()).toBe(42);
    expect(() => {
      new MsgpackReader(b(0xc1)).skip();
    }).toThrow(ReconFormatError);
    expect(() => {
      new MsgpackReader(b(0xd4, 1, 2)).skip();
    }).toThrow(ReconFormatError);
  });
});
