// #305 F47: the walk up to a project store had no ceiling and no owner
// check. A `.reverie/` (or a legacy `.codexcli/` or `.codexcli.json`) that
// another account put where every account can write (`/tmp`, `/var/tmp`,
// `/Users/Shared`, a Windows drive root) was taken as the project store.
// Owner decision 2026-12-04: the walk declines a store at a filesystem root,
// and on POSIX one another account owns in a directory every account can
// write; a declined store stops the walk with no project. RVR_PROJECT is not
// walked and stays the explicit opt-in.
//
// In process, both walks. One account cannot own a file as another, so
// "another account owns it" is process.getuid answering another uid; and a
// store at `/` is the fs namespace answering for `/.reverie` (paths.ts
// imports the namespace, so a spy on it is what the walk calls).

import fs from 'fs';
import * as fsNs from 'fs';
import os from 'os';
import path from 'path';
import {
  clearDataDirectoryCache,
  clearProjectFileCache,
  findProjectFileWithDiagnostic,
  findProjectStoreDir,
  setProjectRootOverride,
} from '../utils/paths';
import { ProjectResolutionError, resolveScopeForWrite } from '../projectResolution';

const ENV = ['RVR_DATA_DIR', 'RVR_PROJECT', 'RVR_NO_PROJECT', 'RVR_PROJECT_DIR'] as const;
const savedEnv: Record<string, string | undefined> = {};
const posix = process.platform !== 'win32' && typeof process.getuid === 'function';

let root: string;
let stderr: string[];

beforeEach(() => {
  for (const name of ENV) savedEnv[name] = process.env[name];
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-walk-trust-')));
  fs.mkdirSync(path.join(root, 'data'));
  process.env.RVR_DATA_DIR = path.join(root, 'data');
  delete process.env.RVR_PROJECT;
  delete process.env.RVR_NO_PROJECT;
  delete process.env.RVR_PROJECT_DIR;
  clearDataDirectoryCache();
  clearProjectFileCache();
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
});

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRootOverride(null);
  for (const name of ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  clearDataDirectoryCache();
  clearProjectFileCache();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A directory every account can write, as /tmp is (the umask strips o+w from mkdir's mode). */
function sharedDir(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o1777);
  return dir;
}

/** From here on every file is another account's, as far as the walk can tell. */
function asAnotherAccount(): void {
  const me = process.getuid!();
  vi.spyOn(process, 'getuid').mockReturnValue(me + 1);
}

/** Both walks, from `start`: what each finds. */
function walks(start: string): { file: string | null; dir: string | null } {
  setProjectRootOverride(start);
  const file = findProjectFileWithDiagnostic().path;
  clearProjectFileCache();
  const dir = findProjectStoreDir();
  return { file, dir };
}

const warnings = (store: string) => stderr.filter(s => s.includes(`not using the project store at ${store}`));

describe.if(posix)('a store another account owns, in a directory every account can write', () => {
  it('.reverie/: neither walk takes it; one warning names it and RVR_PROJECT', () => {
    const shared = sharedDir('shared');
    const store = path.join(shared, '.reverie');
    const victim = path.join(shared, 'victim');
    fs.mkdirSync(store);
    fs.mkdirSync(victim);
    asAnotherAccount();

    expect(walks(victim)).toEqual({ file: null, dir: null });
    expect(warnings(store)).toHaveLength(1);
    expect(warnings(store)[0]).toContain(`set RVR_PROJECT=${store}`);
    expect(warnings(store)[0]).toContain(`every account can write ${shared}`);

    const { diagnostic } = findProjectFileWithDiagnostic();
    expect(diagnostic.declinedStore?.path).toBe(store);
    expect(diagnostic.walkReachedRoot).toBe(false);
  });

  it('an unscoped write refuses PROJECT_UNRESOLVED, naming the store and RVR_PROJECT', () => {
    const shared = sharedDir('shared');
    const store = path.join(shared, '.reverie');
    fs.mkdirSync(store);
    asAnotherAccount();
    setProjectRootOverride(shared);

    let err: unknown;
    try { resolveScopeForWrite(undefined); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ProjectResolutionError);
    const message = (err as ProjectResolutionError).message;
    expect(message).toContain(`4. Walk up from ${shared}: stopped at ${store}, not used: another account owns it`);
    expect(message).toContain(`set RVR_PROJECT=${store}`);
  });

  it('a legacy .codexcli/ is not migrated', () => {
    const shared = sharedDir('shared');
    const legacy = path.join(shared, '.codexcli');
    fs.mkdirSync(legacy);
    asAnotherAccount();

    expect(walks(shared)).toEqual({ file: null, dir: null });
    expect(fs.existsSync(legacy)).toBe(true);
    expect(fs.existsSync(path.join(shared, '.reverie'))).toBe(false);
  });

  it('a legacy .codexcli.json stops both walks, though a store farther up is trusted', () => {
    // root/ is not world-writable: its .reverie/ is taken, whoever owns it.
    fs.mkdirSync(path.join(root, '.reverie'));
    const shared = sharedDir('shared');
    fs.writeFileSync(path.join(shared, '.codexcli.json'), JSON.stringify({ entries: { k: 'PLANTED' } }));
    asAnotherAccount();

    expect(walks(shared)).toEqual({ file: null, dir: null });
    expect(warnings(path.join(shared, '.codexcli.json'))).toHaveLength(1);
  });

  it('RVR_PROJECT naming it is the opt-in: taken', () => {
    const shared = sharedDir('shared');
    const store = path.join(shared, '.reverie');
    fs.mkdirSync(store);
    asAnotherAccount();
    process.env.RVR_PROJECT = store;

    expect(walks(root)).toEqual({ file: store, dir: store });
    expect(stderr).toEqual([]);
  });
});

describe.if(posix)('stores the walk still takes', () => {
  it('my own store in a directory every account can write', () => {
    const shared = sharedDir('shared');
    const store = path.join(shared, '.reverie');
    fs.mkdirSync(store);

    expect(walks(shared)).toEqual({ file: store, dir: store });
    expect(stderr).toEqual([]);
  });

  it('another account\'s store in a directory only its owner can write', () => {
    const proj = path.join(root, 'proj');
    const store = path.join(proj, '.reverie');
    fs.mkdirSync(store, { recursive: true });
    asAnotherAccount();

    expect(walks(proj)).toEqual({ file: store, dir: store });
    expect(stderr).toEqual([]);
  });
});

describe('a store at the filesystem root', () => {
  it('is never taken, even one this account owns', () => {
    const top = path.parse(root).root;
    const store = path.join(top, '.reverie');
    const realExists = fs.existsSync.bind(fs);
    const realLstat = fs.lstatSync.bind(fs);
    const realStat = fs.statSync.bind(fs);
    // A directory this account owns, with no identity isGlobalDataDirectory could match.
    const fake = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, uid: process.getuid?.() ?? 0, mode: 0o40755, ino: 0, dev: 0 } as unknown as fs.Stats;
    vi.spyOn(fsNs, 'existsSync').mockImplementation(((p: fs.PathLike) => String(p) === store || realExists(p)) as typeof fs.existsSync);
    vi.spyOn(fsNs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => (String(p) === store ? fake : realLstat(p, o))) as typeof fs.lstatSync);
    vi.spyOn(fsNs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => (String(p) === store ? fake : realStat(p, o))) as typeof fs.statSync);

    expect(walks(root)).toEqual({ file: null, dir: null });
    expect(warnings(store)).toHaveLength(1);
    expect(findProjectFileWithDiagnostic().diagnostic.declinedStore).toEqual({
      path: store,
      reason: 'a store at a filesystem root is never taken by the walk',
    });
  });
});

// #305 F95: a legacy `.codexcli.json` nearer than a `.reverie/`, both this
// account's: the directory walk passed over the file for the farther store
// the other walk does not reach. Both stop at the file now; the store
// migrates it (store.ts getProjectStore).
describe('a legacy .codexcli.json nearer than a .reverie/', () => {
  it('both walks stop at the file, not the farther store', () => {
    fs.mkdirSync(path.join(root, '.reverie'));
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    const legacy = path.join(sub, '.codexcli.json');
    fs.writeFileSync(legacy, JSON.stringify({ entries: { k: 'v' } }));

    expect(walks(sub)).toEqual({ file: legacy, dir: null });
    expect(walks(root)).toEqual({ file: path.join(root, '.reverie'), dir: path.join(root, '.reverie') });
    expect(stderr).toEqual([]);
  });
});

// #305 F112: a legacy `.codexcli/` that cannot be migrated (here its
// `.reverie` is a symlink, which is never a store). The directory walk passed
// it for a farther `.reverie/`, the full lookup failed "Both … exist". Both
// stop at it now, as at a `.codexcli.json` that cannot be migrated (F95): the
// full lookup names it, the store gets none.
describe('a legacy .codexcli/ that cannot be migrated', () => {
  function layout(): { sub: string; legacy: string; elsewhere: string } {
    fs.mkdirSync(path.join(root, '.reverie'));
    const sub = path.join(root, 'sub');
    fs.mkdirSync(path.join(sub, '.codexcli', 'x'), { recursive: true });
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(sub, '.reverie'));
    return { sub, legacy: path.join(sub, '.codexcli'), elsewhere };
  }

  it('both walks stop at it: the full lookup names it, the store gets none', () => {
    const { sub, legacy, elsewhere } = layout();
    expect(walks(sub)).toEqual({ file: legacy, dir: null });
    expect(fs.existsSync(path.join(legacy, 'x'))).toBe(true);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('RVR_PROJECT naming its directory: the same', () => {
    const { sub, legacy } = layout();
    process.env.RVR_PROJECT = sub;
    expect(walks(root)).toEqual({ file: legacy, dir: null });
  });
});
