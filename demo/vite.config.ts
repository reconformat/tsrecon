// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const file = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

// The built page carries its licence and the notice for the code Vite adds to it
const notices: Plugin = {
  name: 'recon-notices',
  apply: 'build',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'LICENSE.txt', source: file('../LICENSE') });
    this.emitFile({
      type: 'asset',
      fileName: 'THIRD-PARTY-NOTICES.md',
      source: file('./THIRD-PARTY-NOTICES.md'),
    });
  },
};

// The demo page. `npm run demo` serves it; `npm run demo:build` writes demo/dist for GitHub Pages.
// The conformance fixtures are served (and built) beside it as sample files, e.g. ?url=wall-full/full.wll.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  publicDir: fileURLToPath(new URL('../test/fixtures', import.meta.url)),
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
  plugins: [notices],
});
