// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toCanonical } from '../src/dump.js';
import { encode, type WritableValue } from '../src/encode.js';
import { openMeld } from '../src/meld.js';
import { main } from '../src/scenario.js';
import { fromBytes } from '../src/source.js';
import { openWall } from '../src/wall.js';

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'recon-write-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function run(scenario: WritableValue, out: string) {
  const path = join(dir, 'scenario.msgpack');
  await writeFile(path, encode(scenario));
  let err = '';
  const status = await main(
    [path, join(dir, out)],
    () => undefined,
    (t) => (err += t),
  );
  return { status, err };
}

const scenario = {
  metadata: { title: 's' },
  tables: [
    {
      name: 'T',
      metadata: { solver: 'x' },
      signals: [
        { name: 'time', type: 'float64', metadata: { units: 's' } },
        { name: 'n', type: 'int', metadata: {} },
        { name: 'b', type: 'bool', metadata: {} },
        { name: 's', type: 'string', metadata: {} },
      ],
      aliases: [{ name: 'm', of: 'n', transform: 'inv', metadata: {} }],
      rows: [
        [0, 1n, true, 'a'],
        [0.5, 2n ** 63n + 1n, false, 'é'],
      ],
    },
  ],
  objects: [{ name: 'O', metadata: {}, fields: [{ a: 1n }, { a: 2n, b: 'x' }] }],
};

describe('recon-write', () => {
  for (const ext of ['wll', 'mld']) {
    it(`writes a scenario as a ${ext}`, async () => {
      expect(await run(scenario, `s.${ext}`)).toEqual({ status: 0, err: '' });
      const source = fromBytes(await readFile(join(dir, `s.${ext}`)));
      const c = await toCanonical(ext === 'wll' ? await openWall(source) : await openMeld(source));
      expect(c).toMatchObject({
        metadata: { title: 's' },
        tables: {
          T: {
            metadata: { solver: 'x' },
            variables: {
              time: { metadata: { units: 's' }, values: [0, 0.5] },
              n: { values: [1, 2n ** 63n + 1n] },
              m: { values: [-1, -(2n ** 63n + 1n)] },
              b: { values: [true, false] },
              s: { values: ['a', 'é'] },
            },
          },
        },
        objects: { O: { fields: { a: 2, b: 'x' } } },
      });
    });
  }

  it('exits 3 for float 32', async () => {
    const s = { tables: [{ name: 'T', signals: [{ name: 'x', type: 'float32' }], rows: [[1.5]] }] };
    const { status, err } = await run(s, 's.mld');
    expect(status).toBe(3);
    expect(err).toMatch(/float 64 only/);
  });

  it('exits 2 for bad usage', async () => {
    expect(
      await main(
        [],
        () => undefined,
        () => undefined,
      ),
    ).toBe(2);
  });
});
