// #305 F31: a suite once failed in its setup hook, within 60 ms, with no
// cause kept: the spawn guard ran `bun dist/index.js` relative to the
// working directory and threw execSync's bare error. It now spawns the
// repository's dist by absolute path, from the repository, and a failure
// names the child's status, signal, error and output.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

describe('the dist guard (#305 F31)', () => {
  it('works from any working directory', () => {
    const here = process.cwd();
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-guard-cwd-')));
    try {
      process.chdir(elsewhere);
      expect(() => assertDistHonorsDataDir()).not.toThrow();
    } finally {
      process.chdir(here);
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('a failure names what the child did', () => {
    expect(() => assertDistHonorsDataDir(path.join(os.tmpdir(), 'reverie-no-such-dist', 'index.js'))).toThrow(/status 1.*\n.*stderr:/s);
  });
});
