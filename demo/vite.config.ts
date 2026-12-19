import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The demo page. `npm run demo` serves it; `npm run demo:build` writes demo/dist for GitHub Pages.
// The conformance fixtures are served (and built) beside it as sample files, e.g. ?url=wall-full/full.wll.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  publicDir: fileURLToPath(new URL('../test/fixtures', import.meta.url)),
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
});
