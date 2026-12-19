/**
 * Read and write recon wall and meld files. This entry point works in browsers,
 * Node and other JavaScript runtimes; Node file access is in `@reconformat/recon/node`.
 *
 * @packageDocumentation
 */
export { detectFormat, IDENTIFIER_LENGTH, MELD_IDENTIFIER, WALL_IDENTIFIER } from './format.js';
export type { ReconFormat } from './format.js';
