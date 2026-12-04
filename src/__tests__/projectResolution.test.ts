import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  resolveScopeForWrite,
  ProjectResolutionError,
  captureResolverDiagnostic,
  registerProjectStoreLookup,
} from '../projectResolution';
import {
  setProjectRootOverride,
  getProjectRootOverride,
  clearProjectFileCache,
  clearDataDirectoryCache,
  findProjectFileWithDiagnostic,
  findProjectStoreDir,
} from '../utils/paths';
import { getBinaryName } from '../utils/binaryName';

let tmpDir: string;
let nestedTmpDir: string;
let storeTmpDir: string;
let originalCodexProject: string | undefined;
let originalCodexNoProject: string | undefined;

beforeEach(() => {
  // Snapshot env for restoration. Vitest runs tests serially within a file
  // by default; we still scrub so a failing test cannot leak into the next.
  originalCodexProject = process.env.RVR_PROJECT;
  originalCodexNoProject = process.env.RVR_NO_PROJECT;
  delete process.env.RVR_PROJECT;
  delete process.env.RVR_NO_PROJECT;

  // Two sibling temp dirs: one bare (no .reverie), one with .codexcli/.
  // Both live under os.tmpdir(); we trust that ancestors do not contain
  // a stray .reverie/ — same assumption other tests in this suite make.
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-resolution-bare-'));
  nestedTmpDir = path.join(tmpDir, 'nested');
  fs.mkdirSync(nestedTmpDir);
  storeTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-resolution-store-'));
  fs.mkdirSync(path.join(storeTmpDir, '.reverie'));

  setProjectRootOverride(null);
  clearProjectFileCache();
});

afterEach(() => {
  setProjectRootOverride(null);
  clearProjectFileCache();
  if (originalCodexProject === undefined) delete process.env.RVR_PROJECT;
  else process.env.RVR_PROJECT = originalCodexProject;
  if (originalCodexNoProject === undefined) delete process.env.RVR_NO_PROJECT;
  else process.env.RVR_NO_PROJECT = originalCodexNoProject;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(storeTmpDir, { recursive: true, force: true });
});

describe('resolveScopeForWrite — scope passthrough', () => {
  it("returns 'project' unchanged when scope is 'project' and resolution succeeds", () => {
    process.env.RVR_PROJECT = storeTmpDir;
    expect(resolveScopeForWrite('project')).toBe('project');
  });

  it("returns 'project' unchanged when scope is 'project' even if resolution fails (the store refuses it, #294)", () => {
    process.env.RVR_NO_PROJECT = '1';
    expect(resolveScopeForWrite('project')).toBe('project');
  });

  it("returns 'global' unchanged when scope is 'global' and resolution succeeds", () => {
    process.env.RVR_PROJECT = storeTmpDir;
    expect(resolveScopeForWrite('global')).toBe('global');
  });

  it("returns 'global' unchanged when scope is 'global' and resolution fails (rescue path)", () => {
    process.env.RVR_NO_PROJECT = '1';
    expect(resolveScopeForWrite('global')).toBe('global');
  });
});

describe('resolveScopeForWrite — auto / undefined resolution', () => {
  it("returns 'project' when scope is undefined and RVR_PROJECT resolves", () => {
    process.env.RVR_PROJECT = storeTmpDir;
    expect(resolveScopeForWrite(undefined)).toBe('project');
  });

  it("returns 'project' when scope is 'auto' and RVR_PROJECT resolves", () => {
    process.env.RVR_PROJECT = storeTmpDir;
    expect(resolveScopeForWrite('auto')).toBe('project');
  });

  it('throws ProjectResolutionError when scope is undefined and resolution fails', () => {
    process.env.RVR_NO_PROJECT = '1';
    expect(() => resolveScopeForWrite(undefined)).toThrow(ProjectResolutionError);
  });

  it("throws ProjectResolutionError when scope is 'auto' and resolution fails", () => {
    process.env.RVR_NO_PROJECT = '1';
    expect(() => resolveScopeForWrite('auto')).toThrow(ProjectResolutionError);
  });
});

// #305 F93: the recovery said `rvr init` whatever the binary is called.
describe('the recovery names the binary as it was run', () => {
  const argv = [...process.argv];
  afterEach(() => { process.argv = [...argv]; });

  function refusal(): string {
    try {
      resolveScopeForWrite(undefined);
    } catch (err) {
      return (err as ProjectResolutionError).message;
    }
    throw new Error('expected a refusal');
  }

  it('after a walk that found nothing, and with RVR_NO_PROJECT set', () => {
    process.argv = [argv[0] ?? 'bun', '/opt/tools/rvr-beta', 'set', 'k', 'v'];
    setProjectRootOverride(nestedTmpDir);
    expect(refusal()).toContain('  - run `rvr-beta init` here, in a shell, to create a project store');
    process.env.RVR_NO_PROJECT = '1';
    expect(refusal()).toContain('  - unset RVR_NO_PROJECT and retry, or run `rvr-beta init` in a shell once the env');
    expect(refusal()).not.toContain('`rvr init`');
  });
});

describe('ProjectResolutionError shape', () => {
  it("carries code 'PROJECT_UNRESOLVED' and the captured diagnostic", () => {
    process.env.RVR_NO_PROJECT = '1';
    try {
      resolveScopeForWrite(undefined);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectResolutionError);
      const e = err as ProjectResolutionError;
      expect(e.code).toBe('PROJECT_UNRESOLVED');
      expect(e.diagnostic.rvrNoProject).toBe(true);
      expect(e.name).toBe('ProjectResolutionError');
    }
  });

  it('error message names the failed branch (RVR_PROJECT did not resolve)', () => {
    process.env.RVR_PROJECT = path.join(tmpDir, 'does-not-exist');
    try {
      resolveScopeForWrite(undefined);
      throw new Error('expected throw');
    } catch (err) {
      const e = err as ProjectResolutionError;
      expect(e.message).toContain('RVR_PROJECT env');
      expect(e.message).toContain('DID NOT RESOLVE TO A .reverie DIRECTORY');
      expect(e.message).toContain(`\`${getBinaryName()} init\``);
      expect(e.message).not.toContain('reverie_init');
      expect(e.message).toContain('scope:"global"');
    }
  });

  it('error message names the walk-up branch when env is unset and walk exhausts', () => {
    setProjectRootOverride(nestedTmpDir);
    try {
      resolveScopeForWrite(undefined);
      throw new Error('expected throw');
    } catch (err) {
      const e = err as ProjectResolutionError;
      expect(e.message).toContain('Walk up from');
      expect(e.message).toContain('reached filesystem root without finding .reverie/');
    }
  });

  it('error message hints at unsetting RVR_NO_PROJECT when that branch fired', () => {
    process.env.RVR_NO_PROJECT = '1';
    try {
      resolveScopeForWrite(undefined);
      throw new Error('expected throw');
    } catch (err) {
      const e = err as ProjectResolutionError;
      expect(e.message).toContain('unset RVR_NO_PROJECT');
    }
  });

  // #294 review: the write resolves to 'project' only when the store has a
  // project store too; a project the store is not using is refused, named.
  it('auto refuses, naming it, a project the store has no store for; resolves when it has one', () => {
    process.env.RVR_PROJECT = storeTmpDir;
    try {
      registerProjectStoreLookup(() => null);
      let thrown: unknown;
      try { resolveScopeForWrite(undefined); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(ProjectResolutionError);
      const e = thrown as ProjectResolutionError;
      expect(e.requested).toBe('auto');
      expect(e.unusable).toBe(path.join(storeTmpDir, '.reverie'));
      expect(e.message).toContain('this process is not using it');
      expect(e.message).toContain('restart the server');
      expect(e.message).not.toContain('requested explicitly');
      expect(() => resolveScopeForWrite('global')).not.toThrow();
      registerProjectStoreLookup(() => path.join(storeTmpDir, '.reverie'));
      expect(resolveScopeForWrite(undefined)).toBe('project');
    } finally {
      registerProjectStoreLookup(() => findProjectStoreDir());
    }
  });

  // #305 L48 (owner decision 2026-11-28): a store directory the fresh lookup
  // finds that is not the one the store uses (a nearer project that appeared
  // under a long-lived server) is refused the same way.
  it('auto refuses a project store other than the one the store uses', () => {
    process.env.RVR_PROJECT = storeTmpDir;
    try {
      registerProjectStoreLookup(() => path.join(tmpDir, '.reverie'));
      let thrown: unknown;
      try { resolveScopeForWrite(undefined); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(ProjectResolutionError);
      expect((thrown as ProjectResolutionError).unusable).toBe(path.join(storeTmpDir, '.reverie'));
      expect(resolveScopeForWrite('project')).toBe('project');
    } finally {
      registerProjectStoreLookup(() => findProjectStoreDir());
    }
  });

  // #294, #296: the store's refusal of an explicit project scope.
  it("an explicit project scope says so, and that nothing was changed; the auto message is unchanged", () => {
    setProjectRootOverride(nestedTmpDir);
    const d = captureResolverDiagnostic();
    const explicit = new ProjectResolutionError(d, 'project');
    expect(explicit.code).toBe('PROJECT_UNRESOLVED');
    expect(explicit.requested).toBe('project');
    expect(explicit.message).toContain('Project scope was requested explicitly');
    expect(explicit.message).toContain('nothing was changed');
    expect(explicit.message).toContain('Walk up from');
    expect(explicit.message).toContain('scope:"global"');
    expect(explicit.message).not.toContain('refusing to write');
    expect(explicit.message).not.toContain('scope:auto');

    const auto = new ProjectResolutionError(d);
    expect(auto.requested).toBe('auto');
    expect(auto.message.startsWith('Project resolution failed; refusing to write under scope:auto.\n')).toBe(true);
    expect(auto.message).toContain('for an\n    intentional global-store write');
    expect(auto.message).not.toContain('requested explicitly');
  });
});

describe('captureResolverDiagnostic — branch capture', () => {
  it('records rvrNoProject when RVR_NO_PROJECT is set', () => {
    process.env.RVR_NO_PROJECT = '1';
    const d = captureResolverDiagnostic();
    expect(d.rvrNoProject).toBe(true);
    expect(d.rvrProject).toBeUndefined();
    expect(d.rvrProjectFailed).toBe(false);
    expect(d.walkReachedRoot).toBe(false);
  });

  it('records rvrProject value and rvrProjectFailed when env points at a non-existent dir', () => {
    const fake = path.join(tmpDir, 'no-such-dir');
    process.env.RVR_PROJECT = fake;
    const d = captureResolverDiagnostic();
    expect(d.rvrProject).toBe(fake);
    expect(d.rvrProjectFailed).toBe(true);
  });

  it('records rvrProject value and does NOT mark failed when env resolves to a .codexcli dir', () => {
    process.env.RVR_PROJECT = storeTmpDir;
    const d = captureResolverDiagnostic();
    expect(d.rvrProject).toBe(storeTmpDir);
    expect(d.rvrProjectFailed).toBe(false);
  });

  it('records rootOverride when one is set and walk exhausts', () => {
    setProjectRootOverride(nestedTmpDir);
    const d = captureResolverDiagnostic();
    expect(d.rootOverride).toBe(nestedTmpDir);
    expect(d.startedFrom).toBe(nestedTmpDir);
    expect(d.walkReachedRoot).toBe(true);
  });

  it('records walkReachedRoot=false when walk hits a project store', () => {
    setProjectRootOverride(storeTmpDir);
    const d = captureResolverDiagnostic();
    expect(d.walkReachedRoot).toBe(false);
  });

  it('records walkStoppedAtGlobalDir when walk reaches the codex global dir before any project store', () => {
    // Pin RVR_DATA_DIR (=> globalDir) and start the walk at that same dir.
    // First loop iteration matches `dir === globalDir` and short-circuits with
    // walkStoppedAtGlobalDir=true (distinct from walkReachedRoot, which means
    // the walk exhausted to filesystem root).
    const origDataDir = process.env.RVR_DATA_DIR;
    process.env.RVR_DATA_DIR = tmpDir;
    clearDataDirectoryCache();
    setProjectRootOverride(tmpDir);
    try {
      const d = captureResolverDiagnostic();
      expect(d.walkStoppedAtGlobalDir).toBe(true);
      expect(d.walkReachedRoot).toBe(false);
    } finally {
      if (origDataDir === undefined) delete process.env.RVR_DATA_DIR;
      else process.env.RVR_DATA_DIR = origDataDir;
      clearDataDirectoryCache();
    }
  });
});

describe('paths.ts integration', () => {
  it('getProjectRootOverride returns the value set by setProjectRootOverride', () => {
    expect(getProjectRootOverride()).toBeNull();
    setProjectRootOverride(storeTmpDir);
    expect(getProjectRootOverride()).toBe(storeTmpDir);
  });

  it('findProjectFileWithDiagnostic returns the same path findProjectFile would, with a diagnostic', () => {
    process.env.RVR_PROJECT = storeTmpDir;
    const result = findProjectFileWithDiagnostic();
    expect(result.path).toBe(path.join(storeTmpDir, '.reverie'));
    expect(result.diagnostic.rvrProject).toBe(storeTmpDir);
    expect(result.diagnostic.rvrProjectFailed).toBe(false);
  });

  it('setProjectRootOverride invalidates the findProjectStoreDir cache (PR #104 review fix)', () => {
    // Pre-fix setProjectRootOverride only cleared projectFileCache, leaving
    // projectStoreDirCache stale. A second findProjectStoreDir() after an
    // override change would return the previous resolution. This test
    // sequence fails without the fix and passes with it.
    setProjectRootOverride(storeTmpDir);
    expect(findProjectStoreDir()).toBe(path.join(storeTmpDir, '.reverie'));

    setProjectRootOverride(nestedTmpDir);
    expect(findProjectStoreDir()).toBeNull();
  });
});
