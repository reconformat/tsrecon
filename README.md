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

## Releasing

Set the version in package.json (and package-lock.json), give `CHANGELOG.md` a `## <version>`
section, merge to `main`, then push a tag `v<version>`. `.github/workflows/release.yml` then:

1. checks the tag matches package.json and runs `npm run check` and the docs build;
2. runs `npm publish --provenance --access public` (a pre-release version such as `1.0.0-rc.1`
   goes to the `next` tag, not `latest`);
3. creates a GitHub release with the `npm pack` tarball and that CHANGELOG section;
4. deploys the demo page and API reference to GitHub Pages
   (https://reconformat.github.io/tsrecon/; Pages is already set to deploy from GitHub Actions).

### One-time npm setup

1. On npmjs.com, create the organisation `reconformat` (free plan). This creates the
   `@reconformat` scope.
2. The first publish needs a token, because npm only lets you add a trusted publisher to a package
   that already exists. Create a granular access token that can read and write packages in
   `@reconformat`, and add it as the repository secret `NPM_TOKEN` (Settings → Secrets and
   variables → Actions).
3. Once 0.1.0 is on npm, open the package's Settings → Trusted publishing → GitHub Actions and
   add organisation `reconformat`, repository `tsrecon`, workflow `release.yml` and environment
   `npm`. Then delete the `NPM_TOKEN` secret and revoke the token: later releases authenticate by
   OIDC, and no token is stored.

Optionally create the GitHub environment `npm` with a required reviewer, so each publish waits for
approval. If it does not exist, GitHub creates it on the first run.

### 0.1.0

package.json says `0.1.0` and CHANGELOG.md has its section. After the npm setup:

```
git checkout main && git pull
git tag v0.1.0
git push origin v0.1.0
```

## Licence

MIT, Copyright (c) 2026 CAE Tech Limited. See [LICENSE](LICENSE).

The package has no runtime dependencies and bundles no third-party code: its msgpack and bzip2
codecs are its own. The demo page (not part of the package) contains a module-preload helper that
Vite adds to the pages it builds. Its MIT notice is in
[demo/THIRD-PARTY-NOTICES.md](demo/THIRD-PARTY-NOTICES.md), and the built page carries it.
