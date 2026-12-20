// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { fromUrl, HttpError, SourceChangedError } from '../src/index.js';

const URL_ = 'https://example.com/file.mld';

interface ServerOptions {
  /** Answer 200 with the whole file, as a server that ignores Range does. */
  ignoreRange?: boolean;
  /** Leave out Content-Range and ETag, as a cross-origin response that exposes neither. */
  hideHeaders?: boolean;
  etag?: () => string;
  status?: number;
}

/** A fetch that serves `data`, recording each request's Range ('none' for a HEAD). */
function server(data: Uint8Array, options: ServerOptions = {}) {
  const requests: string[] = [];
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    expect((input as string | URL).toString()).toBe(URL_);
    const headers = new Headers(init?.headers);
    const etag = options.etag?.() ?? '"v1"';
    const meta: Record<string, string> = options.hideHeaders ? {} : { ETag: etag };
    if (init?.method === 'HEAD') {
      requests.push('HEAD');
      return Promise.resolve(
        new Response(null, { status: 200, headers: { 'Content-Length': String(data.length), ...meta } }),
      );
    }
    const range = headers.get('Range') ?? 'none';
    requests.push(range);
    if (options.status) return Promise.resolve(new Response('no', { status: options.status }));
    if (options.ignoreRange || range === 'none') {
      return Promise.resolve(new Response(data.slice(), { status: 200, headers: meta }));
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) throw new Error(`bad range ${range}`);
    const from = Number(m[1]);
    if (from >= data.length) {
      return Promise.resolve(
        new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${String(data.length)}` } }),
      );
    }
    const to = Math.min(Number(m[2]), data.length - 1);
    const h: Record<string, string> = { ...meta };
    if (!options.hideHeaders)
      h['Content-Range'] = `bytes ${String(from)}-${String(to)}/${String(data.length)}`;
    return Promise.resolve(new Response(data.slice(from, to + 1), { status: 206, headers: h }));
  };
  return { fetch, requests };
}

const big = Uint8Array.from({ length: 200_000 }, (_, i) => i % 251);
const expectBytes = (actual: Uint8Array, from: number, to: number) => {
  expect(actual).toEqual(big.slice(from, to));
};

describe('fromUrl', () => {
  it('prefetches 64 KiB and serves later reads near the start from them', async () => {
    const s = server(big);
    const source = fromUrl(URL_, { fetch: s.fetch });
    expectBytes(await source.read(0, 18), 0, 18);
    expectBytes(await source.read(18, 1000), 18, 1018);
    expectBytes(await source.read(65_000, 536), 65_000, 65_536);
    expect(s.requests).toEqual(['bytes=0-65535']);
    expect(await source.size()).toBe(200_000);
    expect(s.requests).toHaveLength(1);
  });

  it('reads exact ranges beyond the prefetch, and short at the end', async () => {
    const s = server(big);
    const source = fromUrl(URL_, { fetch: s.fetch });
    expectBytes(await source.read(100_000, 10), 100_000, 100_010);
    expectBytes(await source.read(65_000, 1000), 65_000, 66_000);
    expectBytes(await source.read(65_500, 500), 65_500, 66_000);
    expectBytes(await source.read(199_990, 100), 199_990, 200_000);
    expect((await source.read(200_000, 10)).length).toBe(0);
    expect(s.requests).toEqual([
      'bytes=100000-100009',
      // the prefetch is stretched to cover the read that starts it
      'bytes=0-65999',
      'bytes=199990-200089',
      'bytes=200000-200009',
    ]);
  });

  it('fetches a first read longer than the prefetch whole', async () => {
    const s = server(big);
    const source = fromUrl(URL_, { fetch: s.fetch });
    expectBytes(await source.read(10, 70_000), 10, 70_010);
    expectBytes(await source.read(69_000, 1000), 69_000, 70_000);
    expect(s.requests).toEqual(['bytes=0-70009']);
  });

  it('shares one prefetch between concurrent reads', async () => {
    const s = server(big);
    const source = fromUrl(URL_, { fetch: s.fetch });
    const [a, b] = await Promise.all([source.read(0, 18), source.read(100, 18)]);
    expectBytes(a, 0, 18);
    expectBytes(b, 100, 118);
    expect(s.requests).toEqual(['bytes=0-65535']);
  });

  it('serves a file shorter than the prefetch from one request', async () => {
    const small = big.slice(0, 1000);
    const s = server(small);
    const source = fromUrl(URL_, { fetch: s.fetch });
    expect(await source.read(0, 10)).toEqual(small.slice(0, 10));
    expect(await source.read(990, 100)).toEqual(small.slice(990));
    expect((await source.read(5000, 10)).length).toBe(0);
    expect(s.requests).toEqual(['bytes=0-65535']);
  });

  it('can turn the prefetch off', async () => {
    const s = server(big);
    const source = fromUrl(URL_, { fetch: s.fetch, prefetch: 0 });
    expectBytes(await source.read(0, 18), 0, 18);
    expect(s.requests).toEqual(['bytes=0-17']);
    expect(await source.size()).toBe(200_000);
  });

  it('keeps the whole body from a server that ignores Range (CLARIFICATIONS.md 10)', async () => {
    const s = server(big, { ignoreRange: true });
    const source = fromUrl(URL_, { fetch: s.fetch });
    expectBytes(await source.read(100_000, 10), 100_000, 100_010);
    expectBytes(await source.read(5, 10), 5, 15);
    expectBytes(await source.read(150_000, 10), 150_000, 150_010);
    expect(await source.size()).toBe(200_000);
    expect(s.requests).toHaveLength(1);
  });

  it('works without Content-Range and ETag, asking for the size with HEAD', async () => {
    const s = server(big, { hideHeaders: true });
    const source = fromUrl(URL_, { fetch: s.fetch });
    expectBytes(await source.read(150_000, 10), 150_000, 150_010);
    expect(await source.size()).toBe(200_000);
    expect(s.requests).toEqual(['bytes=150000-150009', 'bytes=0-65535', 'HEAD']);
  });

  it('refuses to mix two versions of a file', async () => {
    let version = 1;
    const s = server(big, { etag: () => `"v${String(version)}"` });
    const source = fromUrl(URL_, { fetch: s.fetch });
    await source.read(0, 18);
    version = 2;
    await expect(source.read(100_000, 10)).rejects.toThrow(SourceChangedError);
  });

  it('throws HttpError for a failed request, and retries the prefetch next time', async () => {
    const options: ServerOptions = { status: 404 };
    const s = server(big, options);
    const source = fromUrl(URL_, { fetch: s.fetch });
    const error: unknown = await source.read(0, 10).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(404);
    delete options.status;
    expectBytes(await source.read(0, 10), 0, 10);
  });

  it('sends the given headers and passes the signal to fetch', async () => {
    let seen: RequestInit | undefined;
    const s = server(big);
    const controller = new AbortController();
    const source = fromUrl(new URL(URL_), {
      headers: { Authorization: 'Bearer x' },
      credentials: 'include',
      fetch: (input, init) => {
        seen = init;
        return s.fetch(input, init);
      },
    });
    await source.read(0, 1, { signal: controller.signal });
    expect(new Headers(seen?.headers).get('Authorization')).toBe('Bearer x');
    expect(seen?.signal).toBe(controller.signal);
    expect(seen?.credentials).toBe('include');
    controller.abort(new Error('stop'));
    await expect(source.read(0, 1, { signal: controller.signal })).rejects.toThrow('stop');
  });
});
