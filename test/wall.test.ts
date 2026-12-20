// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
  fromBytes,
  HttpError,
  openWall,
  ReconError,
  ReconFormatError,
  WallParser,
  type RandomAccessSource,
} from '../src/index.js';
import { buildWall, encode } from './build.js';

const header = {
  fmeta: { solver: 'dassl' },
  tabs: {
    T: {
      sigs: ['time', 'x', 'flag'],
      als: { neg_x: { s: 'x', t: 'inv' }, x2: { s: 'x', t: 'aff(2, 1)' }, bad: { s: 'x', t: 'scale(2)' } },
      tmeta: { rate: 10 },
      vmeta: { time: { units: 's' } },
    },
    U: { sigs: ['y'] },
  },
  objs: { params: { source: 'm.mo' } },
};
const rows = [
  { T: [0, 1, true] },
  { params: { k: 1, nested: { a: 1 } } },
  { U: ['a'] },
  { T: [0.5, 2, false] },
  { params: { nested: { b: 2 }, gone: null } },
  { T: [1, 3, true] },
];
const basic = () => buildWall(header, rows);

describe('openWall', () => {
  it('reads tables, aliases and objects', async () => {
    const warnings: string[] = [];
    const wall = await openWall(basic(), { onWarning: (m) => warnings.push(m) });
    expect(wall.format).toBe('wall');
    expect(wall.metadata).toEqual({ solver: 'dassl' });
    expect(wall.truncated).toBe(false);
    const t = wall.table('T');
    expect(t.signals).toEqual(['time', 'x', 'flag']);
    expect(t.aliases).toEqual(['neg_x', 'x2', 'bad']);
    expect(t.variables).toEqual(['time', 'x', 'flag', 'neg_x', 'x2', 'bad']);
    expect(t.rowCount).toBe(3);
    expect(t.metadata).toEqual({ rate: 10 });
    expect(t.variableMetadata('time')).toEqual({ units: 's' });
    expect(t.variableMetadata('neg_x')).toEqual({});
    expect(t.aliasOf('neg_x')).toBe('x');
    expect(t.aliasOf('x')).toBeUndefined();
    expect(t.transform('x2')).toBe('aff(2, 1)');
    expect(t.data('time')).toEqual(Float64Array.of(0, 0.5, 1));
    expect(t.data('neg_x')).toEqual(Float64Array.of(-1, -2, -3));
    expect(t.data('x2')).toEqual(Float64Array.of(3, 5, 7));
    expect(t.data('flag')).toEqual([true, false, true]);
    expect(t.data('x', { numeric: 'never' })).toEqual([1, 2, 3]);
    expect(t.numbers('x')).toEqual(Float64Array.of(1, 2, 3));
    expect([...t.columns(['x2', 'time']).keys()]).toEqual(['x2', 'time']);
    expect(wall.table('U').data('y')).toEqual(['a']);
    expect(wall.tableOf('x2')).toBe(t);
    expect(wall.tableOf('nope')).toBeUndefined();
    // 5.1.5: field by field; nested maps replaced, not merged; nil is a value
    expect(wall.object('params').fields()).toEqual({ k: 1, nested: { b: 2 }, gone: null });
    expect(wall.object('params').metadata).toEqual({ source: 'm.mo' });
    // 8.3: reported once, read untransformed
    expect(t.data('bad')).toEqual(Float64Array.of(1, 2, 3));
    t.data('bad');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('T.bad');
    expect(() => wall.table('V')).toThrow(ReconError);
    expect(() => wall.object('o')).toThrow(ReconError);
    expect(() => t.data('nope')).toThrow(ReconError);
  });

  it('gives each caller its own copy', async () => {
    const wall = await openWall(basic());
    const t = wall.table('T');
    (t.data('x') as Float64Array)[0] = 99;
    (t.data('flag') as unknown[])[0] = 'changed';
    expect(t.data('x')).toEqual(Float64Array.of(1, 2, 3));
    expect(t.data('flag')).toEqual([true, false, true]);
    const fields = wall.object('params').fields();
    (fields.nested as Record<string, unknown>).b = 3;
    expect(wall.object('params').fields().nested).toEqual({ b: 2 });
  });

  it('reads bytes, ArrayBuffers, Blobs, streams and sources', async () => {
    const bytes = basic();
    const blob = new Blob([bytes]);
    const reads: number[] = [];
    const inner = fromBytes(bytes);
    const source: RandomAccessSource = {
      size: () => inner.size(),
      read: (offset, length, options) => {
        reads.push(offset);
        return inner.read(offset, length, options);
      },
      close: () => inner.close(),
    };
    for (const input of [bytes, bytes.buffer, new DataView(bytes.buffer), blob, blob.stream(), source]) {
      const wall = await openWall(input, { chunkSize: 16 });
      expect(wall.table('T').data('x')).toEqual(Float64Array.of(1, 2, 3));
    }
    // A source is read in order, chunk by chunk, to its end
    expect(reads).toEqual(Array.from({ length: Math.floor(bytes.length / 16) + 1 }, (_, i) => i * 16));
  });

  it('fetches a URL with one plain GET, streaming the body', async () => {
    const bytes = basic();
    const requests: RequestInit[] = [];
    const wall = await openWall('https://example.com/a.wll', {
      headers: { Authorization: 'Bearer x' },
      fetch: (_url, init) => {
        requests.push(init ?? {});
        let at = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            // 7 bytes at a time: entries arrive split across chunks
            if (at >= bytes.length) controller.close();
            else controller.enqueue(bytes.slice(at, (at += 7)));
          },
        });
        return Promise.resolve(new Response(body));
      },
    });
    expect(wall.table('T').rowCount).toBe(3);
    expect(requests).toHaveLength(1);
    expect(new Headers(requests[0]?.headers).get('Range')).toBeNull();
    expect(new Headers(requests[0]?.headers).get('Authorization')).toBe('Bearer x');
    await expect(
      openWall('https://example.com/b.wll', {
        fetch: () => Promise.resolve(new Response('missing', { status: 404 })),
      }),
    ).rejects.toThrow(HttpError);
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(openWall(new Blob([basic()]).stream(), { signal: controller.signal })).rejects.toThrow(
      'stop',
    );
  });

  it.each([
    ['a meld', new TextEncoder().encode('recon:meld:v01\0\0\0\x01\x80')],
    ['too short', new TextEncoder().encode('recon:wall')],
    ['a header past the end', new TextEncoder().encode('recon:wall:v01\0\0\x01\0\x80')],
    [
      'a header that is not a map',
      Uint8Array.of(...new TextEncoder().encode('recon:wall:v01'), 0, 0, 0, 1, 0x90),
    ],
  ])('refuses %s', async (_, bytes) => {
    await expect(openWall(bytes)).rejects.toThrow(ReconFormatError);
  });

  it('tolerates nil, absent and unknown keys, and odd names (section 3)', async () => {
    // Object.fromEntries makes __proto__ an own key, as the msgpack decoder does
    const proto = <T>(value: T) => Object.fromEntries([['__proto__', value]]) as Record<string, T>;
    const wall = await openWall(
      buildWall({ fmeta: null, tabs: proto({ sigs: ['constructor'], als: null, vmeta: null, x: 1 }), y: 2 }, [
        proto([5]),
        { undeclared: [1, 2, 3] },
      ]),
    );
    expect(wall.metadata).toEqual({});
    expect(wall.objects.size).toBe(0);
    expect(wall.table('__proto__').data('constructor')).toEqual(Float64Array.of(5));
  });
});

describe('wall values', () => {
  it('switches a column from doubles to values when it must, keeping integers exact', async () => {
    const wall = await openWall(
      buildWall({ tabs: { T: { sigs: ['a', 'b'] } } }, [
        { T: [1, 1] },
        { T: [2, 2n ** 60n] },
        { T: [null, 3] },
      ]),
    );
    const t = wall.table('T');
    expect(t.data('a')).toEqual([1, 2, null]);
    expect(t.numbers('a')).toEqual(Float64Array.of(1, 2, NaN));
    expect(t.data('b')).toEqual([1, 2n ** 60n, 3]);
  });

  it('reads an entry with several keys in turn', async () => {
    const wall = await openWall(
      buildWall({ tabs: { T: { sigs: ['a'] } }, objs: { o: {} } }, [{ T: [1], o: { k: 2 }, z: 0 }]),
    );
    expect(wall.table('T').data('a')).toEqual(Float64Array.of(1));
    expect(wall.object('o').fields()).toEqual({ k: 2 });
  });

  it('keeps the first of repeated names, and reads aliases of unknown signals as unavailable (5.2.1)', async () => {
    const wall = await openWall(
      buildWall(
        {
          tabs: {
            T: {
              sigs: ['a', 'a', 7, 'b'],
              als: { b: { s: 'a' }, c: { s: 'zz' }, d: { s: 'e' }, e: { s: 'a' } },
            },
          },
        },
        [{ T: [1, 2, 3, 4] }],
      ),
    );
    const t = wall.table('T');
    expect(t.signals).toEqual(['a', 'b']);
    expect(t.aliases).toEqual(['c', 'd', 'e']);
    expect(t.data('a')).toEqual(Float64Array.of(1));
    expect(t.data('b')).toEqual(Float64Array.of(4));
    expect(t.data('e')).toEqual(Float64Array.of(1));
    for (const v of ['c', 'd']) {
      expect(t.isAvailable(v)).toBe(false);
      expect(() => t.data(v)).toThrow(ReconFormatError);
    }
  });
});

describe('incomplete walls (section 9)', () => {
  const two = buildWall({ tabs: { T: { sigs: ['a'] } } }, [{ T: [1] }, { T: [2] }]);

  it.each([1, 3, 4, 8, 10])('reads up to an entry cut short %i bytes in', async (n) => {
    const tail = encode({ T: [3] });
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, tail.length);
    const cut = Uint8Array.of(...length, ...tail).subarray(0, n);
    const warnings: string[] = [];
    const wall = await openWall(Uint8Array.of(...two, ...cut), { onWarning: (m) => warnings.push(m) });
    expect(wall.table('T').data('a')).toEqual(Float64Array.of(1, 2));
    expect(wall.truncated).toBe(true);
    expect(wall.corrupt).toBe(false);
    expect(warnings[0]).toContain(`byte ${String(two.length)}`);
  });

  it('stops at an entry that cannot be read, adding no part of it (9.2, 9.3)', async () => {
    const warnings: string[] = [];
    // A row of the wrong length, then a good row that is never reached
    const bytes = buildWall({ tabs: { T: { sigs: ['a', 'b'] }, U: { sigs: ['c'] } } }, [
      { T: [1, 2] },
      { U: [9], T: [3] },
      { T: [4, 5] },
    ]);
    const wall = await openWall(bytes, { onWarning: (m) => warnings.push(m) });
    expect(wall.table('T').data('a')).toEqual(Float64Array.of(1));
    expect(wall.table('U').rowCount).toBe(0);
    expect(wall.truncated).toBe(true);
    expect(wall.corrupt).toBe(true);
    expect(warnings).toHaveLength(1);
    for (const bad of [
      Uint8Array.of(0, 0, 0, 1, 0xc1),
      Uint8Array.of(0, 0, 0, 1, 0x01),
      Uint8Array.of(0, 0, 0, 2, 0x81, 0xa1),
    ]) {
      const w = await openWall(Uint8Array.of(...two, ...bad), { onWarning: () => undefined });
      expect([w.corrupt, w.table('T').rowCount]).toEqual([true, 2]);
    }
  });
});

describe('WallParser', () => {
  it('gives the same result however the bytes are split', async () => {
    const bytes = basic();
    const whole = await openWall(bytes);
    for (const size of [1, 2, 5, 17, 18, 19, 1000]) {
      const parser = new WallParser();
      for (let at = 0; at < bytes.length; at += size) parser.push(bytes.subarray(at, at + size));
      const wall = parser.finish();
      for (const t of whole.tables.values()) {
        expect(wall.table(t.name).columns(t.variables, { numeric: 'never' })).toEqual(
          t.columns(t.variables, { numeric: 'never' }),
        );
      }
      expect(wall.object('params').fields()).toEqual(whole.object('params').fields());
      expect(wall.truncated).toBe(false);
    }
  });

  it('follows a file as it grows', () => {
    const bytes = basic();
    const headerEnd = 18 + new DataView(bytes.buffer).getUint32(14);
    const parser = new WallParser();
    parser.push(bytes.subarray(0, headerEnd - 1));
    expect(parser.wall).toBeUndefined();
    parser.push(bytes.subarray(headerEnd - 1, headerEnd + 2));
    const wall = parser.wall;
    expect(wall?.table('T').rowCount).toBe(0);
    const seen: number[] = [];
    for (let at = headerEnd + 2; at < bytes.length; at += 3) {
      parser.push(bytes.subarray(at, at + 3));
      seen.push(wall?.table('T').rowCount ?? -1);
    }
    expect(seen[seen.length - 1]).toBe(3);
    expect([...new Set(seen)]).toEqual([0, 1, 2, 3]);
    expect(parser.finish()).toBe(wall);
    expect(() => {
      parser.push(Uint8Array.of(1));
    }).toThrow(ReconError);
  });

  it('refuses a file that is not a wall as soon as its identifier arrives', () => {
    const parser = new WallParser();
    expect(() => {
      parser.push(new TextEncoder().encode('recon:meld:v01'));
    }).toThrow(/Not a wall file/);
  });

  it('refuses to finish before the header', () => {
    const parser = new WallParser();
    parser.push(basic().subarray(0, 20));
    expect(() => parser.finish()).toThrow(/header runs past/);
  });
});
