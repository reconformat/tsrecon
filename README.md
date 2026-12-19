# @reconformat/recon

TypeScript implementation of the [recon](https://github.com/reconformat/recon-spec) `wall` and
`meld` formats for simulation results, for browsers and Node.

Reads and writes both formats, compressed melds included, from memory, a `Blob`/`File`, a URL (HTTP Range requests: only the columns asked for are
fetched) or a Node file. The [demo page](https://reconformat.github.io/tsrecon/) opens a file by URL
or from disk, lists its variables and plots one; the
[API reference](https://reconformat.github.io/tsrecon/api/) is beside it.

```ts
import { openMeld } from '@reconformat/recon';

const meld = await openMeld('https://example.com/results.mld'); // one request for the header
const table = meld.tableOf('body.v');
const v = await table?.data('body.v'); // one Range request: a Float64Array, transformed
const [t, x] = (await table?.columns(['time', 'body.x']))?.values() ?? []; // neighbours in one request
```

```ts
import { openWall } from '@reconformat/recon';

const wall = await openWall('https://example.com/run.wll'); // one streamed GET
const x = wall.table('run').data('body.x'); // a Float64Array: wall data is in memory
if (wall.truncated) console.log('the writer was still running, or was interrupted');
```

Writing: declare, `finalize()`, then data. A JavaScript `number` is written as a double; use a
`bigint` for an integer.

```ts
import { MemorySink, MeldWriter, WallWriter } from '@reconformat/recon';
import { fileSink } from '@reconformat/recon/node';

const wall = new WallWriter(await fileSink('run.wll'));
const run = wall
  .addTable('run')
  .addSignal('time')
  .addSignal('x')
  .addAlias('neg_x', 'x', { transform: 'inv' });
wall.finalize();
run.addRow([0, 1.5]); // readable as soon as it is flushed
await wall.close();

const sink = new MemorySink();
const meld = new MeldWriter(sink);
const t = meld.addTable('run').addSignal('time');
meld.finalize();
t.write('time', Float64Array.of(0, 0.1, 0.2));
await meld.close();
const blob = sink.blob(); // or sink.bytes()
```

Compressed melds. Reading handles `comp: "gzip"` (with the platform's `DecompressionStream`, so
nothing is bundled) and `comp: true`, bzip2 (a decoder of our own, loaded only when a bzip2 meld
is first read), and the shuffle filter (`"f": "shuffle"`). A meld whose `comp` names any other
codec opens, so its names and metadata can be read, but asking for its data throws
`UnsupportedCodecError`; a variable with an unknown filter throws `UnsupportedFilterError`
(CLARIFICATIONS.md 7.4-7.7). `meld.codec` says which codec a file uses. Writing compresses with
gzip when asked, shuffling columns of doubles unless told not to:

```ts
const meld = new MeldWriter(sink, { compress: 'gzip' }); // shuffle: false to leave columns as they are
await wall2meld(wall, sink, { compress: 'gzip' });
```

Compression runs in the background as columns are written; `await meld.flush()` now and then
bounds the memory a writer of many large columns holds. bzip2 is read, never written.

```ts
import { detectFormat } from '@reconformat/recon'; // any runtime
import { detectFileFormat } from '@reconformat/recon/node'; // Node: adds file access

detectFormat(firstBytes); // 'wall' | 'meld' | undefined
await detectFileFormat('results.mld'); // 'meld'
```

Files are read through a `RandomAccessSource`, which fetches only the byte ranges asked for:

```ts
import { fromBytes, fromUrl } from '@reconformat/recon';
import { fromFile } from '@reconformat/recon/node';

const remote = fromUrl('https://example.com/results.mld'); // HTTP Range requests
const picked = fromBytes(fileInput.files[0]); // a Blob or File, read a slice at a time
await using local = await fromFile('results.mld'); // Node
const header = await remote.read(0, 18);
```

Canonical JSON, the form recon-spec's conformance fixtures use, comes from `toCanonical` and
`stringifyCanonical`, and on the command line from `recon-dump`:

```
npx -p @reconformat/recon recon-dump results.mld          # or a URL; exits 1 if unreadable
python ../recon-spec/tools/check.py node dist/cli/recon-dump.mjs   # in a checkout, after npm run build
```

`recon-write SCENARIO OUT` writes a scenario of recon-spec's read/write matrix (`matrix/README.md`)
as a wall (`OUT` ending in `.wll`) or a meld, so the matrix can check that every implementation
reads what tsrecon writes. It exits 3 for scenarios with float 32 columns, which tsrecon does not
write.

The package is ESM with a CommonJS build, and ships its type declarations. The main entry uses no
Node APIs; `@reconformat/recon/node` re-exports it and adds file access. It needs Node 22 or later.

## Developing

```
npm ci
npx playwright install chromium   # once, for the browser tests
npm run check                     # type-check, lint, build, then test on Node and in Chromium
```

| Script                 | Does                                                                        |
| ---------------------- | --------------------------------------------------------------------------- |
| `npm test`             | Tests on Node (vitest)                                                      |
| `npm run test:browser` | The same tests in headless Chromium (vitest browser mode)                   |
| `npm run build`        | ESM + CJS + declarations into `dist/` (tsdown), checked by publint and attw |
| `npm run lint`         | eslint and prettier                                                         |
| `npm run docs`         | API reference into `docs/` (typedoc)                                        |
| `npm run demo`         | The demo page on a Vite dev server, with the fixtures as samples            |
| `npm run demo:build`   | The demo page into `demo/dist/` for GitHub Pages                            |

Releasing: set the version in package.json, commit, and push a tag `v<version>`.
`.github/workflows/release.yml` checks the package, publishes it to npm with provenance (a
pre-release version goes to the `next` tag) and deploys the demo and API reference to GitHub
Pages. Its header lists the one-time npm and Pages setup.

## Licence

MIT. See [LICENSE](LICENSE).
