// #305 L44 (#301): the pairing of git-tracked keys that are one file on
// this disk. Pure, so it runs everywhere: CI's Linux disk does not fold
// names, and the end-to-end case (merges-lint-ledger.test.ts) needs one that does.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gitTrackedEntryKeys, trackedCollidingPairs } from '../utils/trackedKeys';

/** A disk that folds names by case: each key opens the listed key equal to it case aside. */
const foldsCase = (onDisk: Set<string>) => (key: string): string | undefined =>
  [...onDisk].find(k => k.toLowerCase() === key.toLowerCase());

describe('trackedCollidingPairs', () => {
  it('two tracked spellings, one file: a pair', () => {
    const onDisk = new Set(['foo.x', 'other']);
    expect(trackedCollidingPairs(['Foo.x', 'foo.x', 'other'], onDisk, foldsCase(onDisk))).toEqual([['Foo.x', 'foo.x']]);
  });

  it('neither tracked spelling is the one listed: still a pair', () => {
    const onDisk = new Set(['FOO.x']);
    expect(trackedCollidingPairs(['Foo.x', 'foo.x'], onDisk, foldsCase(onDisk))).toEqual([['Foo.x', 'foo.x']]);
  });

  it('three spellings of one file: every pair of them', () => {
    const onDisk = new Set(['a']);
    // A fold no case comparison sees (fullwidth Ａ), as the filesystem answers it.
    expect(trackedCollidingPairs(['A', 'a', 'Ａ'], onDisk, k => (k === 'Ａ' ? 'a' : foldsCase(onDisk)(k)))).toEqual([['A', 'a'], ['A', 'Ａ'], ['a', 'Ａ']]);
  });

  it('one tracked spelling whose file now holds another: no pair', () => {
    const onDisk = new Set(['foo.x']);
    expect(trackedCollidingPairs(['Foo.x'], onDisk, foldsCase(onDisk))).toEqual([]);
  });

  it('a disk that keeps both files (case-sensitive): no pair here; the store scan sees both', () => {
    const onDisk = new Set(['Foo.x', 'foo.x']);
    expect(trackedCollidingPairs(['Foo.x', 'foo.x'], onDisk, () => undefined)).toEqual([]);
  });

  it('a tracked key with no file on disk: no pair', () => {
    expect(trackedCollidingPairs(['gone', 'Gone'], new Set(), () => undefined)).toEqual([]);
  });

  it('a key listed twice is one key', () => {
    const onDisk = new Set(['k']);
    expect(trackedCollidingPairs(['k', 'k'], onDisk, foldsCase(onDisk))).toEqual([]);
  });
});

// #315 D1: git is started from the home directory, and a HOME that does not
// exist (a service account's `/nonexistent`) failed the spawn before git ran,
// which turned the check off. It falls back to the filesystem root.
describe.skipIf(spawnSync('git', ['--version']).status !== 0)('gitTrackedEntryKeys', () => {
  let root = '';
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-tracked-')));
    fs.mkdirSync(path.join(root, '.reverie'));
    for (const f of ['a.json', 'ns.b.json', '_aliases.json']) fs.writeFileSync(path.join(root, '.reverie', f), '{}');
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
    expect(spawnSync('git', ['init', '-q'], { cwd: root, env }).status).toBe(0);
    expect(spawnSync('git', ['add', '-A'], { cwd: root, env }).status).toBe(0);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('lists the tracked entry keys, not the sidecars', () => {
    expect(gitTrackedEntryKeys(path.join(root, '.reverie'))?.sort()).toEqual(['a', 'ns.b']);
  });

  it('still asks git when HOME does not exist', () => {
    // Bun reads HOME once, at startup: a process of its own, started with a
    // HOME that cannot exist — under a regular file, so Bun cannot create it.
    fs.writeFileSync(path.join(root, 'a-file'), '');
    const mod = path.resolve(import.meta.dir, '../utils/trackedKeys.ts');
    const script = `import { gitTrackedEntryKeys } from ${JSON.stringify(mod)}; console.log(JSON.stringify(gitTrackedEntryKeys(${JSON.stringify(path.join(root, '.reverie'))})?.sort() ?? null));`;
    const env: Record<string, string | undefined> = { ...process.env, HOME: path.join(root, 'a-file', 'home') };
    for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
    const r = spawnSync('bun', ['-e', script], { env: env as NodeJS.ProcessEnv });
    expect(r.status, r.stderr.toString()).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toEqual(['a', 'ns.b']);
  });

  // #305 F50: RVR_PROJECT naming a symbolic link to a directory in the
  // repository. git, pointed at the store, finds the repository its real
  // path is in; the work-tree check walked the path as written only, found
  // no `.git` and never asked.
  it('asks git for a store reached through a symbolic link into the work tree', () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-tracked-link-')));
    const home = path.join(outside, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, '.gitconfig'), '');
    // git with no GIT_* from the caller, no system config and a private home.
    const gitVars = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') };
    const env: Record<string, string | undefined> = { ...process.env, HOME: home };
    for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
    const sub = path.join(root, 'sub');
    fs.mkdirSync(path.join(sub, '.reverie'), { recursive: true });
    fs.writeFileSync(path.join(sub, '.reverie', 'c.json'), '{}');
    expect(spawnSync('git', ['add', '-A'], { cwd: root, env: { ...env, ...gitVars } as NodeJS.ProcessEnv }).status).toBe(0);
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
    Object.assign(process.env, gitVars);
    try {
      const link = path.join(outside, 'link');
      fs.symlinkSync(sub, link);
      expect(gitTrackedEntryKeys(path.join(link, '.reverie'))).toEqual(['c']);
    } finally {
      for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
      for (const k of Object.keys(saved)) if (k.startsWith('GIT_')) process.env[k] = saved[k];
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('outside a git work tree it does not ask', () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-untracked-')));
    try {
      expect(gitTrackedEntryKeys(outside)).toBeUndefined();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
