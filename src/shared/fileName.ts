/**
 * File names from file system paths, on every platform (Windows paths use
 * "\": splitting on "/" gave the whole path, e.g. as the default export name).
 */

import * as path from 'path';

type PathApi = Pick<typeof path, 'basename' | 'extname'>;

/** "C:\data\people.csv" → "people.csv" (the platform's own separators). */
export function fileNameOf(fsPath: string, pathApi: PathApi = path): string {
  return pathApi.basename(fsPath);
}

/** "C:\data\people.csv" → "people". */
export function baseNameOf(fsPath: string, pathApi: PathApi = path): string {
  return pathApi.basename(fsPath, pathApi.extname(fsPath));
}
