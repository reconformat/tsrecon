// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectFileFormat, MELD_IDENTIFIER } from '../src/node.js';

describe('detectFileFormat', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tsrecon-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the identifier from a file', async () => {
    const meld = join(dir, 'a.mld');
    await writeFile(meld, MELD_IDENTIFIER + '\0\0\0\0');
    expect(await detectFileFormat(meld)).toBe('meld');
    const other = join(dir, 'b.txt');
    await writeFile(other, 'short');
    expect(await detectFileFormat(other)).toBeUndefined();
  });
});
