// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
  fromBytes,
  MissingDataError,
  openMeld,
  ReconError,
  ReconFormatError,
  type RandomAccessSource,
} from '../src/index.js';
import { buildMeld, encode, F32 } from './build.js';

/** A source over bytes that records each read. */
function counting(bytes: Uint8Array) {
  const inner = fromBytes(bytes);
  const reads: [number, number][] = [];
  const source: RandomAccessSource = {
    size: () => inner.size(),
    read: (offset, length, options) => {
      reads.push([offset, length]);
      return inner.read(offset, length, options);
    },
    close: () => inner.close(),
  };
  return { source, reads };
}

const basic = () =>
  buildMeld({
    fmeta: { solver: 'dassl' },
    tables: {
      T: {
        time: { values: [0, 0.5, 1], meta: { units: 's' } },
        x: { values: [1, 2, 3] },
        neg_x: { alias: 'x', t: 'inv' },
        y_scaled: { alias: 'x', t: 'aff(2, 1)' },
        flag: { values: [true, false, true] },
      },
    },
    objects: { params: { k: 2, name: 'spring' } },
  });

describe('openMeld', () => {
  it('reads the header in one read, and nothing else', async () => {
    const { source, reads } = counting(basic());
    const meld = await openMeld(source);
    expect(reads).toEqual([[0, 65536]]);
    expect(meld.format).toBe('meld');
    expect(meld.metadata).toEqual({ solver: 'dassl' });
    expect(meld.compressed).toBe(false);
    expect([...meld.tables.keys()]).toEqual(['T']);
    const table = meld.table('T');
    expect(table.variables).toEqual(['time', 'x', 'neg_x', 'y_scaled', 'flag']);
    expect(table.variableMetadata('time')).toEqual({ units: 's' });
    expect(table.variableMetadata('x')).toEqual({});
    expect(table.transform('neg_x')).toBe('inv');
    expect(table.transform('x')).toBeUndefined();
    expect(meld.tableOf('y_scaled')).toBe(table);
    expect(meld.tableOf('nope')).toBeUndefined();
    expect([...meld.objects.keys()]).toEqual(['params']);
  });

  it('reads a header larger than the first read with one more', async () => {
    const { source, reads } = counting(basic());
    await openMeld(source, { headerRead: 30 });
    expect(reads.length).toBe(2);
    expect(reads[1]?.[0]).toBe(18);
  });

  it('opens bytes, Blobs and URLs too', async () => {
    const bytes = basic();
    for (const input of [bytes, bytes.buffer, new Blob([bytes])]) {
      const meld = await openMeld(input);
      expect(Array.from(await meld.table('T').numbers('x'))).toEqual([1, 2, 3]);
    }
    const requests: string[] = [];
    const meld = await openMeld('https://example.com/a.mld', {
      fetch: (_input, init) => {
        const range = new Headers(init?.headers).get('Range') ?? '';
        requests.push(range);
        const m = /bytes=(\d+)-(\d+)/.exec(range);
        const from = Number(m?.[1]);
        const to = Math.min(Number(m?.[2]), bytes.length - 1);
        return Promise.resolve(
          new Response(bytes.slice(from, to + 1), {
            status: 206,
            headers: { 'Content-Range': `bytes ${String(from)}-${String(to)}/${String(bytes.length)}` },
          }),
        );
      },
    });
    expect(Array.from(await meld.table('T').numbers('x'))).toEqual([1, 2, 3]);
    // The whole small file came with the first request
    expect(requests).toEqual(['bytes=0-65535']);
  });

  it.each([
    ['a wall', new TextEncoder().encode('recon:wall:v01\0\0\0\x01\x80')],
    ['too short', new TextEncoder().encode('recon:meld')],
    ['a header past the end', new TextEncoder().encode('recon:meld:v01\0\0\x01\0\x80')],
    [
      'a header that is not a map',
      new Uint8Array([...new TextEncoder().encode('recon:meld:v01'), 0, 0, 0, 1, 0x90]),
    ],
  ])('refuses %s', async (_, bytes) => {
    await expect(openMeld(bytes)).rejects.toThrow(ReconFormatError);
  });

  it('tolerates nil and absent optional keys, and unknown keys (CLARIFICATIONS.md 3)', async () => {
    const header = encode({
      fmeta: null,
      tabs: { T: { vars: ['a'], toff: { a: { i: 0, l: 0, x: 1 } }, tmeta: null, vmeta: null, extra: 1 } },
      future: 'x',
    });
    const bytes = new Uint8Array(18 + header.length);
    bytes.set(new TextEncoder().encode('recon:meld:v01'));
    new DataView(bytes.buffer).setUint32(14, header.length);
    bytes.set(header, 18);
    const meld = await openMeld(bytes);
    expect(meld.metadata).toEqual({});
    expect(meld.objects.size).toBe(0);
    expect(meld.table('T').metadata).toEqual({});
    expect(meld.table('T').variableMetadata('a')).toEqual({});
  });
});

describe('MeldTable.data', () => {
  it('returns numeric columns as Float64Array, transformed', async () => {
    const t = (await openMeld(basic())).table('T');
    const x = await t.data('x');
    expect(x).toBeInstanceOf(Float64Array);
    expect(Array.from(x as Float64Array)).toEqual([1, 2, 3]);
    expect(Array.from((await t.data('neg_x')) as Float64Array)).toEqual([-1, -2, -3]);
    expect(Array.from((await t.data('y_scaled')) as Float64Array)).toEqual([3, 5, 7]);
    expect(await t.data('flag')).toEqual([true, false, true]);
    expect(await t.data('x', { numeric: 'never' })).toEqual([1, 2, 3]);
  });

  it('reads an alias from its signal’s block once', async () => {
    const { source, reads } = counting(basic());
    const t = (await openMeld(source)).table('T');
    reads.length = 0;
    await t.data('x');
    await t.data('neg_x');
    await t.data('y_scaled');
    // The first read kept 64 KiB, but the meld reader asks the source for each block once
    expect(reads.length).toBe(1);
  });

  it('gives each caller its own copy', async () => {
    const t = (await openMeld(basic())).table('T');
    const a = (await t.data('x')) as Float64Array;
    a[0] = 99;
    expect(Array.from((await t.data('x')) as Float64Array)).toEqual([1, 2, 3]);
    const flags = (await t.data('flag')) as unknown[];
    flags[0] = 'changed';
    expect(await t.data('flag')).toEqual([true, false, true]);
  });

  it('shares one read between concurrent requests for a block', async () => {
    const { source, reads } = counting(basic());
    const t = (await openMeld(source)).table('T');
    reads.length = 0;
    await Promise.all([t.data('x'), t.data('x'), t.data('neg_x')]);
    expect(reads.length).toBe(1);
  });

  it('reads again after the cache is cleared, or with no cache', async () => {
    const { source, reads } = counting(basic());
    const meld = await openMeld(source, { cacheBytes: 0 });
    reads.length = 0;
    await meld.table('T').data('x');
    await meld.table('T').data('x');
    expect(reads.length).toBe(2);
  });

  it('keeps integers beyond 2^53 exact, in an array', async () => {
    const meld = await openMeld(
      buildMeld({ tables: { T: { big: { values: [1, 2n ** 60n] }, mixed: { values: [1, 'a', null] } } } }),
    );
    expect(await meld.table('T').data('big')).toEqual([1, 2n ** 60n]);
    expect(await meld.table('T').data('mixed')).toEqual([1, 'a', null]);
  });

  it('reads float 32 and float 64 mixed in one column (2.2.1)', async () => {
    const meld = await openMeld(buildMeld({ tables: { T: { v: { values: [new F32(0.1), 0.1] } } } }));
    expect(Array.from((await meld.table('T').data('v')) as Float64Array)).toEqual([Math.fround(0.1), 0.1]);
  });

  it('reports an invalid transform once and reads untransformed (8.3)', async () => {
    const warnings: string[] = [];
    const meld = await openMeld(
      buildMeld({ tables: { T: { x: { values: [1, 2] }, bad: { alias: 'x', t: 'scale(2)' } } } }),
      { onWarning: (m) => warnings.push(m) },
    );
    expect(Array.from((await meld.table('T').data('bad')) as Float64Array)).toEqual([1, 2]);
    await meld.table('T').data('bad');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('T.bad');
  });

  it('treats placeholders as missing data, and reads the rest (6.4)', async () => {
    const meld = await openMeld(
      buildMeld({
        tables: { T: { x: { values: [1] }, lost: { missing: true } } },
        objects: { o: 'missing' },
      }),
    );
    const t = meld.table('T');
    expect(t.isAvailable('x')).toBe(true);
    expect(t.isAvailable('lost')).toBe(false);
    await expect(t.data('lost')).rejects.toThrow(MissingDataError);
    expect(Array.from((await t.data('x')) as Float64Array)).toEqual([1]);
    expect(meld.object('o').isAvailable).toBe(false);
    await expect(meld.object('o').fields()).rejects.toThrow(MissingDataError);
  });

  it('refuses blocks inside the header or past the end of the file (1.3.3)', async () => {
    const bytes = buildMeld({ tables: { T: { x: { values: [1, 2, 3] } } } });
    const meld = await openMeld(bytes.subarray(0, bytes.length - 2));
    await expect(meld.table('T').data('x')).rejects.toThrow(ReconFormatError);
    const header = encode({ tabs: { T: { vars: ['x'], toff: { x: { i: 5, l: 3 } } } }, objs: {} });
    const inHeader = new Uint8Array(18 + header.length);
    inHeader.set(new TextEncoder().encode('recon:meld:v01'));
    new DataView(inHeader.buffer).setUint32(14, header.length);
    inHeader.set(header, 18);
    await expect((await openMeld(inHeader)).table('T').data('x')).rejects.toThrow(/outside the data/);
  });

  it('refuses a block that is not an array', async () => {
    const meld = await openMeld(buildMeld({ tables: { T: { x: { values: encode({ a: 1 }) } } } }));
    await expect(meld.table('T').data('x')).rejects.toThrow(ReconFormatError);
  });

  it('refuses unknown variables and tables', async () => {
    const meld = await openMeld(basic());
    expect(() => meld.table('U')).toThrow(ReconError);
    await expect(meld.table('T').data('nope')).rejects.toThrow(ReconError);
  });

  it('ignores padding after the header (6.3)', async () => {
    const meld = await openMeld(buildMeld({ tables: { T: { x: { values: [4, 5] } } }, padding: 37 }));
    expect(Array.from(await meld.table('T').numbers('x'))).toEqual([4, 5]);
  });
});

describe('MeldTable.numbers', () => {
  it('converts integers and nil, and refuses other values', async () => {
    const meld = await openMeld(
      buildMeld({ tables: { T: { a: { values: [1, null, 2n ** 60n] }, b: { values: [true] } } } }),
    );
    expect(Array.from(await meld.table('T').numbers('a'))).toEqual([1, NaN, 2 ** 60]);
    await expect(meld.table('T').numbers('b')).rejects.toThrow(ReconFormatError);
  });
});

describe('MeldTable.columns', () => {
  it('reads blocks that lie together in one read, in the order asked', async () => {
    const values = (k: number) => ({ values: Array.from({ length: 1000 }, (_, i) => i * k + 0.5) });
    const bytes = buildMeld({
      tables: { T: { a: values(1), b: values(2), c: values(3), a_inv: { alias: 'a', t: 'inv' } } },
    });
    const { source, reads } = counting(bytes);
    const t = (await openMeld(source, { headerRead: 100 })).table('T');
    reads.length = 0;
    const columns = await t.columns(['c', 'a_inv', 'a', 'b']);
    expect([...columns.keys()]).toEqual(['c', 'a_inv', 'a', 'b']);
    expect(reads.length).toBe(1);
    expect((columns.get('a_inv') as Float64Array)[1]).toBe(-1.5);
    expect((columns.get('c') as Float64Array)[2]).toBe(6.5);
    // Now cached
    await t.columns(['a', 'b']);
    expect(reads.length).toBe(1);
  });
});

describe('MeldObject', () => {
  it('reads fields and metadata (5.4)', async () => {
    const meld = await openMeld(basic());
    const o = meld.object('params');
    expect(o.isAvailable).toBe(true);
    expect(o.metadata).toEqual({});
    expect(await o.fields()).toEqual({ k: 2, name: 'spring' });
    expect(() => meld.object('nope')).toThrow(ReconError);
  });
});

describe('compressed melds (section 7)', () => {
  const xor = (b: Uint8Array) => b.map((x) => x ^ 0x5a);
  const bytes = buildMeld({
    comp: true,
    transformBlock: xor,
    tables: { T: { x: { values: [1, 2] }, x2: { alias: 'x', t: 'aff(2,0)' } } },
    objects: { o: { a: 1 } },
  });

  it('uses bzip2 by default, refusing blocks that are not bzip2 rather than return them (7.4)', async () => {
    const meld = await openMeld(bytes);
    expect(meld.compressed).toBe(true);
    expect(meld.table('T').variables).toEqual(['x', 'x2']);
    await expect(meld.table('T').data('x')).rejects.toThrow(ReconFormatError);
    await expect(meld.object('o').fields()).rejects.toThrow(/bzip2/);
  });

  it('decompresses each block with the given function', async () => {
    const meld = await openMeld(bytes, { decompress: xor });
    expect(Array.from(await meld.table('T').numbers('x2'))).toEqual([2, 4]);
    expect((await meld.table('T').columns(['x', 'x2'])).get('x')).toEqual(Float64Array.of(1, 2));
    expect(await meld.object('o').fields()).toEqual({ a: 1 });
  });
});
