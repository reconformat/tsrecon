// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    tsconfig: 'tsconfig.src.json',
    entry: ['src/index.ts', 'src/node.ts'],
    format: ['esm', 'cjs'],
    // The main entry runs anywhere; only ./node uses Node built-ins
    platform: 'neutral',
    deps: { neverBundle: [/^node:/] },
    target: 'es2022',
    dts: true,
    sourcemap: true,
    clean: true,
  },
  {
    // The recon-dump and recon-write commands: ESM only (top-level await), Node only, self-contained
    tsconfig: 'tsconfig.src.json',
    entry: { 'recon-dump': 'src/bin.ts', 'recon-write': 'src/write-bin.ts' },
    outDir: 'dist/cli',
    format: ['esm'],
    platform: 'node',
    target: 'es2022',
    dts: false,
    sourcemap: true,
    clean: false,
    // Checked last, once both builds are in dist
    publint: true,
    attw: { profile: 'node16' },
  },
]);
