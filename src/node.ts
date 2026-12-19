/**
 * Everything in `@reconformat/recon`, plus access to files through Node's `fs`.
 *
 * @packageDocumentation
 */
import { open } from 'node:fs/promises';
import { detectFormat, IDENTIFIER_LENGTH, type ReconFormat } from './format.js';

export * from './index.js';

/**
 * Says which format a file is from its identifier, or `undefined` if it is not
 * a recon v01 file.
 */
export async function detectFileFormat(path: string | URL): Promise<ReconFormat | undefined> {
  const file = await open(path, 'r');
  try {
    const bytes = new Uint8Array(IDENTIFIER_LENGTH);
    const { bytesRead } = await file.read(bytes, 0, IDENTIFIER_LENGTH, 0);
    return detectFormat(bytes.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}
