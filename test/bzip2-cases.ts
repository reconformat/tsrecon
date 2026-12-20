// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
/** The bzip2 vectors in test/data/bzip2 (made by make.py with libbzip2), run on Node and in Chromium. */
import { describe, expect, it } from 'vitest';
import { bunzip2 } from '../src/bzip2.js';
import { ReconFormatError } from '../src/index.js';

interface Case {
  name: string;
  length: number;
  sha256: string;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function bzip2Cases(load: (file: string) => Promise<Uint8Array>): void {
  describe('bunzip2 against libbzip2', async () => {
    const cases = JSON.parse(new TextDecoder().decode(await load('cases.json'))) as Case[];

    for (const c of cases) {
      it(c.name, async () => {
        const out = bunzip2(await load(`${c.name}.bz2`));
        expect(out.length).toBe(c.length);
        expect(await sha256(out)).toBe(c.sha256);
      });
    }

    it('refuses damaged data rather than return wrong bytes', async () => {
      const good = await load('random-3-blocks.bz2');
      let refused = 0;
      // Flip one byte at a time across the stream: each must fail (a CRC, or a structure check)
      for (let at = 4; at < good.length; at += Math.floor(good.length / 97)) {
        const bad = good.slice();
        bad[at] = (bad[at] as number) ^ 0x10;
        try {
          bunzip2(bad);
        } catch (e) {
          expect(e).toBeInstanceOf(ReconFormatError);
          refused++;
        }
      }
      expect(refused).toBe(Math.ceil((good.length - 4) / Math.floor(good.length / 97)));
      // 97 decodes of a 250 KB stream: seconds when other test files run alongside
    }, 30_000);

    it('refuses truncated data, trailing bytes and other formats', async () => {
      const good = await load('text.bz2');
      for (const bad of [
        good.subarray(0, good.length - 1),
        good.subarray(0, 100),
        good.subarray(0, 3),
        Uint8Array.of(...good, 0),
        new TextEncoder().encode('recon:meld:v01'),
        new Uint8Array(0),
        Uint8Array.of(0x42, 0x5a, 0x68, 0x30),
      ]) {
        expect(() => bunzip2(bad)).toThrow(ReconFormatError);
      }
    });
  });
}
