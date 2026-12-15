// #305 F153: a directory shaped like a repository, at the store or on the
// way up from it, answered for git where git is older than 2.38.
//
// `safe.bareRepository=explicit` (#305 L68) is the one thing that keeps
// `git -C <store>` from taking a directory that holds `HEAD`, `objects/` and
// `refs/` for a repository of its own, and a git older than 2.38 does not
// know the setting. A merged branch can carry such files. The index among
// them then named the sides of a conflicted `_confirm.json`: `rvr resolve
// _confirm` wrote a list without the flags the planted sides left out, said
// it had kept every one, and those entries ran unasked. Its config named
// who a reply is from, and its index what the tracked-pair check reads.
//
// git is now asked nothing when a directory from the store up to, and not
// including, the one that holds `.git` has a `HEAD`: every shape git takes
// for a repository has one.
//
// NO GIT OLDER THAN 2.38 IS RUN HERE. The tests use a stand-in: a script
// named `git`, first on PATH, that turns the argument
// `safe.bareRepository=explicit` into `=all` and starts the machine's own
// git with the rest. What an old git does with the other options is not
// tested.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and git repository. The project is two directories
// below the one that holds `.git`.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { committerHandle } from '../utils/committer';
import { serializeEntryWrapper } from '../utils/directoryStore';
import { parseReplyFilename } from '../utils/replies';

const CLI = path.resolve('dist/index.js');
const T0 = Date.UTC(2026, 7, 28, 23, 30, 7, 123);
const SLOW_TEST_MS = 60_000;
const REPO_EMAIL = 'repo@example.com';
const PLANTED_EMAIL = 'planted@example.com';
const UTILS = path.resolve(import.meta.dir, '..', 'utils');

let template: string;
let root: string;
let home: string;
let dataDir: string;
let repo: string;
let proj: string;
let shimDir: string;
const store = () => path.join(proj, '.reverie');

function env(standIn: boolean): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1', NO_COLOR: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'RVR_COMMITTER', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'TZ']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  if (standIn) e.PATH = `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`;
  return e as NodeJS.ProcessEnv;
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

/** The built CLI in the project, with the stand-in or the machine's own git. */
function json(args: string[], standIn: boolean): Envelope {
  const r = spawnSync('bun', [CLI, '--json', ...args], { cwd: proj, env: env(standIn), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
  return JSON.parse(r.stdout.toString()) as Envelope;
}

/** The machine's own git, for the setup. */
function git(args: string[], cwd: string, input?: string): string {
  const r = spawnSync('git', args, { cwd, env: env(false), ...(input !== undefined ? { input } : {}) });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

function put(key: string, value: string): void {
  fs.writeFileSync(path.join(store(), `${key}.json`), serializeEntryWrapper({ value, meta: { created: T0, updated: T0 } }));
}

/** A confirmation list as the store writes it. */
function list(...keys: string[]): void {
  fs.writeFileSync(path.join(store(), '_confirm.json'), JSON.stringify(Object.fromEntries(keys.sort().map(k => [k, true])), null, 2));
}

const readList = () => fs.readFileSync(path.join(store(), '_confirm.json'), 'utf8');

/**
 * A repository made aside, whose index names stages 2 and 3 of
 * `_confirm.json` as one blob, a list that flags `cmd.build` alone, and
 * tracks one entry file; its config names a writer.
 */
function plantedRepository(): string {
  const aside = path.join(root, 'aside');
  git(['init', '-q', '--bare', aside], root);
  git(['--git-dir', aside, 'config', 'user.email', PLANTED_EMAIL], root);
  const blob = git(['--git-dir', aside, 'hash-object', '-w', '--stdin'], root, '{\n  "cmd.build": true\n}').trim();
  git(['--git-dir', aside, 'update-index', '--index-info'], root,
    `100644 ${blob} 2\t_confirm.json\n100644 ${blob} 3\t_confirm.json\n100644 ${blob} 0\tplanted.x.json\n`);
  return aside;
}

/** `HEAD`, `objects/`, `refs/`, the index and the config of that repository, copied into `dir`. */
function plant(dir: string): void {
  const aside = plantedRepository();
  for (const name of ['HEAD', 'objects', 'refs', 'index', 'config']) fs.cpSync(path.join(aside, name), path.join(dir, name), { recursive: true });
}

/**
 * The same repository in the shape of a linked work tree's: `HEAD`, the
 * index and a `commondir` file in `dir`, and the objects, refs and config in
 * the directory that file names.
 */
function plantWithCommonDir(dir: string, common: string): void {
  const aside = plantedRepository();
  fs.mkdirSync(common, { recursive: true });
  for (const name of ['objects', 'refs', 'config']) fs.cpSync(path.join(aside, name), path.join(common, name), { recursive: true });
  for (const name of ['HEAD', 'index']) fs.cpSync(path.join(aside, name), path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'commondir'), `${path.relative(dir, common)}\n`);
}

/** What the three modules that start git say of the store, in a process of their own. */
function asked(standIn: boolean, storeDir = store()): { tracked: string[] | null; email: string | null; unmerged: string[] | null } {
  const dir = JSON.stringify(storeDir);
  const script = `import { gitTrackedEntryKeys } from ${JSON.stringify(path.join(UTILS, 'trackedKeys.ts'))};`
    + `import { gitUserEmail } from ${JSON.stringify(path.join(UTILS, 'committer.ts'))};`
    + `import { gitUnmergedFiles } from ${JSON.stringify(path.join(UTILS, 'gitIndex.ts'))};`
    + `const u = gitUnmergedFiles(${dir});`
    + `console.log(JSON.stringify({ tracked: gitTrackedEntryKeys(${dir})?.sort() ?? null, email: gitUserEmail(${dir}) ?? null, unmerged: u ? [...u.keys()].sort() : null }));`;
  const r = spawnSync('bun', ['-e', script], { cwd: root, env: env(standIn), timeout: 20_000, killSignal: 'SIGKILL' });
  if (r.status !== 0) throw new Error(`bun -e: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString()) as ReturnType<typeof asked>;
}

/** Who the store's one reply is from. */
function replyBy(): string {
  const names = fs.readdirSync(path.join(store(), '_replies'));
  expect(names).toHaveLength(1);
  return parseReplyFilename(names[0])!.by;
}

const TRACKED = ['cmd.build', 'cmd.deploy', 'cmd.mine', 'cmd.other', 'cmd.test'];

beforeAll(() => {
  assertDistHonorsDataDir();
  // One `rvr init`, copied into each test's project.
  template = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f153-template-')));
  home = path.join(template, 'home');
  dataDir = path.join(template, 'data');
  proj = path.join(template, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  const r = spawnSync('bun', [CLI, 'init', '--no-scan', '--no-claude', '--no-agents'], { cwd: proj, env: env(false), input: '' });
  if (r.status !== 0) throw new Error(`init: ${r.stderr.toString()}`);
});

afterAll(() => {
  fs.rmSync(template, { recursive: true, force: true });
});

/**
 * A repository whose project, two directories down, flags `cmd.build`,
 * `cmd.deploy` and `cmd.test`; each branch then flags one command more, and
 * the merge leaves `_confirm.json` conflicted.
 */
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f153-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  repo = path.join(root, 'repo');
  proj = path.join(repo, 'packages', 'app');
  shimDir = path.join(root, 'shim');
  for (const d of [home, dataDir, shimDir]) fs.mkdirSync(d);
  fs.mkdirSync(path.dirname(proj), { recursive: true });
  fs.cpSync(path.join(template, 'proj'), proj, { recursive: true });

  const realGit = Bun.which('git', { PATH: process.env.PATH ?? '' });
  if (realGit === null) throw new Error('no git on PATH');
  fs.writeFileSync(path.join(shimDir, 'git'), [
    '#!/bin/sh',
    'n=$#',
    'while [ "$n" -gt 0 ]; do',
    '  a=$1; shift',
    '  [ "$a" = "safe.bareRepository=explicit" ] && a="safe.bareRepository=all"',
    '  set -- "$@" "$a"',
    '  n=$((n-1))',
    'done',
    `exec ${JSON.stringify(realGit)} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });

  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', REPO_EMAIL], repo);
  git(['config', 'user.name', 'Repo'], repo);
  const commit = (message: string) => { git(['add', '-A'], repo); git(['commit', '-qm', message], repo); };
  for (const k of ['build', 'deploy', 'test']) put(`cmd.${k}`, `echo ran-${k}`);
  list('cmd.build', 'cmd.deploy', 'cmd.test');
  commit('base');
  git(['checkout', '-qb', 'feat'], repo);
  put('cmd.other', 'echo other');
  list('cmd.build', 'cmd.deploy', 'cmd.other', 'cmd.test');
  commit('feat');
  git(['checkout', '-q', 'main'], repo);
  put('cmd.mine', 'echo mine');
  list('cmd.build', 'cmd.deploy', 'cmd.mine', 'cmd.test');
  commit('main');
  expect(spawnSync('git', ['merge', 'feat'], { cwd: repo, env: env(false) }).status).toBe(1);
  expect(readList()).toContain('<<<<<<<');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const PLACES: [string, () => string][] = [
  ['the store', () => store()],
  ['the project directory, above the store', () => proj],
  ['the directory above the project', () => path.dirname(proj)],
];

describe.each(PLACES)('with a stand-in for a git older than 2.38 on PATH, HEAD, objects, refs, an index and a config in %s (#305 F153)', (_where, dir) => {
  it('`resolve _confirm` takes no side from that index: the list keeps its markers and a flagged entry still asks', () => {
    plant(dir());
    const before = readList();
    const refused = json(['resolve', '_confirm'], true);
    expect(refused.ok).toBe(false);
    expect(refused.error!.code).toBe('STORE_UNREADABLE');
    expect(refused.error!.message).toContain('git did not list the store\'s unmerged files');
    expect(readList()).toBe(before);
    for (const k of ['cmd.build', 'cmd.deploy', 'cmd.test']) expect(json(['run', k], true).error!.code).toBe('REQUIRES_CONFIRMATION');
  }, SLOW_TEST_MS);

  it('a reply is not signed with that config\'s user.email', () => {
    plant(dir());
    expect(json(['reply', 'cmd.build', 'a note'], true).ok).toBe(true);
    expect(replyBy()).not.toBe(committerHandle(PLANTED_EMAIL));
    expect(replyBy()).toBe('unknown');
  }, SLOW_TEST_MS);

  it('none of the three modules that start git gets an answer', () => {
    plant(dir());
    expect(asked(true)).toEqual({ tracked: null, email: null, unmerged: null });
  }, SLOW_TEST_MS);
});

describe('the shape of a linked work tree\'s repository, under the stand-in (#305 F153)', () => {
  it('HEAD, an index and a commondir file, with objects, refs and config where that file names: no answer either', () => {
    plantWithCommonDir(proj, path.join(repo, 'packages', 'shared'));
    expect(asked(true)).toEqual({ tracked: null, email: null, unmerged: null });
    const before = readList();
    expect(json(['resolve', '_confirm'], true).error!.code).toBe('STORE_UNREADABLE');
    expect(readList()).toBe(before);
  }, SLOW_TEST_MS);
});

describe('a `.git` that is no repository, under the stand-in (#305 F153)', () => {
  it('an empty directory named `.git` beside the planted files: git passes over it and takes the directory, so no answer', () => {
    plant(proj);
    fs.mkdirSync(path.join(proj, '.git'));
    expect(asked(true)).toEqual({ tracked: null, email: null, unmerged: null });
  }, SLOW_TEST_MS);
});

describe('a store named through a symbolic link, under the stand-in (#305 F153)', () => {
  it('the way up is its real path\'s: a link to the project from outside the repository, and the files in the directory above the project', () => {
    const link = path.join(root, 'link');
    fs.symlinkSync(proj, link);
    plant(path.dirname(proj));
    expect(asked(true, path.join(link, '.reverie'))).toEqual({ tracked: null, email: null, unmerged: null });
  }, SLOW_TEST_MS);
});

describe('where no HEAD is in the way, git is asked as before (#305 F153)', () => {
  it.each([['the machine\'s own git', false], ['the stand-in', true]])('%s answers for a project two directories below `.git`', (_which, standIn) => {
    expect(asked(standIn)).toEqual({ tracked: TRACKED, email: REPO_EMAIL, unmerged: ['_confirm.json'] });
    const link = path.join(root, 'link');
    fs.symlinkSync(proj, link);
    expect(asked(standIn, path.join(link, '.reverie'))).toEqual({ tracked: TRACKED, email: REPO_EMAIL, unmerged: ['_confirm.json'] });
    const merged = json(['resolve', '_confirm'], standIn);
    expect(merged.ok).toBe(true);
    expect(Object.keys(JSON.parse(readList()) as Record<string, true>).sort()).toEqual(TRACKED);
  }, SLOW_TEST_MS);

  it('a HEAD beside the `.git` that holds the store is git\'s to pass over: it looks at `.git` first', () => {
    fs.writeFileSync(path.join(repo, 'HEAD'), 'ref: refs/heads/main\n');
    expect(asked(false)).toEqual({ tracked: TRACKED, email: REPO_EMAIL, unmerged: ['_confirm.json'] });
  }, SLOW_TEST_MS);

  it('a linked work tree, whose `.git` is a file, with a HEAD beside it: asked as before', () => {
    const linked = path.join(root, 'linked');
    git(['worktree', 'add', '-q', '--detach', linked, 'HEAD'], repo);
    expect(fs.statSync(path.join(linked, '.git')).isFile()).toBe(true);
    fs.writeFileSync(path.join(linked, 'HEAD'), 'ref: refs/heads/main\n');
    expect(asked(false, path.join(linked, 'packages', 'app', '.reverie')))
      .toEqual({ tracked: ['cmd.build', 'cmd.deploy', 'cmd.mine', 'cmd.test'], email: REPO_EMAIL, unmerged: [] });
  }, SLOW_TEST_MS);

  it('a project in the directory that holds `.git`, with a HEAD beside it: asked as before', () => {
    // The store one level down from `.git`: the walk stops at the project.
    fs.cpSync(store(), path.join(repo, '.reverie'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'HEAD'), 'ref: refs/heads/main\n');
    proj = repo;
    expect(asked(false).email).toBe(REPO_EMAIL);
    expect(asked(false).unmerged).toEqual([]);
  }, SLOW_TEST_MS);
});
