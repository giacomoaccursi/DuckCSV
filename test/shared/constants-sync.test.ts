/**
 * Verifies that frontend and backend constants stay in sync.
 */

import { describe, it, expect } from 'vitest';
import { BLOCK_SIZE, MAX_BLOCKS, PREFETCH_THRESHOLD, CELL_TEXT_LIMIT, NESTED_JSON_LIMIT } from '../../src/shared/constants';

// Import frontend constants (plain JS, works with vitest)
import { BLOCK_SIZE as FE_BLOCK_SIZE, MAX_BLOCKS as FE_MAX_BLOCKS, PREFETCH_THRESHOLD as FE_PREFETCH_THRESHOLD, CELL_TEXT_LIMIT as FE_CELL_TEXT_LIMIT, NESTED_JSON_LIMIT as FE_NESTED_JSON_LIMIT } from '../../media/src/core/constants.js';

describe('Constants sync (backend ↔ frontend)', () => {
  it('BLOCK_SIZE matches', () => {
    expect(BLOCK_SIZE).toBe(FE_BLOCK_SIZE);
  });

  it('MAX_BLOCKS matches', () => {
    expect(MAX_BLOCKS).toBe(FE_MAX_BLOCKS);
  });

  it('PREFETCH_THRESHOLD matches', () => {
    expect(PREFETCH_THRESHOLD).toBe(FE_PREFETCH_THRESHOLD);
  });
  it('CELL_TEXT_LIMIT and NESTED_JSON_LIMIT match', () => {
    expect(CELL_TEXT_LIMIT).toBe(FE_CELL_TEXT_LIMIT);
    expect(NESTED_JSON_LIMIT).toBe(FE_NESTED_JSON_LIMIT);
  });
});
