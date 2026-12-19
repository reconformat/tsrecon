# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`tsrecon` (npm `@reconformat/recon`) is the TypeScript implementation of the recon `wall` and
`meld` simulation-results formats, for browsers and Node. The format is specified in
`../recon-spec/SPEC.md` plus the normative `../recon-spec/CLARIFICATIONS.md`; the conformance
fixtures are in `../recon-spec/fixtures`. Siblings: `../pyrecon` (reference), `../jrecon`,
`../crecon`. The work plan is `../PLAN.md`, phase T (T1 scaffold, T2 I/O + msgpack and T3 transforms done; T4 meld reader next).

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
  `test/node.test.ts` and `*.node.test.ts` (Node only) and `*.browser.test.ts` (Chromium only:
  they fetch from the browser-mode Vite server, which honours Range). `test/data/` holds files
  they serve.
- Build: tsdown (the maintained successor of tsup), `platform: 'neutral'`, ESM `.js` + CJS
  `.cjs` + `.d.ts`/`.d.cts`; `exports` in package.json names each with its own types.
- TypeScript is pinned to 6.0: typedoc 0.28 and typescript-eslint 8 do not support TypeScript 7
  yet. The dev tools need Node 22.18+; the library itself targets ES2022 and Node 22+.
- CI (`.github/workflows/ci.yml`): Node 22 and 24 on Linux and Windows run the node project;
  one Linux job runs the browser project. No macOS (free-plan runners never start).

## Architecture

- `errors.ts`: `ReconError` and its subclasses `ReconFormatError` (bad or truncated data),
  `HttpError` (`status`), `SourceChangedError` (a remote file's ETag/Last-Modified changed
  between requests).
- `msgpack.ts`: our own decoder, not `@msgpack/msgpack` (which garbles invalid UTF-8 in strings
  under 200 bytes, throws on a `__proto__` key, makes every int64-encoded value a bigint, and has
  no typed-array path). `MsgpackReader` reads values in sequence (`read`, `readMapHeader`,
  `readArrayHeader`, `readNumber` for numeric columns, `skip`); `decode` needs exactly one value.
  Integers are numbers, or bigints beyond 2^53; maps are plain objects (keys stringified, a
  `__proto__` key is an own property, keys that are arrays/maps/binary dropped); `bin` is a copied
  `Uint8Array`; invalid UTF-8 gets U+FFFD (TextDecoder); `ext` and 0xc1 are refused. Header
  decoding matches Python msgpack on every recon-spec fixture.
- `source.ts`: `RandomAccessSource` (`size()` (undefined if unknowable), `read(offset, length,
{signal})` short only at end of file, `close()`), `readExactly`, `fromBytes` (ArrayBuffer, any
  view, Blob/File read by `slice`). Sources reject (never throw) bad ranges.
- `url.ts`: `fromUrl(url, {fetch, headers, credentials, prefetch})`. The first read starting
  within `prefetch` (64 KiB) fetches `[0, max(prefetch, end))` and keeps it (concurrent reads share
  it; a failed one is retried); 206 checks Content-Range's start and takes its total; 200 (Range
  ignored) keeps the whole body; 416 is end of file; the first ETag/Last-Modified seen must not
  change. `size()` uses the prefetch's Content-Range, else HEAD Content-Length (not when
  Content-Encoding is set). Only single `bytes=a-b` ranges are sent: CORS-safelisted, no preflight.
- `transform.ts` (section 8): `parseTransform` strips only U+0020, matches the 8.1 grammar exactly
  (the same regex as `../recon-spec/tools/reference_reader.py`; agrees with it on every case tried)
  and uses `Number`, so no locale; `undefined` for nil/empty, `InvalidTransformError` otherwise (the
  readers will warn and return base values, 8.3). `formatTransform` for writers (refuses non-finite).
  `applyTransform` (inv: negate numbers/bigints, not booleans; aff: `x*s + o` in double, bigints
  too, booleans and other types unchanged), `applyTransformToArray`, `applyTransformToNumbers`
  (any numeric array to `Float64Array`, optionally in place).
- `node.ts`: `fromFile(path)` (FileHandle, positional reads, `await using` closes it),
  `detectFileFormat`.

## Decisions taken in ../PLAN.md

- D3: published as `@reconformat/recon` on npm, with provenance (T8).
- D6: bz2 is decoded in TypeScript (a port of a small MIT bunzip, lazy-loaded); no compressed
  writing in v1.
