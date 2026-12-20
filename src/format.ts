// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/** The two recon file formats. */
export type ReconFormat = 'wall' | 'meld';

/** The 14-byte identifier a wall file starts with. */
export const WALL_IDENTIFIER = 'recon:wall:v01';

/** The 14-byte identifier a meld file starts with. */
export const MELD_IDENTIFIER = 'recon:meld:v01';

/** The length of the identifiers, in bytes. */
export const IDENTIFIER_LENGTH = 14;

function startsWith(bytes: Uint8Array, identifier: string): boolean {
  if (bytes.length < IDENTIFIER_LENGTH) return false;
  for (let i = 0; i < IDENTIFIER_LENGTH; i++) {
    if (bytes[i] !== identifier.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Says which format a file is from its first bytes, or `undefined` if it is
 * not a recon v01 file.
 *
 * @param bytes - at least the first 14 bytes of the file
 */
export function detectFormat(bytes: Uint8Array): ReconFormat | undefined {
  if (startsWith(bytes, WALL_IDENTIFIER)) return 'wall';
  if (startsWith(bytes, MELD_IDENTIFIER)) return 'meld';
  return undefined;
}
