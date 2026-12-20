// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { ReconFormatError } from './errors.js';

/** Options for one read. */
export interface ReadOptions {
  /** Cancels the read: it then rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * Random access to the bytes of a file, wherever it is: in memory, on disk or
 * behind a URL. Readers fetch only the ranges they need.
 */
export interface RandomAccessSource {
  /** The file's size in bytes, or `undefined` if it cannot be known. */
  size(options?: ReadOptions): Promise<number | undefined>;

  /**
   * Reads `length` bytes starting at `offset`. The result is shorter only when
   * the file ends first (empty at or past the end). It may share memory with
   * the source's own buffers: do not modify it.
   */
  read(offset: number, length: number, options?: ReadOptions): Promise<Uint8Array>;

  /** Releases what the source holds open (a file handle). */
  close(): Promise<void>;
}

/** Checks that an offset and length are non-negative safe integers. */
export function checkRange(offset: number, length: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(`Offset must be a non-negative integer, not ${String(offset)}`);
  }
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`Length must be a non-negative integer, not ${String(length)}`);
  }
}

/**
 * Reads exactly `length` bytes.
 *
 * @throws {@link ReconFormatError} if the file ends first
 */
export async function readExactly(
  source: RandomAccessSource,
  offset: number,
  length: number,
  options?: ReadOptions,
): Promise<Uint8Array> {
  const bytes = await source.read(offset, length, options);
  if (bytes.length < length) {
    throw new ReconFormatError(
      `The file ends at byte ${String(offset + bytes.length)}, inside the ${String(length)} bytes at ${String(offset)}`,
    );
  }
  return bytes;
}

/** Data a source can be made from in any runtime. */
export type BytesLike = ArrayBuffer | ArrayBufferView | Blob;

/** @internal A byte view of an ArrayBuffer or any view of one. */
export function asUint8Array(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  return data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

class BytesSource implements RandomAccessSource {
  constructor(private readonly bytes: Uint8Array) {}

  size(): Promise<number> {
    return Promise.resolve(this.bytes.length);
  }

  read(offset: number, length: number, options?: ReadOptions): Promise<Uint8Array> {
    // Bad arguments reject rather than throw, as in the other sources
    try {
      checkRange(offset, length);
      options?.signal?.throwIfAborted();
    } catch (e) {
      return Promise.reject(e as Error);
    }
    return Promise.resolve(this.bytes.subarray(offset, Math.min(offset + length, this.bytes.length)));
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

class BlobSource implements RandomAccessSource {
  constructor(private readonly blob: Blob) {}

  size(): Promise<number> {
    return Promise.resolve(this.blob.size);
  }

  async read(offset: number, length: number, options?: ReadOptions): Promise<Uint8Array> {
    checkRange(offset, length);
    options?.signal?.throwIfAborted();
    const buffer = await this.blob.slice(offset, offset + length).arrayBuffer();
    options?.signal?.throwIfAborted();
    return new Uint8Array(buffer);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * A source over bytes already in memory, or over a `Blob` or `File` (read a
 * range at a time, so a large file picked in a browser is never loaded whole).
 * Bytes are not copied: do not modify them while the source is in use.
 */
export function fromBytes(data: BytesLike): RandomAccessSource {
  if (typeof Blob !== 'undefined' && data instanceof Blob) return new BlobSource(data);
  return new BytesSource(asUint8Array(data as ArrayBuffer | ArrayBufferView));
}

/** @internal Whether a value is a {@link RandomAccessSource}. */
export function isSource(input: unknown): input is RandomAccessSource {
  return (
    typeof input === 'object' &&
    input !== null &&
    typeof (input as RandomAccessSource).read === 'function' &&
    typeof (input as RandomAccessSource).size === 'function'
  );
}
