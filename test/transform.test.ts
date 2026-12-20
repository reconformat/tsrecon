// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
  applyTransform,
  applyTransformToArray,
  applyTransformToNumbers,
  formatTransform,
  InvalidTransformError,
  isValidTransform,
  parseTransform,
  ReconFormatError,
  type Transform,
} from '../src/index.js';

const aff = (scale: number, offset: number): Transform => ({ kind: 'aff', scale, offset });

describe('parseTransform (CLARIFICATIONS.md 8.1)', () => {
  it.each([
    ['inv', { kind: 'inv' }],
    [' i n v ', { kind: 'inv' }],
    ['aff(2,3)', aff(2, 3)],
    ['aff( -1.5 , +0.25 )', aff(-1.5, 0.25)],
    ['aff(1.,.5)', aff(1, 0.5)],
    ['aff(1e3,-2E-2)', aff(1000, -0.02)],
    ['aff(+.5e+1,0)', aff(5, 0)],
    ['aff(0.1,0)', aff(0.1, 0)],
    ['a ff (1,2)', aff(1, 2)],
  ])('%j', (text, expected) => {
    expect(parseTransform(text)).toEqual(expected);
  });

  it.each([undefined, null, '', '   '])('%j is no transform (8.1.4)', (text) => {
    expect(parseTransform(text)).toBeUndefined();
    expect(isValidTransform(text)).toBe(true);
  });

  it.each([
    'INV',
    'neg',
    'aff(1)',
    'aff(1,2,3)',
    'aff(1;2)',
    'aff(1,2',
    'aff (1,2)x',
    'aff(1,2)inv',
    'aff(,2)',
    'aff(.,2)',
    'aff(1e,2)',
    'aff(0x10,2)',
    'aff(1_000,2)',
    'aff(inf,0)',
    'aff(nan,0)',
    'aff(Infinity,0)',
    'aff(1,2) extra',
    'aff(1,\t2)',
    'aff(1, 2)',
    'aff(1,2)\n',
    'aff(١,2)',
  ])('refuses %j', (text) => {
    expect(() => parseTransform(text)).toThrow(InvalidTransformError);
    expect(isValidTransform(text)).toBe(false);
  });

  it('says which string was invalid', () => {
    const error = (() => {
      try {
        parseTransform('scale(2)');
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(ReconFormatError);
    expect((error as InvalidTransformError).transform).toBe('scale(2)');
    expect((error as Error).message).toContain('"scale(2)"');
  });
});

describe('formatTransform', () => {
  const cases: [Transform, string][] = [
    [{ kind: 'inv' }, 'inv'],
    [aff(2, 3), 'aff(2,3)'],
    [aff(0.1, -0.5), 'aff(0.1,-0.5)'],
    [aff(1e21, 5e-7), 'aff(1e+21,5e-7)'],
  ];
  it.each(cases)('%j is %s, and parses back', (transform, text) => {
    expect(formatTransform(transform)).toBe(text);
    expect(parseTransform(text)).toEqual(transform);
  });

  it('writes -0 as 0', () => {
    expect(formatTransform(aff(-0, 0))).toBe('aff(0,0)');
  });

  it('round-trips awkward doubles exactly', () => {
    for (const x of [Math.PI, 1 / 3, Number.MAX_VALUE, Number.MIN_VALUE, -2.5e-300, 123456789.12345679]) {
      expect(parseTransform(formatTransform(aff(x, -x)))).toEqual(aff(x, -x));
    }
  });

  it('refuses non-finite numbers (8.1.3)', () => {
    expect(() => formatTransform(aff(Infinity, 0))).toThrow(RangeError);
    expect(() => formatTransform(aff(1, NaN))).toThrow(RangeError);
  });
});

describe('applyTransform (8.2)', () => {
  const inv: Transform = { kind: 'inv' };

  it('negates numbers and bigints, and nots booleans, with inv', () => {
    expect(applyTransform(inv, 2.5)).toBe(-2.5);
    expect(applyTransform(inv, 3)).toBe(-3);
    expect(applyTransform(inv, 2n ** 63n)).toBe(-(2n ** 63n));
    expect(applyTransform(inv, true)).toBe(false);
    expect(applyTransform(inv, false)).toBe(true);
  });

  it('computes x*s + o with aff, not (x + o)*s (8.2.1)', () => {
    expect(applyTransform(aff(2, 3), 5)).toBe(13);
    expect(applyTransform(aff(-1, 0.5), 0.25)).toBe(0.25);
  });

  it('works in double precision, also for bigints (8.2.2)', () => {
    expect(applyTransform(aff(0.5, 0), 2n ** 60n)).toBe(2 ** 59);
    expect(applyTransform(aff(1, 0), 2n ** 64n - 1n)).toBe(2 ** 64);
    expect(applyTransform(aff(1, 0.1), Math.fround(0.1))).toBe(Math.fround(0.1) + 0.1);
  });

  it('leaves booleans alone with aff, and other types alone with both (8.2.3)', () => {
    for (const t of [inv, aff(2, 1)]) {
      for (const v of [null, 'text', new Uint8Array([1]), [1, 2], { a: 1 }]) {
        expect(applyTransform(t, v)).toBe(v);
      }
    }
    expect(applyTransform(aff(2, 1), true)).toBe(true);
  });

  it('does nothing without a transform', () => {
    expect(applyTransform(undefined, 5)).toBe(5);
  });
});

describe('applyTransformToArray', () => {
  it('maps mixed values into a new array', () => {
    const values = [1, true, 'x', null, 2n ** 60n];
    expect(applyTransformToArray({ kind: 'inv' }, values)).toEqual([-1, false, 'x', null, -(2n ** 60n)]);
    expect(values[0]).toBe(1);
    expect(applyTransformToArray(undefined, values)).toBe(values);
  });
});

describe('applyTransformToNumbers', () => {
  it('returns double-precision results for any numeric array', () => {
    const f32 = Float32Array.of(0.1, 2);
    const out = applyTransformToNumbers(aff(1, 0.1), f32);
    expect(out).toBeInstanceOf(Float64Array);
    expect(Array.from(out)).toEqual([Math.fround(0.1) + 0.1, 2.1]);
    expect(Array.from(applyTransformToNumbers({ kind: 'inv' }, Int32Array.of(-(2 ** 31), 5)))).toEqual([
      2 ** 31,
      -5,
    ]);
    expect(Array.from(applyTransformToNumbers({ kind: 'inv' }, Uint32Array.of(2 ** 32 - 1)))).toEqual([
      -(2 ** 32 - 1),
    ]);
    expect(Array.from(applyTransformToNumbers(aff(2, 0), [1, 2]))).toEqual([2, 4]);
  });

  it('copies unless asked to work in place', () => {
    const data = Float64Array.of(1, 2);
    const copy = applyTransformToNumbers(aff(10, 0), data);
    expect(copy).not.toBe(data);
    expect(Array.from(data)).toEqual([1, 2]);
    const same = applyTransformToNumbers(aff(10, 0), data, true);
    expect(same).toBe(data);
    expect(Array.from(data)).toEqual([10, 20]);
  });

  it('returns a Float64Array as it is without a transform, and converts anything else', () => {
    const data = Float64Array.of(1);
    expect(applyTransformToNumbers(undefined, data)).toBe(data);
    const ints = Int16Array.of(3);
    const out = applyTransformToNumbers(undefined, ints);
    expect(out).toBeInstanceOf(Float64Array);
    expect(Array.from(out)).toEqual([3]);
  });
});
