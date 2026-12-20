// Copyright (c) 2026 CAE Tech Limited
// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { detectFormat, MELD_IDENTIFIER, WALL_IDENTIFIER } from '../src/index.js';

const encode = (s: string) => new TextEncoder().encode(s);

describe('detectFormat', () => {
  it('recognises both identifiers', () => {
    expect(detectFormat(encode(WALL_IDENTIFIER + '\0\0\0\x10'))).toBe('wall');
    expect(detectFormat(encode(MELD_IDENTIFIER))).toBe('meld');
  });

  it('refuses anything else', () => {
    expect(detectFormat(encode('recon:wall:v02'))).toBeUndefined();
    expect(detectFormat(encode('recon:wall'))).toBeUndefined();
    expect(detectFormat(new Uint8Array())).toBeUndefined();
  });
});
