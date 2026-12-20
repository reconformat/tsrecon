// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { MemorySink, openWall, stringifyCanonical, toCanonical, WallWriter } from '../src/index.js';

describe('stringifyCanonical', () => {
  it('writes numbers other languages read back exactly', () => {
    const text = stringifyCanonical(
      [1, 0.1, -0, 2 ** 53, -(2 ** 63), 1e300, 2n ** 64n - 1n, NaN, Infinity, -Infinity],
      0,
    );
    expect(text).toBe(
      '[1,0.1,-0.0,9.007199254740992e+15,-9.223372036854776e+18,1e+300,18446744073709551615,NaN,Infinity,-Infinity]',
    );
  });

  it('indents, escapes, and keeps keys such as __proto__', () => {
    const value = JSON.parse('{"__proto__": {"a\\"b": ["é", null, true]}, "e": {}, "l": []}') as never;
    expect(stringifyCanonical(value)).toBe(
      '{\n "__proto__": {\n  "a\\"b": [\n   "é",\n   null,\n   true\n  ]\n },\n "e": {},\n "l": []\n}',
    );
  });
});

describe('toCanonical', () => {
  it('gives a file’s content, aliases transformed and binary as bytes', async () => {
    const sink = new MemorySink();
    const w = new WallWriter(sink, { metadata: { m: 1 } });
    const t = w.addTable('__proto__').addSignal('a').addAlias('b', 'a', { transform: 'inv' });
    const o = w.addObject('o');
    w.finalize();
    t.addRow([2]);
    o.addFields({ bin: Uint8Array.of(7, 8) });
    await w.close();
    expect(await toCanonical(await openWall(sink.bytes()))).toEqual(
      JSON.parse(
        '{"format": "wall", "metadata": {"m": 1}, "tables": {"__proto__": {"metadata": {}, "variables": {"a": {"metadata": {}, "values": [2]}, "b": {"metadata": {}, "values": [-2]}}}}, "objects": {"o": {"metadata": {}, "fields": {"bin": [7, 8]}}}}',
      ),
    );
  });
});
