// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fromFile, fromUrl } from '../src/node.js';

const data = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 7) % 256);

describe('fromFile', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tsrecon-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads ranges, concurrently, and short at the end', async () => {
    const path = join(dir, 'data.bin');
    await writeFile(path, data);
    await using source = await fromFile(path);
    expect(await source.size()).toBe(300_000);
    const [a, b] = await Promise.all([source.read(10, 100_000), source.read(250_000, 100_000)]);
    expect(a).toEqual(data.slice(10, 100_010));
    expect(b).toEqual(data.slice(250_000));
    expect((await source.read(300_000, 1)).length).toBe(0);
    await expect(source.read(-1, 1)).rejects.toThrow(RangeError);
  });
});

describe('fromUrl against a real HTTP server', () => {
  let server: Server;
  let url: string;
  const ranges: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const range = req.headers.range;
      ranges.push(range ?? 'none');
      const m = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
      if (!m) {
        res.writeHead(200, { 'Content-Length': data.length, ETag: '"a"' });
        res.end(data);
        return;
      }
      const from = Number(m[1]);
      const to = Math.min(Number(m[2]), data.length - 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${String(from)}-${String(to)}/${String(data.length)}`,
        'Content-Length': to - from + 1,
        ETag: '"a"',
      });
      res.end(data.subarray(from, to + 1));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/data.bin`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('reads ranges with the global fetch', async () => {
    const source = fromUrl(url);
    expect(await source.read(0, 18)).toEqual(data.slice(0, 18));
    expect(await source.read(200_000, 50)).toEqual(data.slice(200_000, 200_050));
    expect(await source.size()).toBe(300_000);
    expect(ranges).toEqual(['bytes=0-65535', 'bytes=200000-200049']);
  });
});
