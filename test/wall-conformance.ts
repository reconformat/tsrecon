// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/**
 * The wall conformance fixtures, run against whatever opens them: files on
 * Node, URLs (one streamed GET) in the browser.
 */
import { describe, expect, it } from 'vitest';
import { openWall, ReconError, type WallInput } from '../src/index.js';
import { canonicalWall, compare, parseJson, type Fixture } from './canonical.js';

export function wallConformance(
  input: (file: string) => Promise<WallInput>,
  loadText: (file: string) => Promise<string>,
): void {
  describe('wall conformance fixtures', async () => {
    const index = parseJson(await loadText('index.json')) as unknown as { fixtures: Fixture[] };
    const walls = index.fixtures.filter((f) => f.file.endsWith('.wll'));

    it('has the wall fixtures', () => {
      expect(walls.length).toBeGreaterThanOrEqual(9);
    });

    for (const f of walls) {
      it(f.name, async () => {
        if (f.error) {
          await expect(openWall(await input(f.file))).rejects.toThrow(ReconError);
          return;
        }
        const warnings: string[] = [];
        const wall = await openWall(await input(f.file), { onWarning: (m) => warnings.push(m) });
        expect(compare(parseJson(await loadText(f.expected ?? '')), await canonicalWall(wall))).toEqual([]);
        // Section 9: a truncated file is reported, and only then
        expect(wall.truncated).toBe(f.truncated === true);
        expect(warnings.length > 0).toBe(f.truncated === true);
        if (!f.corrupt) expect(wall.corrupt).toBe(false);
      });
    }
  });
}
