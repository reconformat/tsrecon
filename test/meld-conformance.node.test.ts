// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { fromFile } from '../src/node.js';
import { meldConformance } from './meld-conformance.js';

const fixtures = (file: string) => fileURLToPath(new URL(`fixtures/${file}`, import.meta.url));

meldConformance(
  (file) => fromFile(fixtures(file)),
  (file) => readFile(fixtures(file), 'utf8'),
);
