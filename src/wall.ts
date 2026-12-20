// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * Reading wall files: a header, then entries appended as a simulation runs
 * (CLARIFICATIONS.md 1.2, 5.1, 5.2 and 9). A wall is read in one pass, so
 * {@link WallParser} takes bytes as they arrive and builds each signal's
 * column as it goes; {@link openWall} feeds it from a file, a stream or a URL.
 *
 * @module
 */
import { asMap, isMap, own, present, toNumbers, type Column, type DataOptions } from './column.js';
import { HttpError, ReconError, ReconFormatError } from './errors.js';
import { IDENTIFIER_LENGTH, WALL_IDENTIFIER } from './format.js';
import { decode, MsgpackReader, type ReconMap, type ReconValue } from './msgpack.js';
import { asUint8Array, isSource, type BytesLike, type RandomAccessSource } from './source.js';
import { InvalidTransformError, parseTransform, type Transform } from './transform.js';
import type { UrlSourceOptions } from './url.js';

/** Options for {@link WallParser}. */
export interface WallParserOptions {
  /**
   * Told about problems that do not stop reading: an invalid transform (8.3),
   * an alias of an unknown signal, a truncated or damaged end of file (9).
   * Defaults to `console.warn`.
   */
  onWarning?: (message: string) => void;
}

/** Options for {@link openWall}. */
export interface WallOptions extends WallParserOptions, Omit<UrlSourceOptions, 'prefetch'> {
  /** Cancels reading. */
  signal?: AbortSignal;
  /** Bytes read at a time from a {@link RandomAccessSource}. Defaults to 1 MiB. */
  chunkSize?: number;
}

/** A signal's values as they arrive: doubles while every value is one, then values. */
class ColumnBuilder {
  private numbers: Float64Array | undefined = new Float64Array(64);
  private values: ReconValue[] | undefined;
  length = 0;

  push(value: ReconValue): void {
    if (this.numbers) {
      if (typeof value === 'number') {
        if (this.length === this.numbers.length) {
          const grown = new Float64Array(this.numbers.length * 2);
          grown.set(this.numbers);
          this.numbers = grown;
        }
        this.numbers[this.length++] = value;
        return;
      }
      this.values = Array.from(this.numbers.subarray(0, this.length));
      this.numbers = undefined;
    }
    (this.values as ReconValue[]).push(value);
    this.length++;
  }

  /** The column so far, without copying: callers must not change it. */
  view(): Column {
    return this.numbers
      ? { numbers: this.numbers.subarray(0, this.length) }
      : { values: this.values as ReconValue[] };
  }
}

/** Which kind of variable a name is, and where its data comes from. */
type Variable =
  | { readonly kind: 'signal'; readonly index: number }
  | { readonly kind: 'alias'; readonly base: string | undefined; readonly t: ReconValue | undefined };

/** One table of a wall file. Its data is in memory, so reads return at once. */
export class WallTable {
  /** The table's name. */
  readonly name: string;
  /** Table metadata (`tmeta`). */
  readonly metadata: ReconMap;
  /** The signals, in `sigs` order: one value each per row. */
  readonly signals: readonly string[];
  /** The aliases (`als`): each a base signal with a transform. */
  readonly aliases: readonly string[];
  /** Every variable: the signals, then the aliases. */
  readonly variables: readonly string[];
  /** @internal One builder per position in `sigs`, named or not. */
  readonly builders: ColumnBuilder[];
  private readonly vars = new Map<string, Variable>();
  private readonly vmeta: ReconMap;
  private readonly warned = new Set<string>();
  /** @internal */
  rows = 0;

  /** @internal */
  constructor(
    private readonly file: Wall,
    name: string,
    table: ReconMap,
  ) {
    this.name = name;
    this.metadata = asMap(own(table, 'tmeta'));
    this.vmeta = asMap(own(table, 'vmeta'));
    const sigs = own(table, 'sigs');
    const positions = Array.isArray(sigs) ? sigs : [];
    this.builders = positions.map(() => new ColumnBuilder());
    positions.forEach((s, index) => {
      // 4.2: names are unique; the first wins. A name that is not a string keeps its position.
      if (typeof s === 'string' && !this.vars.has(s)) this.vars.set(s, { kind: 'signal', index });
    });
    this.signals = Object.freeze([...this.vars.keys()]);
    const als = asMap(own(table, 'als'));
    for (const [a, entry] of Object.entries(als)) {
      if (this.vars.has(a)) continue;
      const alias = asMap(entry);
      const s = own(alias, 's');
      this.vars.set(a, { kind: 'alias', base: typeof s === 'string' ? s : undefined, t: own(alias, 't') });
    }
    this.aliases = Object.freeze([...this.vars.keys()].slice(this.signals.length));
    this.variables = Object.freeze([...this.vars.keys()]);
  }

  /** The number of complete rows read so far. */
  get rowCount(): number {
    return this.rows;
  }

  /** Whether the table has this variable. */
  has(variable: string): boolean {
    return this.vars.has(variable);
  }

  /** A variable's metadata (its `vmeta` entry). */
  variableMetadata(variable: string): ReconMap {
    this.variable(variable);
    return asMap(own(this.vmeta, variable));
  }

  /** An alias's base signal, or `undefined` for a signal. */
  aliasOf(variable: string): string | undefined {
    const v = this.variable(variable);
    return v.kind === 'alias' ? v.base : undefined;
  }

  /** An alias's transform string, as stored (`t`), or `undefined`. */
  transform(variable: string): string | undefined {
    const v = this.variable(variable);
    return v.kind === 'alias' && typeof v.t === 'string' && v.t.replaceAll(' ', '') !== '' ? v.t : undefined;
  }

  /**
   * Whether a variable's data can be read: false for an alias whose base is
   * not a signal of this table (5.2.1).
   */
  isAvailable(variable: string): boolean {
    const v = this.variable(variable);
    return v.kind === 'signal' || this.baseIndex(v) !== undefined;
  }

  /**
   * A variable's values so far, transformed (section 8). A `Float64Array` when
   * every value is a number a double holds exactly (see
   * {@link DataOptions.numeric}), else an array of values. The result is the
   * caller's own.
   *
   * @throws {@link ReconFormatError} for an alias whose base is not a signal of this table
   */
  data(variable: string, options?: Pick<DataOptions, 'numeric'>): Float64Array | ReconValue[] {
    const v = this.variable(variable);
    let index: number;
    let transform: Transform | undefined;
    if (v.kind === 'signal') {
      index = v.index;
    } else {
      const base = this.baseIndex(v);
      if (base === undefined) {
        throw new ReconFormatError(
          `${this.name}.${variable} aliases ${JSON.stringify(v.base ?? null)}, which is not a signal of the table (5.2.1)`,
        );
      }
      index = base;
      transform = this.parsedTransform(variable);
    }
    const builder = this.builders[index] as ColumnBuilder;
    return present(transform, builder.view(), options?.numeric ?? 'auto');
  }

  /**
   * A variable as doubles: integers are converted (beyond 2^53, rounded) and
   * nil is NaN.
   *
   * @throws {@link ReconFormatError} if any value is not a number or nil
   */
  numbers(variable: string): Float64Array {
    return toNumbers(`${this.name}.${variable}`, this.data(variable));
  }

  /** Several variables, by name, in the order asked. */
  columns(
    variables: readonly string[],
    options?: Pick<DataOptions, 'numeric'>,
  ): Map<string, Float64Array | ReconValue[]> {
    return new Map(variables.map((v) => [v, this.data(v, options)]));
  }

  private variable(variable: string): Variable {
    const v = this.vars.get(variable);
    if (v === undefined) throw new ReconError(`Table ${this.name} has no variable ${variable}`);
    return v;
  }

  private baseIndex(alias: Variable & { kind: 'alias' }): number | undefined {
    if (alias.base === undefined) return undefined;
    const base = this.vars.get(alias.base);
    // 5.2.1: no aliases of aliases
    return base?.kind === 'signal' ? base.index : undefined;
  }

  private parsedTransform(variable: string): Transform | undefined {
    try {
      return parseTransform(this.transform(variable));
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
}

/** One object of a wall file: its field entries, applied in order (5.1.5). */
export class WallObject {
  /** The object's name. */
  readonly name: string;
  /** The object's metadata (its `objs` entry). */
  readonly metadata: ReconMap;
  /** @internal */
  readonly current: ReconMap = {};

  /** @internal */
  constructor(name: string, metadata: ReconValue | undefined) {
    this.name = name;
    this.metadata = asMap(metadata);
  }

  /** The object's fields so far. The result is the caller's own. */
  fields(): ReconMap {
    return structuredClone(this.current);
  }
}

/** The contents of a wall file, as far as it has been read. */
export class Wall {
  /** The format: always `'wall'`. */
  readonly format = 'wall' as const;
  /** File metadata (`fmeta`). */
  readonly metadata: ReconMap;
  /** The tables, by name. */
  readonly tables: ReadonlyMap<string, WallTable>;
  /** The objects, by name. */
  readonly objects: ReadonlyMap<string, WallObject>;
  /** @internal */
  truncatedAt: number | undefined;
  /** @internal */
  corruptAt: number | undefined;

  /** @internal */
  constructor(
    header: ReconMap,
    private readonly onWarning: ((message: string) => void) | undefined,
  ) {
    this.metadata = asMap(own(header, 'fmeta'));
    this.tables = new Map(
      Object.entries(asMap(own(header, 'tabs'))).map(([n, t]) => [n, new WallTable(this, n, asMap(t))]),
    );
    const objects = new Map<string, WallObject>();
    for (const [n, m] of Object.entries(asMap(own(header, 'objs')))) {
      if (!this.tables.has(n)) objects.set(n, new WallObject(n, m));
    }
    this.objects = objects;
  }

  /**
   * Whether the file ends in an incomplete entry, or reading stopped at one
   * that could not be decoded (section 9). The rows before it are all there.
   */
  get truncated(): boolean {
    return this.truncatedAt !== undefined || this.corruptAt !== undefined;
  }

  /** Whether reading stopped at a complete entry that could not be decoded (9.2). */
  get corrupt(): boolean {
    return this.corruptAt !== undefined;
  }

  /** The table with this name. */
  table(name: string): WallTable {
    const table = this.tables.get(name);
    if (table === undefined) throw new ReconError(`No table ${name}`);
    return table;
  }

  /** The object with this name. */
  object(name: string): WallObject {
    const object = this.objects.get(name);
    if (object === undefined) throw new ReconError(`No object ${name}`);
    return object;
  }

  /** The table holding this variable, if any. */
  tableOf(variable: string): WallTable | undefined {
    for (const table of this.tables.values()) if (table.has(variable)) return table;
    return undefined;
  }

  /** @internal */
  warn(message: string): void {
    (this.onWarning ?? console.warn)(message);
  }
}

/** Thrown inside the parser for an entry that decodes but has the wrong shape. */
class BadEntry extends Error {}

/**
 * Parses a wall file from bytes as they arrive: {@link push} each chunk, then
 * {@link finish}. The {@link wall} is there as soon as the header is, and
 * grows with every complete entry, so a file still being written can be
 * followed. A row is added only when its whole entry has arrived (9.3).
 */
export class WallParser {
  private buffer = new Uint8Array(0);
  private start = 0;
  private end = 0;
  /** File offset of `buffer[start]`. */
  private offset = 0;
  private result: Wall | undefined;
  private stopped = false;
  private finished = false;

  constructor(private readonly options: WallParserOptions = {}) {}

  /** The file read so far, once its header has arrived. */
  get wall(): Wall | undefined {
    return this.result;
  }

  /**
   * Adds the next bytes of the file and reads every entry they complete.
   *
   * @throws {@link ReconFormatError} if this is not a wall file, or its header is damaged
   */
  push(chunk: Uint8Array): void {
    if (this.finished) throw new ReconError('push() after finish()');
    if (this.stopped || chunk.length === 0) return;
    this.append(chunk);
    this.parse();
  }

  /**
   * Marks the end of the file and returns it. Bytes left over that do not
   * make a complete entry mean the file was truncated (9.1): reported, not
   * thrown.
   *
   * @throws {@link ReconFormatError} if the file ends before its header does
   */
  finish(): Wall {
    this.finished = true;
    const wall = this.result;
    if (wall === undefined) {
      throw new ReconFormatError(
        this.offset + this.end - this.start < 18
          ? 'The file is too short to be a wall file'
          : 'The header runs past the end of the file',
      );
    }
    if (!this.stopped && this.end > this.start) {
      wall.truncatedAt = this.offset;
      wall.warn(
        `The wall ends in an incomplete entry at byte ${String(this.offset)}: reading up to it (9.1)`,
      );
    }
    this.buffer = new Uint8Array(0);
    this.start = this.end = 0;
    return wall;
  }

  private append(chunk: Uint8Array): void {
    const pending = this.end - this.start;
    if (this.end + chunk.length > this.buffer.length) {
      if (pending + chunk.length <= this.buffer.length && this.start > 0) {
        this.buffer.copyWithin(0, this.start, this.end);
      } else {
        const grown = new Uint8Array(Math.max(this.buffer.length * 2, pending + chunk.length, 64 * 1024));
        grown.set(this.buffer.subarray(this.start, this.end));
        this.buffer = grown;
      }
      this.start = 0;
      this.end = pending;
    }
    this.buffer.set(chunk, this.end);
    this.end += chunk.length;
  }

  private consume(n: number): void {
    this.start += n;
    this.offset += n;
  }

  private parse(): void {
    if (this.result === undefined && !this.parseHeader()) return;
    const wall = this.result as Wall;
    const view = new DataView(this.buffer.buffer, this.buffer.byteOffset);
    while (this.end - this.start >= 4) {
      const length = view.getUint32(this.start);
      if (this.end - this.start - 4 < length) return;
      const entry = this.buffer.subarray(this.start + 4, this.start + 4 + length);
      try {
        this.entry(wall, entry);
      } catch (e) {
        if (!(e instanceof ReconFormatError || e instanceof BadEntry)) throw e;
        // 9.2: stop at an entry that cannot be read, keeping every row before it
        wall.corruptAt = this.offset;
        this.stopped = true;
        wall.warn(
          `The wall entry at byte ${String(this.offset)} cannot be read (${e.message}): reading up to it (9.2)`,
        );
        return;
      }
      this.consume(4 + length);
    }
  }

  private parseHeader(): boolean {
    const available = this.end - this.start;
    if (available < 18) {
      if (available >= IDENTIFIER_LENGTH) this.checkIdentifier();
      return false;
    }
    this.checkIdentifier();
    const length = new DataView(this.buffer.buffer, this.buffer.byteOffset).getUint32(this.start + 14);
    if (available < 18 + length) return false;
    const header = decode(this.buffer.subarray(this.start + 18, this.start + 18 + length));
    if (!isMap(header)) throw new ReconFormatError('The header is not a msgpack map');
    this.result = new Wall(header, this.options.onWarning);
    // 1.2.1: the first entry follows the header, with no padding
    this.consume(18 + length);
    return true;
  }

  private checkIdentifier(): void {
    const identifier = String.fromCharCode(
      ...this.buffer.subarray(this.start, this.start + IDENTIFIER_LENGTH),
    );
    if (identifier !== WALL_IDENTIFIER) {
      throw new ReconFormatError(`Not a wall file: it starts ${JSON.stringify(identifier)} (1.1.4)`);
    }
  }

  private entry(wall: Wall, bytes: Uint8Array): void {
    const reader = new MsgpackReader(bytes);
    const pairs = reader.readMapHeader();
    if (pairs === undefined) throw new BadEntry('not a msgpack map (5.1.1)');
    // 5.1.1 says one key; more are read in turn rather than refused. Rows are
    // decoded whole before any is added, so a bad entry adds nothing.
    const rows: [WallTable, ReconValue[]][] = [];
    const fields: [WallObject, ReconMap][] = [];
    for (let p = 0; p < pairs; p++) {
      const key = reader.read();
      const name = typeof key === 'string' ? key : undefined;
      const table = name === undefined ? undefined : wall.tables.get(name);
      if (table) {
        const n = reader.readArrayHeader();
        if (n !== table.builders.length) {
          throw new BadEntry(
            `a row of ${name ?? ''} with ${n === undefined ? 'no array' : String(n)} values for ${String(table.builders.length)} signals (5.1.2)`,
          );
        }
        const row = new Array<ReconValue>(n);
        for (let i = 0; i < n; i++) row[i] = reader.readNumber() ?? reader.read();
        rows.push([table, row]);
        continue;
      }
      const object = name === undefined ? undefined : wall.objects.get(name);
      if (object) {
        const value = reader.read();
        if (!isMap(value)) throw new BadEntry(`a field entry of ${name ?? ''} that is not a map (5.1.3)`);
        fields.push([object, value]);
        continue;
      }
      // 5.1.4: an entry for an undeclared name is ignored
      reader.skip();
    }
    if (!reader.done) throw new BadEntry('bytes follow the entry map');
    for (const [table, row] of rows) {
      row.forEach((v, i) => {
        (table.builders[i] as ColumnBuilder).push(v);
      });
      table.rows++;
    }
    for (const [object, value] of fields) {
      // 5.1.5: field by field, a later value replacing an earlier one, nil included
      for (const [k, v] of Object.entries(value)) {
        Object.defineProperty(object.current, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }
}

/** Anything {@link openWall} can read from. */
export type WallInput = RandomAccessSource | string | URL | BytesLike | ReadableStream<Uint8Array>;

async function readStream(
  stream: ReadableStream<Uint8Array>,
  parser: WallParser,
  signal: AbortSignal | undefined,
): Promise<void> {
  const reader = stream.getReader();
  const abort = () => void reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener('abort', abort);
  try {
    signal?.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return;
      parser.push(value);
    }
  } catch (e) {
    await reader.cancel(e).catch(() => undefined);
    throw e;
  } finally {
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

/**
 * Reads a whole wall file. The input is bytes, a `Blob` or `File`, a
 * `ReadableStream` (such as a `fetch` response body), a URL (one `GET`,
 * streamed; options such as `headers` and `fetch` apply) or a
 * {@link RandomAccessSource}: for a file on disk, `await fromFile(path)` from
 * `@reconformat/recon/node`. A truncated end is reported through
 * {@link Wall.truncated} and `onWarning`, not thrown (section 9).
 *
 * @throws {@link ReconFormatError} if this is not a wall file, or its header is damaged
 * @throws {@link HttpError} if a URL cannot be fetched
 */
export async function openWall(input: WallInput, options: WallOptions = {}): Promise<Wall> {
  const parser = new WallParser(options);
  const signal = options.signal;
  if (typeof input === 'string' || input instanceof URL) {
    const response = await (options.fetch ?? fetch)(input, {
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpError(response.status, String(input));
    }
    if (response.body) await readStream(response.body, parser, signal);
  } else if (input instanceof ReadableStream) {
    await readStream(input, parser, signal);
  } else if (isSource(input)) {
    const chunk = options.chunkSize ?? 1024 * 1024;
    for (let offset = 0; ;) {
      const bytes = await input.read(offset, chunk, signal ? { signal } : {});
      parser.push(bytes);
      offset += bytes.length;
      if (bytes.length < chunk) break;
    }
  } else if (input instanceof Blob) {
    await readStream(input.stream(), parser, signal);
  } else {
    parser.push(asUint8Array(input));
  }
  return parser.finish();
}
