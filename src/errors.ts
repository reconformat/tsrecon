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
