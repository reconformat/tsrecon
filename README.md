# @reconformat/recon

TypeScript implementation of the [recon](https://github.com/reconformat/recon-spec) `wall` and
`meld` formats for simulation results, for browsers and Node.

> **Status: in development.** So far: format detection, byte sources (memory, Blob/File, URL with
> Range requests, Node files), msgpack, transforms and the meld reader, compressed melds included
> (a bzip2 decoder loaded only when needed), the wall reader, and writers for both formats. Still
> to come: the release.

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

## Licence

MIT. See [LICENSE](LICENSE).
