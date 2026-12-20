// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * `recon-dump FILE|URL`: prints a wall or meld as canonical JSON (recon-spec
 * `fixtures/README.md`), for recon-spec's `tools/check.py` and the
 * cross-implementation matrix. Exits 1 if the file cannot be read, 2 for bad
 * usage.
 *
 * @module
 */
import { stringifyCanonical, toCanonical } from './dump.js';
import { ReconError } from './errors.js';
import { detectFormat, IDENTIFIER_LENGTH } from './format.js';
import { openMeld } from './meld.js';
import { detectFileFormat, fromFile } from './node.js';
import { fromUrl } from './url.js';
import { openWall } from './wall.js';

const USAGE = `Usage: recon-dump FILE|URL

Prints a recon wall or meld file as canonical JSON. Warnings (an invalid
transform, a truncated wall) go to standard error.`;

/** @internal The command, with its streams passed in for tests. Returns the exit status. */
export async function main(
  args: readonly string[],
  out: (text: string) => void,
  err: (text: string) => void,
): Promise<number> {
  if (args.length !== 1 || args[0] === '-h' || args[0] === '--help') {
    (args.length === 1 ? out : err)(USAGE + '\n');
    return args.length === 1 ? 0 : 2;
  }
  const target = args[0] as string;
  const onWarning = (message: string) => {
    err(`recon-dump: ${message}\n`);
  };
  try {
    let json;
    if (/^https?:\/\//i.test(target)) {
      const source = fromUrl(target);
      const format = detectFormat(await source.read(0, IDENTIFIER_LENGTH));
      if (format === 'meld') json = await toCanonical(await openMeld(source, { onWarning }));
      else if (format === 'wall') json = await toCanonical(await openWall(source, { onWarning }));
      else throw new ReconError(`${target} is not a recon v01 file`);
    } else {
      const format = await detectFileFormat(target);
      if (format === undefined) throw new ReconError(`${target} is not a recon v01 file`);
      await using source = await fromFile(target);
      json =
        format === 'meld'
          ? await toCanonical(await openMeld(source, { onWarning }))
          : await toCanonical(await openWall(source, { onWarning }));
    }
    out(stringifyCanonical(json) + '\n');
    return 0;
  } catch (e) {
    err(`recon-dump: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
