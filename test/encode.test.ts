// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { decode, encode, ReconError } from '../src/index.js';

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('encode', () => {
  it('writes every number as float 64, whole or not', () => {
    expect(hex(encode(1))).toBe('cb3ff0000000000000');
    expect(hex(encode(0.1))).toBe('cb3fb999999999999a');
    expect(decode(encode(-0))).toBe(-0);
    expect(decode(encode(NaN))).toBeNaN();
  });

  it.each([
    [0n, '00'],
    [127n, '7f'],
    [128n, 'cc80'],
    [255n, 'ccff'],
    [256n, 'cd0100'],
    [65536n, 'ce00010000'],
    [2n ** 32n, 'cf0000000100000000'],
    [2n ** 64n - 1n, 'cfffffffffffffffff'],
    [-1n, 'ff'],
    [-32n, 'e0'],
    [-33n, 'd0df'],
    [-129n, 'd1ff7f'],
    [-32769n, 'd2ffff7fff'],
    [-(2n ** 31n) - 1n, 'd3ffffffff7fffffff'],
    [-(2n ** 63n), 'd38000000000000000'],
  ])('writes the bigint %s in the smallest integer format', (n, expected) => {
    expect(hex(encode(n))).toBe(expected);
    expect(BigInt(decode(encode(n)) as number | bigint)).toBe(n);
  });

  it('refuses integers beyond 64 bits', () => {
    expect(() => encode(2n ** 64n)).toThrow(ReconError);
    expect(() => encode(-(2n ** 63n) - 1n)).toThrow(ReconError);
  });

  it.each([0, 1, 31, 32, 255, 256, 65535, 65536])(
    'writes a string of %i bytes in the shortest format',
    (n) => {
      const s = 'x'.repeat(n);
      const head = hex(encode(s).subarray(0, 5));
      const expected = n < 32 ? 'a' : n < 256 ? 'd9' : n < 65536 ? 'da' : 'db';
      expect(head.startsWith(expected === 'a' ? (0xa0 | n).toString(16) : expected)).toBe(true);
      expect(decode(encode(s))).toBe(s);
    },
  );

  it('writes multi-byte UTF-8 strings whose length estimate is off', () => {
    for (const s of [
      'é'.repeat(15),
      'é'.repeat(16),
      '€'.repeat(11),
      '😀'.repeat(8),
      'a'.repeat(10) + '€'.repeat(30),
    ]) {
      expect(decode(encode(s))).toBe(s);
    }
  });

  it('writes binary, arrays, typed arrays and maps', () => {
    expect(hex(encode(Uint8Array.of(1, 2)))).toBe('c4020102');
    expect(decode(encode([null, true, false, 'a', [1n]]))).toEqual([null, true, false, 'a', [1]]);
    expect(decode(encode(Float32Array.of(0.5, 1)))).toEqual([0.5, 1]);
    expect(decode(encode(Int32Array.of(-1)))).toEqual([-1]);
    expect(decode(encode({ a: { b: 'c' }, n: 2 }))).toEqual({ a: { b: 'c' }, n: 2 });
    expect(decode(encode(Array.from({ length: 70000 }, () => true)))).toHaveLength(70000);
    const big = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${String(i)}`, i]));
    expect(decode(encode(big))).toEqual(big);
    // __proto__ as an own key
    const odd = JSON.parse('{"__proto__": 1}') as Record<string, number>;
    expect(Object.keys(decode(encode(odd)) as object)).toEqual(['__proto__']);
  });

  it.each([
    ['undefined', [undefined]],
    ['a function', () => 1],
    ['a class instance', new Date()],
    ['a Map', new Map()],
    ['undefined in a map', { a: undefined }],
  ])('refuses %s', (_, value) => {
    expect(() => encode(value as never)).toThrow(ReconError);
  });
});
