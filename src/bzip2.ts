// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * A bzip2 decompressor, written from the format as libbzip2 1.0 writes it, for
 * compressed meld blocks (CLARIFICATIONS.md section 7). Decoding only: tsrecon
 * does not write compressed files.
 *
 * It checks every block's CRC and each stream's combined CRC, and bounds every
 * count read from the data, so damaged input fails with a
 * {@link ReconFormatError} rather than producing wrong bytes.
 *
 * @module
 */
import { ReconFormatError } from './errors.js';

const MAX_GROUPS = 6;
const MAX_ALPHA = 258;
const MAX_CODE_LEN = 20;
const MAX_SELECTORS = 18002;
const GROUP_SIZE = 50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function fail(what: string): never {
  throw new ReconFormatError(`bzip2: ${what}`);
}

/** Reads bits most significant first. */
class BitReader {
  pos: number;
  private buffer = 0;
  private bits = 0;

  constructor(
    private readonly bytes: Uint8Array,
    start: number,
  ) {
    this.pos = start;
  }

  /** Reads n bits, n at most 24. */
  read(n: number): number {
    while (this.bits < n) {
      if (this.pos >= this.bytes.length) fail('the data ends early');
      this.buffer = ((this.buffer << 8) | (this.bytes[this.pos++] as number)) >>> 0;
      this.bits += 8;
    }
    this.bits -= n;
    const value = (this.buffer >>> this.bits) & ((1 << n) - 1);
    this.buffer &= (1 << this.bits) - 1;
    return value;
  }

  bit(): number {
    return this.read(1);
  }

  read32(): number {
    return ((this.read(16) << 16) | this.read(16)) >>> 0;
  }

  /** Drops the bits left in the current byte. */
  align(): void {
    this.bits = 0;
    this.buffer = 0;
  }
}

/** A growable output buffer. */
class Output {
  bytes: Uint8Array;
  length = 0;

  constructor(capacity: number) {
    this.bytes = new Uint8Array(Math.max(capacity, 1024));
  }

  ensure(extra: number): void {
    if (this.length + extra <= this.bytes.length) return;
    const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.length + extra));
    grown.set(this.bytes.subarray(0, this.length));
    this.bytes = grown;
  }
}

/** Huffman decoding tables for one group, as libbzip2's hbCreateDecodeTables builds them. */
interface Table {
  minLen: number;
  limit: Int32Array;
  base: Int32Array;
  perm: Int32Array;
}

function makeTable(lengths: Uint8Array, alphaSize: number): Table {
  let minLen = 32;
  let maxLen = 0;
  for (let i = 0; i < alphaSize; i++) {
    const l = lengths[i] as number;
    if (l > maxLen) maxLen = l;
    if (l < minLen) minLen = l;
  }
  const perm = new Int32Array(MAX_ALPHA);
  const base = new Int32Array(MAX_CODE_LEN + 2);
  const limit = new Int32Array(MAX_CODE_LEN + 1);
  let pp = 0;
  for (let i = minLen; i <= maxLen; i++) {
    for (let j = 0; j < alphaSize; j++) if (lengths[j] === i) perm[pp++] = j;
  }
  for (let i = 0; i < alphaSize; i++) {
    const at = (lengths[i] as number) + 1;
    base[at] = (base[at] as number) + 1;
  }
  for (let i = 1; i < base.length; i++) base[i] = (base[i] as number) + (base[i - 1] as number);
  let vec = 0;
  for (let i = minLen; i <= maxLen; i++) {
    vec += (base[i + 1] as number) - (base[i] as number);
    limit[i] = vec - 1;
    vec <<= 1;
  }
  for (let i = minLen + 1; i <= maxLen; i++)
    base[i] = (((limit[i - 1] as number) + 1) << 1) - (base[i] as number);
  return { minLen, limit, base, perm };
}

/** Decodes one block into `out`, returning its CRC as computed. */
function decodeBlock(input: BitReader, blockSizeMax: number, tt: Uint32Array, out: Output): number {
  if (input.bit()) fail('randomised blocks (bzip2 0.9.0 and older) are not supported');
  const origPtr = input.read(24);

  // The symbols in use
  const seqToUnseq = new Uint8Array(256);
  let nInUse = 0;
  const inUse16 = input.read(16);
  for (let i = 0; i < 16; i++) {
    if (inUse16 & (0x8000 >>> i)) {
      const bits = input.read(16);
      for (let j = 0; j < 16; j++) if (bits & (0x8000 >>> j)) seqToUnseq[nInUse++] = i * 16 + j;
    }
  }
  if (nInUse === 0) fail('a block uses no symbols');
  const alphaSize = nInUse + 2;

  // Selectors: which Huffman table each group of 50 symbols uses, move-to-front coded
  const nGroups = input.read(3);
  if (nGroups < 2 || nGroups > MAX_GROUPS) fail(`${String(nGroups)} Huffman tables`);
  const nSelectors = input.read(15);
  if (nSelectors < 1) fail('no selectors');
  const selectors = new Uint8Array(Math.min(nSelectors, MAX_SELECTORS));
  const mtfGroups = Uint8Array.from({ length: nGroups }, (_, i) => i);
  for (let i = 0; i < nSelectors; i++) {
    let j = 0;
    while (input.bit()) if (++j >= nGroups) fail('a selector out of range');
    // libbzip2 1.0.8 reads but ignores selectors beyond 18002
    if (i < MAX_SELECTORS) {
      const v = mtfGroups[j] as number;
      for (let k = j; k > 0; k--) mtfGroups[k] = mtfGroups[k - 1] as number;
      mtfGroups[0] = v;
      selectors[i] = v;
    }
  }

  // Code lengths, delta coded, then the decoding tables
  const tables: Table[] = [];
  for (let t = 0; t < nGroups; t++) {
    const lengths = new Uint8Array(alphaSize);
    let current = input.read(5);
    for (let i = 0; i < alphaSize; i++) {
      for (;;) {
        if (current < 1 || current > MAX_CODE_LEN) fail('a code length out of range');
        if (!input.bit()) break;
        current += input.bit() ? -1 : 1;
      }
      lengths[i] = current;
    }
    tables.push(makeTable(lengths, alphaSize));
  }

  // Symbols: run lengths of the front byte (RUNA/RUNB), move-to-front indices, end of block
  const EOB = nInUse + 1;
  const mtf = Uint8Array.from({ length: 256 }, (_, i) => i);
  const counts = new Int32Array(256);
  let nblock = 0;
  let groupNo = -1;
  let groupPos = 0;
  let table = tables[0] as Table;
  let run = 0;
  let runWeight = 1;
  for (;;) {
    if (groupPos === 0) {
      if (++groupNo >= selectors.length) fail('more symbols than selectors');
      groupPos = GROUP_SIZE;
      table = tables[selectors[groupNo] as number] as Table;
    }
    groupPos--;
    let zn = table.minLen;
    let zvec = input.read(zn);
    while (zvec > (table.limit[zn] as number)) {
      if (++zn > MAX_CODE_LEN) fail('an invalid Huffman code');
      zvec = (zvec << 1) | input.bit();
    }
    const index = zvec - (table.base[zn] as number);
    if (index < 0 || index >= MAX_ALPHA) fail('an invalid Huffman code');
    const sym = table.perm[index] as number;

    if (sym <= 1) {
      // RUNA (0) adds 1×, RUNB (1) adds 2× the current weight
      run += (sym + 1) * runWeight;
      runWeight <<= 1;
      if (run > blockSizeMax) fail('a run longer than the block');
      continue;
    }
    if (run > 0) {
      if (nblock + run > blockSizeMax) fail('more data than the block size');
      const b = seqToUnseq[mtf[0] as number] as number;
      counts[b] = (counts[b] as number) + run;
      tt.fill(b, nblock, nblock + run);
      nblock += run;
      run = 0;
      runWeight = 1;
    }
    if (sym === EOB) break;
    if (sym > EOB) fail('a symbol out of range');
    if (nblock >= blockSizeMax) fail('more data than the block size');
    const k = sym - 1;
    const v = mtf[k] as number;
    mtf.copyWithin(1, 0, k);
    mtf[0] = v;
    const b = seqToUnseq[v] as number;
    counts[b] = (counts[b] as number) + 1;
    tt[nblock++] = b;
  }
  if (origPtr >= nblock) fail('the origin pointer is outside the block');

  // Inverse Burrows-Wheeler: each entry's high 24 bits link to the next
  const cftab = new Int32Array(256);
  for (let i = 0, sum = 0; i < 256; i++) {
    cftab[i] = sum;
    sum += counts[i] as number;
  }
  for (let i = 0; i < nblock; i++) {
    const b = (tt[i] as number) & 0xff;
    const at = cftab[b] as number;
    tt[at] = ((tt[at] as number) | (i << 8)) >>> 0;
    cftab[b] = at + 1;
  }

  // Undo the initial run-length coding (4 equal bytes, then a count) and take the CRC
  let crc = 0xffffffff;
  let pos = (tt[origPtr] as number) >>> 8;
  let last = -1;
  let same = 0;
  out.ensure(nblock);
  for (let i = 0; i < nblock; i++) {
    const entry = tt[pos] as number;
    const b = entry & 0xff;
    pos = entry >>> 8;
    if (same === 4) {
      out.ensure(b);
      const bytes = out.bytes;
      for (let r = 0; r < b; r++) {
        bytes[out.length++] = last;
        crc = ((crc << 8) ^ (CRC_TABLE[((crc >>> 24) ^ last) & 0xff] as number)) >>> 0;
      }
      same = 0;
      out.ensure(nblock - i);
      continue;
    }
    if (b === last) same++;
    else {
      last = b;
      same = 1;
    }
    out.bytes[out.length++] = b;
    crc = ((crc << 8) ^ (CRC_TABLE[((crc >>> 24) ^ b) & 0xff] as number)) >>> 0;
  }
  return ~crc >>> 0;
}

/**
 * Decompresses bzip2 data: one stream, or several one after another.
 *
 * @throws {@link ReconFormatError} if the data is not valid bzip2 or a CRC does not match
 */
export function bunzip2(data: Uint8Array): Uint8Array {
  const out = new Output(data.length * 4);
  let start = 0;
  do {
    if (data[start] !== 0x42 || data[start + 1] !== 0x5a || data[start + 2] !== 0x68) {
      fail(start === 0 ? 'not bzip2 data (no BZh signature)' : 'data follows the end of the stream');
    }
    const level = (data[start + 3] ?? 0) - 0x30;
    if (level < 1 || level > 9) fail('an invalid block size');
    const blockSizeMax = level * 100_000;
    const tt = new Uint32Array(blockSizeMax);
    const input = new BitReader(data, start + 4);
    let combined = 0;
    for (;;) {
      const hi = input.read(24);
      const lo = input.read(24);
      if (hi === 0x314159 && lo === 0x265359) {
        const expected = input.read32();
        const actual = decodeBlock(input, blockSizeMax, tt, out);
        if (actual !== expected) fail('a block CRC does not match: the data is damaged');
        combined = (((combined << 1) | (combined >>> 31)) ^ actual) >>> 0;
      } else if (hi === 0x177245 && lo === 0x385090) {
        if (input.read32() !== combined) fail('the stream CRC does not match: the data is damaged');
        input.align();
        break;
      } else {
        fail('an invalid block signature');
      }
    }
    start = input.pos;
  } while (start < data.length);
  return out.bytes.slice(0, out.length);
}
