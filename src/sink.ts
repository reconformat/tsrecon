// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * Where writers put their bytes.
 *
 * @module
 */
import { ReconError } from './errors.js';

/**
 * Somewhere bytes can be written. A wall writer only appends; a meld writer
 * also goes back once to rewrite its header, so it needs a sink that can
 * write at any position ({@link ByteSink.positional}).
 */
export interface ByteSink {
  /** Writes bytes at a position. Writes are issued one at a time, in order. */
  write(bytes: Uint8Array, position: number): Promise<void> | void;
  /** Whether {@link write} accepts positions before the end. */
  readonly positional: boolean;
  /** Finishes writing, for example closing a file. */
  close(): Promise<void> | void;
}

/** Collects the bytes in memory: read them with {@link bytes} or {@link blob}. */
export class MemorySink implements ByteSink {
  readonly positional = true;
  private buffer = new Uint8Array(1024);
  private size = 0;

  write(bytes: Uint8Array, position: number): void {
    const end = position + bytes.length;
    if (end > this.buffer.length) {
      const grown = new Uint8Array(Math.max(this.buffer.length * 2, end));
      grown.set(this.buffer.subarray(0, this.size));
      this.buffer = grown;
    }
    this.buffer.set(bytes, position);
    this.size = Math.max(this.size, end);
  }

  close(): void {
    // Nothing to release
  }

  /** The bytes written so far, as a copy. */
  bytes(): Uint8Array<ArrayBuffer> {
    return this.buffer.slice(0, this.size);
  }

  /** The bytes written so far, as a `Blob`. */
  blob(type = 'application/octet-stream'): Blob {
    return new Blob([this.bytes()], { type });
  }
}

/**
 * Writes to a `WritableStream`, such as a file picked with the File System
 * Access API or an HTTP upload. Appends only, so it suits walls, not melds.
 * Closing the sink closes the stream.
 */
export function toWritableStream(stream: WritableStream<Uint8Array>): ByteSink {
  const writer = stream.getWriter();
  let end = 0;
  return {
    positional: false,
    async write(bytes: Uint8Array, position: number): Promise<void> {
      if (position !== end) throw new ReconError('A stream can only be appended to');
      end += bytes.length;
      // The stream may keep the chunk: give it its own copy
      await writer.write(bytes.slice());
    },
    async close(): Promise<void> {
      await writer.close();
    },
  };
}

/** @internal Serialises writes to a sink and remembers the first failure. */
export class SinkQueue {
  private chain: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | undefined;

  constructor(private readonly sink: ByteSink) {}

  /** Queues a write; `bytes` must not be changed afterwards. */
  write(bytes: Uint8Array, position: number): void {
    this.check();
    this.chain = this.chain.then(async () => {
      if (this.failure) return;
      try {
        await this.sink.write(bytes, position);
      } catch (error) {
        this.failure = { error };
      }
    });
  }

  /** Throws the first write failure, if any. */
  check(): void {
    if (this.failure) throw this.failure.error;
  }

  /** Waits for every queued write. */
  async drain(): Promise<void> {
    await this.chain;
    this.check();
  }

  async close(): Promise<void> {
    try {
      await this.drain();
    } finally {
      await this.sink.close();
    }
  }
}
