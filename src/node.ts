// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * Everything in `@reconformat/recon`, plus access to files through Node's `fs`.
 *
 * @packageDocumentation
 */
import { open, type FileHandle } from 'node:fs/promises';
import { detectFormat, IDENTIFIER_LENGTH, type ReconFormat } from './format.js';
import type { ByteSink } from './sink.js';
import { checkRange, type RandomAccessSource, type ReadOptions } from './source.js';

export * from './index.js';

class FileSource implements RandomAccessSource {
  private closed = false;

  constructor(private readonly file: FileHandle) {}

  async size(): Promise<number> {
    return (await this.file.stat()).size;
  }

  async read(offset: number, length: number, options?: ReadOptions): Promise<Uint8Array> {
    checkRange(offset, length);
    const out = new Uint8Array(length);
    let done = 0;
    // Positional reads: concurrent reads do not disturb each other
    while (done < length) {
      options?.signal?.throwIfAborted();
      const { bytesRead } = await this.file.read(out, done, length - done, offset + done);
      if (bytesRead === 0) break;
      done += bytesRead;
    }
    return done < length ? out.subarray(0, done) : out;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.file.close();
  }
}

/**
 * A source over a file on disk, opened read-only. Close it when done
 * (`await using source = await fromFile(path)` closes it automatically).
 */
export async function fromFile(path: string | URL): Promise<RandomAccessSource & AsyncDisposable> {
  const source = new FileSource(await open(path, 'r'));
  return Object.assign(source, {
    [Symbol.asyncDispose]: (): Promise<void> => source.close(),
  });
}

/**
 * Says which format a file is from its identifier, or `undefined` if it is not
 * a recon v01 file.
 */
export async function detectFileFormat(path: string | URL): Promise<ReconFormat | undefined> {
  const file = await open(path, 'r');
  try {
    const bytes = new Uint8Array(IDENTIFIER_LENGTH);
    const { bytesRead } = await file.read(bytes, 0, IDENTIFIER_LENGTH, 0);
    return detectFormat(bytes.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

/**
 * A sink writing to a file on disk, created or emptied first. It writes at
 * any position, so it serves both writers; closing the writer closes it.
 */
export async function fileSink(path: string | URL): Promise<ByteSink> {
  const file = await open(path, 'w');
  let closed = false;
  return {
    positional: true,
    async write(bytes: Uint8Array, position: number): Promise<void> {
      let done = 0;
      while (done < bytes.length) {
        const { bytesWritten } = await file.write(bytes, done, bytes.length - done, position + done);
        done += bytesWritten;
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await file.close();
    },
  };
}
