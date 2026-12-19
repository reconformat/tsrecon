// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * The gzip codec and the shuffle filter of compressed melds (CLARIFICATIONS.md
 * 7.1, 7.7). Gzip uses the platform's `CompressionStream` and
 * `DecompressionStream` (Node 18+, every evergreen browser), so no decoder is
 * bundled.
 *
 * @internal
 * @module
 */
import { ReconFormatError } from './errors.js';

/** Runs bytes through a transform stream and collects what comes out. */
async function pipe(
  bytes: Uint8Array,
  transform: ReadableWritablePair<Uint8Array, Uint8Array>,
): Promise<Uint8Array> {
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  // pipeThrough handles the writable side's errors itself: only the reads below can reject
  const reader = input.pipeThrough(transform).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * Decompresses one gzip member (RFC 1952).
 *
 * @throws {@link ReconFormatError} if the bytes are not valid gzip
 */
export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new ReconFormatError('A block is not a gzip member: it does not start 1F 8B (7.1)');
  }
  try {
    return await pipe(bytes, new DecompressionStream('gzip') as ReadableWritablePair<Uint8Array, Uint8Array>);
  } catch (e) {
    throw new ReconFormatError(`A gzip block is damaged: ${e instanceof Error ? e.message : String(e)}`, {
      cause: e,
    });
  }
}

/** Compresses bytes to one gzip member. */
export function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(bytes, new CompressionStream('gzip') as ReadableWritablePair<Uint8Array, Uint8Array>);
}

const LITTLE_ENDIAN = new Uint8Array(Float64Array.of(1).buffer)[7] === 0x3f;

/** The msgpack array header at the start of a block: its length and size in bytes. */
function arrayHeader(bytes: Uint8Array): { n: number; head: number } {
  const first = bytes[0];
  if (first !== undefined && first >= 0x90 && first <= 0x9f) return { n: first & 0x0f, head: 1 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (first === 0xdc && bytes.length >= 3) return { n: view.getUint16(1), head: 3 };
  if (first === 0xdd && bytes.length >= 5) return { n: view.getUint32(1), head: 5 };
  throw new ReconFormatError('A shuffled block does not start with a msgpack array header (7.7)');
}

/**
 * Reads a shuffled column (7.7): an array header, then the byte planes of n
 * float 64 (`CB`) or float 32 (`CA`) records. Reassembles the records straight
 * into doubles.
 *
 * @throws {@link ReconFormatError} if the block is not such a column
 */
export function unshuffle(bytes: Uint8Array): Float64Array {
  const { n, head } = arrayHeader(bytes);
  const out = new Float64Array(n);
  if (n === 0) {
    if (bytes.length !== head) throw new ReconFormatError('Bytes follow an empty shuffled column (7.7)');
    return out;
  }
  const size = (bytes.length - head) / n;
  const marker = size === 9 ? 0xcb : size === 5 ? 0xca : undefined;
  if (marker === undefined) {
    throw new ReconFormatError('A shuffled block is not a column of floats of one width (7.7)');
  }
  for (let k = head; k < head + n; k++) {
    if (bytes[k] !== marker) {
      throw new ReconFormatError('A shuffled block is not a column of floats of one width (7.7)');
    }
  }
  const width = size - 1;
  // Records as the platform lays out floats, then viewed as floats
  const raw = new Uint8Array(n * width);
  for (let p = 0; p < width; p++) {
    const plane = head + (p + 1) * n;
    // Byte p of a big-endian record
    const at = LITTLE_ENDIAN ? width - 1 - p : p;
    for (let k = 0; k < n; k++) raw[k * width + at] = bytes[plane + k] as number;
  }
  if (width === 8) out.set(new Float64Array(raw.buffer));
  else out.set(new Float32Array(raw.buffer));
  return out;
}

/** Writes a column of doubles shuffled (7.7): array header, then the byte planes of its float 64 records. */
export function shuffleFloat64(values: ArrayLike<number>): Uint8Array {
  const n = values.length;
  const head = n < 16 ? 1 : n < 0x10000 ? 3 : 5;
  const out = new Uint8Array(head + 9 * n);
  const view = new DataView(out.buffer);
  if (head === 1) out[0] = 0x90 | n;
  else if (head === 3) {
    out[0] = 0xdc;
    view.setUint16(1, n);
  } else {
    out[0] = 0xdd;
    view.setUint32(1, n);
  }
  out.fill(0xcb, head, head + n);
  const doubles = Float64Array.from(values);
  const raw = new Uint8Array(doubles.buffer);
  for (let p = 0; p < 8; p++) {
    const plane = head + (p + 1) * n;
    const at = LITTLE_ENDIAN ? 7 - p : p;
    for (let k = 0; k < n; k++) out[plane + k] = raw[k * 8 + at] as number;
  }
  return out;
}
