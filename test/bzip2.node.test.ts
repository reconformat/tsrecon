// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { bzip2Cases } from './bzip2-cases.js';

bzip2Cases(
  async (file) =>
    new Uint8Array(await readFile(fileURLToPath(new URL(`data/bzip2/${file}`, import.meta.url)))),
);
