// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { fromBytes, readExactly, ReconFormatError } from '../src/index.js';

const data = Uint8Array.from({ length: 100 }, (_, i) => i);

describe('fromBytes', () => {
  it.each([
    ['a Uint8Array', data],
    ['an ArrayBuffer', data.slice().buffer],
    ['a view into a larger buffer', new DataView(new Uint8Array([9, ...data, 9]).buffer, 1, 100)],
    ['a Blob', new Blob([data])],
  ])('reads ranges of %s', async (_, input) => {
    const source = fromBytes(input);
    expect(await source.size()).toBe(100);
    expect(Array.from(await source.read(10, 5))).toEqual([10, 11, 12, 13, 14]);
    expect(Array.from(await source.read(98, 5))).toEqual([98, 99]);
    expect((await source.read(100, 5)).length).toBe(0);
    expect((await source.read(500, 5)).length).toBe(0);
    expect((await source.read(0, 0)).length).toBe(0);
    await source.close();
  });

  it('refuses negative or fractional ranges', async () => {
    const source = fromBytes(data);
    await expect(source.read(-1, 2)).rejects.toThrow(RangeError);
    await expect(source.read(1.5, 2)).rejects.toThrow(RangeError);
    await expect(source.read(0, -2)).rejects.toThrow(RangeError);
  });

  it('honours an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(fromBytes(data).read(0, 1, { signal: controller.signal })).rejects.toThrow('stop');
    await expect(fromBytes(new Blob([data])).read(0, 1, { signal: controller.signal })).rejects.toThrow(
      'stop',
    );
  });
});

describe('readExactly', () => {
  it('returns the bytes, or says where the file ends', async () => {
    const source = fromBytes(data);
    expect((await readExactly(source, 90, 10)).length).toBe(10);
    await expect(readExactly(source, 95, 10)).rejects.toThrow(ReconFormatError);
    await expect(readExactly(source, 95, 10)).rejects.toThrow('ends at byte 100');
  });
});
