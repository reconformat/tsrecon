// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/** A small msgpack encoder and meld builder for tests. */

/** Encoded as uint 64 whatever its value, so offsets have a fixed size. */
export class U64 {
  constructor(readonly value: number) {}
}

/** Bytes written as they are. */
export class Raw {
  constructor(readonly bytes: Uint8Array) {}
}

/** Encoded as float 32. */
export class F32 {
  constructor(readonly value: number) {}
}

export type Encodable =
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | U64
  | Raw
  | F32
  | Encodable[]
  | { [key: string]: Encodable };

export function encode(value: Encodable): Uint8Array {
  const out: number[] = [];
  const be = (n: number | bigint, bytes: number) => {
    let v = BigInt.asUintN(bytes * 8, BigInt(n));
    const b = new Array<number>(bytes);
    for (let i = bytes - 1; i >= 0; i--) {
      b[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    out.push(...b);
  };
  const write = (v: Encodable): void => {
    if (v === null) out.push(0xc0);
    else if (v === true) out.push(0xc3);
    else if (v === false) out.push(0xc2);
    else if (v instanceof U64) {
      out.push(0xcf);
      be(v.value, 8);
    } else if (v instanceof Raw) out.push(...v.bytes);
    else if (v instanceof F32) {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setFloat32(0, v.value);
      out.push(0xca, ...b);
    } else if (typeof v === 'bigint') {
      out.push(v < 0n ? 0xd3 : 0xcf);
      be(v, 8);
    } else if (typeof v === 'number') {
      if (Number.isInteger(v) && v >= 0 && v < 128) out.push(v);
      else if (Number.isInteger(v) && v >= -32 && v < 0) out.push(v & 0xff);
      else if (Number.isInteger(v) && Math.abs(v) < 2 ** 31) {
        out.push(0xd2);
        be(v, 4);
      } else {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setFloat64(0, v);
        out.push(0xcb, ...b);
      }
    } else if (typeof v === 'string') {
      const s = new TextEncoder().encode(v);
      if (s.length < 32) out.push(0xa0 | s.length);
      else {
        out.push(0xdb);
        be(s.length, 4);
      }
      out.push(...s);
    } else if (v instanceof Uint8Array) {
      out.push(0xc6);
      be(v.length, 4);
      out.push(...v);
    } else if (Array.isArray(v)) {
      out.push(0xdd);
      be(v.length, 4);
      v.forEach(write);
    } else {
      const entries = Object.entries(v);
      out.push(0xdf);
      be(entries.length, 4);
      for (const [k, x] of entries) {
        write(k);
        write(x);
      }
    }
  };
  write(value);
  return new Uint8Array(out);
}

/** A variable in {@link buildMeld}: its values, or the name of the signal it aliases. */
export type VariableSpec =
  | { values: Encodable[] | Uint8Array; t?: string; f?: Encodable; meta?: Record<string, Encodable> }
  | { alias: string; t?: string; f?: Encodable; meta?: Record<string, Encodable> }
  | { missing: true };

/**
 * Builds a meld file. Each table maps variable names to their values (or
 * `alias` to share another's block, or `missing` for a placeholder);
 * `transformBlock` can stand in for compression.
 */
export function buildMeld(spec: {
  tables: Record<string, Record<string, VariableSpec>>;
  objects?: Record<string, Record<string, Encodable> | 'missing'>;
  fmeta?: Record<string, Encodable>;
  /** `comp`, written as given; false or undefined leave it out. */
  comp?: Encodable;
  transformBlock?: (block: Uint8Array) => Uint8Array;
  padding?: number;
}): Uint8Array<ArrayBuffer> {
  const blocks: Uint8Array[] = [];
  const pack = (value: Encodable[] | Uint8Array | Record<string, Encodable>) => {
    const bytes = value instanceof Uint8Array ? value : encode(value);
    blocks.push(spec.transformBlock ? spec.transformBlock(bytes) : bytes);
    return blocks.length - 1;
  };
  const PLACEHOLDER = new Raw(Uint8Array.of(0xa4, 0, 0, 0, 0));
  // First pass: block indices; offsets are filled in once the header size is known
  type Loc = { i: Encodable; l: Encodable; block?: number; f?: Encodable };
  const tabs: Record<
    string,
    { vars: string[]; toff: Record<string, Loc & { t?: string }>; vmeta: Record<string, Encodable> }
  > = {};
  for (const [name, vars] of Object.entries(spec.tables)) {
    const toff: Record<string, Loc & { t?: string }> = {};
    const vmeta: Record<string, Encodable> = {};
    for (const [v, s] of Object.entries(vars)) {
      if ('missing' in s) {
        toff[v] = { i: PLACEHOLDER, l: PLACEHOLDER };
        continue;
      }
      if (s.meta) vmeta[v] = s.meta;
      if ('values' in s) toff[v] = { i: 0, l: 0, block: pack(s.values) };
      else {
        const base = toff[s.alias];
        if (base?.block === undefined) throw new Error(`alias of unknown ${s.alias}`);
        toff[v] = { i: 0, l: 0, block: base.block };
      }
      if (s.t !== undefined) (toff[v] as { t?: string }).t = s.t;
      if (s.f !== undefined) (toff[v] as Loc).f = s.f;
    }
    tabs[name] = { vars: Object.keys(vars), toff, vmeta };
  }
  const objs: Record<string, Loc> = {};
  for (const [name, fields] of Object.entries(spec.objects ?? {})) {
    objs[name] =
      fields === 'missing' ? { i: PLACEHOLDER, l: PLACEHOLDER } : { i: 0, l: 0, block: pack(fields) };
  }
  const header = (offsets: number[]): Uint8Array => {
    const loc = (l: Loc) =>
      l.block === undefined
        ? { i: l.i, l: l.l }
        : { i: new U64(offsets[l.block] ?? 0), l: new U64(blocks[l.block]?.length ?? 0) };
    const h: Record<string, Encodable> = {
      tabs: Object.fromEntries(
        Object.entries(tabs).map(([n, t]) => [
          n,
          {
            vars: t.vars,
            toff: Object.fromEntries(
              Object.entries(t.toff).map(([v, l]) => [
                v,
                {
                  ...loc(l),
                  ...(l.t === undefined ? {} : { t: l.t }),
                  ...(l.f === undefined ? {} : { f: l.f }),
                },
              ]),
            ),
            vmeta: t.vmeta,
          },
        ]),
      ),
      objs: Object.fromEntries(Object.entries(objs).map(([n, l]) => [n, loc(l)])),
    };
    if (spec.fmeta) h.fmeta = spec.fmeta;
    if (spec.comp !== undefined && spec.comp !== false) h.comp = spec.comp;
    return encode(h);
  };
  const size = header([]).length;
  const offsets: number[] = [];
  let at = 18 + size + (spec.padding ?? 0);
  for (const b of blocks) {
    offsets.push(at);
    at += b.length;
  }
  const h = header(offsets);
  const out = new Uint8Array(at);
  out.set(new TextEncoder().encode('recon:meld:v01'));
  new DataView(out.buffer).setUint32(14, h.length);
  out.set(h, 18);
  blocks.forEach((b, i) => {
    out.set(b, offsets[i] ?? 0);
  });
  return out;
}

/** Builds a wall file from its header and entries (each `{name: value}`), with optional raw bytes after. */
export function buildWall(
  header: Record<string, Encodable>,
  entries: Record<string, Encodable>[],
  tail: Uint8Array = new Uint8Array(0),
): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  const h = encode(header);
  const lead = new Uint8Array(18);
  lead.set(new TextEncoder().encode('recon:wall:v01'));
  new DataView(lead.buffer).setUint32(14, h.length);
  parts.push(lead, h);
  for (const e of entries) {
    const bytes = encode(e);
    const n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, bytes.length);
    parts.push(n, bytes);
  }
  parts.push(tail);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
