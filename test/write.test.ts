// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
  decode,
  InvalidTransformError,
  MemorySink,
  MeldWriter,
  MissingDataError,
  openMeld,
  openWall,
  ReconError,
  toWritableStream,
  wall2meld,
  WallParser,
  WallWriter,
  type ByteSink,
} from '../src/index.js';

/** A wall with one table of everything, and an object. */
function sampleWall(sink: ByteSink, flushBytes?: number) {
  const w = new WallWriter(sink, {
    metadata: { solver: 'dassl' },
    ...(flushBytes === undefined ? {} : { flushBytes }),
  });
  const t = w
    .addTable('run', { metadata: { rate: 10n } })
    .addSignal('time', { metadata: { units: 's' } })
    .addSignal('x')
    .addSignal('flag')
    .addAlias('neg_x', 'x', { transform: 'inv', metadata: { note: 'alias' } })
    .addAlias('x2', 'x', { transform: { kind: 'aff', scale: 2, offset: 1 } })
    .addAlias('same', 'x');
  const o = w.addObject('params', { metadata: { source: 'm.mo' } });
  w.finalize();
  return { w, t, o };
}

describe('WallWriter', () => {
  it('writes a wall the reader reads back', async () => {
    const sink = new MemorySink();
    const { w, t, o } = sampleWall(sink);
    t.addRow([0, 1, true]);
    o.addFields({ k: 1, nested: { a: 1 } });
    t.addRow({ flag: false, x: 2, time: 0.5 });
    o.addFields({ nested: { b: 2n } });
    await w.close();
    const wall = await openWall(sink.bytes());
    expect(wall.truncated).toBe(false);
    expect(wall.metadata).toEqual({ solver: 'dassl' });
    const run = wall.table('run');
    expect(run.metadata).toEqual({ rate: 10 });
    expect(run.signals).toEqual(['time', 'x', 'flag']);
    expect(run.aliases).toEqual(['neg_x', 'x2', 'same']);
    expect(run.variableMetadata('time')).toEqual({ units: 's' });
    expect(run.variableMetadata('neg_x')).toEqual({ note: 'alias' });
    expect(run.transform('x2')).toBe('aff(2,1)');
    expect(run.transform('same')).toBeUndefined();
    expect(run.data('time')).toEqual(Float64Array.of(0, 0.5));
    expect(run.data('neg_x')).toEqual(Float64Array.of(-1, -2));
    expect(run.data('x2')).toEqual(Float64Array.of(3, 5));
    expect(run.data('flag')).toEqual([true, false]);
    expect(wall.object('params').fields()).toEqual({ k: 1, nested: { b: 2 } });
    expect(wall.object('params').metadata).toEqual({ source: 'm.mo' });
  });

  it('writes the header with every required key, and no nil (section 3)', async () => {
    const sink = new MemorySink();
    const w = new WallWriter(sink);
    w.addTable('T').addSignal('a');
    await w.close();
    const bytes = sink.bytes();
    const header = decode(bytes.subarray(18, 18 + new DataView(bytes.buffer).getUint32(14)));
    expect(header).toEqual({
      fmeta: {},
      tabs: { T: { sigs: ['a'], als: {}, tmeta: {}, vmeta: {} } },
      objs: {},
    });
  });

  it('buffers entries until flushBytes, and on flush()', async () => {
    const writes: number[] = [];
    const memory = new MemorySink();
    const sink: ByteSink = {
      positional: false,
      write: (bytes, position) => {
        writes.push(bytes.length);
        memory.write(bytes, position);
      },
      close: () => undefined,
    };
    const { w, t } = sampleWall(sink, 100);
    for (let i = 0; i < 10; i++) t.addRow([i, i, true]); // 29 bytes each: sent after rows 4 and 8
    await w.flush();
    const parser = new WallParser();
    parser.push(memory.bytes());
    // A reader of the file so far sees every row: it can follow the writer
    expect(parser.wall?.table('run').rowCount).toBe(10);
    expect(writes.length).toBe(1 + 2 + 1); // header, two full buffers, the rest
    await w.close();
  });

  it('writes to a WritableStream', async () => {
    const chunks: Uint8Array[] = [];
    const stream = new WritableStream<Uint8Array>({ write: (c) => void chunks.push(c) });
    const { w, t } = sampleWall(toWritableStream(stream));
    t.addRow([1, 2, true]);
    await w.close();
    const wall = await openWall(new Blob(chunks as Uint8Array<ArrayBuffer>[]));
    expect(wall.table('run').data('x')).toEqual(Float64Array.of(2));
  });

  it('refuses what would break the format', () => {
    const w = new WallWriter(new MemorySink());
    const t = w.addTable('T').addSignal('a');
    w.addObject('o');
    expect(() => w.addTable('o')).toThrow(/already has a table or object/); // 4.1
    expect(() => w.addObject('T')).toThrow(ReconError);
    expect(() => t.addSignal('a')).toThrow(/already has a variable/); // 4.2
    expect(() => t.addAlias('a', 'a')).toThrow(ReconError);
    expect(() => t.addAlias('b', 'nope')).toThrow(/not a signal/);
    t.addAlias('b', 'a');
    expect(() => t.addAlias('c', 'b')).toThrow(/not a signal/); // 5.2.1: no alias of an alias
    expect(() => t.addAlias('c', 'a', { transform: 'scale(2)' })).toThrow(InvalidTransformError);
    expect(() => t.addAlias('c', 'a', { transform: { kind: 'aff', scale: Infinity, offset: 0 } })).toThrow();
    expect(() => t.addSignal('')).toThrow(/non-empty/);
    expect(() => w.addTable('U', { metadata: [] as never })).toThrow(/plain object/);
    expect(() => {
      t.addRow([1]);
    }).toThrow(/finalize/);
    w.finalize();
    expect(() => t.addSignal('z')).toThrow(/finalized/);
    expect(() => {
      w.finalize();
    }).toThrow(ReconError);
    expect(() => {
      t.addRow([1, 2]);
    }).toThrow(/needs 1 values/);
    expect(() => {
      t.addRow({ b: 1 });
    }).toThrow(/not a signal/);
    expect(() => {
      t.addRow({});
    }).toThrow(/no value for a/);
    expect(() => {
      t.addRow([new Date() as never]);
    }).toThrow(/Cannot write/);
  });

  it('keeps nothing of a row it refuses (9.3)', async () => {
    const sink = new MemorySink();
    const w = new WallWriter(sink);
    const t = w.addTable('T').addSignal('a').addSignal('b');
    w.finalize();
    t.addRow([1, 2]);
    expect(() => {
      t.addRow([3, undefined as never]);
    }).toThrow(ReconError);
    t.addRow([5, 6]);
    await w.close();
    expect((await openWall(sink.bytes())).table('T').data('a')).toEqual(Float64Array.of(1, 5));
  });

  it('reports a failed write, and closes the sink', async () => {
    let closed = false;
    const w = new WallWriter({
      positional: false,
      write: () => Promise.reject(new Error('disk full')),
      close: () => {
        closed = true;
      },
    });
    w.addTable('T').addSignal('a');
    w.finalize();
    await expect(w.flush()).rejects.toThrow('disk full');
    await expect(w.close()).rejects.toThrow('disk full');
    expect(closed).toBe(true);
  });
});

describe('MeldWriter', () => {
  function sample(sink: ByteSink) {
    const m = new MeldWriter(sink, { metadata: { solver: 'dassl' } });
    const t = m
      .addTable('run', { metadata: { rate: 10n } })
      .addSignal('time', { metadata: { units: 's' } })
      .addSignal('x')
      .addSignal('label')
      .addAlias('neg_x', 'x', { transform: 'inv' })
      .addAlias('x2', 'x', { transform: 'aff(2, 1)' });
    const o = m.addObject('params', { metadata: { source: 'm.mo' } });
    m.addTable('empty');
    return { m, t, o };
  }

  it('writes a meld the reader reads back, aliases sharing their signal’s block', async () => {
    const sink = new MemorySink();
    const { m, t, o } = sample(sink);
    m.finalize();
    t.write('time', Float64Array.of(0, 0.5, 1));
    t.write('x', [1, 2, 3]);
    t.write('label', ['a', null, 2n ** 60n]);
    o.write({ k: 1.5, nested: { a: [1n] } });
    await m.close();
    const meld = await openMeld(sink.bytes());
    expect(meld.metadata).toEqual({ solver: 'dassl' });
    expect(meld.compressed).toBe(false);
    const run = meld.table('run');
    expect(run.variables).toEqual(['time', 'x', 'label', 'neg_x', 'x2']);
    expect(run.metadata).toEqual({ rate: 10 });
    expect(run.variableMetadata('time')).toEqual({ units: 's' });
    expect(await run.data('time')).toEqual(Float64Array.of(0, 0.5, 1));
    expect(await run.data('neg_x')).toEqual(Float64Array.of(-1, -2, -3));
    expect(await run.data('x2')).toEqual(Float64Array.of(3, 5, 7));
    expect(await run.data('label')).toEqual(['a', null, 2n ** 60n]);
    expect(meld.table('empty').variables).toEqual([]);
    expect(await meld.object('params').fields()).toEqual({ k: 1.5, nested: { a: [1] } });
    expect(meld.object('params').metadata).toEqual({ source: 'm.mo' });
    // 5.3.3: the data is stored once
    const header = decode(
      sink.bytes().subarray(18, 18 + new DataView(sink.bytes().buffer).getUint32(14)),
    ) as {
      tabs: { run: { toff: Record<string, { i: number; l: number }> } };
    };
    const toff = header.tabs.run.toff;
    expect([toff.neg_x?.i, toff.x2?.i]).toEqual([toff.x?.i, toff.x?.i]);
  });

  it('leaves placeholders a reader treats as missing data if never finished (6.4)', async () => {
    const sink = new MemorySink();
    const { m, t } = sample(sink);
    m.finalize();
    t.write('time', [0]);
    await m.flush();
    // As an interrupted writer leaves it: header with placeholders, one block
    const interrupted = await openMeld(sink.bytes());
    for (const v of ['time', 'x', 'neg_x']) {
      expect(interrupted.table('run').isAvailable(v)).toBe(false);
    }
    await expect(interrupted.table('run').data('x')).rejects.toThrow(MissingDataError);
    // Closing refuses unless told; told, the unwritten parts stay missing
    await expect(m.close()).rejects.toThrow(/Never written: run.x, run.label, params/);
    const sink2 = new MemorySink();
    const second = sample(sink2);
    second.m.finalize();
    second.t.write('time', [0]);
    await second.m.close({ allowMissing: true });
    const partial = await openMeld(sink2.bytes());
    expect(await partial.table('run').data('time')).toEqual(Float64Array.of(0));
    expect(partial.table('run').isAvailable('x')).toBe(false);
    expect(partial.object('params').isAvailable).toBe(false);
  });

  it('refuses what would break the format', () => {
    expect(() => new MeldWriter(toWritableStream(new WritableStream()))).toThrow(/rewrite its header/);
    const { m, t, o } = sample(new MemorySink());
    expect(() => {
      t.write('time', [0]);
    }).toThrow(/finalize/);
    m.finalize();
    t.write('time', [0, 1]);
    expect(() => {
      t.write('time', [0, 1]);
    }).toThrow(/already/);
    expect(() => {
      t.write('x', [0]);
    }).toThrow(/5.3.4/);
    expect(() => {
      t.write('neg_x', [0, 1]);
    }).toThrow(/not a signal/);
    o.write({});
    expect(() => {
      o.write({});
    }).toThrow(/already/);
  });
});

describe('wall2meld', () => {
  it('converts tables, aliases, objects and metadata', async () => {
    const wallSink = new MemorySink();
    const { w, t, o } = sampleWall(wallSink);
    t.addRow([0, 1, true]);
    t.addRow([1, 2, false]);
    o.addFields({ k: 1 });
    o.addFields({ k: 2, j: null });
    await w.close();
    const wall = await openWall(wallSink.bytes());
    const meldSink = new MemorySink();
    await wall2meld(wall, meldSink);
    const meld = await openMeld(meldSink.bytes());
    const run = meld.table('run');
    expect(run.variables).toEqual(wall.table('run').variables);
    for (const v of run.variables) {
      expect(await run.data(v)).toEqual(wall.table('run').data(v));
      expect(run.variableMetadata(v)).toEqual(wall.table('run').variableMetadata(v));
    }
    expect(run.metadata).toEqual({ rate: 10 });
    expect(meld.metadata).toEqual({ solver: 'dassl' });
    expect(await meld.object('params').fields()).toEqual({ k: 2, j: null });
  });

  it('leaves out aliases it cannot store, and says so', async () => {
    const sink = new MemorySink();
    // Written by hand: a writer would refuse these
    const { buildWall } = await import('./build.js');
    const wall = await openWall(
      buildWall(
        {
          tabs: {
            T: {
              sigs: ['a'],
              als: { bad: { s: 'a', t: 'scale(2)' }, lost: { s: 'zz' }, ok: { s: 'a', t: 'inv' } },
            },
          },
        },
        [{ T: [1] }],
      ),
      { onWarning: () => undefined },
    );
    const warnings: string[] = [];
    await wall2meld(wall, sink, { onWarning: (m) => warnings.push(m) });
    const meld = await openMeld(sink.bytes());
    expect(meld.table('T').variables).toEqual(['a', 'ok']);
    expect(warnings).toHaveLength(2);
  });
});
