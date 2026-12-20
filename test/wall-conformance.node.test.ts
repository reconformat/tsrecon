// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { wallConformance } from './wall-conformance.js';

const fixtures = (file: string) => fileURLToPath(new URL(`fixtures/${file}`, import.meta.url));

wallConformance(
  async (file) => new Uint8Array(await readFile(fixtures(file))),
  (file) => readFile(fixtures(file), 'utf8'),
);
