// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * What the meld and wall readers share: header map helpers, and turning a
 * decoded column into what callers get.
 *
 * @module
 * @internal
 */
import { ReconFormatError } from './errors.js';
import type { ReconMap, ReconValue } from './msgpack.js';
import type { ReadOptions } from './source.js';
import { applyTransformToArray, applyTransformToNumbers, type Transform } from './transform.js';

/** Options for reading one variable. */
export interface DataOptions extends ReadOptions {
  /**
   * `'auto'` (the default) returns a `Float64Array` when every value is a
   * number that a double holds exactly, else an array of values. `'never'`
   * always returns an array of values.
   */
  numeric?: 'auto' | 'never';
}

/** A decoded, untransformed column: numbers, or values of any type. */
export type Column = { readonly numbers: Float64Array } | { readonly values: ReconValue[] };

export function isMap(value: ReconValue | undefined): value is ReconMap {
  return (
    value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array)
  );
}

/** 3.3: absent, nil and {} are the same; anything else that is not a map is ignored too. */
export function asMap(value: ReconValue | undefined): ReconMap {
  return isMap(value) ? value : {};
}

/** A key's value, if the map has it as its own (so names like `__proto__` are safe). */
export function own(map: ReconMap, key: string): ReconValue | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/** A column as callers get it: transformed, and their own copy. */
export function present(
  transform: Transform | undefined,
  column: Column,
  numeric: 'auto' | 'never',
): Float64Array | ReconValue[] {
  if ('numbers' in column) {
    if (numeric === 'auto') {
      // A copy, transformed in place: the stored column stays as read
      return applyTransformToNumbers(transform, column.numbers.slice(), true);
    }
    return applyTransformToArray(transform, Array.from(column.numbers));
  }
  const values = applyTransformToArray(transform, column.values);
  return values === column.values ? column.values.slice() : values;
}

/** Doubles from a column as {@link present} gives it: integers converted, nil as NaN. */
export function toNumbers(name: string, data: Float64Array | ReconValue[]): Float64Array {
  if (data instanceof Float64Array) return data;
  const out = new Float64Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (typeof v === 'number') out[i] = v;
    else if (typeof v === 'bigint') out[i] = Number(v);
    else if (v === null) out[i] = NaN;
    else throw new ReconFormatError(`${name} holds ${typeof v} values, not numbers`);
  }
  return out;
}
