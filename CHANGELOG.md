# Changelog

Headings are `## X.Y.Z` with no date: the release workflow takes the GitHub release notes from the
section whose heading is exactly the tagged version.

## 0.1.0

The first release of `@reconformat/recon`, the TypeScript implementation of the recon `wall` and
`meld` simulation results formats, for browsers and Node 22+. It follows recon-spec's v01
clarifications and passes its conformance fixtures.

- **Meld reader** (`openMeld`): reads from bytes, a `Blob`/`File`, a file on Node
  (`@reconformat/recon/node`) or a URL. Over HTTP it reads with Range requests, fetching the header
  and then only the columns asked for. It reads uncompressed, gzip (with or without the shuffle
  filter) and bzip2 melds, and refuses unknown codecs and filters with `UnsupportedCodecError` and
  `UnsupportedFilterError` while still opening the header.
- **Wall reader** (`openWall`, `WallParser`): reads bytes, streams, URLs and growing files. A
  damaged or truncated wall is read up to the damage and reported as a warning, not thrown.
- **Writers** (`WallWriter`, `MeldWriter`, `wall2meld`): they write to memory, a `WritableStream`
  (walls) or a file on Node. A meld can be gzip-compressed with the shuffle filter. bzip2 is read but never
  written.
- **Transforms** (`parseTransform`, `formatTransform`, `applyTransform`): the strict section 8
  grammar. Readers warn and return base values for invalid transforms.
- **Commands**: `recon-dump FILE|URL` prints the canonical JSON of the conformance fixtures, and
  `recon-write SCENARIO OUT` writes a scenario of recon-spec's read/write matrix.
- Its own msgpack decoder and encoder and its own bzip2 decoder: no runtime dependencies.
- ESM and CommonJS builds with type declarations. The main entry uses no Node APIs.
- A demo page that opens a recon file in the browser and plots its variables:
  https://reconformat.github.io/tsrecon/
