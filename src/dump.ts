// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * The canonical JSON form of a recon file, as recon-spec's conformance
 * fixtures and every implementation's `recon-dump` give it
 * (recon-spec `fixtures/README.md`).
 *
 * @module
 */
import type { MeldReader } from './meld.js';
import type { ReconValue } from './msgpack.js';
import type { Wall } from './wall.js';

/** A value in canonical JSON: integers beyond 2^53 stay `bigint`s, binary becomes an array of bytes. */
export type CanonicalValue =
  null | boolean | number | bigint | string | CanonicalValue[] | { [key: string]: CanonicalValue };

function canonicalValue(value: ReconValue | Float64Array): CanonicalValue {
  if (value instanceof Float64Array || value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === 'object') {
    const out: { [key: string]: CanonicalValue } = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, {
        value: canonicalValue(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function entry(out: { [key: string]: CanonicalValue }, key: string, value: CanonicalValue): void {
  // Names such as __proto__ become own keys
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * A wall or meld as canonical JSON: its metadata, every table's variables
 * (transformed values, aliases included) and every object's fields. A meld's
 * columns are read with {@link MeldTable.columns}, so neighbouring blocks share
 * reads.
 */
export async function toCanonical(file: Wall | MeldReader): Promise<CanonicalValue> {
  const tables: { [key: string]: CanonicalValue } = {};
  for (const [name, table] of file.tables) {
    const variables: { [key: string]: CanonicalValue } = {};
    const columns = await table.columns(table.variables);
    for (const v of table.variables) {
      entry(variables, v, {
        metadata: canonicalValue(table.variableMetadata(v)),
        values: canonicalValue(columns.get(v) ?? []),
      });
    }
    entry(tables, name, { metadata: canonicalValue(table.metadata), variables });
  }
  const objects: { [key: string]: CanonicalValue } = {};
  for (const [name, object] of file.objects) {
    entry(objects, name, {
      metadata: canonicalValue(object.metadata),
      fields: canonicalValue(await object.fields()),
    });
  }
  return { format: file.format, metadata: canonicalValue(file.metadata), tables, objects };
}

function number(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return 'Infinity';
  if (n === -Infinity) return '-Infinity';
  // JSON.stringify writes -0 as 0; Python reads '-0' as the integer 0, '-0.0' as -0.0
  if (Object.is(n, -0)) return '-0.0';
  // A whole double of 2^53 or more printed as digits reads back elsewhere as an exact
  // integer, which is a different value: write it with an exponent
  if (Number.isInteger(n) && Math.abs(n) >= 2 ** 53) return n.toExponential();
  return JSON.stringify(n);
}

/**
 * Canonical JSON as text that other languages read back exactly: integers
 * beyond 2^53 as digits, whole doubles of 2^53 or more with an exponent, and
 * negative zero as `-0.0`, and non-finite numbers as `NaN`,
 * `Infinity` and `-Infinity`, as Python's `json`
 * writes and reads them.
 */
export function stringifyCanonical(value: CanonicalValue, indent = 1): string {
  const pad = (depth: number) => (indent > 0 ? '\n' + ' '.repeat(indent * depth) : '');
  const sep = indent > 0 ? ': ' : ':';
  const write = (v: CanonicalValue, depth: number): string => {
    if (v === null) return 'null';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'number') return number(v);
    if (typeof v === 'string') return JSON.stringify(v);
    if (Array.isArray(v)) {
      if (v.length === 0) return '[]';
      return `[${v.map((x) => pad(depth + 1) + write(x, depth + 1)).join(',')}${pad(depth)}]`;
    }
    const keys = Object.keys(v);
    if (keys.length === 0) return '{}';
    return `{${keys.map((k) => `${pad(depth + 1)}${JSON.stringify(k)}${sep}${write(v[k] as CanonicalValue, depth + 1)}`).join(',')}${pad(depth)}}`;
  };
  return write(value, 0);
}
