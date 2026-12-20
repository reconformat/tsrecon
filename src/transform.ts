// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { ReconFormatError } from './errors.js';
import type { ReconValue } from './msgpack.js';

/**
 * A parsed transform (CLARIFICATIONS.md section 8): `inv`, or `aff(scale,offset)`
 * meaning `x*scale + offset`.
 */
export type Transform =
  { readonly kind: 'inv' } | { readonly kind: 'aff'; readonly scale: number; readonly offset: number };

/** A transform string that does not follow the grammar of section 8.1. */
export class InvalidTransformError extends ReconFormatError {
  /** The string as found in the file. */
  readonly transform: string;

  constructor(transform: string) {
    super(`Invalid transform ${JSON.stringify(transform)}: expected "inv" or "aff(scale,offset)"`);
    this.transform = transform;
  }
}

// 8.1, after removing spaces. Number() then parses each number the same way in every locale.
const NUMBER = String.raw`[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?`;
const AFF = new RegExp(String.raw`^aff\((${NUMBER}),(${NUMBER})\)$`);

const INV: Transform = Object.freeze({ kind: 'inv' });

/**
 * Parses a transform string. Returns `undefined` for no transform (a missing,
 * nil or empty string, 8.1.4).
 *
 * @throws {@link InvalidTransformError} for anything outside the grammar; readers
 *   should report it and return the values untransformed (8.3)
 */
export function parseTransform(text: string | null | undefined): Transform | undefined {
  if (text === null || text === undefined) return undefined;
  // 8.1.1: only U+0020 is ignored, not other whitespace
  const t = text.replaceAll(' ', '');
  if (t === '') return undefined;
  if (t === 'inv') return INV;
  const m = AFF.exec(t);
  if (m?.[1] === undefined || m[2] === undefined) throw new InvalidTransformError(text);
  return Object.freeze({ kind: 'aff', scale: Number(m[1]), offset: Number(m[2]) });
}

/** Whether a string is a valid transform (or no transform at all). */
export function isValidTransform(text: string | null | undefined): boolean {
  try {
    parseTransform(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes a transform as a string in the grammar of 8.1, for writers.
 *
 * @throws RangeError if the scale or offset is not finite (8.1.3)
 */
export function formatTransform(transform: Transform): string {
  if (transform.kind === 'inv') return 'inv';
  const { scale, offset } = transform;
  if (!Number.isFinite(scale) || !Number.isFinite(offset)) {
    throw new RangeError(
      `A transform's scale and offset must be finite, not ${String(scale)}, ${String(offset)}`,
    );
  }
  // JavaScript's shortest round-trip form ("0.1", "1e+21", "-5e-7") is within the grammar
  return `aff(${String(scale)},${String(offset)})`;
}

/**
 * Applies a transform to one value (8.2): numbers and bigints are negated or
 * scaled, booleans are negated by `inv` and left alone by `aff`, and every other
 * value is unchanged. `aff` on a bigint gives a number (double precision, 8.2.2).
 */
export function applyTransform(transform: Transform | undefined, value: ReconValue): ReconValue {
  if (transform === undefined) return value;
  switch (typeof value) {
    case 'boolean':
      return transform.kind === 'inv' ? !value : value;
    case 'number':
      return transform.kind === 'inv' ? -value : value * transform.scale + transform.offset;
    case 'bigint':
      return transform.kind === 'inv' ? -value : Number(value) * transform.scale + transform.offset;
    default:
      return value;
  }
}

/** Applies a transform to each value, returning a new array (the same array if there is no transform). */
export function applyTransformToArray(transform: Transform | undefined, values: ReconValue[]): ReconValue[] {
  if (transform === undefined) return values;
  return values.map((v) => applyTransform(transform, v));
}

/** Any array of numbers: a plain array or a numeric typed array. */
export type NumericArray =
  | readonly number[]
  | Float64Array
  | Float32Array
  | Int8Array
  | Int16Array
  | Int32Array
  | Uint8Array
  | Uint8ClampedArray
  | Uint16Array
  | Uint32Array;

/**
 * Applies a transform to numeric data, in double precision whatever the input
 * type (8.2.2). Returns a new `Float64Array`; with `inPlace`, a `Float64Array`
 * input is transformed and returned itself. Without a transform, a `Float64Array`
 * is returned as it is and anything else is copied into one.
 */
export function applyTransformToNumbers(
  transform: Transform | undefined,
  values: NumericArray,
  inPlace = false,
): Float64Array {
  const out =
    values instanceof Float64Array && (inPlace || transform === undefined)
      ? values
      : Float64Array.from(values);
  if (transform === undefined) return out;
  const n = out.length;
  if (transform.kind === 'inv') {
    for (let i = 0; i < n; i++) out[i] = -(out[i] as number);
  } else {
    const { scale, offset } = transform;
    for (let i = 0; i < n; i++) out[i] = (out[i] as number) * scale + offset;
  }
  return out;
}
