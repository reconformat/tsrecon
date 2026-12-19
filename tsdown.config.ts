import { defineConfig } from 'tsdown';

export default defineConfig({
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
  publint: true,
  attw: { profile: 'node16' },
});
