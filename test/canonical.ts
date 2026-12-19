/**
 * The conformance fixtures' canonical JSON (test/fixtures/README.md) and the
 * comparison of recon-spec's tools/compare.py, shared by the Node and browser
 * conformance tests.
 */
import type { MeldReader, ReconValue, Wall } from '../src/index.js';

/** One entry of test/fixtures/index.json. */
export interface Fixture {
  name: string;
  file: string;
  expected?: string;
  checks?: string;
  truncated?: boolean;
  corrupt?: boolean;
  error?: boolean;
}

export type Json = null | boolean | number | bigint | string | Json[] | { [key: string]: Json };

/** JSON.parse, keeping integers beyond 2^53 exact as bigints. */
export function parseJson(text: string): Json {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value) &&
      context?.source !== undefined &&
      /^-?\d+$/.test(context.source)
    ) {
      return BigInt(context.source);
    }
    return value;
  }) as Json;
}

function toJson(value: ReconValue | Float64Array): Json {
  if (value instanceof Float64Array) return Array.from(value);
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map(toJson);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJson(v)]));
  }
  return value;
}

/** A meld file as canonical JSON. */
export async function canonicalMeld(meld: MeldReader): Promise<Json> {
  const tables: Record<string, Json> = {};
  for (const [name, table] of meld.tables) {
    const variables: Record<string, Json> = {};
    const columns = await table.columns(table.variables);
    for (const v of table.variables) {
      variables[v] = {
        metadata: toJson(table.variableMetadata(v)),
        values: toJson(columns.get(v) ?? []),
      };
    }
    tables[name] = { metadata: toJson(table.metadata), variables };
  }
  const objects: Record<string, Json> = {};
  for (const [name, object] of meld.objects) {
    objects[name] = { metadata: toJson(object.metadata), fields: toJson(await object.fields()) };
  }
  return { format: 'meld', metadata: toJson(meld.metadata), tables, objects };
}

/** A wall file as canonical JSON. */
export function canonicalWall(wall: Wall): Json {
  const tables: Record<string, Json> = {};
  for (const [name, table] of wall.tables) {
    const variables: Record<string, Json> = {};
    const columns = table.columns(table.variables);
    for (const v of table.variables) {
      variables[v] = {
        metadata: toJson(table.variableMetadata(v)),
        values: toJson(columns.get(v) ?? []),
      };
    }
    tables[name] = { metadata: toJson(table.metadata), variables };
  }
  const objects: Record<string, Json> = {};
  for (const [name, object] of wall.objects) {
    objects[name] = { metadata: toJson(object.metadata), fields: toJson(object.fields()) };
  }
  return { format: 'wall', metadata: toJson(wall.metadata), tables, objects };
}

const show = (x: Json): string =>
  JSON.stringify(x, (_k, v: unknown) => (typeof v === 'bigint' ? `${v.toString()}n` : v));

const isNumber = (x: Json): x is number | bigint => typeof x === 'number' || typeof x === 'bigint';

function numbersEqual(a: number | bigint, b: number | bigint): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b || (Number.isNaN(a) && Number.isNaN(b));
  const [n, big] = typeof a === 'bigint' ? [b, a] : [a, b as bigint];
  if (typeof n === 'bigint') return n === big;
  return Number.isInteger(n) && BigInt(n) === big;
}

/** Differences between expected and actual canonical JSON (empty when they match). */
export function compare(expected: Json, actual: Json, path = '$', out: string[] = []): string[] {
  if (out.length > 20) return out;
  if (isNumber(expected) && isNumber(actual)) {
    if (!numbersEqual(expected, actual))
      out.push(`${path}: expected ${String(expected)}, got ${String(actual)}`);
  } else if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      out.push(`${path}: expected ${String(expected.length)} items, got ${String(actual.length)}`);
    } else {
      expected.forEach((e, i) => compare(e, actual[i] as Json, `${path}[${String(i)}]`, out));
    }
  } else if (
    expected !== null &&
    actual !== null &&
    typeof expected === 'object' &&
    typeof actual === 'object' &&
    !Array.isArray(expected) &&
    !Array.isArray(actual)
  ) {
    for (const k of Object.keys(expected)) if (!(k in actual)) out.push(`${path}: missing key ${k}`);
    for (const k of Object.keys(actual)) if (!(k in expected)) out.push(`${path}: unexpected key ${k}`);
    for (const k of Object.keys(expected).sort()) {
      if (k in actual) compare(expected[k] as Json, actual[k] as Json, `${path}.${k}`, out);
    }
  } else if (expected !== actual) {
    out.push(`${path}: expected ${show(expected)}, got ${show(actual)}`);
  }
  return out;
}

interface Checks {
  format: Json;
  metadata: Json;
  objects: Json;
  tables: Record<
    string,
    {
      variable_count: number;
      row_count: number | null;
      samples: Record<string, { metadata: Json; first: Json[]; last: Json[] }>;
    }
  >;
}

/** Compares a canonical dump with a sampled checks.json, as compare_checks does. */
export function compareChecks(checks: Checks, actual: Json): string[] {
  const a = actual as Record<string, Json>;
  const out: string[] = [];
  compare(checks.format, a.format ?? null, '$.format', out);
  compare(checks.metadata, a.metadata ?? null, '$.metadata', out);
  compare(checks.objects, a.objects ?? null, '$.objects', out);
  const tables = (a.tables ?? {}) as Record<
    string,
    { variables: Record<string, { metadata: Json; values: Json[] }> }
  >;
  compare(Object.keys(checks.tables).sort(), Object.keys(tables).sort(), '$.tables', out);
  for (const [name, tc] of Object.entries(checks.tables)) {
    const variables = tables[name]?.variables ?? {};
    const p = `$.tables.${name}`;
    compare(tc.variable_count, Object.keys(variables).length, `${p}.variable_count`, out);
    for (const [v, s] of Object.entries(tc.samples)) {
      const got = variables[v];
      if (!got) {
        out.push(`${p}: missing variable ${v}`);
        continue;
      }
      if (tc.row_count !== null) compare(tc.row_count, got.values.length, `${p}.${v}.row_count`, out);
      compare(s.metadata, got.metadata, `${p}.${v}.metadata`, out);
      compare(s.first, got.values.slice(0, 3), `${p}.${v}.first`, out);
      compare(s.last, got.values.slice(-3), `${p}.${v}.last`, out);
    }
  }
  return out;
}
