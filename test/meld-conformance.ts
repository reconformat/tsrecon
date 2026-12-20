// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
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
        if (f.error && f.data_only) {
          // The header opens; the data is refused (7.4, 7.5)
          const meld = await openMeld(await source(f.file));
          try {
            expect(meld.tables.size + meld.objects.size).toBeGreaterThan(0);
            await expect(canonicalMeld(meld)).rejects.toThrow(ReconError);
          } finally {
            await meld.close();
          }
          return;
        }
        if (f.error) {
          await expect(openMeld(await source(f.file))).rejects.toThrow(ReconError);
          return;
        }
        const meld: MeldReader = await openMeld(await source(f.file), { onWarning: () => undefined });
        try {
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
