// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * Every conformance fixture, read, written again by our writers, and read
 * back: the result must still match the fixture's expected JSON. Walls are
 * also converted with wall2meld. Melds are written uncompressed and gzipped,
 * with and without the shuffle. Plus the Node file sink.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MemorySink,
  MeldWriter,
  openMeld,
  openWall,
  wall2meld,
  WallWriter,
  type MeldCompressionOptions,
  type MeldReader,
  type ReconMap,
  type Wall,
} from '../src/index.js';
import { fileSink, fromFile } from '../src/node.js';
import { canonicalMeld, canonicalWall, compare, parseJson, type Fixture, type Json } from './canonical.js';

const fixture = (file: string) => fileURLToPath(new URL(`fixtures/${file}`, import.meta.url));
const index = parseJson(await readFile(fixture('index.json'), 'utf8')) as unknown as { fixtures: Fixture[] };
const usable = index.fixtures.filter((f) => !f.error && f.expected !== undefined);
const nonEmpty = (m: ReconMap) => (Object.keys(m).length > 0 ? { metadata: m } : {});

async function rewriteWall(wall: Wall): Promise<Uint8Array> {
  const sink = new MemorySink();
  const w = new WallWriter(sink, nonEmpty(wall.metadata));
  const tables = [...wall.tables.values()].map((table) => {
    const t = w.addTable(table.name, nonEmpty(table.metadata));
    for (const s of table.signals) t.addSignal(s, nonEmpty(table.variableMetadata(s)));
    for (const a of table.aliases) {
      const transform = table.transform(a);
      t.addAlias(a, table.aliasOf(a) ?? '', {
        ...nonEmpty(table.variableMetadata(a)),
        ...(transform === undefined ? {} : { transform }),
      });
    }
    return [table, t] as const;
  });
  const objects = [...wall.objects.values()].map(
    (o) => [o, w.addObject(o.name, nonEmpty(o.metadata))] as const,
  );
  w.finalize();
  for (const [table, t] of tables) {
    const columns = table.signals.map((s) => table.data(s, { numeric: 'never' }) as unknown[]);
    for (let r = 0; r < table.rowCount; r++) t.addRow(columns.map((c) => c[r] as never));
  }
  for (const [o, writer] of objects) writer.addFields(o.fields());
  await w.close();
  return sink.bytes();
}

const compressions: MeldCompressionOptions[] = [
  {},
  { compress: 'gzip' },
  { compress: 'gzip', shuffle: false },
];

async function rewriteMeld(meld: MeldReader, compression: MeldCompressionOptions): Promise<Uint8Array> {
  const sink = new MemorySink();
  const m = new MeldWriter(sink, { ...nonEmpty(meld.metadata), ...compression });
  // A meld does not record which variables are aliases: each is written as a signal, transformed
  const tables = [...meld.tables.values()].map((table) => {
    const t = m.addTable(table.name, nonEmpty(table.metadata));
    for (const v of table.variables) t.addSignal(v, nonEmpty(table.variableMetadata(v)));
    return [table, t] as const;
  });
  const objects = [...meld.objects.values()].map(
    (o) => [o, m.addObject(o.name, nonEmpty(o.metadata))] as const,
  );
  m.finalize();
  for (const [table, t] of tables) {
    for (const [v, data] of await table.columns(table.variables)) t.write(v, data);
  }
  for (const [o, writer] of objects) writer.write(await o.fields());
  await m.close();
  return sink.bytes();
}

describe('fixtures written again', () => {
  for (const f of usable) {
    it(f.name, async () => {
      const bytes = new Uint8Array(await readFile(fixture(f.file)));
      const expected = parseJson(await readFile(fixture(f.expected ?? ''), 'utf8'));
      if (f.file.endsWith('.wll')) {
        const wall = await openWall(bytes, { onWarning: () => undefined });
        const again = await openWall(await rewriteWall(wall));
        expect(again.truncated).toBe(false);
        expect(compare(expected, await canonicalWall(again))).toEqual([]);
        // wall2meld: the same content as a meld
        for (const compression of compressions) {
          const sink = new MemorySink();
          await wall2meld(wall, sink, compression);
          const asMeld = (await canonicalMeld(await openMeld(sink.bytes()))) as Record<string, Json>;
          expect(compare({ ...(expected as Record<string, Json>), format: 'meld' }, asMeld)).toEqual([]);
        }
      } else {
        const meld = await openMeld(bytes, { onWarning: () => undefined });
        for (const compression of compressions) {
          const again = await openMeld(await rewriteMeld(meld, compression));
          expect(compare(expected, await canonicalMeld(again))).toEqual([]);
        }
      }
    });
  }
});

describe('fileSink', () => {
  it('writes walls and melds to disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tsrecon-'));
    try {
      const w = new WallWriter(await fileSink(join(dir, 'a.wll')));
      const t = w.addTable('T').addSignal('a');
      w.finalize();
      for (let i = 0; i < 1000; i++) t.addRow([i]);
      await w.close();
      await using wallFile = await fromFile(join(dir, 'a.wll'));
      const wall = await openWall(wallFile);
      expect(wall.table('T').rowCount).toBe(1000);

      const m = new MeldWriter(await fileSink(join(dir, 'a.mld')));
      const mt = m.addTable('T').addSignal('a').addAlias('b', 'a', { transform: 'inv' });
      m.finalize();
      mt.write('a', wall.table('T').numbers('a'));
      await m.close();
      await using meldFile = await fromFile(join(dir, 'a.mld'));
      const meld = await openMeld(meldFile);
      expect((await meld.table('T').numbers('b'))[999]).toBe(-999);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
