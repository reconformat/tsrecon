// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { wallConformance } from './wall-conformance.js';

// Served by the browser-mode (Vite) server: each wall is one streamed GET
const url = (file: string) => new URL(`/test/fixtures/${file}`, location.href);

wallConformance(
  (file) => Promise.resolve(url(file)),
  async (file) => (await fetch(url(file))).text(),
);
