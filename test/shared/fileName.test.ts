/**
 * File names from paths on Windows and POSIX (Windows paths use "\").
 */

import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { readFileSync } from 'fs';
import { baseNameOf, fileNameOf } from '../../src/shared/fileName';

describe('File names from paths', () => {
  it('Windows paths', () => {
    expect(fileNameOf('C:\\Users\\me\\Documents\\people.csv', path.win32)).toBe('people.csv');
    expect(baseNameOf('C:\\Users\\me\\Documents\\people.csv', path.win32)).toBe('people');
    expect(baseNameOf('\\\\server\\share\\Sales 2024.tsv', path.win32)).toBe('Sales 2024');
    expect(fileNameOf('C:/Users/me/people.csv', path.win32)).toBe('people.csv'); // "/" works on Windows too
  });

  it('POSIX paths', () => {
    expect(fileNameOf('/home/me/people.csv', path.posix)).toBe('people.csv');
    expect(baseNameOf('/home/me/archive.tar.csv', path.posix)).toBe('archive.tar');
  });

  it('no file name is taken by splitting on "/" anywhere in the extension', () => {
    for (const file of ['src/panels/BasePanel.ts', 'src/panels/CsvWorkspacePanel.ts', 'src/shared/exportQueryResult.ts']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/fsPath\.split\('\/'\)|filePath\.split\('\/'\)/);
    }
  });
});
