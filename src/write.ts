// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * Writing wall and meld files. Melds may be gzip-compressed, with the shuffle
 * filter on columns of doubles (CLARIFICATIONS.md 7.6, 7.7; D12); walls are
 * never compressed.
 *
 * Both writers work in two stages, as pyrecon's do: declare the tables, their
 * signals and aliases, and the objects; then {@link WallWriter.finalize} (or
 * {@link MeldWriter.finalize}) and write the data. Every write is checked
 * against the declarations, so a writer cannot produce a file that breaks
 * CLARIFICATIONS.md.
 *
 * @module
 */
import { gzip, shuffleFloat64 } from './codec.js';
import { ReconError } from './errors.js';
import { checkMetadata, MsgpackWriter, type WritableValue } from './encode.js';
import { MELD_IDENTIFIER, WALL_IDENTIFIER } from './format.js';
import type { ReconMap } from './msgpack.js';
import { SinkQueue, type ByteSink } from './sink.js';
import {
  formatTransform,
  InvalidTransformError,
  parseTransform,
  type NumericArray,
  type Transform,
} from './transform.js';
import type { Wall } from './wall.js';

/** Options for a writer. */
export interface WriterOptions {
  /** File metadata (`fmeta`). */
  metadata?: ReconMap;
}

/** How {@link MeldWriter} stores its data blocks (section 7). */
export interface MeldCompressionOptions {
  /**
   * `'gzip'` compresses every block as an independent gzip member (`comp:
   * "gzip"`, 7.1), with the platform's `CompressionStream`. Defaults to
   * `false`: uncompressed. bzip2 is read but never written.
   */
  compress?: 'gzip' | false;
  /**
   * Stores each column of doubles shuffled: its bytes regrouped by position
   * within the values (`"f": "shuffle"`, 7.7), which compresses better.
   * Defaults to true when compressing; only allowed then.
   */
  shuffle?: boolean;
}

/** Options for {@link MeldWriter}. */
export interface MeldWriterOptions extends WriterOptions, MeldCompressionOptions {}

/** Options for {@link WallWriter}. */
export interface WallWriterOptions extends WriterOptions {
  /**
   * Entries are collected until this many bytes are waiting, then written to
   * the sink in one go. Defaults to 64 KiB; 0 writes every entry at once.
   * {@link WallWriter.flush} writes them whenever you choose.
   */
  flushBytes?: number;
}

/** Options for a table, object or signal. */
export interface DefinitionOptions {
  /** Its metadata (`tmeta`, the object's metadata, or the variable's `vmeta` entry). */
  metadata?: ReconMap;
}

/** Options for an alias. */
export interface AliasOptions extends DefinitionOptions {
  /** How the alias's values derive from its signal's (section 8): `'inv'`, `'aff(2,1)'` or a {@link Transform}. */
  transform?: string | Transform;
}

const encoder = new TextEncoder();

function checkName(name: string, what: string): void {
  if (typeof name !== 'string' || name === '')
    throw new ReconError(`A ${what} name must be a non-empty string`);
}

/** The transform string to store, or undefined to store none (8.1.4). */
function transformText(transform: string | Transform | undefined): string | undefined {
  if (transform === undefined) return undefined;
  if (typeof transform !== 'string') return formatTransform(transform);
  // Throws InvalidTransformError for a string outside the grammar (8.1.3)
  return parseTransform(transform) === undefined ? undefined : transform;
}

interface VariableDefinition {
  readonly name: string;
  readonly metadata: ReconMap | undefined;
  /** For an alias: its signal, and its transform string if any. */
  readonly of?: string;
  readonly transform?: string | undefined;
}

/** What both kinds of table writer share: declaring signals and aliases. */
abstract class TableDefinition {
  /** @internal */
  readonly signals: VariableDefinition[] = [];
  /** @internal */
  readonly aliases: VariableDefinition[] = [];
  /** @internal */
  readonly names: Map<string, VariableDefinition> = new Map();
  /** @internal */
  readonly metadata: ReconMap;

  /** @internal */
  constructor(
    /** The table's name. */
    readonly name: string,
    metadata: ReconMap | undefined,
  ) {
    this.metadata = checkMetadata(metadata, `table ${name}`);
  }

  /** @internal */
  protected abstract checkDefining(): void;

  /** Declares a signal: one value per row. */
  addSignal(name: string, options: DefinitionOptions = {}): this {
    this.checkDefining();
    this.checkNew(name);
    const v: VariableDefinition = { name, metadata: this.variableMetadata(name, options.metadata) };
    this.signals.push(v);
    this.names.set(name, v);
    return this;
  }

  /**
   * Declares an alias of a signal: its values are the signal's, transformed
   * (5.2, 5.3.3). No data is stored for it.
   *
   * @throws {@link InvalidTransformError} if the transform is not valid (8.1)
   */
  addAlias(name: string, of: string, options: AliasOptions = {}): this {
    this.checkDefining();
    this.checkNew(name);
    const base = this.names.get(of);
    if (base === undefined || base.of !== undefined) {
      throw new ReconError(`${this.name}.${name}: ${of} is not a signal of the table (5.2.1)`);
    }
    const v: VariableDefinition = {
      name,
      of,
      transform: transformText(options.transform),
      metadata: this.variableMetadata(name, options.metadata),
    };
    this.aliases.push(v);
    this.names.set(name, v);
    return this;
  }

  private checkNew(name: string): void {
    checkName(name, 'variable');
    // 4.2: signals and aliases share one namespace
    if (this.names.has(name)) throw new ReconError(`Table ${this.name} already has a variable ${name}`);
  }

  private variableMetadata(name: string, metadata: ReconMap | undefined): ReconMap | undefined {
    return metadata === undefined ? undefined : checkMetadata(metadata, `${this.name}.${name}`);
  }

  /** @internal `vmeta`: the variables that were given metadata. */
  writeVmeta(out: MsgpackWriter): void {
    const all = [...this.signals, ...this.aliases].filter((v) => v.metadata !== undefined);
    out.mapHeader(all.length);
    for (const v of all) {
      out.string(v.name);
      out.map(v.metadata as ReconMap);
    }
  }
}

/** What both writers share: the namespace of tables and objects, and the state. */
abstract class FileDefinition<T extends TableDefinition, O> {
  /** @internal */
  readonly tables: Map<string, T> = new Map();
  /** @internal */
  readonly objects: Map<string, O> = new Map();
  /** @internal */
  readonly names: Set<string> = new Set();
  /** @internal */
  readonly metadata: ReconMap;
  /** @internal */
  state: 'defining' | 'writing' | 'closed' = 'defining';
  /** @internal */
  readonly queue: SinkQueue;

  constructor(sink: ByteSink, options: WriterOptions) {
    this.metadata = checkMetadata(options.metadata, 'the file');
    this.queue = new SinkQueue(sink);
  }

  /** @internal */
  checkDefining(): void {
    if (this.state !== 'defining')
      throw new ReconError('The file is finalized: nothing more can be declared');
  }

  /** @internal */
  checkWriting(): void {
    if (this.state === 'defining') throw new ReconError('Call finalize() before writing data');
    if (this.state === 'closed') throw new ReconError('The file is closed');
    this.queue.check();
  }

  /** @internal */
  claim(name: string, what: string): void {
    this.checkDefining();
    checkName(name, what);
    // 4.1: tables and objects share one namespace
    if (this.names.has(name)) throw new ReconError(`The file already has a table or object called ${name}`);
    this.names.add(name);
  }
}

/** Writes the 18 leading bytes and a header. */
function lead(identifier: string, header: Uint8Array): Uint8Array {
  const out = new Uint8Array(18 + header.length);
  out.set(encoder.encode(identifier));
  new DataView(out.buffer).setUint32(14, header.length);
  out.set(header, 18);
  return out;
}

// ---------------------------------------------------------------- wall

/** A table of a wall being written. */
export class WallTableWriter extends TableDefinition {
  /** @internal */
  constructor(
    private readonly file: WallWriter,
    name: string,
    metadata: ReconMap | undefined,
  ) {
    super(name, metadata);
  }

  /** @internal */
  protected checkDefining(): void {
    this.file.checkDefining();
  }

  /**
   * Adds a row: a value for every signal, in the order they were declared,
   * or by name. Rows are buffered; see {@link WallWriterOptions.flushBytes}.
   */
  addRow(values: readonly WritableValue[] | { readonly [signal: string]: WritableValue }): void {
    this.file.checkWriting();
    const row = Array.isArray(values)
      ? (values as readonly WritableValue[])
      : this.byName(values as Record<string, WritableValue>);
    if (row.length !== this.signals.length) {
      throw new ReconError(
        `A row of ${this.name} needs ${String(this.signals.length)} values, not ${String(row.length)} (5.1.2)`,
      );
    }
    this.file.entry(this.name, (out) => {
      out.arrayHeader(row.length);
      for (const v of row) {
        out.value(v);
      }
    });
  }

  private byName(values: Record<string, WritableValue>): WritableValue[] {
    for (const k of Object.keys(values)) {
      if (!this.names.has(k) || this.names.get(k)?.of !== undefined) {
        throw new ReconError(`${k} is not a signal of ${this.name}`);
      }
    }
    return this.signals.map((s) => {
      if (!Object.prototype.hasOwnProperty.call(values, s.name)) {
        throw new ReconError(`A row of ${this.name} has no value for ${s.name}`);
      }
      return values[s.name] as WritableValue;
    });
  }
}

/** An object of a wall being written. */
export class WallObjectWriter {
  /** @internal */
  readonly metadata: ReconMap;

  /** @internal */
  constructor(
    private readonly file: WallWriter,
    /** The object's name. */
    readonly name: string,
    metadata: ReconMap | undefined,
  ) {
    this.metadata = checkMetadata(metadata, `object ${name}`);
  }

  /** Sets fields: each replaces any earlier value of that field (5.1.5). */
  addFields(fields: { readonly [field: string]: WritableValue }): void {
    this.file.checkWriting();
    this.file.entry(this.name, (out) => {
      out.map(fields);
    });
  }
}

/**
 * Writes a wall file: a header, then entries appended as they come, so the
 * file can be read (and followed) while it is being written.
 *
 * ```ts
 * const sink = new MemorySink();   // or fileSink(path) from @reconformat/recon/node
 * const wall = new WallWriter(sink);
 * const run = wall.addTable('run').addSignal('time').addSignal('x').addAlias('neg_x', 'x', { transform: 'inv' });
 * wall.finalize();
 * run.addRow([0, 1.5]);
 * await wall.close();
 * ```
 */
export class WallWriter extends FileDefinition<WallTableWriter, WallObjectWriter> {
  private readonly pending = new MsgpackWriter(4096);
  private readonly flushBytes: number;
  private position = 0;

  constructor(sink: ByteSink, options: WallWriterOptions = {}) {
    super(sink, options);
    this.flushBytes = options.flushBytes ?? 64 * 1024;
  }

  /** Declares a table. */
  addTable(name: string, options: DefinitionOptions = {}): WallTableWriter {
    this.claim(name, 'table');
    const table = new WallTableWriter(this, name, options.metadata);
    this.tables.set(name, table);
    return table;
  }

  /** Declares an object. */
  addObject(name: string, options: DefinitionOptions = {}): WallObjectWriter {
    this.claim(name, 'object');
    const object = new WallObjectWriter(this, name, options.metadata);
    this.objects.set(name, object);
    return object;
  }

  /** Ends the declarations and writes the header. */
  finalize(): void {
    this.checkDefining();
    const out = new MsgpackWriter();
    out.mapHeader(3);
    out.string('fmeta');
    out.map(this.metadata);
    out.string('tabs');
    out.mapHeader(this.tables.size);
    for (const t of this.tables.values()) {
      out.string(t.name);
      out.mapHeader(4);
      out.string('sigs');
      out.arrayHeader(t.signals.length);
      for (const s of t.signals) out.string(s.name);
      out.string('als');
      out.mapHeader(t.aliases.length);
      for (const a of t.aliases) {
        out.string(a.name);
        out.mapHeader(a.transform === undefined ? 1 : 2);
        out.string('s');
        out.string(a.of as string);
        if (a.transform !== undefined) {
          out.string('t');
          out.string(a.transform);
        }
      }
      out.string('tmeta');
      out.map(t.metadata);
      out.string('vmeta');
      t.writeVmeta(out);
    }
    out.string('objs');
    out.mapHeader(this.objects.size);
    for (const o of this.objects.values()) {
      out.string(o.name);
      out.map(o.metadata);
    }
    const bytes = lead(WALL_IDENTIFIER, out.bytes());
    this.queue.write(bytes, 0);
    this.position = bytes.length;
    this.state = 'writing';
  }

  /** @internal Appends one entry, `{name: ...}`, written by `body`. */
  entry(name: string, body: (out: MsgpackWriter) => void): void {
    const out = this.pending;
    const start = out.length;
    try {
      out.raw(new Uint8Array(4));
      out.mapHeader(1);
      out.string(name);
      body(out);
    } catch (e) {
      // Nothing of a failed entry is kept (9.3)
      out.length = start;
      throw e;
    }
    out.uint32At(start, out.length - start - 4);
    if (out.length >= this.flushBytes) this.send();
  }

  private send(): void {
    if (this.pending.length === 0) return;
    const bytes = this.pending.bytes().slice();
    this.pending.reset();
    this.queue.write(bytes, this.position);
    this.position += bytes.length;
  }

  /** Writes every buffered entry to the sink, and waits for it. */
  async flush(): Promise<void> {
    this.checkWriting();
    this.send();
    await this.queue.drain();
  }

  /** Finalizes if need be, writes everything and closes the sink. */
  async close(): Promise<void> {
    if (this.state === 'closed') return;
    if (this.state === 'defining') this.finalize();
    this.send();
    this.state = 'closed';
    await this.queue.close();
  }

  /** Closes the writer. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

// ---------------------------------------------------------------- meld

/** 9 bytes that are not an unsigned integer: a reader of an unfinished file sees missing data (6.1, 6.4). */
const PLACEHOLDER = Uint8Array.of(0xa8, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f);

interface Location {
  offset: number;
  length: number;
  /** Stored with the shuffle filter (7.7). */
  shuffled?: boolean;
}

/** A table of a meld being written. */
export class MeldTableWriter extends TableDefinition {
  /** @internal */
  readonly written: Map<string, Location> = new Map();
  private rows: number | undefined;

  /** @internal */
  constructor(
    private readonly file: MeldWriter,
    name: string,
    metadata: ReconMap | undefined,
  ) {
    super(name, metadata);
  }

  /** @internal */
  protected checkDefining(): void {
    this.file.checkDefining();
  }

  /**
   * Writes a signal's values, once. Numeric arrays are written as doubles;
   * other arrays value by value (see {@link encode}). Every signal of a table
   * has the same number of values (5.3.4).
   */
  write(signal: string, values: NumericArray | readonly WritableValue[]): void {
    this.file.checkWriting();
    const v = this.names.get(signal);
    if (v === undefined || v.of !== undefined)
      throw new ReconError(`${signal} is not a signal of ${this.name}`);
    if (this.written.has(signal)) throw new ReconError(`${this.name}.${signal} has been written already`);
    if (this.rows !== undefined && values.length !== this.rows) {
      throw new ReconError(
        `${this.name}.${signal} has ${String(values.length)} values, the table's other signals ${String(this.rows)} (5.3.4)`,
      );
    }
    const doubles = ArrayBuffer.isView(values) || values.every((x) => typeof x === 'number');
    let location: Location;
    if (doubles && this.file.shuffle) {
      location = this.file.block(shuffleFloat64(values as ArrayLike<number>), true);
    } else {
      const out = new MsgpackWriter(16 + values.length * 9);
      if (doubles) out.float64Array(values as ArrayLike<number>);
      else {
        out.arrayHeader(values.length);
        for (const x of values as readonly WritableValue[]) {
          out.value(x);
        }
      }
      location = this.file.block(out.bytes());
    }
    this.rows = values.length;
    this.written.set(signal, location);
  }

  /** @internal Where a variable's data is: an alias's is its signal's (5.3.3). */
  location(v: VariableDefinition): Location | undefined {
    return this.written.get(v.of ?? v.name);
  }
}

/** An object of a meld being written. */
export class MeldObjectWriter {
  /** @internal */
  readonly metadata: ReconMap;
  /** @internal */
  location: Location | undefined;

  /** @internal */
  constructor(
    private readonly file: MeldWriter,
    /** The object's name. */
    readonly name: string,
    metadata: ReconMap | undefined,
  ) {
    this.metadata = checkMetadata(metadata, `object ${name}`);
  }

  /** Writes the object's fields, once (5.4). */
  write(fields: { readonly [field: string]: WritableValue }): void {
    this.file.checkWriting();
    if (this.location) throw new ReconError(`Object ${this.name} has been written already`);
    const out = new MsgpackWriter();
    out.map(fields);
    this.location = this.file.block(out.bytes());
  }
}

/** Options for {@link MeldWriter.close}. */
export interface MeldCloseOptions {
  /**
   * Close even though some signals or objects were never written: readers
   * will report their data as missing (6.4). Defaults to false, which refuses.
   */
  allowMissing?: boolean;
}

/**
 * Writes a meld file. {@link finalize} writes the header with a 9-byte
 * placeholder for every offset and length, data blocks follow as they are
 * written, and {@link close} rewrites the header in place with the real
 * offsets, so data never has to be held in memory and files may pass 4 GiB
 * (6.1). The sink must be positional: a {@link MemorySink}, or `fileSink` from
 * `@reconformat/recon/node`.
 *
 * ```ts
 * const sink = new MemorySink();
 * const meld = new MeldWriter(sink);
 * const run = meld.addTable('run').addSignal('time').addSignal('x').addAlias('neg_x', 'x', { transform: 'inv' });
 * meld.finalize();
 * run.write('time', Float64Array.of(0, 1));
 * run.write('x', Float64Array.of(1.5, 2.5));
 * await meld.close();
 * const bytes = sink.bytes();
 * ```
 */
export class MeldWriter extends FileDefinition<MeldTableWriter, MeldObjectWriter> {
  /** How the data blocks are compressed: `'gzip'`, or `false` for not at all. */
  readonly compress: 'gzip' | false;
  /** Whether columns of doubles are stored shuffled (7.7). */
  readonly shuffle: boolean;
  private headerLength = 0;
  private end = 0;
  /** Compressed blocks are placed in the order they were written, as each is ready. */
  private placing: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | undefined;

  constructor(sink: ByteSink, options: MeldWriterOptions = {}) {
    super(sink, options);
    if (!sink.positional) throw new ReconError('A meld writer needs a sink that can rewrite its header');
    // Checked for JavaScript callers
    const compress: unknown = options.compress ?? false;
    if (compress !== false && compress !== 'gzip') {
      throw new ReconError(`Cannot compress with ${JSON.stringify(compress)}: only 'gzip' is written`);
    }
    if (options.shuffle === true && compress === false) {
      throw new ReconError('The shuffle filter needs compression (7.7)');
    }
    this.compress = compress;
    this.shuffle = compress !== false && options.shuffle !== false;
  }

  /** @internal */
  override checkWriting(): void {
    super.checkWriting();
    if (this.failure) throw this.failure.error;
  }

  /** Declares a table. */
  addTable(name: string, options: DefinitionOptions = {}): MeldTableWriter {
    this.claim(name, 'table');
    const table = new MeldTableWriter(this, name, options.metadata);
    this.tables.set(name, table);
    return table;
  }

  /** Declares an object. */
  addObject(name: string, options: DefinitionOptions = {}): MeldObjectWriter {
    this.claim(name, 'object');
    const object = new MeldObjectWriter(this, name, options.metadata);
    this.objects.set(name, object);
    return object;
  }

  /** Ends the declarations and writes the header, with placeholders. */
  finalize(): void {
    this.checkDefining();
    const header = this.header(true);
    this.headerLength = header.length;
    const bytes = lead(MELD_IDENTIFIER, header);
    this.queue.write(bytes, 0);
    this.end = bytes.length;
    this.state = 'writing';
  }

  /**
   * @internal Queues a data block at the end of the file. A compressed block's
   * location is filled in once it is compressed; blocks keep their order.
   */
  block(bytes: Uint8Array, shuffled = false): Location {
    const location: Location = shuffled ? { offset: -1, length: -1, shuffled } : { offset: -1, length: -1 };
    if (this.compress === false) {
      location.offset = this.end;
      location.length = bytes.length;
      this.queue.write(bytes.slice(), this.end);
      this.end += bytes.length;
      return location;
    }
    // Compression starts now; placing waits for the blocks before it
    const compressed = gzip(bytes.slice());
    this.placing = this.placing.then(async () => {
      try {
        const c = await compressed;
        if (this.failure) return;
        location.offset = this.end;
        location.length = c.length;
        this.queue.write(c, this.end);
        this.end += c.length;
      } catch (error) {
        this.failure ??= { error };
      }
    });
    return location;
  }

  /**
   * Waits for every block written so far to be compressed and reach the sink.
   * Compression runs in the background, so a writer of many large columns
   * may await this now and then to bound the memory they hold.
   */
  async flush(): Promise<void> {
    this.checkWriting();
    await this.placing;
    if (this.failure) throw this.failure.error;
    await this.queue.drain();
  }

  /**
   * Rewrites the header with every block's place, and closes the sink.
   * Finalizes first if need be.
   *
   * @throws {@link ReconError} if a signal or object was never written,
   * unless {@link MeldCloseOptions.allowMissing}; the file is then left
   * as an interrupted writer leaves it, and the sink is closed
   */
  async close(options: MeldCloseOptions = {}): Promise<void> {
    if (this.state === 'closed') return;
    if (this.state === 'defining') this.finalize();
    const missing = this.missing();
    this.state = 'closed';
    await this.placing;
    if (this.failure) {
      await this.queue.close();
      throw this.failure.error;
    }
    if (missing.length > 0 && options.allowMissing !== true) {
      await this.queue.close();
      throw new ReconError(
        `Never written: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}`,
      );
    }
    const header = this.header(false);
    // 9-byte placeholders and 9-byte uint 64s: the rewritten header has the same length (6.2),
    // or is shorter by the filters reserved for columns that turned out not to be doubles:
    // then the length field changes and zeros pad the header to the data (6.2, 6.3)
    if (header.length > this.headerLength) throw new ReconError('internal: the header grew');
    if (header.length < this.headerLength) {
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, header.length);
      this.queue.write(length, 14);
      this.queue.write(new Uint8Array(this.headerLength - header.length), 18 + header.length);
    }
    this.queue.write(header, 18);
    await this.queue.close();
  }

  /** Closes the writer, as {@link close} with no options. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private missing(): string[] {
    const out: string[] = [];
    for (const t of this.tables.values()) {
      for (const s of t.signals) if (!t.written.has(s.name)) out.push(`${t.name}.${s.name}`);
    }
    for (const o of this.objects.values()) if (!o.location) out.push(o.name);
    return out;
  }

  /** The header; `reserve` makes room for a filter on every variable that may get one. */
  private header(reserve: boolean): Uint8Array {
    const out = new MsgpackWriter();
    const where = (location: Location | undefined) => {
      out.string('i');
      if (location && location.offset >= 0) out.uint64(location.offset);
      else out.raw(PLACEHOLDER);
      out.string('l');
      if (location && location.offset >= 0) out.uint64(location.length);
      else out.raw(PLACEHOLDER);
    };
    // fmeta, tmeta, vmeta and comp are always written: older readers require them (Appendix A)
    out.mapHeader(4);
    out.string('fmeta');
    out.map(this.metadata);
    out.string('tabs');
    out.mapHeader(this.tables.size);
    for (const t of this.tables.values()) {
      out.string(t.name);
      out.mapHeader(4);
      const all = [...t.signals, ...t.aliases];
      out.string('vars');
      out.arrayHeader(all.length);
      for (const v of all) out.string(v.name);
      out.string('toff');
      out.mapHeader(all.length);
      for (const v of all) {
        out.string(v.name);
        const location = t.location(v);
        // An alias carries its signal's filter (7.7)
        const filtered = reserve ? this.shuffle : location?.shuffled === true;
        out.mapHeader(2 + (v.transform === undefined ? 0 : 1) + (filtered ? 1 : 0));
        where(location);
        if (v.transform !== undefined) {
          out.string('t');
          out.string(v.transform);
        }
        if (filtered) {
          out.string('f');
          out.string('shuffle');
        }
      }
      out.string('tmeta');
      out.map(t.metadata);
      out.string('vmeta');
      t.writeVmeta(out);
    }
    out.string('objs');
    out.mapHeader(this.objects.size);
    for (const o of this.objects.values()) {
      out.string(o.name);
      out.mapHeader(3);
      where(o.location);
      out.string('ometa');
      out.map(o.metadata);
    }
    out.string('comp');
    if (this.compress === 'gzip') out.string('gzip');
    else out.byte(0xc2);
    return out.bytes().slice();
  }
}

// ---------------------------------------------------------------- wall2meld

/** Options for {@link wall2meld}. */
export interface Wall2MeldOptions extends MeldCompressionOptions {
  /** Told about aliases left out because they cannot be stored as they are. Defaults to `console.warn`. */
  onWarning?: (message: string) => void;
}

/**
 * Converts a wall, as read by {@link openWall}, to a meld: the same tables,
 * signals, aliases (stored once, untransformed, with their transform: 5.3.3),
 * objects and metadata. An alias whose signal is missing or whose transform
 * is invalid is left out, and reported.
 */
export async function wall2meld(wall: Wall, sink: ByteSink, options: Wall2MeldOptions = {}): Promise<void> {
  const warn = options.onWarning ?? console.warn;
  const meld = new MeldWriter(sink, {
    metadata: wall.metadata,
    ...(options.compress === undefined ? {} : { compress: options.compress }),
    ...(options.shuffle === undefined ? {} : { shuffle: options.shuffle }),
  });
  const nonEmpty = (m: ReconMap) => (Object.keys(m).length > 0 ? { metadata: m } : {});
  for (const table of wall.tables.values()) {
    const t = meld.addTable(table.name, nonEmpty(table.metadata));
    for (const s of table.signals) t.addSignal(s, nonEmpty(table.variableMetadata(s)));
    for (const a of table.aliases) {
      const base = table.aliasOf(a);
      if (!table.isAvailable(a) || base === undefined) {
        warn(`${table.name}.${a} is left out: it is not an alias of a signal (5.2.1)`);
        continue;
      }
      try {
        t.addAlias(a, base, { ...nonEmpty(table.variableMetadata(a)), transform: table.transform(a) ?? '' });
      } catch (e) {
        if (!(e instanceof InvalidTransformError)) throw e;
        warn(`${table.name}.${a} is left out: ${e.message}`);
      }
    }
  }
  for (const object of wall.objects.values()) meld.addObject(object.name, nonEmpty(object.metadata));
  meld.finalize();
  for (const table of wall.tables.values()) {
    const t = meld.tables.get(table.name) as MeldTableWriter;
    // Signals are stored as read: untransformed
    for (const s of table.signals) t.write(s, table.data(s));
  }
  for (const object of wall.objects.values()) {
    (meld.objects.get(object.name) as MeldObjectWriter).write(object.fields());
  }
  await meld.close();
}
