// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { ReconError, ReconFormatError, UnsupportedCodecError, UnsupportedFilterError } from './errors.js';
import { gunzip, unshuffle } from './codec.js';
import { IDENTIFIER_LENGTH, MELD_IDENTIFIER } from './format.js';
import { decode, MsgpackReader, type ReconMap, type ReconValue } from './msgpack.js';
import {
  fromBytes,
  isSource,
  readExactly,
  type BytesLike,
  type RandomAccessSource,
  type ReadOptions,
} from './source.js';
import { asMap, isMap, own, present, toNumbers, type Column, type DataOptions } from './column.js';
import { InvalidTransformError, parseTransform, type Transform } from './transform.js';
import { fromUrl, type UrlSourceOptions } from './url.js';

export type { DataOptions } from './column.js';

/** A variable's or object's data cannot be read because the header does not locate it (6.4). */
export class MissingDataError extends ReconError {}

/** Options for {@link openMeld}. */
export interface MeldOptions extends UrlSourceOptions {
  /**
   * Bytes read first: the header usually fits, so opening costs one read
   * (CLARIFICATIONS.md 10.1). Defaults to 64 KiB.
   */
  headerRead?: number;
  /** Decoded columns kept for reuse, in bytes (roughly). Defaults to 64 MiB; 0 turns caching off. */
  cacheBytes?: number;
  /**
   * Decompresses one block of a compressed meld (section 7), given the
   * block and {@link MeldReader.codec}. Replaces the built-in codecs, which
   * read `comp: "gzip"` with the platform's `DecompressionStream` and
   * `comp: true` with the built-in bzip2 decoder (loaded only when a bzip2
   * meld is first read), and refuse any other codec with
   * {@link UnsupportedCodecError} (7.5).
   */
  decompress?: (block: Uint8Array, codec: string) => Uint8Array | Promise<Uint8Array>;
  /** Told about problems that do not stop reading, such as an invalid transform (8.3). Defaults to `console.warn`. */
  onWarning?: (message: string) => void;
  /** Cancels opening. */
  signal?: AbortSignal;
}

/** Where a block is: absolute offset and length in bytes, and its filter (7.7). */
interface Block {
  readonly offset: number;
  readonly length: number;
  readonly filter?: 'shuffle';
}

/** A header value that names a codec or filter, for messages: a string as is, anything else as JSON. */
function describe(value: ReconValue): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

/** An offset or length: a non-negative integer, else undefined (6.4: missing data). */
function uint(value: ReconValue | undefined): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  // Beyond 2^53: a valid uint64, but no file that large can be read
  return undefined;
}

function locate(entry: ReconMap): Block | undefined {
  const offset = uint(own(entry, 'i'));
  const length = uint(own(entry, 'l'));
  return offset === undefined || length === undefined ? undefined : { offset, length };
}

/**
 * Decodes a column block: straight into a Float64Array while every value is a
 * number a double holds exactly, falling back to values at the first that is not.
 */
function decodeColumn(bytes: Uint8Array, filter: 'shuffle' | undefined): Column {
  if (filter === 'shuffle') return { numbers: unshuffle(bytes) };
  const reader = new MsgpackReader(bytes);
  const n = reader.readArrayHeader();
  if (n === undefined) throw new ReconFormatError('A column block is not a msgpack array (5.3.4)');
  if (n > bytes.length) throw new ReconFormatError('A column block ends early');
  const numbers = new Float64Array(n);
  let i = 0;
  for (; i < n; i++) {
    const x = reader.readNumber();
    if (x === undefined) break;
    numbers[i] = x;
  }
  let column: Column;
  if (i === n) {
    column = { numbers };
  } else {
    const values = new Array<ReconValue>(n);
    for (let j = 0; j < i; j++) values[j] = numbers[j] as number;
    for (; i < n; i++) values[i] = reader.read();
    column = { values };
  }
  if (!reader.done) throw new ReconFormatError('Bytes follow the column array in its block');
  return column;
}

function columnBytes(column: Column): number {
  return 'numbers' in column ? column.numbers.byteLength : column.values.length * 16;
}

/** A least-recently-used cache of decoded columns, bounded by their size. */
class ColumnCache {
  private readonly entries = new Map<string, Column>();
  private size = 0;

  constructor(private readonly limit: number) {}

  get(key: string): Column | undefined {
    const column = this.entries.get(key);
    if (column) {
      this.entries.delete(key);
      this.entries.set(key, column);
    }
    return column;
  }

  set(key: string, column: Column): void {
    const bytes = columnBytes(column);
    if (bytes > this.limit) return;
    const old = this.entries.get(key);
    if (old) {
      this.size -= columnBytes(old);
      this.entries.delete(key);
    }
    this.entries.set(key, column);
    this.size += bytes;
    for (const [k, c] of this.entries) {
      if (this.size <= this.limit) break;
      this.entries.delete(k);
      this.size -= columnBytes(c);
    }
  }

  clear(): void {
    this.entries.clear();
    this.size = 0;
  }
}

/** Blocks within this many bytes of each other are fetched in one read by {@link MeldTable.columns}. */
const COALESCE_GAP = 16 * 1024;

/** One table of a meld file. */
export class MeldTable {
  /** The table's name. */
  readonly name: string;
  /** Table metadata (`tmeta`). */
  readonly metadata: ReconMap;
  /** Every variable, signals and aliases alike, in the writer's order (`vars`). */
  readonly variables: readonly string[];
  private readonly entries: Map<string, ReconMap>;
  private readonly vmeta: ReconMap;
  private readonly warned = new Set<string>();

  /** @internal */
  constructor(
    private readonly file: MeldReader,
    name: string,
    table: ReconMap,
  ) {
    this.name = name;
    this.metadata = asMap(own(table, 'tmeta'));
    this.vmeta = asMap(own(table, 'vmeta'));
    const toff = asMap(own(table, 'toff'));
    const vars = own(table, 'vars');
    const names = Array.isArray(vars) ? vars.filter((v): v is string => typeof v === 'string') : [];
    this.entries = new Map();
    for (const v of names) {
      if (!this.entries.has(v)) this.entries.set(v, asMap(own(toff, v)));
    }
    this.variables = Object.freeze([...this.entries.keys()]);
  }

  /** Whether the table has this variable. */
  has(variable: string): boolean {
    return this.entries.has(variable);
  }

  /** A variable's metadata (its `vmeta` entry). */
  variableMetadata(variable: string): ReconMap {
    this.entry(variable);
    return asMap(own(this.vmeta, variable));
  }

  /** A variable's transform string, as stored (`t`), or `undefined`. */
  transform(variable: string): string | undefined {
    const t = own(this.entry(variable), 't');
    return typeof t === 'string' && t.replaceAll(' ', '') !== '' ? t : undefined;
  }

  /**
   * Whether a variable's data can be read: false when the header does not
   * locate it, as in a file whose writer was interrupted (6.4).
   */
  isAvailable(variable: string): boolean {
    return locate(this.entry(variable)) !== undefined;
  }

  /**
   * Reads a variable's values, transformed (section 8). A `Float64Array` when
   * every value is a number a double holds exactly (see
   * {@link DataOptions.numeric}), else an array of values. The result is the
   * caller's own: changing it changes nothing else.
   *
   * @throws {@link MissingDataError} if the header does not locate the data (6.4)
   */
  async data(variable: string, options?: DataOptions): Promise<Float64Array | ReconValue[]> {
    const column = await this.file.column(this.block(variable), options);
    return this.present(variable, column, options?.numeric ?? 'auto');
  }

  /**
   * Reads a variable as doubles: integers are converted (beyond 2^53, rounded)
   * and nil is NaN.
   *
   * @throws {@link ReconFormatError} if any value is not a number or nil
   */
  async numbers(variable: string, options?: ReadOptions): Promise<Float64Array> {
    return toNumbers(`${this.name}.${variable}`, await this.data(variable, options));
  }

  /**
   * Reads several variables, fetching blocks that lie close together in one
   * read each. Returns them by name, in the order asked.
   */
  async columns(
    variables: readonly string[],
    options?: DataOptions,
  ): Promise<Map<string, Float64Array | ReconValue[]>> {
    const blocks = new Map(variables.map((v) => [v, this.block(v)]));
    const columns = await this.file.columnsOf([...blocks.values()], options);
    const out = new Map<string, Float64Array | ReconValue[]>();
    for (const [v, block] of blocks) {
      const column = columns.get(key(block));
      if (column === undefined) throw new ReconError(`internal: no column for ${v}`);
      out.set(v, this.present(v, column, options?.numeric ?? 'auto'));
    }
    return out;
  }

  private entry(variable: string): ReconMap {
    const entry = this.entries.get(variable);
    if (entry === undefined) throw new ReconError(`Table ${this.name} has no variable ${variable}`);
    return entry;
  }

  private block(variable: string): Block {
    const entry = this.entry(variable);
    const block = locate(entry);
    if (block === undefined) {
      throw new MissingDataError(`The data of ${this.name}.${variable} was never written (6.4)`);
    }
    const f = own(entry, 'f');
    if (f === undefined || f === null) return block;
    // 7.7: filters only with a string comp, and only the ones known
    if (typeof this.file.comp !== 'string') {
      throw new UnsupportedFilterError(
        describe(f),
        `${this.name}.${variable} has the filter ${describe(f)}, which a file whose comp is not a string cannot have (7.7)`,
      );
    }
    if (f !== 'shuffle') {
      throw new UnsupportedFilterError(
        describe(f),
        `${this.name}.${variable} uses the filter ${describe(f)}, which this reader does not know (7.7)`,
      );
    }
    return { ...block, filter: f };
  }

  private parsedTransform(variable: string): Transform | undefined {
    const text = this.transform(variable);
    try {
      return parseTransform(text);
    } catch (e) {
      if (!(e instanceof InvalidTransformError)) throw e;
      // 8.3: report it, and return the values untransformed
      if (!this.warned.has(variable)) {
        this.warned.add(variable);
        this.file.warn(`${this.name}.${variable}: ${e.message}; reading it untransformed`);
      }
      return undefined;
    }
  }

  private present(variable: string, column: Column, numeric: 'auto' | 'never'): Float64Array | ReconValue[] {
    return present(this.parsedTransform(variable), column, numeric);
  }
}

/** One object of a meld file. */
export class MeldObject {
  /** The object's name. */
  readonly name: string;
  /** The object's metadata (`ometa`). */
  readonly metadata: ReconMap;
  private readonly location: Block | undefined;

  /** @internal */
  constructor(
    private readonly file: MeldReader,
    name: string,
    object: ReconMap,
  ) {
    this.name = name;
    this.metadata = asMap(own(object, 'ometa'));
    this.location = locate(object);
  }

  /** Whether the object's fields can be read (6.4). */
  get isAvailable(): boolean {
    return this.location !== undefined;
  }

  /**
   * Reads the object's fields (5.4).
   *
   * @throws {@link MissingDataError} if the header does not locate them (6.4)
   */
  async fields(options?: ReadOptions): Promise<ReconMap> {
    if (this.location === undefined) {
      throw new MissingDataError(`The fields of object ${this.name} were never written (6.4)`);
    }
    const value = decode(await this.file.blockBytes(this.location, options));
    if (!isMap(value)) {
      throw new ReconFormatError(`The block of object ${this.name} is not a map (5.4)`);
    }
    return value;
  }
}

/** A cached column's key: its block, and the filter it was decoded with. */
function key(block: Block): string {
  return `${String(block.offset)}:${String(block.length)}${block.filter ? `:${block.filter}` : ''}`;
}

/**
 * A meld file open for reading. Opening reads only the header; each column is
 * fetched when it is first asked for, which over HTTP is one `Range` request.
 * Use {@link openMeld} to open one.
 */
export class MeldReader {
  /** Always `'meld'`. */
  readonly format = 'meld' as const;
  /** File metadata (`fmeta`). */
  readonly metadata: ReconMap;
  /** Whether the data blocks are compressed: `comp` is anything but absent, nil or false (section 7). */
  readonly compressed: boolean;
  /**
   * How the data blocks are compressed (section 7): `undefined` if they are
   * not, `'bzip2'` for `comp: true`, else `comp` itself: `'gzip'`, or a codec
   * this reader cannot decompress (another string, or a value that is not a
   * string, shown as JSON), whose data is refused with
   * {@link UnsupportedCodecError} (7.5). The header can be read either way.
   */
  readonly codec: string | undefined;
  /** @internal `comp` as stored. */
  readonly comp: ReconValue | undefined;
  /** The tables, in header order. */
  readonly tables: ReadonlyMap<string, MeldTable>;
  /** The objects, in header order. */
  readonly objects: ReadonlyMap<string, MeldObject>;
  /** Where the data may start: the end of the header (1.3.3). */
  private readonly dataStart: number;
  private readonly cache: ColumnCache;
  private readonly pending = new Map<string, Promise<Column>>();

  /** @internal */
  constructor(
    private readonly source: RandomAccessSource,
    header: ReconMap,
    headerEnd: number,
    private readonly options: MeldOptions,
  ) {
    this.metadata = asMap(own(header, 'fmeta'));
    const comp = own(header, 'comp');
    this.comp = comp;
    this.compressed = comp !== undefined && comp !== null && comp !== false;
    this.codec = !this.compressed ? undefined : comp === true ? 'bzip2' : describe(comp as ReconValue);
    this.dataStart = headerEnd;
    this.cache = new ColumnCache(options.cacheBytes ?? 64 * 1024 * 1024);
    const tables = new Map<string, MeldTable>();
    for (const [name, table] of Object.entries(asMap(own(header, 'tabs')))) {
      tables.set(name, new MeldTable(this, name, asMap(table)));
    }
    const objects = new Map<string, MeldObject>();
    for (const [name, object] of Object.entries(asMap(own(header, 'objs')))) {
      objects.set(name, new MeldObject(this, name, asMap(object)));
    }
    this.tables = tables;
    this.objects = objects;
  }

  /** A table by name. */
  table(name: string): MeldTable {
    const table = this.tables.get(name);
    if (!table) throw new ReconError(`No table ${name}`);
    return table;
  }

  /** An object by name. */
  object(name: string): MeldObject {
    const object = this.objects.get(name);
    if (!object) throw new ReconError(`No object ${name}`);
    return object;
  }

  /** The table that has this variable, if any. */
  tableOf(variable: string): MeldTable | undefined {
    for (const table of this.tables.values()) if (table.has(variable)) return table;
    return undefined;
  }

  /** Forgets cached columns. */
  clearCache(): void {
    this.cache.clear();
  }

  /** Closes the source. */
  async close(): Promise<void> {
    this.cache.clear();
    await this.source.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /** @internal */
  warn(message: string): void {
    (this.options.onWarning ?? console.warn)(message);
  }

  private check(block: Block): void {
    // 1.3.3: a block does not overlap the header. One that runs past the end of the
    // file is found when it is read (readExactly), without asking for the size first.
    if (block.offset < this.dataStart) {
      throw new ReconFormatError(
        `A block at ${String(block.offset)} of ${String(block.length)} bytes lies outside the data (1.3.3)`,
      );
    }
  }

  /** 7.4, 7.5: a codec the built-in decoders do not know is refused before anything is read. */
  private checkCodec(): void {
    if (!this.compressed || this.options.decompress) return;
    if (this.comp === true || this.comp === 'gzip') return;
    throw new UnsupportedCodecError(this.codec as string);
  }

  private async unpackBlock(raw: Uint8Array): Promise<Uint8Array> {
    if (this.codec === undefined) return raw;
    if (this.options.decompress) return this.options.decompress(raw, this.codec);
    if (this.comp === 'gzip') return gunzip(raw);
    if (this.comp === true) return (await import('./bzip2.js')).bunzip2(raw);
    throw new UnsupportedCodecError(this.codec);
  }

  /** @internal The decoded bytes of one block. */
  async blockBytes(block: Block, options?: ReadOptions): Promise<Uint8Array> {
    this.checkCodec();
    this.check(block);
    return this.unpackBlock(await readExactly(this.source, block.offset, block.length, options));
  }

  /** @internal One column, from the cache or read. Concurrent reads of one block share a request. */
  column(block: Block, options?: ReadOptions): Promise<Column> {
    const k = key(block);
    const cached = this.cache.get(k);
    if (cached) return Promise.resolve(cached);
    let pending = this.pending.get(k);
    if (!pending) {
      pending = this.blockBytes(block, options).then((bytes) => {
        const column = decodeColumn(bytes, block.filter);
        this.cache.set(k, column);
        return column;
      });
      this.pending.set(k, pending);
      const remove = (): void => {
        this.pending.delete(k);
      };
      pending.then(remove, remove);
    }
    return pending;
  }

  /** @internal Several columns, reading blocks that lie close together in one read. */
  async columnsOf(blocks: readonly Block[], options?: ReadOptions): Promise<Map<string, Column>> {
    const out = new Map<string, Column>();
    const wanted = new Map<string, Block>();
    for (const block of blocks) {
      const k = key(block);
      const cached = this.cache.get(k);
      if (cached) out.set(k, cached);
      else wanted.set(k, block);
    }
    if (wanted.size > 0) this.checkCodec();
    const sorted = [...wanted.values()].sort((a, b) => a.offset - b.offset);
    sorted.forEach((block) => {
      this.check(block);
    });
    // Runs of blocks with small gaps between them
    const runs: Block[][] = [];
    for (const block of sorted) {
      const run = runs.at(-1);
      const last = run?.at(-1);
      if (run && last && block.offset <= last.offset + last.length + COALESCE_GAP) run.push(block);
      else runs.push([block]);
    }
    await Promise.all(
      runs.map(async (run) => {
        const first = run[0] as Block;
        if (run.length === 1) {
          out.set(key(first), await this.column(first, options));
          return;
        }
        const end = Math.max(...run.map((b) => b.offset + b.length));
        const bytes = await readExactly(this.source, first.offset, end - first.offset, options);
        // Decompression is asynchronous (gzip): every block of the run at once
        const unpacked = await Promise.all(
          run.map((block) => {
            const start = block.offset - first.offset;
            return this.unpackBlock(bytes.subarray(start, start + block.length));
          }),
        );
        run.forEach((block, i) => {
          const column = decodeColumn(unpacked[i] as Uint8Array, block.filter);
          this.cache.set(key(block), column);
          out.set(key(block), column);
        });
      }),
    );
    return out;
  }
}

/** Anything {@link openMeld} can read from. */
export type MeldInput = RandomAccessSource | string | URL | BytesLike;

/**
 * Opens a meld file and reads its header. The input is a
 * {@link RandomAccessSource}, a URL (read with `Range` requests; options such as
 * `headers` and `fetch` apply), or bytes, a `Blob` or a `File`. For a file on
 * disk, pass `await fromFile(path)` from `@reconformat/recon/node`.
 *
 * @throws {@link ReconFormatError} if this is not a meld file, or its header is damaged
 */
export async function openMeld(input: MeldInput, options: MeldOptions = {}): Promise<MeldReader> {
  const source = isSource(input)
    ? input
    : typeof input === 'string' || input instanceof URL
      ? fromUrl(input, options)
      : fromBytes(input);
  const signal = options.signal;
  const readOptions: ReadOptions = signal ? { signal } : {};
  const first = await source.read(0, Math.max(options.headerRead ?? 64 * 1024, 18), readOptions);
  if (first.length < 18) throw new ReconFormatError('The file is too short to be a meld file');
  const identifier = String.fromCharCode(...first.subarray(0, IDENTIFIER_LENGTH));
  if (identifier !== MELD_IDENTIFIER) {
    throw new ReconFormatError(`Not a meld file: it starts ${JSON.stringify(identifier)} (1.1.4)`);
  }
  const headerLength = new DataView(first.buffer, first.byteOffset + 14, 4).getUint32(0);
  const headerEnd = 18 + headerLength;
  const headerBytes =
    headerEnd <= first.length
      ? first.subarray(18, headerEnd)
      : await readExactly(source, 18, headerLength, readOptions).catch((e: unknown) => {
          throw e instanceof ReconFormatError
            ? new ReconFormatError('The header runs past the end of the file', { cause: e })
            : e;
        });
  const header = decode(headerBytes);
  if (!isMap(header)) {
    throw new ReconFormatError('The header is not a msgpack map');
  }
  return new MeldReader(source, header, headerEnd, options);
}
