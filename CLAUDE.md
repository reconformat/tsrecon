# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`tsrecon` (npm `@reconformat/recon`) is the TypeScript implementation of the recon `wall` and
`meld` simulation-results formats, for browsers and Node. The format is specified in
`../recon-spec/SPEC.md` plus the normative `../recon-spec/CLARIFICATIONS.md`; the conformance
fixtures are in `../recon-spec/fixtures`. Siblings: `../pyrecon` (reference), `../jrecon`,
`../crecon`. The work plan is `../PLAN.md`, phase T (T1 scaffold, T2 I/O + msgpack, T3 transforms, T4 meld reader, T5 bzip2, T6 wall reader, T7 writers, T8 release tooling and T9 gzip/shuffle done). 0.1.0 is ready to tag; it waits on the one-time npm
setup (README.md, "Releasing": the `@reconformat` org, an `NPM_TOKEN` secret for the first publish,
then a trusted publisher). Licence: MIT, Copyright (c) 2026 CAE Tech Limited only. Every source
file starts with `// Copyright (c) 2026 CAE Tech Limited` and `// SPDX-License-Identifier: MIT`
(after the shebang in the bin entries). Any third-party code that ends up in the demo bundle is
named in `demo/THIRD-PARTY-NOTICES.md`.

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
npm run demo                      # the demo page (demo/) on Vite, fixtures served as samples
node dist/cli/recon-dump.mjs FILE|URL   # canonical JSON, after npm run build
python ../recon-spec/tools/check.py node dist/cli/recon-dump.mjs   # the spec's own checker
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
  they serve. `test/fixtures/` is a verbatim copy of `../recon-spec/fixtures` (recon-spec 7e7793b;
  refresh with `cp -r ../recon-spec/fixtures/. test/fixtures/`); prettier must not touch it
  (`.prettierignore`). `meld-conformance.ts` runs the meld fixtures from files on Node and over
  HTTP Range in Chromium, and `wall-conformance.ts` the wall fixtures from bytes on Node and one
  streamed GET each in Chromium (checking `truncated` against index.json), both comparing canonical JSON as `tools/compare.py` does (`canonical.ts`).
  `build.ts` is a test msgpack encoder with meld and wall builders (it can write
  what the real writers refuse). `rewrite.node.test.ts` writes every fixture again with the
  writers (and walls through `wall2meld`), uncompressed and gzipped with and without the shuffle, and compares the result with expected.json. `codec.test.ts` covers gzip, the shuffle and refused codecs/filters.
- Build: tsdown (the maintained successor of tsup), `platform: 'neutral'`, ESM `.js` + CJS
  `.cjs` + `.d.ts`/`.d.cts`; `exports` in package.json names each with its own types.
- TypeScript is pinned to 6.0: typedoc 0.28 and typescript-eslint 8 do not support TypeScript 7
  yet. The dev tools need Node 22.18+; the library itself targets ES2022 and Node 22+.
- CI (`.github/workflows/ci.yml`): Node 22 and 24 on Linux and Windows run the node project;
  one Linux job runs the browser project, one builds the docs and demo, and one runs
  recon-spec's `tools/check.py` (pinned to the fixtures' commit) against the built `recon-dump`.
  No macOS (free-plan runners never start). `release.yml` runs on a `v*` tag matching
  package.json: check, `npm publish --provenance` (trusted publishing, OIDC; `NPM_TOKEN` only
  for the first publish), a GitHub release with the `npm pack` tarball and the `CHANGELOG.md`
  section headed `## X.Y.Z` (no date in headings), and demo + typedoc to GitHub Pages.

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
- `meld.ts`: `openMeld(input, options)` takes a source, a URL (fromUrl options pass through) or
  bytes/Blob; one `headerRead` (64 KiB) read, a second only for a bigger header. Header parsing
  follows section 3 (absent/nil/{} alike, unknown keys ignored, `own()` lookups so names like
  `__proto__` are safe). `MeldTable`: `variables` (`vars` order), `variableMetadata`,
  `transform`, `isAvailable` (6.4: `i`/`l` not unsigned integers → `MissingDataError` on read),
  `data(v, {numeric})` (Float64Array when every value is a number a double holds exactly, else
  values; always the caller's own copy), `numbers` (nil → NaN, other non-numbers refused),
  `columns(vs)` (blocks within 16 KiB of each other fetched in one read). Decoded columns are kept
  untransformed in a byte-bounded LRU keyed by block (`offset:length`), so an alias reuses its
  signal's column; concurrent reads of one block share one request. Invalid transforms warn once
  (`onWarning`) and read untransformed (8.3). Blocks overlapping the header are refused; one past
  the end fails in `readExactly` (no size request). `codec` is undefined, `'bzip2'` (`comp: true`), or `comp`
  itself (`'gzip'`, another string, JSON of a non-string). Compressed blocks go through
  `options.decompress(block, codec)` if given, else gzip via `codec.ts` and bzip2 via `bzip2.ts`
  loaded with a dynamic `import()` (its own ~9 KB chunk in dist); any other codec throws
  `UnsupportedCodecError` before a byte is read (7.5), though the header opens. A `toff` entry's
  `f` (nil = none) must be `"shuffle"` with a string `comp`, else `UnsupportedFilterError` for
  that variable (7.7); objects ignore `f`. The filter is part of the cache key
  (`offset:length:shuffle`). Decompression is async: `columns()` reads a run in one request and
  decompresses its blocks with `Promise.all`; `column()` shares the pending promise per key. Reading all 5901
  variables of fullRobot.mld takes about 55 ms on Node.
- `column.ts` (internal): what both readers share: `asMap`/`own` header helpers, `present`
  (transform + the caller's own copy; Float64Array or values) and `toNumbers`.
- `wall.ts`: `WallParser` takes bytes as they arrive (`push`, then `finish`) and builds a column
  per `sigs` position (Float64Array while every value is a double, then values). `parser.wall`
  exists once the header has arrived and grows with each complete entry, so a growing file can be
  followed. Entries are decoded whole before any row is added (9.3); several keys in one entry are
  read in turn, undeclared names skipped (5.1.4). An entry that decodes wrongly (bad msgpack, a row
  of the wrong length, a field entry that is not a map) stops reading there: `corrupt` and
  `truncated` (9.2). Leftover bytes at `finish` set `truncated` (9.1); both are reported through
  `onWarning`, never thrown. `openWall(input)` reads bytes, Blob, `ReadableStream`, a URL (one
  plain streamed GET, no Range) or a source (sequential `chunkSize` reads). `WallTable` matches
  `MeldTable` but synchronously (`await` works on both): `signals`, `aliases`, `aliasOf`,
  `rowCount`, `data`/`numbers`/`columns`; aliases of non-signals are unavailable (5.2.1).
  `WallObject.fields()` is a structuredClone of the fields applied so far (5.1.5). About 115 MB/s
  on Node (20 000 rows × 100 doubles).
- `encode.ts`: `MsgpackWriter` and `encode`. A JS `number` is a double, so it is always float 64
  (even 1): a column of doubles stays doubles in every language. Integers come from `bigint`
  (smallest int format). Strings use the shortest str format (str 8 too), `Uint8Array` is bin,
  numeric typed arrays are arrays of doubles, plain objects are maps; undefined, class instances,
  `Map`s and >64-bit integers are refused.
- `sink.ts`: `ByteSink` (`write(bytes, position)`, `positional`, `close`); `MemorySink`
  (`bytes()`, `blob()`); `toWritableStream` (append only: walls); `SinkQueue` serialises writes
  and keeps the first failure, thrown at the next call. Node's `fileSink(path)` is in node.ts.
- `write.ts`: `WallWriter` and `MeldWriter`, pyrecon's two stages: declare (`addTable`,
  `addSignal`, `addAlias(name, of, {transform})`, `addObject`, metadata everywhere), `finalize()`,
  then data. Declarations enforce 4.1/4.2 namespaces, aliases of signals only (5.2.1), valid
  transforms (8.1; an empty one is omitted). Wall: `addRow(array | {signal: value})`,
  `addFields`; entries buffer up to `flushBytes` (64 KiB), a refused row leaves nothing behind.
  Meld: `write(signal, values)` once per signal (same length across a table, 5.3.4), aliases share
  their signal's block with `t` (5.3.3); the header is written at finalize with 9-byte
  non-integer placeholders (`fixstr "????????"`) and rewritten at close with uint 64s of the same
  size, so no padding (but see the shuffle below) and no 4 GiB limit, and an interrupted file reads as missing data (6.4).
  `close()` refuses if anything was never written, unless `allowMissing`. Both always write
  `fmeta`/`tmeta`/`vmeta` (and meld `comp: false`) for older readers. `MeldWriter` options
  `compress: 'gzip'` (`comp: "gzip"`) and `shuffle` (default on when compressing, refused
  without): compression starts at `write()` and a promise chain places blocks in write order as
  each finishes (locations filled in then; `flush()`/`close()` wait, a failure is thrown at the
  next call). With the shuffle, finalize reserves `"f": "shuffle"` on every variable; at close
  columns that were not all doubles lose it, so the header may shrink: the length field is
  rewritten and zeros pad to the data (6.2, 6.3). `wall2meld(wall, sink)`
  leaves out (and reports) aliases it cannot store. Writes ~170 MB/s (wall) and ~300 MB/s (meld).
- `bzip2.ts`: `bunzip2`, our own decoder written from the format (not a port; D6 said port a small
  MIT bunzip). Multi-stream; checks block and stream CRCs and bounds every count, so damage throws
  `ReconFormatError`; randomised blocks (bzip2 ≤ 0.9.0) are refused. 13-32 MB/s on Node, about
  half libbzip2's speed. Not exported from the main entry, so bundlers keep it lazy.
  `test/data/bzip2/make.py` makes the test vectors with Python's bz2 (libbzip2).
- `codec.ts` (internal, T9): `gunzip`/`gzip` through the platform `DecompressionStream` /
  `CompressionStream` (bytes enqueued on a ReadableStream, `pipeThrough`, chunks collected; any
  stream failure becomes `ReconFormatError`, never an unhandled rejection), `unshuffle` (7.7:
  array header, float 64 or float 32 byte planes, reassembled straight into a Float64Array) and
  `shuffleFloat64` for the writer.
- `dump.ts`: `toCanonical(wall | meld)` and `stringifyCanonical` (integers beyond 2^53 as
  digits, whole doubles ≥ 2^53 with an exponent, `-0.0`, `NaN`/`Infinity` as Python's json reads
  them; otherwise another language reads a different value back). `cli.ts` is `recon-dump`
  (`main(args, out, err)` for tests), `bin.ts` its entry: a second tsdown build, ESM, Node only,
  `dist/cli/recon-dump.mjs`, the package's `bin`. Exit 1 if unreadable, 2 for usage; warnings to stderr.
- `demo/`: the demo page (plain DOM + canvas, imports `../src`), built by Vite with the fixtures
  as its public dir; `?url=` opens a file. Not part of the package.
- `node.ts`: `fromFile(path)` (FileHandle, positional reads, `await using` closes it),
  `detectFileFormat`.

## Decisions taken in ../PLAN.md

- D3: published as `@reconformat/recon` on npm, with provenance (T8).
- D6: bz2 is decoded in TypeScript (lazy-loaded). T5 wrote the decoder rather than port one. Its
  "no compressed writing in v1" is superseded by D12 (2026-12-19): gzip is written (T9), with the
  shuffle; bzip2 is never written.
