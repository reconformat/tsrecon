# @reconformat/recon

TypeScript implementation of the [recon](https://github.com/reconformat/recon-spec) `wall` and
`meld` formats for simulation results, for browsers and Node.

> **Status: in development.** Only format detection exists so far. The plan: read a meld over
> HTTP one column at a time with Range requests, read walls as they stream in, and write both on
> Node.

```ts
import { detectFormat } from '@reconformat/recon'; // any runtime
import { detectFileFormat } from '@reconformat/recon/node'; // Node: adds file access

detectFormat(firstBytes); // 'wall' | 'meld' | undefined
await detectFileFormat('results.mld'); // 'meld'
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
