/** Vitest setup file: remove the temporary directories of test helpers after each test file. */
import { afterAll } from 'vitest';
import { removeAllTempDirs } from './helpers/tempDirs';

afterAll(() => { removeAllTempDirs(); });
