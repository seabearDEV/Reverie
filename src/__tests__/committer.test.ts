// #189 slice 1: who a reply is from (design O1). A handle is a short name
// from the identity plus 4 hex of the identity's hash; `unknown` has no hash.
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  COMMITTER_HANDLE_RE,
  UNKNOWN_COMMITTER,
  committerHandle,
  gitUserEmail,
  resetGitAvailability,
  resolveCommitter,
} from '../utils/committer';

describe('committerHandle', () => {
  it('is the local part kept to [a-z0-9], then 4 hex of the SHA-256 of the trimmed, lower-cased identity', () => {
    // Pinned: a change here renames every writer in every committed store.
    expect(committerHandle('Ada.Lovelace@example.com')).toBe('adalovelace-e814');
    expect(committerHandle('  ada.lovelace@EXAMPLE.com ')).toBe('adalovelace-e814');
  });

  it('hashes the NFC form, so an address spelled in NFD is the same writer', () => {
    expect(committerHandle('Jose\u0301@example.com')).toBe(committerHandle('Jos\u00e9@example.com'));
  });

  it('takes the user name from a GitHub noreply address', () => {
    expect(committerHandle('12345+octo-cat@users.noreply.github.com')).toBe('octocat-d45e');
  });

  it('hashes an identity that is not an email the same way', () => {
    expect(committerHandle('kory')).toBe('kory-81fb');
  });

  it('cuts the name at 16 characters and falls back to "user" when nothing is left', () => {
    expect(committerHandle('a-very-long-local-part-name@example.com')).toBe('averylonglocalpa-d4ee');
    expect(committerHandle('北京@example.com')).toBe('user-8f56');
  });

  it('keeps two people with the same short name apart', () => {
    expect(committerHandle('sam@one.example')).not.toBe(committerHandle('sam@two.example'));
  });

  it('always gives a handle the filename shape accepts, and never the bare unknown', () => {
    for (const id of ['unknown', 'Unknown@example.com', '', '@', 'a@b@c', '+@users.noreply.github.com']) {
      const h = committerHandle(id);
      expect(h).toMatch(COMMITTER_HANDLE_RE);
      expect(h).not.toBe(UNKNOWN_COMMITTER);
    }
    expect(UNKNOWN_COMMITTER).toMatch(COMMITTER_HANDLE_RE);
  });
});

describe('resolveCommitter', () => {
  const git = (email: string | undefined) => vi.fn((): string | undefined => email);

  it('takes RVR_COMMITTER first', () => {
    const readGitEmail = git('git@example.com');
    const c = resolveCommitter({ dir: '/x', env: { RVR_COMMITTER: 'env@example.com' }, configured: 'cfg@example.com', readGitEmail });
    expect(c).toEqual({ handle: committerHandle('env@example.com'), source: 'env' });
    expect(readGitEmail).not.toHaveBeenCalled();
  });

  it("then git's user.email for the store's directory", () => {
    const readGitEmail = git('git@example.com');
    const c = resolveCommitter({ dir: '/proj/.reverie', env: { RVR_COMMITTER: '  ' }, configured: 'cfg@example.com', readGitEmail });
    expect(c).toEqual({ handle: committerHandle('git@example.com'), source: 'git' });
    expect(readGitEmail).toHaveBeenCalledWith('/proj/.reverie');
  });

  it('then the configured identity', () => {
    const c = resolveCommitter({ dir: '/x', env: {}, configured: 'cfg@example.com', readGitEmail: git(undefined) });
    expect(c).toEqual({ handle: committerHandle('cfg@example.com'), source: 'config' });
  });

  it('does not ask git without a directory', () => {
    const readGitEmail = git('git@example.com');
    expect(resolveCommitter({ env: {}, readGitEmail }).source).toBe('unknown');
    expect(readGitEmail).not.toHaveBeenCalled();
  });

  it('is unknown, with a warning, when nothing names one', () => {
    const c = resolveCommitter({ dir: '/x', env: {}, configured: ' ', readGitEmail: git('  ') });
    expect(c.handle).toBe(UNKNOWN_COMMITTER);
    expect(c.source).toBe('unknown');
    expect(c.warning).toContain('RVR_COMMITTER');
  });
});

describe('gitUserEmail', () => {
  let tmp: string;
  let globalConfig: string;
  const saved: Record<string, string | undefined> = {};
  const vars = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'] as const;

  beforeEach(() => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-committer-')));
    tmp = path.join(root, 'work');
    fs.mkdirSync(tmp);
    globalConfig = path.join(root, 'gitconfig');
    fs.writeFileSync(globalConfig, '');
    resetGitAvailability();
    // The machine's own git identity must not answer: the user's config is a
    // temp file, the system's is off. (gitUserEmail passes the current env.)
    for (const k of vars) saved[k] = process.env[k];
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.GIT_DIR;
  });

  afterEach(() => {
    for (const k of vars) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  });

  function gitInit(dir: string): void {
    const r = spawnSync('git', ['init', '-q', dir], { stdio: 'ignore' });
    expect(r.status).toBe(0);
  }

  function gitSet(dir: string, email: string): void {
    expect(spawnSync('git', ['-C', dir, 'config', 'user.email', email]).status).toBe(0);
  }

  it("reads the repository's user.email from a directory inside it", () => {
    gitInit(tmp);
    gitSet(tmp, 'repo@example.com');
    const store = path.join(tmp, '.reverie');
    fs.mkdirSync(store);
    expect(gitUserEmail(store)).toBe('repo@example.com');
  });

  // #305 F50: a store reached through a symbolic link to a directory in the
  // repository (RVR_PROJECT naming the link). The work-tree check walked the
  // path as written only, found no `.git`, and a reply there was signed
  // "unknown".
  it("reads the repository's user.email through a symbolic link into it", () => {
    // git with no GIT_* from the caller, no system config, the temp user
    // config and a private home; passed, or Bun gives git the environment the
    // process started with.
    const env: Record<string, string | undefined> = { ...process.env, HOME: path.dirname(tmp) };
    for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig });
    const git = (args: string[]) => expect(spawnSync('git', args, { env: env as NodeJS.ProcessEnv, stdio: 'ignore' }).status).toBe(0);
    git(['init', '-q', tmp]);
    git(['-C', tmp, 'config', 'user.email', 'repo@example.com']);
    const sub = path.join(tmp, 'sub');
    fs.mkdirSync(path.join(sub, '.reverie'), { recursive: true });
    const link = path.join(path.dirname(tmp), 'link');
    fs.symlinkSync(sub, link);
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith('GIT_') && !(vars as readonly string[]).includes(k)) delete process.env[k];
    try {
      expect(gitUserEmail(path.join(link, '.reverie'))).toBe('repo@example.com');
    } finally {
      for (const k of Object.keys(saved)) if (k.startsWith('GIT_')) process.env[k] = saved[k];
    }
  });

  it("falls back to the user's own git config inside a repository", () => {
    gitInit(tmp);
    fs.writeFileSync(globalConfig, '[user]\n\temail = global@example.com\n');
    expect(gitUserEmail(tmp)).toBe('global@example.com');
  });

  it('is undefined when the repository and the user set none (git exits 1), and asks again next time', () => {
    gitInit(tmp);
    expect(gitUserEmail(tmp)).toBeUndefined();
    // Exit 1 is "not set", not "no git": a later call still asks.
    gitSet(tmp, 'later@example.com');
    expect(gitUserEmail(tmp)).toBe('later@example.com');
  });

  it('does not start git outside a work tree', () => {
    // Started, git would answer with the user's address from anywhere.
    fs.writeFileSync(globalConfig, '[user]\n\temail = global@example.com\n');
    expect(gitUserEmail(tmp)).toBeUndefined();
  });
});
