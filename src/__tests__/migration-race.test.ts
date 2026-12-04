// #305 F11: two processes migrating one legacy project store at once. The
// one that loses the race looked for `.reverie/` before the other put it in
// place, and for the legacy store after it was gone, so it ran with no
// project: reads gave the global value and unscoped writes refused.
//
// In process and deterministic: "the other process" is a migration run from
// inside fs.existsSync, the moment the walk's look at the store directory
// misses. paths.ts imports the fs namespace, so a spy on it is what the walk
// calls.

import fs from 'fs';
import * as fsNs from 'fs';
import os from 'os';
import path from 'path';
import {
  clearDataDirectoryCache,
  findProjectFile,
  findProjectStoreDir,
  setProjectRootOverride,
} from '../utils/paths';
import { migrateFileToDirectory } from '../utils/directoryStore';
import { getValue, setValue } from '../storage';
import { clearStoreCaches } from '../store';

const ENV = ['RVR_DATA_DIR', 'RVR_PROJECT', 'RVR_NO_PROJECT', 'RVR_PROJECT_DIR'] as const;
const savedEnv: Record<string, string | undefined> = {};

let root: string;
let proj: string;
let reverie: string;
let legacyFile: string;
let legacyDir: string;

beforeEach(() => {
  for (const name of ENV) savedEnv[name] = process.env[name];
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-migration-race-')));
  proj = path.join(root, 'p');
  fs.mkdirSync(proj);
  fs.mkdirSync(path.join(root, 'data'));
  process.env.RVR_DATA_DIR = path.join(root, 'data');
  delete process.env.RVR_PROJECT;
  delete process.env.RVR_NO_PROJECT;
  delete process.env.RVR_PROJECT_DIR;
  reverie = path.join(proj, '.reverie');
  legacyFile = path.join(proj, '.codexcli.json');
  legacyDir = path.join(proj, '.codexcli');
  clearDataDirectoryCache();
  clearStoreCaches();
});

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRootOverride(null);
  for (const name of ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  clearDataDirectoryCache();
  clearStoreCaches();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeLegacyFile(): void {
  fs.writeFileSync(legacyFile, JSON.stringify({ entries: { k: 'PROJECT' }, aliases: {}, confirm: {} }));
}

function writeLegacyDir(): void {
  fs.mkdirSync(path.join(legacyDir, 'x'), { recursive: true });
}

/** The other process's migration, of whichever legacy store is there. */
function migrate(): void {
  if (fs.existsSync(legacyFile)) migrateFileToDirectory(legacyFile, reverie);
  else fs.renameSync(legacyDir, reverie);
}

/** Runs `act` the first time a look at `target` misses, after the miss. Returns whether it ran. */
function onFirstMiss(target: string, act: () => void): () => boolean {
  const realExists = fs.existsSync.bind(fs);
  let fired = false;
  vi.spyOn(fsNs, 'existsSync').mockImplementation(((p: fs.PathLike) => {
    const found = realExists(p);
    if (!fired && !found && String(p) === target) {
      fired = true;
      act();
    }
    return found;
  }) as typeof fs.existsSync);
  return () => fired;
}

/** Runs `act` the first time a look at `target` finds it, after the look. Returns whether it ran. */
function onFirstHit(target: string, act: () => void): () => boolean {
  const realExists = fs.existsSync.bind(fs);
  let fired = false;
  vi.spyOn(fsNs, 'existsSync').mockImplementation(((p: fs.PathLike) => {
    const found = realExists(p);
    if (!fired && found && String(p) === target) {
      fired = true;
      act();
    }
    return found;
  }) as typeof fs.existsSync);
  return () => fired;
}

describe('a walk that misses .reverie/ while another process migrates the legacy store there (paths.ts)', () => {
  for (const [legacy, write] of [['.codexcli.json', writeLegacyFile], ['.codexcli', writeLegacyDir]] as const) {
    for (const [walk, find] of [['findProjectFile', findProjectFile], ['findProjectStoreDir', findProjectStoreDir]] as const) {
      it(`${walk}, legacy ${legacy}: looks again before going up`, () => {
        write();
        setProjectRootOverride(proj);
        const fired = onFirstMiss(reverie, migrate);
        expect(find()).toBe(reverie);
        expect(fired()).toBe(true);
      });
    }
  }
});

describe('a store put in place between the directory lookup and the full one (store.ts)', () => {
  beforeEach(() => {
    writeLegacyFile();
    setValue('k', 'GLOBAL', 'global');
    setProjectRootOverride(proj);
    clearStoreCaches();
  });

  it('the read uses the project the full lookup found', () => {
    // The directory lookup has stopped at the legacy file with no store
    // (#305 F95: it used to pass it, and find nothing above it), and the
    // full lookup then finds the migrated store.
    const fired = onFirstHit(legacyFile, migrate);
    expect(getValue('k')).toBe('PROJECT');
    expect(fired()).toBe(true);
  });

  it('not after an earlier directory lookup found none: the process stays without a project (#305 L48)', () => {
    expect(findProjectStoreDir()).toBeNull();
    migrate();
    expect(getValue('k')).toBe('GLOBAL');
  });
});

// #305 F11 (third cause, found fixing the two above): a process that found
// the legacy file waited only the default 31 ms for the lock another
// process's migration held, gave up (LockTimeoutError) and ran with no
// project. With a legacy file there to migrate, it waits as a store write
// does (STORE_LOCK_WAIT_MS), then finds the store in place.
describe('a migration waits for one another process holds (#305 F11)', () => {
  it('a lookup that meets a held migration lock waits for it, and finds the project', async () => {
    const { spawn } = await import('child_process');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-migration-wait-')));
    try {
      const home = path.join(root, 'home'), data = path.join(root, 'data'), proj = path.join(root, 'proj');
      for (const d of [home, data, proj]) fs.mkdirSync(d);
      const env: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: data };
      for (const n of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'RVR_DISABLE_LOCKING']) delete env[n];
      fs.writeFileSync(path.join(proj, '.codexcli.json'), JSON.stringify({ entries: { k: 'project value' }, aliases: {}, confirm: {} }));
      // The other process's migration: the store's lock, held for 300 ms.
      const lock = `${path.join(proj, '.reverie')}.lock`;
      fs.writeFileSync(lock, '999999');
      const child = spawn('bun', [path.resolve('dist/index.js'), 'get', 'k', '-p'], { cwd: proj, env: env as NodeJS.ProcessEnv });
      let out = '';
      child.stdout.on('data', (b: Buffer) => { out += b.toString(); });
      setTimeout(() => fs.rmSync(lock, { force: true }), 300);
      const code = await new Promise<number | null>(res => child.on('close', res));
      expect({ code, out: out.trim() }).toEqual({ code: 0, out: 'project value' });
      expect(fs.statSync(path.join(proj, '.reverie')).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// #305 F11 (the same race in RVR_PROJECT's containing-directory branch): the
// branch looks for `.reverie/`, then the legacy store, in the walk's order,
// and missed a store another process's migration put in place between the two.
describe('RVR_PROJECT naming a directory whose legacy store another process migrates (#305 F11)', () => {
  afterEach(() => { vi.restoreAllMocks(); delete process.env.RVR_PROJECT; });
  for (const kind of ['json', 'dir'] as const) for (const value of ['dir', 'legacy'] as const) for (const fn of ['findProjectFile', 'findProjectStoreDir'] as const) {
    it(`RVR_PROJECT=${value === 'dir' ? '<p>' : '<p>/<legacy>'}, legacy ${kind}, ${fn}`, async () => {
      const paths = await import('../utils/paths');
      const ds = await import('../utils/directoryStore');
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f11-env-')));
      try {
        const proj = path.join(root, 'p');
        fs.mkdirSync(proj);
        fs.mkdirSync(path.join(root, 'data'));
        process.env.RVR_DATA_DIR = path.join(root, 'data');
        paths.clearDataDirectoryCache();
        const json = path.join(proj, '.codexcli.json'), dir = path.join(proj, '.codexcli'), reverie = path.join(proj, '.reverie');
        if (kind === 'json') fs.writeFileSync(json, JSON.stringify({ entries: { k: 'P' }, aliases: {}, confirm: {} }));
        else fs.mkdirSync(path.join(dir, 'x'), { recursive: true });
        process.env.RVR_PROJECT = value === 'dir' ? proj : (kind === 'json' ? json : dir);
        paths.clearProjectFileCache();
        const real = fs.existsSync.bind(fs);
        let fired = false;
        // "The other process": its migration runs the moment this lookup's first look at `.reverie` misses.
        vi.spyOn(fsNs, 'existsSync').mockImplementation(((p: fs.PathLike) => {
          const r = real(p);
          if (!fired && !r && String(p) === reverie) {
            fired = true;
            if (kind === 'json') ds.migrateFileToDirectory(json, reverie);
            else fs.renameSync(dir, reverie);
          }
          return r;
        }) as typeof fs.existsSync);
        const got = fn === 'findProjectFile' ? paths.findProjectFile() : paths.findProjectStoreDir();
        expect(fired).toBe(true);
        expect(got).toBe(reverie);
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

// #305 F11 (the review of #339): a migration that loses the race throws, out
// of the lookup, before the second look: `ENOENT … rename '.codexcli' ->
// '.reverie'` (the other process renamed it first) or "Both … exist" (its
// `.reverie/` is already in place). RVR_PROJECT's containing-directory
// branches and the full lookup's walk let it out, and the command failed
// RUNTIME. "The other process" here renames first, inside this rename.
describe('a migration another process wins first (#305 F11)', () => {
  afterEach(() => { delete process.env.RVR_PROJECT; });

  function otherRenamesFirst(): () => boolean {
    const real = fs.renameSync.bind(fs);
    let fired = false;
    vi.spyOn(fsNs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (!fired && String(from) === legacyDir && String(to) === reverie) {
        fired = true;
        real(from, to);
      }
      real(from, to);
    }) as typeof fs.renameSync);
    return () => fired;
  }

  /** The other process's rename lands after this lookup saw `.codexcli/`, before the migration looks at `.reverie/`: "Both … exist". */
  function otherLandsFirst(): () => boolean {
    const real = fs.existsSync.bind(fs);
    let sawLegacy = false;
    let fired = false;
    vi.spyOn(fsNs, 'existsSync').mockImplementation(((p: fs.PathLike) => {
      if (sawLegacy && !fired && String(p) === reverie) {
        fired = true;
        fs.renameSync(legacyDir, reverie);
      }
      const found = real(p);
      if (found && String(p) === legacyDir) sawLegacy = true;
      return found;
    }) as typeof fs.existsSync);
    return () => fired;
  }

  for (const [race, arm] of [['renames it first (ENOENT)', otherRenamesFirst], ['puts .reverie/ in place first (Both … exist)', otherLandsFirst]] as const) {
    for (const how of ['walk', 'RVR_PROJECT=<p>', 'RVR_PROJECT=<p>/.codexcli'] as const) {
      for (const [name, find] of [['findProjectFile', findProjectFile], ['findProjectStoreDir', findProjectStoreDir]] as const) {
        it(`the other ${race}: ${how}, ${name}: finds the store it put in place`, () => {
          writeLegacyDir();
          if (how === 'walk') setProjectRootOverride(proj);
          else process.env.RVR_PROJECT = how === 'RVR_PROJECT=<p>' ? proj : legacyDir;
          const fired = arm();
          expect(find()).toBe(reverie);
          expect(fired()).toBe(true);
          expect(fs.existsSync(path.join(reverie, 'x'))).toBe(true);
        });
      }
    }
  }
});
