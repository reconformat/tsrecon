/**
 * The meld conformance fixtures, run against whatever opens them: files on
 * Node, URLs (HTTP Range) in the browser.
 */
import { describe, expect, it } from 'vitest';
import { openMeld, ReconError, type MeldReader, type RandomAccessSource } from '../src/index.js';
import { canonicalMeld, compare, compareChecks, parseJson, type Fixture } from './canonical.js';

export function meldConformance(
  source: (file: string) => Promise<RandomAccessSource>,
  loadText: (file: string) => Promise<string>,
): void {
  describe('meld conformance fixtures', async () => {
    const index = parseJson(await loadText('index.json')) as unknown as { fixtures: Fixture[] };
    const melds = index.fixtures.filter((f) => f.file.endsWith('.mld'));

    it('has the meld fixtures', () => {
      expect(melds.length).toBeGreaterThanOrEqual(11);
    });

    for (const f of melds) {
      it(f.name, async () => {
        if (f.error) {
          await expect(openMeld(await source(f.file))).rejects.toThrow(ReconError);
          return;
        }
        const meld: MeldReader = await openMeld(await source(f.file), { onWarning: () => undefined });
        try {
          if (meld.compressed) {
            // bzip2 comes in T5: the header is readable, the data must not be returned undecoded (7.4)
            expect(meld.tables.size).toBeGreaterThan(0);
            const table = [...meld.tables.values()][0];
            await expect(table?.data(table.variables[0] ?? '')).rejects.toThrow(/compressed/);
            return;
          }
          const actual = await canonicalMeld(meld);
          const problems = f.expected
            ? compare(parseJson(await loadText(f.expected)), actual)
            : compareChecks(
                JSON.parse(await loadText(f.checks ?? '')) as Parameters<typeof compareChecks>[0],
                actual,
              );
          expect(problems).toEqual([]);
        } finally {
          await meld.close();
        }
      });
    }
  });
}
