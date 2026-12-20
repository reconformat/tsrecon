// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { HttpError, ReconFormatError, SourceChangedError } from './errors.js';
import { checkRange, type RandomAccessSource, type ReadOptions } from './source.js';

/** Options for {@link fromUrl}. */
export interface UrlSourceOptions {
  /** The `fetch` to use, for example one that adds authentication. Defaults to the global one. */
  fetch?: typeof fetch;
  /** Headers sent with every request, for example `Authorization`. */
  headers?: Record<string, string>;
  /** Whether to send cookies cross-origin. Passed to `fetch`. */
  credentials?: RequestCredentials;
  /**
   * The first read that starts within this many bytes of the start of the
   * file fetches them all and keeps them, so a meld's header usually costs one
   * request (CLARIFICATIONS.md 10.1). Defaults to 64 KiB; 0 turns it off.
   */
  prefetch?: number;
}

/** The default {@link UrlSourceOptions.prefetch}: 64 KiB. */
export const DEFAULT_PREFETCH: number = 64 * 1024;

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

class UrlSource implements RandomAccessSource {
  private readonly url: string;
  private readonly fetch: typeof fetch;
  private readonly headers: Record<string, string>;
  private readonly credentials: RequestCredentials | undefined;
  private readonly prefetch: number;
  /** The first `prefetch` bytes (or more), being fetched. */
  private head: Promise<Uint8Array> | undefined;
  /** The same, once fetched. */
  private headBytes: Uint8Array | undefined;
  /** The whole file, once a server has sent it (ignoring Range). */
  private whole: Uint8Array | undefined;
  private knownSize: number | undefined;
  /** The ETag (or Last-Modified) of the first response. */
  private validator: string | undefined;

  constructor(url: string, options: UrlSourceOptions) {
    this.url = url;
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.headers = options.headers ?? {};
    this.credentials = options.credentials;
    this.prefetch = options.prefetch ?? DEFAULT_PREFETCH;
  }

  async size(options?: ReadOptions): Promise<number | undefined> {
    if (this.knownSize !== undefined || this.whole) return this.knownSize;
    if (this.prefetch > 0) {
      await this.read(0, 1, options);
      // The prefetch's Content-Range gives the size, if the server lets us read it
      const size = this.knownSize as number | undefined;
      if (size !== undefined) return size;
    }
    // Content-Range was not readable (cross-origin without Access-Control-Expose-Headers),
    // or prefetch is off: ask for the length. A compressed response's length is not the file's.
    const res = await this.request('HEAD', undefined, options?.signal);
    const length = res.headers.get('Content-Length');
    if (res.ok && length !== null && !res.headers.get('Content-Encoding')) {
      this.knownSize = Number(length);
    }
    return this.knownSize;
  }

  async read(offset: number, length: number, options?: ReadOptions): Promise<Uint8Array> {
    checkRange(offset, length);
    options?.signal?.throwIfAborted();
    if (length === 0) return new Uint8Array(0);
    const end = offset + length;
    if (this.whole) return this.whole.subarray(offset, end);
    if (this.headBytes && end <= this.headBytes.length) return this.headBytes.subarray(offset, end);
    if (this.prefetch > 0 && offset < this.prefetch) {
      if (!this.head) {
        const head = this.fetchRange(0, Math.max(this.prefetch, end), options?.signal);
        this.head = head;
        head.then(
          (bytes) => {
            this.headBytes = bytes;
          },
          () => undefined,
        );
        // A failed prefetch is retried by the next read
        head.catch(() => {
          if (this.head === head) this.head = undefined;
        });
      }
      const head = await this.head;
      // The prefetch may have found a server that ignores Range
      const whole = this.whole as Uint8Array | undefined;
      if (whole) return whole.subarray(offset, end);
      // The head ends early only where the file does
      if (end <= head.length || head.length < this.prefetch) return head.subarray(offset, end);
    }
    return this.fetchRange(offset, end, options?.signal);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  private request(method: string, range: string | undefined, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { ...this.headers };
    if (range) headers.Range = range;
    const init: RequestInit = { method, headers };
    if (signal) init.signal = signal;
    if (this.credentials) init.credentials = this.credentials;
    return this.fetch(this.url, init);
  }

  /** Fetches bytes [from, to), or fewer at the end of the file. */
  private async fetchRange(from: number, to: number, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.request('GET', `bytes=${String(from)}-${String(to - 1)}`, signal);
    if (res.status === 416) {
      // The range starts at or past the end of the file
      await res.body?.cancel();
      const total = /\/(\d+)$/.exec(res.headers.get('Content-Range') ?? '');
      if (total?.[1] !== undefined) this.knownSize = Number(total[1]);
      return new Uint8Array(0);
    }
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel();
      throw new HttpError(res.status, this.url);
    }
    this.checkValidator(res);
    const body = new Uint8Array(await res.arrayBuffer());
    if (res.status === 200) {
      // The server ignored Range and sent the whole file: keep it (CLARIFICATIONS.md 10)
      this.whole = body;
      this.knownSize = body.length;
      return body.subarray(from, to);
    }
    const range = res.headers.get('Content-Range');
    if (range !== null) {
      const m = CONTENT_RANGE.exec(range.trim());
      if (m?.[1] === undefined || Number(m[1]) !== from) {
        throw new ReconFormatError(`Asked ${this.url} for bytes ${String(from)}-, got ${range}`);
      }
      if (m[3] !== undefined && m[3] !== '*') this.knownSize = Number(m[3]);
    }
    return body.length > to - from ? body.subarray(0, to - from) : body;
  }

  private checkValidator(res: Response): void {
    // Readable cross-origin only if the server exposes it; then there is nothing to check
    const validator = res.headers.get('ETag') ?? res.headers.get('Last-Modified');
    if (validator === null) return;
    if (this.validator === undefined) {
      this.validator = validator;
    } else if (validator !== this.validator) {
      throw new SourceChangedError(
        `${this.url} changed while being read (was ${this.validator}, now ${validator})`,
      );
    }
  }
}

/**
 * A source over a URL, read with HTTP `Range` requests (CLARIFICATIONS.md 10).
 * Works with any `fetch`: browsers, Node, Deno, workers.
 *
 * - The first read near the start fetches {@link UrlSourceOptions.prefetch}
 *   bytes and keeps them.
 * - A server that ignores `Range` and answers 200 is handled: the whole body is
 *   kept, and later reads need no more requests.
 * - If the file's ETag (or Last-Modified) changes between requests, reads
 *   throw {@link SourceChangedError} rather than mix two versions.
 * - Cross-origin, a single-range `Range` header needs no CORS preflight; the
 *   server should list `Content-Range` and `ETag` in
 *   `Access-Control-Expose-Headers`, or the size and change checks are skipped.
 */
export function fromUrl(url: string | URL, options: UrlSourceOptions = {}): RandomAccessSource {
  return new UrlSource(url.toString(), options);
}
