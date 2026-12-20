// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/** Base class of every error this package throws. */
export class ReconError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The data is not valid recon or msgpack: corrupt, truncated, or of another format. */
export class ReconFormatError extends ReconError {}

/** An HTTP request for part of a file failed. */
export class HttpError extends ReconError {
  /** The response's status code. */
  readonly status: number;

  constructor(status: number, url: string) {
    super(`HTTP ${String(status)} reading ${url}`);
    this.status = status;
  }
}

/**
 * A remote file changed between two requests (its ETag or Last-Modified
 * differs), so parts already read may not belong with parts read now.
 */
export class SourceChangedError extends ReconError {}

/**
 * A meld's data blocks are stored with a codec this reader cannot decompress:
 * `comp` names one it does not know (CLARIFICATIONS.md 7.4, 7.5). The header,
 * with every name and all metadata, can still be read; the data cannot.
 */
export class UnsupportedCodecError extends ReconError {
  /** The codec, as `comp` names it (a value that is not a string is shown as JSON). */
  readonly codec: string;

  constructor(codec: string, message?: string) {
    super(message ?? `The data blocks use the codec ${codec}, which this reader cannot decompress (7.5)`);
    this.codec = codec;
  }
}

/**
 * A meld variable's block is stored with a filter (its `f`) this reader does
 * not know, or with a filter in a file whose `comp` does not allow one
 * (CLARIFICATIONS.md 7.7): the variable's data cannot be read.
 */
export class UnsupportedFilterError extends ReconError {
  /** The filter, as `f` names it (a value that is not a string is shown as JSON). */
  readonly filter: string;

  constructor(filter: string, message: string) {
    super(message);
    this.filter = filter;
  }
}
