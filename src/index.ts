// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * Read and write recon wall and meld files. This entry point works in browsers,
 * Node and other JavaScript runtimes; Node file access is in `@reconformat/recon/node`.
 *
 * @packageDocumentation
 */
export {
  HttpError,
  ReconError,
  ReconFormatError,
  SourceChangedError,
  UnsupportedCodecError,
  UnsupportedFilterError,
} from './errors.js';
export { detectFormat, IDENTIFIER_LENGTH, MELD_IDENTIFIER, WALL_IDENTIFIER } from './format.js';
export type { ReconFormat } from './format.js';
export { decode, MsgpackReader } from './msgpack.js';
export type { ReconMap, ReconValue } from './msgpack.js';
export { fromBytes, readExactly } from './source.js';
export type { BytesLike, RandomAccessSource, ReadOptions } from './source.js';
export { DEFAULT_PREFETCH, fromUrl } from './url.js';
export type { UrlSourceOptions } from './url.js';
export {
  applyTransform,
  applyTransformToArray,
  applyTransformToNumbers,
  formatTransform,
  InvalidTransformError,
  isValidTransform,
  parseTransform,
} from './transform.js';
export type { NumericArray, Transform } from './transform.js';
export { MeldObject, MeldReader, MeldTable, MissingDataError, openMeld } from './meld.js';
export type { DataOptions, MeldInput, MeldOptions } from './meld.js';
export { openWall, Wall, WallObject, WallParser, WallTable } from './wall.js';
export type { WallInput, WallOptions, WallParserOptions } from './wall.js';
export { encode } from './encode.js';
export type { WritableValue } from './encode.js';
export { MemorySink, toWritableStream } from './sink.js';
export type { ByteSink } from './sink.js';
export {
  MeldObjectWriter,
  MeldTableWriter,
  MeldWriter,
  wall2meld,
  WallObjectWriter,
  WallTableWriter,
  WallWriter,
} from './write.js';
export type {
  AliasOptions,
  DefinitionOptions,
  MeldCloseOptions,
  MeldCompressionOptions,
  MeldWriterOptions,
  Wall2MeldOptions,
  WallWriterOptions,
  WriterOptions,
} from './write.js';
export { stringifyCanonical, toCanonical } from './dump.js';
export type { CanonicalValue } from './dump.js';
