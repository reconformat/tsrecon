// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/** Gzip, the shuffle filter, and codecs and filters a reader must refuse (CLARIFICATIONS.md 7). */
import { describe, expect, it } from 'vitest';
import { gunzip, gzip, shuffleFloat64, unshuffle } from '../src/codec.js';
import {
  decode,
  encode as encodeDoubles,
  MemorySink,
  MeldWriter,
  openMeld,
  openWall,
  ReconError,
  ReconFormatError,
  UnsupportedCodecError,
  UnsupportedFilterError,
  wall2meld,
  WallWriter,
} from '../src/index.js';
import { buildMeld, encode, F32 } from './build.js';

const special = [0, -0, 1, -1.5, Math.PI, 1e308, -5e-324, Infinity, -Infinity, NaN];

function doubles(n: number): Float64Array {
  return Float64Array.from({ length: n }, (_, i) => special[i % special.length] as number);
}

/** The shuffled form of any msgpack column of fixed-width floats, written the slow, obvious way. */
function shuffleSlowly(column: Uint8Array, head: number, n: number): Uint8Array {
  const size = (column.length - head) / n;
  const out = new Uint8Array(column.length);
  out.set(column.subarray(0, head));
  for (let p = 0; p < size; p++) {
    for (let k = 0; k < n; k++) out[head + p * n + k] = column[head + k * size + p] as number;
  }
  return out;
}

describe('the shuffle filter (7.7)', () => {
  it.each([0, 1, 2, 15, 16, 20, 1000, 70000])('round-trips %i doubles', (n) => {
    const values = doubles(n);
    const shuffled = shuffleFloat64(values);
    const plain = encodeDoubles(values);
    const head = n < 16 ? 1 : n < 0x10000 ? 3 : 5;
    expect(shuffled.length).toBe(plain.length);
    if (n > 0) expect(shuffled).toEqual(shuffleSlowly(plain, head, n));
    expect(unshuffle(shuffled)).toEqual(values);
    // -0 and NaN survive bit for bit
    if (n > 1) expect(Object.is(unshuffle(shuffled)[1], -0)).toBe(true);
  });

  it('reads shuffled float 32 columns', () => {
    const values = [0.5, -2, 3.25, Infinity, NaN];
    const plain = encode(values.map((x) => new F32(x)));
    const head = plain[0] === 0xdc ? 3 : plain[0] === 0xdd ? 5 : 1;
    const out = unshuffle(shuffleSlowly(plain, head, values.length));
    expect(Array.from(out)).toEqual(values);
  });

  it('refuses blocks that are not one width of floats', () => {
    const plain = encode([1, 2, 3]);
    const shuffled = shuffleSlowly(plain, 1, 3);
    expect(() => unshuffle(shuffled.subarray(0, shuffled.length - 1))).toThrow(ReconFormatError);
    const mixed = shuffled.slice();
    mixed[2] = 0xca;
    expect(() => unshuffle(mixed)).toThrow(ReconFormatError);
    expect(() => unshuffle(shuffleSlowly(encode([1n, 2n]), 1, 2))).toThrow(ReconFormatError);
    expect(() => unshuffle(encode({ a: 1 }))).toThrow(ReconFormatError);
    expect(() => unshuffle(Uint8Array.of(0x90, 0))).toThrow(ReconFormatError);
    expect(() => unshuffle(new Uint8Array(0))).toThrow(ReconFormatError);
  });
});

describe('gzip (7.1, 7.6)', () => {
  it('round-trips through the platform streams', async () => {
    for (const bytes of [new Uint8Array(0), Uint8Array.of(1, 2, 3), shuffleFloat64(doubles(100000))]) {
      const packed = await gzip(bytes);
      expect(Array.from(packed.subarray(0, 2))).toEqual([0x1f, 0x8b]);
      expect(await gunzip(packed)).toEqual(bytes);
    }
  });

  it('turns damaged gzip into a ReconFormatError', async () => {
    const packed = await gzip(shuffleFloat64(doubles(1000)));
    await expect(gunzip(Uint8Array.of(1, 2, 3))).rejects.toThrow(ReconFormatError);
    await expect(gunzip(packed.subarray(0, packed.length - 9))).rejects.toThrow(ReconFormatError);
    const flipped = packed.slice();
    flipped[packed.length - 6] = (flipped[packed.length - 6] as number) ^ 0xff; // the CRC
    await expect(gunzip(flipped)).rejects.toThrow(ReconFormatError);
    const garbage = packed.slice();
    garbage.fill(0xff, 10, 40);
    await expect(gunzip(garbage)).rejects.toThrow(ReconFormatError);
  });
});

describe('reading codecs and filters (7.4, 7.5, 7.7)', () => {
  const tables = { T: { x: { values: [1, 2] }, x2: { alias: 'x', t: 'aff(2,0)' } } };

  it.each([
    ['lzma', 'lzma'],
    [3, '3'],
    ['bzip2', 'bzip2'],
    [{ a: 1 }, '{"a":1}'],
  ] as const)('opens the header of a meld with comp %j but refuses its data', async (comp, codec) => {
    const meld = await openMeld(buildMeld({ comp, tables, objects: { o: { a: 1 } } }));
    expect(meld.compressed).toBe(true);
    expect(meld.codec).toBe(codec);
    expect(meld.table('T').variables).toEqual(['x', 'x2']);
    const e = await meld
      .table('T')
      .data('x')
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(UnsupportedCodecError);
    expect((e as UnsupportedCodecError).codec).toBe(codec);
    expect((e as Error).message).toContain(codec);
    await expect(meld.table('T').columns(['x', 'x2'])).rejects.toThrow(UnsupportedCodecError);
    await expect(meld.object('o').fields()).rejects.toThrow(UnsupportedCodecError);
  });

  it('reads nil and false as uncompressed', async () => {
    for (const comp of [null, false]) {
      const meld = await openMeld(buildMeld({ comp, tables }));
      expect([meld.compressed, meld.codec]).toEqual([false, undefined]);
      expect(await meld.table('T').data('x2')).toEqual(Float64Array.of(2, 4));
    }
  });

  it('passes the codec to a custom decompressor, which may know more codecs', async () => {
    const seen: string[] = [];
    const meld = await openMeld(buildMeld({ comp: 'lzma', tables }), {
      decompress: (b, codec) => {
        seen.push(codec);
        return b;
      },
    });
    expect(await meld.table('T').data('x2')).toEqual(Float64Array.of(2, 4));
    expect(seen).toEqual(['lzma']);
  });

  const identity = { decompress: (b: Uint8Array) => b };

  it('reads shuffled columns of any length, aliases sharing them, with columns() too', async () => {
    for (const n of [0, 1, 20]) {
      const values = doubles(n);
      const meld = await openMeld(
        buildMeld({
          comp: 'none',
          tables: {
            T: {
              x: { values: shuffleFloat64(values), f: 'shuffle' },
              neg: { alias: 'x', t: 'inv', f: 'shuffle' },
              s: { values: Array.from({ length: n }, () => 'a') },
            },
          },
        }),
        identity,
      );
      const t = meld.table('T');
      expect(await t.data('x')).toEqual(values);
      expect(await t.data('neg')).toEqual(values.map((x) => -x));
      const columns = await t.columns(['s', 'neg', 'x']);
      expect(columns.get('x')).toEqual(values);
      expect(columns.get('s')).toHaveLength(n);
    }
  });

  it('treats a nil f as no filter', async () => {
    const meld = await openMeld(
      buildMeld({ comp: 'none', tables: { T: { x: { values: [1, 2], f: null } } } }),
      identity,
    );
    expect(await meld.table('T').data('x')).toEqual(Float64Array.of(1, 2));
  });

  it('refuses an unknown filter, and a filter where comp is not a string', async () => {
    const shuffled = shuffleFloat64([1, 2]);
    const cases = [
      { comp: 'none', f: 'delta' },
      { comp: 'none', f: 1 },
      { comp: true, f: 'shuffle' },
      { comp: false, f: 'shuffle' },
    ];
    for (const { comp, f } of cases) {
      const meld = await openMeld(
        buildMeld({ comp, tables: { T: { x: { values: shuffled, f }, y: { values: [1, 2] } } } }),
        identity,
      );
      await expect(meld.table('T').data('x')).rejects.toThrow(UnsupportedFilterError);
      await expect(meld.table('T').columns(['y', 'x'])).rejects.toThrow(UnsupportedFilterError);
      // The other variables still read
      expect(await meld.table('T').data('y')).toEqual(Float64Array.of(1, 2));
    }
  });

  it('refuses a damaged shuffled block as a format error', async () => {
    const meld = await openMeld(
      buildMeld({ comp: 'none', tables: { T: { x: { values: encode([1n, 2n]), f: 'shuffle' } } } }),
      identity,
    );
    await expect(meld.table('T').data('x')).rejects.toThrow(ReconFormatError);
  });
});

/** The raw header of a meld file. */
function headerOf(bytes: Uint8Array): Record<string, unknown> {
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(14);
  return decode(bytes.subarray(18, 18 + length)) as Record<string, unknown>;
}

function toffOf(bytes: Uint8Array, table: string): Record<string, Record<string, unknown>> {
  const tabs = headerOf(bytes).tabs as Record<string, { toff: Record<string, Record<string, unknown>> }>;
  return (tabs[table] as { toff: Record<string, Record<string, unknown>> }).toff;
}

describe('writing gzip melds (7.6, 7.7)', () => {
  async function write(options: ConstructorParameters<typeof MeldWriter>[1], n = 50): Promise<Uint8Array> {
    const sink = new MemorySink();
    const m = new MeldWriter(sink, options);
    const t = m
      .addTable('run')
      .addSignal('time')
      .addSignal('x')
      .addSignal('label')
      .addAlias('neg_x', 'x', { transform: 'inv' })
      .addAlias('neg_label', 'label', { transform: 'inv' });
    const e = m.addTable('empty').addSignal('e');
    const o = m.addObject('params');
    m.finalize();
    t.write(
      'time',
      Float64Array.from({ length: n }, (_, i) => i / 10),
    );
    t.write('x', Array.from(doubles(n)));
    t.write(
      'label',
      Array.from({ length: n }, (_, i) => (i % 2 ? 'a' : 1n)),
    );
    e.write('e', []);
    o.write({ k: 1.5 });
    await m.close();
    return sink.bytes();
  }

  async function check(bytes: Uint8Array, n = 50): Promise<void> {
    const meld = await openMeld(bytes);
    const run = meld.table('run');
    expect(await run.data('time')).toEqual(Float64Array.from({ length: n }, (_, i) => i / 10));
    expect(await run.data('x')).toEqual(doubles(n));
    expect(await run.data('neg_x')).toEqual(doubles(n).map((x) => -x));
    if (n > 1) expect((await run.data('label'))[1]).toBe('a');
    expect((await run.columns(['x', 'neg_x', 'label'])).get('neg_x')).toEqual(doubles(n).map((x) => -x));
    expect(await meld.table('empty').data('e')).toEqual(new Float64Array(0));
    expect(await meld.object('params').fields()).toEqual({ k: 1.5 });
  }

  it('compresses with gzip and shuffles columns of doubles by default', async () => {
    const bytes = await write({ compress: 'gzip' });
    const header = headerOf(bytes);
    expect(header.comp).toBe('gzip');
    const toff = toffOf(bytes, 'run');
    expect(toff.time?.f).toBe('shuffle');
    expect(toff.x?.f).toBe('shuffle');
    expect(toff.neg_x?.f).toBe('shuffle');
    expect(toff.label?.f).toBeUndefined();
    expect(toff.neg_label?.f).toBeUndefined();
    // The header lost the filters reserved for label and its alias: zeros pad it to the data
    const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(14);
    const first = Math.min(...Object.values(toff).map((v) => v.i as number));
    expect(first).toBeGreaterThan(18 + length);
    expect(bytes.subarray(18 + length, first).every((b) => b === 0)).toBe(true);
    const meld = await openMeld(bytes);
    expect([meld.compressed, meld.codec]).toEqual([true, 'gzip']);
    await check(bytes);
  });

  it('compresses without the shuffle when asked', async () => {
    const bytes = await write({ compress: 'gzip', shuffle: false });
    expect(Object.values(toffOf(bytes, 'run')).every((v) => v.f === undefined)).toBe(true);
    await check(bytes);
  });

  it('writes melds of every size, with columns of 0, 1 and many values', async () => {
    for (const n of [0, 1, 20000]) await check(await write({ compress: 'gzip' }, n), n);
  });

  it('makes smooth columns smaller than plain gzip does', async () => {
    const sizes = [];
    for (const shuffle of [false, true]) {
      const sink = new MemorySink();
      const m = new MeldWriter(sink, { compress: 'gzip', shuffle });
      const t = m.addTable('t').addSignal('x');
      m.finalize();
      t.write(
        'x',
        Float64Array.from({ length: 20000 }, (_, i) => Math.sin(i / 100)),
      );
      await m.close();
      sizes.push(sink.bytes().length);
    }
    expect(sizes[1]).toBeLessThan(sizes[0] as number);
  });

  it('writes no filter and no compression by default', async () => {
    const bytes = await write({});
    expect(headerOf(bytes).comp).toBe(false);
    expect(Object.values(toffOf(bytes, 'run')).every((v) => v.f === undefined)).toBe(true);
    await check(bytes);
  });

  it('refuses the shuffle without compression, and codecs it does not write', () => {
    expect(() => new MeldWriter(new MemorySink(), { shuffle: true })).toThrow(ReconError);
    expect(() => new MeldWriter(new MemorySink(), { compress: 'bzip2' as unknown as 'gzip' })).toThrow(
      ReconError,
    );
  });

  it('flushes compressed blocks in the order they were written', async () => {
    const sink = new MemorySink();
    const m = new MeldWriter(sink, { compress: 'gzip' });
    const t = m.addTable('t').addSignal('a').addSignal('b');
    m.finalize();
    t.write('a', doubles(30000));
    t.write('b', [1, 2].concat(Array.from({ length: 29998 }, () => 0)));
    await m.flush();
    await m.close();
    const toff = toffOf(sink.bytes(), 't');
    expect(toff.a?.i as number).toBeLessThan(toff.b?.i as number);
    const meld = await openMeld(sink.bytes());
    expect((await meld.table('t').data('b'))[1]).toBe(2);
  });

  it('converts a wall to a gzip meld', async () => {
    const wallSink = new MemorySink();
    const w = new WallWriter(wallSink);
    const t = w.addTable('t').addSignal('x').addAlias('y', 'x', { transform: 'aff(2,1)' });
    w.finalize();
    for (let i = 0; i < 10; i++) t.addRow([i / 4]);
    await w.close();
    const sink = new MemorySink();
    await wall2meld(await openWall(wallSink.bytes()), sink, { compress: 'gzip' });
    const bytes = sink.bytes();
    expect(headerOf(bytes).comp).toBe('gzip');
    expect(toffOf(bytes, 't').y?.f).toBe('shuffle');
    const meld = await openMeld(bytes);
    expect(await meld.table('t').data('y')).toEqual(
      Float64Array.from({ length: 10 }, (_, i) => (i / 4) * 2 + 1),
    );
  });
});
