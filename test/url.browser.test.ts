// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { fromUrl } from '../src/index.js';

// test/data/ramp.bin is byte i = i % 251, 100 000 bytes, served by the vitest
// browser-mode (Vite) server, which honours Range.
const ramp = Uint8Array.from({ length: 100_000 }, (_, i) => i % 251);

it('reads ranges with the browser fetch', async () => {
  let requests = 0;
  const source = fromUrl(new URL('/test/data/ramp.bin', location.href), {
    fetch: (input, init) => {
      requests++;
      return fetch(input, init);
    },
  });
  expect(await source.read(0, 18)).toEqual(ramp.slice(0, 18));
  expect(await source.read(90_000, 20)).toEqual(ramp.slice(90_000, 90_020));
  expect(await source.read(99_990, 100)).toEqual(ramp.slice(99_990));
  expect(await source.size()).toBe(100_000);
  expect(requests).toBe(3);
});
