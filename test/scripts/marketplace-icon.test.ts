/**
 * The Marketplace refuses an extension whose icon is over 1024 KB: the 1.1.0
 * release built every package and then failed to publish the first one.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');

describe('The extension icon', () => {
  it('is at most 1024 KB, and at least 128 × 128 pixels', () => {
    const { icon } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(statSync(join(ROOT, icon)).size).toBeLessThanOrEqual(1024 * 1024);
    // A PNG's width and height follow its 8-byte signature and the first chunk's header
    const png = readFileSync(join(ROOT, icon));
    expect(Math.min(png.readUInt32BE(16), png.readUInt32BE(20))).toBeGreaterThanOrEqual(128);
  });
});
