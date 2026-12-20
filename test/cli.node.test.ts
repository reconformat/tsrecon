// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { compare, parseJson } from './canonical.js';

const fixture = (file: string) => fileURLToPath(new URL(`fixtures/${file}`, import.meta.url));

async function run(...args: string[]) {
  let out = '';
  let err = '';
  const status = await main(
    args,
    (t) => (out += t),
    (t) => (err += t),
  );
  return { status, out, err };
}

let server: Server;
let base = '';
beforeAll(async () => {
  // Serves the fixtures, honouring single byte ranges
  server = createServer((req, res) => {
    void readFile(fixture(decodeURIComponent((req.url ?? '').slice(1)))).then(
      (bytes) => {
        const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        if (!m) {
          res.writeHead(200, { 'Content-Length': bytes.length }).end(bytes);
          return;
        }
        const from = Number(m[1]);
        const to = Math.min(Number(m[2]), bytes.length - 1);
        res
          .writeHead(206, { 'Content-Range': `bytes ${String(from)}-${String(to)}/${String(bytes.length)}` })
          .end(bytes.subarray(from, to + 1));
      },
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
});
afterAll(
  () =>
    new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    ),
);

describe('recon-dump', () => {
  it.each(['meld-types/types.mld', 'wall-full/full.wll'])(
    'prints %s as its expected canonical JSON, from a file or a URL',
    async (file) => {
      const expected = parseJson(await readFile(fixture(file.replace(/[^/]+$/, 'expected.json')), 'utf8'));
      for (const target of [fixture(file), base + file]) {
        const { status, out, err } = await run(target);
        expect([status, err]).toEqual([0, '']);
        // By value, as compare.py does: an integer 0 negated by inv is -0 in JavaScript
        expect(compare(expected, parseJson(out))).toEqual([]);
      }
    },
  );

  it('reports a truncated wall on standard error, and still prints it', async () => {
    const { status, out, err } = await run(fixture('wall-truncated-entry/truncated-entry.wll'));
    expect(status).toBe(0);
    expect(err).toMatch(/^recon-dump: .*9\.1/);
    const expected = parseJson(await readFile(fixture('wall-truncated-entry/expected.json'), 'utf8'));
    expect(compare(expected, parseJson(out))).toEqual([]);
  });

  it.each([
    ['a file that is not recon', fixture('error-bad-identifier/bad-identifier.mld'), 1],
    ['a missing file', fixture('nope.mld'), 1],
    ['a URL that is missing', 'http://127.0.0.1:1/nope.mld', 1],
  ])('exits 1 for %s', async (_, target, code) => {
    const { status, out, err } = await run(target);
    expect([status, out]).toEqual([code, '']);
    expect(err).toMatch(/^recon-dump: /);
  });

  it('exits 1 for a meld whose codec it cannot decompress, from a file or a URL (7.5)', async () => {
    const file = 'error-unknown-codec/unknown-codec.mld';
    for (const target of [fixture(file), base + file]) {
      const { status, out, err } = await run(target);
      expect([status, out]).toEqual([1, '']);
      expect(err).toMatch(/^recon-dump: .*lzma.*7\.5/);
    }
  });

  it('prints a gzip meld with shuffled columns', async () => {
    const { status, out, err } = await run(fixture('meld-gzip-shuffle/shuffle.mld'));
    expect([status, err]).toEqual([0, '']);
    const expected = parseJson(await readFile(fixture('meld-gzip-shuffle/expected.json'), 'utf8'));
    expect(compare(expected, parseJson(out))).toEqual([]);
  });

  it('prints usage', async () => {
    expect((await run()).status).toBe(2);
    expect((await run('a', 'b')).err).toMatch(/^Usage/);
    expect(await run('--help')).toMatchObject({ status: 0, out: expect.stringMatching(/^Usage/) as unknown });
  });
});
