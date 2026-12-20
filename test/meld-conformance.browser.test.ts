// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { fromUrl } from '../src/index.js';
import { meldConformance } from './meld-conformance.js';

// Served by the browser-mode (Vite) server, which honours Range
const url = (file: string) => new URL(`/test/fixtures/${file}`, location.href);

meldConformance(
  (file) => Promise.resolve(fromUrl(url(file))),
  async (file) => (await fetch(url(file))).text(),
);
