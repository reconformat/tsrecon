# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`tsrecon` (npm `@reconformat/recon`) is the TypeScript implementation of the recon `wall` and
`meld` simulation-results formats, for browsers and Node. The format is specified in
`../recon-spec/SPEC.md` plus the normative `../recon-spec/CLARIFICATIONS.md`; the conformance
fixtures are in `../recon-spec/fixtures`. Siblings: `../pyrecon` (reference), `../jrecon`,
`../crecon`. The work plan is `../PLAN.md`, phase T (T1 scaffold done; T2 I/O and msgpack next).

## Commands

```
npm ci
npx playwright install chromium   # once, for the browser project
npm run check                     # typecheck + lint + build + all tests
npm test                          # vitest, node project
npm run test:browser              # vitest browser mode, headless Chromium via Playwright
npx vitest run test/format.test.ts --project node   # one file
npm run build                     # tsdown -> dist/, then publint and attw
npm run docs                      # typedoc -> docs/ (warnings are errors)
```

## Layout and conventions

- `src/index.ts` is the universal entry: no Node APIs. `tsconfig.universal.json` type-checks it
  with no Node types, so a `node:` import or a Node global there fails `npm run typecheck`.
- `src/node.ts` is `@reconformat/recon/node`: re-exports the universal entry and adds `fs` access.
- Imports use `.js` suffixes (NodeNext resolution). `tsconfig.src.json` turns on
  `isolatedDeclarations`, so exported functions need explicit return types.
- Tests are in `test/`. Every `*.test.ts` runs in both vitest projects (`vitest.config.ts`), except
  `test/node.test.ts` and `*.node.test.ts`, which are Node only.
- Build: tsdown (the maintained successor of tsup), `platform: 'neutral'`, ESM `.js` + CJS
  `.cjs` + `.d.ts`/`.d.cts`; `exports` in package.json names each with its own types.
- TypeScript is pinned to 6.0: typedoc 0.28 and typescript-eslint 8 do not support TypeScript 7
  yet. The dev tools need Node 22.18+; the library itself targets ES2022 and Node 22+.
- CI (`.github/workflows/ci.yml`): Node 22 and 24 on Linux and Windows run the node project;
  one Linux job runs the browser project. No macOS (free-plan runners never start).

## Decisions taken in ../PLAN.md

- D3: published as `@reconformat/recon` on npm, with provenance (T8).
- D6: bz2 is decoded in TypeScript (a port of a small MIT bunzip, lazy-loaded); no compressed
  writing in v1.
