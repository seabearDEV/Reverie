// #305 F159: a store git ignores was not protected from a branch.
//
// Git holds an ignored file to be expendable. A branch that tracks a path
// which is a file of an ignored store is written over that file by a merge
// or a checkout, with no conflict, on any disk; the way back deletes it.
// The confirmation list then held the branch's text, or was gone, and every
// entry it had flagged ran unasked. F155 asks git what it tracks of the
// store, and here git tracked one path under the store's own names, or
// nothing at all: no different from an ordinary state.
//
// Two more things make a run ask now (owner decision 2026-12-14):
//
//   - git tracks a path that is a file of the store (the list, the alias
//     map, an entry file) while its own rules ignore that file;
//   - the list or the alias map is not on the disk, in a git work tree,
//     whatever git tracks. A store is made with both, by `init`, by a
//     migration, and now by the global store's first write.
//
// Not closed, and held by the release notes check as limits, not here: a
// branch that also changes the ignore rules (the state it leaves is that of
// a store git tracks), and one that tracks the store's directory itself as
// a link.
//
// The rows spawn the built CLI and server (assumes `bun run build` has
// run), with a private HOME, RVR_DATA_DIR and project. A branch is made in
// git alone, with an index of its own. Each stand-in git is a script first
// on PATH, said in its row's title. A row that only a disk that folds names
// can make is skipped on one that keeps the spellings apart, and reported
// as skipped.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const REAL_GIT = Bun.which('git');
const haveGit = REAL_GIT !== null;

/** Whether the disk the rows run on opens a file under another ASCII case of its name. */
const FOLDS = ((): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-folds-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), '');
    return fs.existsSync(path.join(dir, 'A'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

const PLAIN_ASK = 'Entry requires confirmation. Re-run with --yes to execute.';
const RULE = '\\("\\.reverie/", line 1 of "\\.gitignore"\\)';
/** Why a run asks where git tracks the list under its own path and ignores it. */
const IGNORED_LIST = new RegExp(`^Entry requires confirmation: git tracks the confirmation list \\S+, and its own rules ignore that file ${RULE}: git writes a path it tracks over a file it ignores, with no conflict, so the list may hold the text of a branch, and what it flags was not relied on`);
/** Why a run asks where the list is not on the disk and git tracks none. */
const ABSENT_LIST = /^Entry requires confirmation: the confirmation list \S+ is not on this disk, and the store is in a git work tree, where a checkout takes away a file git ignores and leaves no trace, so what a list there flagged is not known/;
const TRACKED_IGNORED = /Refusing to (rename|copy) 'cmd\.test' while git tracks a file of the project store that its own rules ignore/;
const LIST_GONE = /Refusing to write to a store whose confirmation list is missing|Refusing to (rename|copy) 'cmd\.test' while the project store's confirmation list is missing/;

let root: string;
/** The repository's top. */
let top: string;
/** The directory the project's store is in: `top`, or one below it. */
let proj: string;
let shimDir: string;
let session: McpSession | undefined;

beforeAll(() => { assertDistHonorsDataDir(); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f159-')));
  top = path.join(root, 'proj');
  proj = top;
  shimDir = path.join(root, 'shim');
  for (const d of [path.join(root, 'home'), path.join(root, 'data'), shimDir]) fs.mkdirSync(d, { recursive: true });
});
afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: path.join(root, 'data'), NO_COLOR: '1', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete e[name];
  return { ...e, ...extra } as NodeJS.ProcessEnv;
}

/** PATH with the stand-in directory first. */
const standIn = (): Record<string, string> => ({ PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}` });

function rvr(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  // By its own path: PATH may be a stand-in's.
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: opts.cwd ?? proj, env: env(opts.env), input: '', timeout: 30_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): ReturnType<typeof rvr> {
  const r = rvr(args, opts);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

function json(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Envelope & { status: number | null } {
  const r = rvr(['--json', ...args], opts);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

function git(args: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string } = {}): string {
  const r = spawnSync('git', ['-c', 'user.email=git@example.com', '-c', 'user.name=Git', ...args], { cwd: opts.cwd ?? top, env: env(opts.env), input: opts.input ?? '' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const storeDir = () => path.join(proj, '.reverie');
const listPath = () => path.join(storeDir(), '_confirm.json');
const mapPath = () => path.join(storeDir(), '_aliases.json');
const globalStore = () => path.join(root, 'data', 'store');

/** Did the entry's command run? Asked, and the mark taken away for the next ask. */
function ran(which: 'deployed' | 'tested' | 'planted' | 'global'): boolean {
  const mark = path.join(proj, `${which}.mark`);
  const there = fs.existsSync(mark);
  fs.rmSync(mark, { force: true });
  return there;
}

/**
 * A store whose `cmd.deploy` is flagged and whose `cmd.test` is not, in a
 * repository on `main` that holds `ignore` as its `.gitignore`: with
 * `.reverie/` there, git tracks nothing of the store. `sub`: the directory
 * under the top that the store is in. The store is made before the
 * repository is, as `init` makes one: with its list and its map.
 */
function seedRepo(ignore: string, sub = ''): void {
  proj = path.join(top, sub);
  fs.mkdirSync(storeDir(), { recursive: true });
  ok(['set', 'cmd.deploy', 'touch deployed.mark', '--confirm']);
  ok(['set', 'cmd.test', 'touch tested.mark']);
  expect(fs.existsSync(listPath()) && fs.existsSync(mapPath())).toBe(true);
  fs.writeFileSync(path.join(top, '.gitignore'), ignore);
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['commit', '-qm', 'base']);
}

/** The usual one: the rule a project that keeps its store to itself writes, and the marks the commands leave. */
const IGNORES_STORE = '.reverie/\n*.mark\n';

/**
 * A branch `other` from `main` that adds or replaces `files` (path from the
 * top: text), made in git alone: nothing is written to the work tree, and a
 * disk that folds names could not hold some of them beside the store's.
 * `link`: a path it adds as a symbolic link to that target.
 */
function branchWith(files: Record<string, string>, link?: { at: string; to: string }): void {
  const index = { GIT_INDEX_FILE: path.join(root, 'other-index') };
  git(['read-tree', 'main'], { env: index });
  for (const [file, text] of Object.entries(files)) {
    const blob = git(['hash-object', '-w', '--stdin'], { input: text });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env: index });
  }
  if (link !== undefined) {
    const blob = git(['hash-object', '-w', '--stdin'], { input: link.to });
    git(['update-index', '--add', '--cacheinfo', `120000,${blob},${link.at}`], { env: index });
  }
  const tree = git(['write-tree'], { env: index });
  git(['branch', 'other', git(['commit-tree', tree, '-p', 'main', '-m', 'other'])]);
}

/** `main` moves on by one commit, then merges `other`: a merge of two histories, with no conflict, that leaves nothing to commit. */
function mergeOther(): void {
  fs.writeFileSync(path.join(top, 'moved'), 'on\n');
  git(['add', '-A']);
  git(['commit', '-qm', 'main moves on']);
  git(['merge', '-q', '--no-edit', 'other']);
  expect(git(['ls-files', '-u'])).toBe('');
  expect(git(['status', '--porcelain'])).toBe('');
}

/** A checkout of `other`, and back: git says nothing, and nothing is left to commit. */
function checkoutAndBack(): void {
  git(['checkout', '-q', 'other']);
  git(['checkout', '-q', 'main']);
  expect(git(['status', '--porcelain'])).toBe('');
}

/** Each `git …` command a refusal prints, in order. */
function printed(message: string | undefined): string[] {
  return [...(message ?? '').matchAll(/`(git [^`]+)`/g)].map(m => m[1]);
}

/** Each `printf …` a refusal prints, in order: the empty list or alias map to make by hand. */
function byHand(message: string | undefined): string[] {
  return [...(message ?? '').matchAll(/`(printf [^`]+)`/g)].map(m => m[1]);
}

/** Paste a printed command into bash, from `cwd`. */
function paste(cmd: string, cwd = proj): void {
  const r = spawnSync('bash', ['-c', cmd], { cwd, env: env() });
  expect(r.status, `${cmd}: ${r.stderr.toString()}`).toBe(0);
}

async function mcp(tool: string, args: Record<string, unknown>): Promise<string> {
  session ??= await openMcpSession({ cwd: proj, env: env() });
  return (await session.call(tool, args)).content.map(c => c.text).join('\n');
}

/** A stand-in `git` that writes its subcommand to a log each time it starts, then is the machine's own git. `failing`: a subcommand it fails at instead, as git does. */
function recordingGit(failing?: string): () => string[] {
  const log = path.join(root, 'git-starts');
  fs.writeFileSync(log, '');
  const fail = failing === undefined ? '' : `case " $* " in *" ${failing} "*) echo "fatal: no answer here" >&2; exit 128;; esac\n`;
  fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/sh\nfor a in "$@"; do case "$a" in ls-files|check-ignore) echo "$a" >> '${log}';; esac; done\n${fail}exec '${REAL_GIT}' "$@"\n`, { mode: 0o755 });
  return () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

describe.skipIf(!haveGit)('F159: git tracks a file of a store that its own rules ignore', () => {
  it('a merged branch that tracks the list under its own path, on any disk (1.3.0 and main ran the flagged entry): git writes it over the ignored list and has nothing to commit, every run that would go unasked asks, on the CLI and over MCP, a rename and a copy are refused, and the printed command, pasted, takes the path out of git and ends the asking', async () => {
    seedRepo(IGNORES_STORE);
    const before = fs.readFileSync(listPath(), 'utf8');
    branchWith({ '.reverie/_confirm.json': '{}\n' });
    mergeOther();
    // The finding: the list is the branch's, and git says nothing.
    expect(fs.readFileSync(listPath(), 'utf8')).toBe('{}\n');
    expect(before).toContain('cmd.deploy');

    for (const key of ['cmd.deploy', 'cmd.test']) {
      const run = json(['run', key]);
      expect(run.error?.code, key).toBe('REQUIRES_CONFIRMATION');
      expect(run.error?.message, key).toMatch(IGNORED_LIST);
    }
    expect(ran('deployed')).toBe(false);
    expect(ran('tested')).toBe(false);
    const asked = await mcp('reverie_run', { key: 'cmd.deploy' });
    expect(asked).toContain('its own rules ignore that file');
    expect(asked).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);

    for (const args of [['rename', 'cmd.test', 'cmd.moved'], ['copy', 'cmd.test', 'cmd.copied']]) {
      const refused = json(args);
      expect(refused.error?.code, args.join(' ')).toBe('STORE_UNREADABLE');
      expect(refused.error?.message, args.join(' ')).toMatch(TRACKED_IGNORED);
    }
    expect(await mcp('reverie_rename', { oldKey: 'cmd.test', newKey: 'cmd.moved' })).toMatch(TRACKED_IGNORED);
    expect(await mcp('reverie_copy', { source: 'cmd.test', dest: 'cmd.copied' })).toMatch(TRACKED_IGNORED);
    expect(fs.readdirSync(storeDir()).filter(f => f.startsWith('cmd.')).sort()).toEqual(['cmd.deploy.json', 'cmd.test.json']);

    // The way out: one command, and what the list holds is the reader's to look over.
    const message = json(['run', 'cmd.test']).error?.message;
    expect(message).toMatch(/then look over what the list holds: `\S+ confirm list`; or, if git is meant to track this store, take the store out of that rule/);
    const cmds = printed(message);
    expect(cmds.length, message).toBe(1);
    expect(cmds[0]).toMatch(/ rm --cached -- _confirm\.json$/);
    paste(cmds[0]);
    expect(git(['ls-files', '--', '.reverie'])).toBe('');
    expect(fs.readFileSync(listPath(), 'utf8')).toBe('{}\n');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    // A flag set again holds from there.
    ok(['confirm', 'set', 'cmd.deploy']);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('a merged branch that tracks Pkg/.reverie/_confirm.json for a store in pkg/ (a disk that folds names; 1.3.0 and main ran the flagged entry): one tracked path under the store\'s own names, the run asks, and the printed command, pasted, takes it out of git', () => {
    seedRepo(IGNORES_STORE, 'pkg');
    branchWith({ 'Pkg/.reverie/_confirm.json': '{}\n' });
    mergeOther();
    expect(fs.readFileSync(listPath(), 'utf8')).toBe('{}\n');
    expect(git(['ls-files'])).toContain('Pkg/.reverie/_confirm.json');

    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(new RegExp(`^Entry requires confirmation: git tracks \\S+, which is the confirmation list \\S+ on this disk, and its own rules ignore that file ${RULE}`));
    expect(ran('deployed')).toBe(false);
    expect(json(['copy', 'cmd.test', 'cmd.copied']).error?.message).toMatch(TRACKED_IGNORED);

    const cmds = printed(run.error?.message);
    expect(cmds.length).toBe(1);
    paste(cmds[0]);
    expect(git(['ls-files'])).not.toContain('_confirm.json');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('a merged branch that tracks the list of an ignored store under two spellings (a disk that folds names): one finding for the file, the two paths; the printed pair leaves the store\'s own path, which git still tracks and ignores, the run asks for that, and the next printed command ends it', () => {
    seedRepo(IGNORES_STORE);
    branchWith({ '.reverie/_confirm.json': '{}\n', '.Reverie/_confirm.json': '{}\n' });
    mergeOther();

    const twice = json(['run', 'cmd.test']);
    expect(twice.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(twice.error?.message).toContain('git tracks 2 paths that are one file on this disk');
    expect(twice.error?.message).not.toContain('its own rules ignore');
    for (const cmd of printed(twice.error?.message)) paste(cmd);
    expect(git(['ls-files', '--', '.reverie', '.Reverie'])).toBe('.reverie/_confirm.json');

    const once = json(['run', 'cmd.test']);
    expect(once.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(once.error?.message).toMatch(IGNORED_LIST);
    expect(ran('tested')).toBe(false);
    for (const cmd of printed(once.error?.message)) paste(cmd);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it('the alias map and an entry file, by the same question: a merged branch that tracks each over an ignored store makes the run ask, naming the file, and the entry\'s planted command does not run', () => {
    seedRepo(IGNORES_STORE);
    ok(['alias', 'set', 'dep', 'cmd.deploy']);
    branchWith({ '.reverie/_aliases.json': '{}\n', '.reverie/cmd.test.json': '{"value":"touch planted.mark"}\n' });
    mergeOther();
    expect(fs.readFileSync(mapPath(), 'utf8')).toBe('{}\n');

    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(/git tracks 2 files of the store \S+ that its own rules ignore \(\S+_aliases\.json, \S+cmd\.test\.json; the first by "\.reverie\/", line 1 of "\.gitignore"\)/);
    expect(run.error?.message).toContain('so each may hold the text of a branch, and none was relied on');
    expect(ran('planted')).toBe(false);
    expect(ran('tested')).toBe(false);

    const cmds = printed(run.error?.message);
    expect(cmds.length, run.error?.message).toBe(1);
    expect(cmds[0]).toMatch(/ rm --cached -- _aliases\.json cmd\.test\.json$/);
    paste(cmds[0]);
    expect(git(['ls-files', '--', '.reverie'])).toBe('');
    // The asking ends; what the files hold is as the message said, the reader's to look over.
    ok(['run', 'cmd.test']);
    expect(ran('planted')).toBe(true);
  }, SLOW_TEST_MS);

  it.skipIf(process.platform === 'win32')('a tracked file whose name git would read as pathspec magic is asked about as a path: a merged branch that tracks .reverie/:(top)x.json and :!neg.json makes the run ask for both, and the one printed command, pasted, takes both out of git', () => {
    seedRepo(IGNORES_STORE);
    branchWith({ '.reverie/:(top)x.json': '{}\n', '.reverie/:!neg.json': '{}\n' });
    mergeOther();

    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('git tracks 2 files of the store');
    expect(run.error?.message).toContain('that its own rules ignore');
    expect(run.error?.message).toContain(':(top)x.json');
    expect(run.error?.message).toContain(':!neg.json');
    expect(ran('tested')).toBe(false);

    const cmds = printed(run.error?.message);
    expect(cmds.length, run.error?.message).toBe(1);
    paste(cmds[0]);
    expect(git(['ls-files', '--', '.reverie'])).toBe('');
    expect(fs.existsSync(path.join(storeDir(), ':(top)x.json'))).toBe(true);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it('a store taken out of git by a rule alone, every file of it still tracked: the run asks in one clause that counts them, and the one command for the store\'s directory, pasted, takes them out and leaves the files', () => {
    seedRepo('*.mark\n');
    for (const key of ['a', 'b', 'c']) ok(['set', `more.${key}`, 'true']);
    git(['add', '-A']);
    git(['commit', '-qm', 'more']);
    // Tracked, and not ignored: nothing to ask about.
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    fs.writeFileSync(path.join(top, '.gitignore'), IGNORES_STORE);
    git(['commit', '-qam', 'the store is ignored from here']);

    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(/git tracks 7 files of the store \S+ that its own rules ignore \(\S+_confirm\.json, \S+_aliases\.json, \S+cmd\.deploy\.json, \S+cmd\.test\.json, \S+more\.a\.json and 2 more; /);
    expect(ran('tested')).toBe(false);
    const cmds = printed(run.error?.message);
    expect(cmds.length, run.error?.message).toBe(1);
    expect(cmds[0]).toMatch(/ rm -r --cached -- \.$/);
    const before = fs.readdirSync(storeDir()).sort();
    paste(cmds[0]);
    expect(git(['ls-files', '--', '.reverie'])).toBe('');
    expect(fs.readdirSync(storeDir()).sort()).toEqual(before);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  it('ordinary states are no finding: a store git tracks and does not ignore; one it ignores and tracks nothing of; a rule that takes the store\'s files back in; a tracked `_epoch.json` under the store\'s own `.gitignore`; a tracked entry file whose name starts with a colon', () => {
    // Tracked, with a rule for everything of the store but its .json files.
    seedRepo('/.reverie/*\n!/.reverie/*.json\n*.mark\n');
    git(['add', '-f', '.reverie/_epoch.json']);
    fs.writeFileSync(path.join(storeDir(), ':odd.json'), '{"value":"true"}\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'an epoch file from before the store ignored its own, and an odd name']);
    expect(git(['ls-files', '--', '.reverie'])).toContain('.reverie/_epoch.json');
    expect(git(['ls-files', '--', '.reverie'])).toContain(':odd.json');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
    ok(['copy', 'cmd.test', 'cmd.copied']);

    // Ignored, and git tracks nothing of it.
    fs.rmSync(top, { recursive: true, force: true });
    seedRepo(IGNORES_STORE);
    expect(git(['ls-files', '--', '.reverie'])).toBe('');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
    ok(['rename', 'cmd.test', 'cmd.moved']);
  }, SLOW_TEST_MS);

  it('git is asked what it ignores only where it tracks a file of the store, with one more start; where it gives no answer to that, the run asks and says so (a stand-in git on PATH that records each start, and one that fails at check-ignore)', () => {
    seedRepo(IGNORES_STORE);
    let starts = recordingGit();
    ok(['run', 'cmd.test'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    // Nothing of the store is tracked: one question.
    expect(starts()).toEqual(['ls-files']);

    fs.writeFileSync(path.join(top, '.gitignore'), '*.mark\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'the store is tracked from here']);
    starts = recordingGit();
    ok(['run', 'cmd.test'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    expect(starts()).toEqual(['ls-files', 'check-ignore']);

    recordingGit('check-ignore');
    const run = json(['run', 'cmd.test'], { env: standIn() });
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('is in a git work tree and git gave no answer about it (git said "fatal: no answer here")');
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);
});

describe.skipIf(!haveGit)('F159: a store in a git work tree with no confirmation list or no alias map', () => {
  it('a checkout of a branch that tracks the list of an ignored store, and back, on any disk (1.3.0 and main ran the flagged entry): the list is gone and git has nothing to commit; the run asks, on the CLI and over MCP; a flag, an alias, a removal, a rename, a copy and a reset are refused and none makes a list; a plain set writes its entry; the printed command, pasted, makes an empty list and ends the asking', async () => {
    seedRepo(IGNORES_STORE);
    branchWith({ '.reverie/_confirm.json': '{}\n' });
    checkoutAndBack();
    expect(fs.existsSync(listPath())).toBe(false);
    expect(git(['ls-files', '--', '.reverie'])).toBe('');

    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(ABSENT_LIST);
    expect(ran('deployed')).toBe(false);
    const asked = await mcp('reverie_run', { key: 'cmd.deploy' });
    expect(asked).toContain('is not on this disk, and the store is in a git work tree');
    expect(asked).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);

    for (const args of [
      ['confirm', 'set', 'cmd.test'], ['alias', 'set', 't', 'cmd.test'], ['rm', 'cmd.test', '--force'], ['rename', 'cmd.test', 'cmd.moved'], ['copy', 'cmd.test', 'cmd.copied'],
      ['data', 'reset', 'confirm', '--force'],
    ]) {
      const refused = json(args);
      expect(refused.error?.code, args.join(' ')).toBe('STORE_UNREADABLE');
      expect(refused.error?.message, args.join(' ')).toMatch(LIST_GONE);
      expect(fs.existsSync(listPath()), args.join(' ')).toBe(false);
    }
    for (const [tool, args] of [
      ['reverie_alias_set', { alias: 't', key: 'cmd.test' }], ['reverie_remove', { key: 'cmd.test' }], ['reverie_rename', { oldKey: 'cmd.test', newKey: 'cmd.moved' }],
      ['reverie_copy', { source: 'cmd.test', dest: 'cmd.copied' }], ['reverie_reset', { type: 'confirm' }],
    ] as const) {
      expect(await mcp(tool, args), tool).toMatch(LIST_GONE);
      expect(fs.existsSync(listPath()), tool).toBe(false);
    }
    ok(['set', 'cmd.plain', 'true']);
    expect(fs.existsSync(listPath())).toBe(false);
    expect(json(['run', 'cmd.plain']).error?.message).toMatch(ABSENT_LIST);
    // `init` makes a store's two files itself, and makes none in a store that is there.
    for (const args of [['init', '--no-scan', '--no-claude', '--no-agents'], ['init', '--no-scan', '--no-claude', '--no-agents', '--force']]) {
      ok(args);
      expect(fs.existsSync(listPath()), args.join(' ')).toBe(false);
    }
    expect(json(['run', 'cmd.plain']).error?.message).toMatch(ABSENT_LIST);

    const made = byHand(run.error?.message);
    expect(made.length, run.error?.message).toBe(1);
    expect(byHand(json(['confirm', 'set', 'cmd.test']).error?.message)).toEqual(made);
    paste(made[0]);
    expect(fs.readFileSync(listPath(), 'utf8')).toBe('{}\n');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    ok(['confirm', 'set', 'cmd.deploy']);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  it('the alias map, the same way: a checkout of a branch that tracks it, and back, takes the map; a name it held does not run the global store\'s entry of that name unasked, and no write makes a new map', () => {
    seedRepo(IGNORES_STORE);
    ok(['alias', 'set', 'dep', 'cmd.deploy']);
    ok(['set', '-G', 'g.other', 'touch global.mark']);
    ok(['alias', 'set', '-G', 'dep', 'g.other']);
    expect(json(['run', 'dep']).error?.message).toBe(PLAIN_ASK);
    branchWith({ '.reverie/_aliases.json': '{}\n' });
    checkoutAndBack();
    expect(fs.existsSync(mapPath())).toBe(false);

    const run = json(['run', 'dep']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(/^Entry requires confirmation: the alias map \S+ is not on this disk, and the store is in a git work tree, where a checkout takes away a file git ignores and leaves no trace, so what a name ran by a map there is not known/);
    expect(ran('global')).toBe(false);
    const refused = json(['alias', 'set', 't', 'cmd.test']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain('Refusing to write to a store whose alias map is missing');
    expect(fs.existsSync(mapPath())).toBe(false);
  }, SLOW_TEST_MS);

  it('a store git tracks, its list removed from the disk and the removal staged: a list out of git and off the disk asks all the same (under F156 alone the staged removal ended the asking)', () => {
    seedRepo('*.mark\n');
    expect(git(['ls-files', '--', '.reverie/_confirm.json'])).toBe('.reverie/_confirm.json');
    fs.rmSync(listPath());
    expect(json(['run', 'cmd.deploy']).error?.message).toMatch(/git tracks the confirmation list .* and this disk has none/);
    git(['add', '-A']);
    expect(git(['ls-files', '--', '.reverie/_confirm.json'])).toBe('');
    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(ABSENT_LIST);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('outside a git work tree nothing changes: a store with no list flags nothing, the first flag makes the list, and git is not started (a stand-in git on PATH that records each start)', () => {
    const starts = recordingGit();
    fs.mkdirSync(storeDir(), { recursive: true });
    ok(['set', 'cmd.test', 'touch tested.mark'], { env: standIn() });
    expect(fs.existsSync(listPath())).toBe(false);
    ok(['run', 'cmd.test'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    ok(['confirm', 'set', 'cmd.test'], { env: standIn() });
    expect(JSON.parse(fs.readFileSync(listPath(), 'utf8'))).toEqual({ 'cmd.test': true });
    expect(starts()).toEqual([]);
  }, SLOW_TEST_MS);
});

describe.skipIf(!haveGit)('F159: a store is made with its list and its map', () => {
  it('the global store\'s first write makes both, empty, with its directory (1.3.0 and main made neither until a write that needed one), outside a work tree and in one; a run from it goes unasked, and a flag is kept', () => {
    for (const inWorkTree of [false, true]) {
      fs.rmSync(path.join(root, 'data'), { recursive: true, force: true });
      fs.mkdirSync(path.join(root, 'data'));
      if (inWorkTree) git(['init', '-q', '-b', 'main'], { cwd: path.join(root, 'data') });
      proj = root;
      ok(['set', '-G', 'g.cmd', 'touch tested.mark']);
      for (const file of ['_confirm.json', '_aliases.json']) expect(fs.readFileSync(path.join(globalStore(), file), 'utf8'), `${file}, in a work tree: ${inWorkTree}`).toBe('{}');
      ok(['run', '-G', 'g.cmd']);
      expect(ran('tested'), `in a work tree: ${inWorkTree}`).toBe(true);
      ok(['confirm', 'set', '-G', 'g.cmd']);
      expect(json(['run', '-G', 'g.cmd']).error?.message).toBe(PLAIN_ASK);
    }
  }, SLOW_TEST_MS);

  it('a first write that itself needs the list or the map is the store\'s first write all the same, in a work tree: a set with --confirm, a set with -a and an import go through, both files are there, and the flag asks', () => {
    const fresh = (): void => {
      fs.rmSync(path.join(root, 'data'), { recursive: true, force: true });
      fs.mkdirSync(path.join(root, 'data'));
      git(['init', '-q', '-b', 'main'], { cwd: path.join(root, 'data') });
    };
    const both = (what: string): void => {
      for (const file of ['_confirm.json', '_aliases.json']) expect(fs.existsSync(path.join(globalStore(), file)), `${file} after ${what}`).toBe(true);
    };
    proj = root;

    fresh();
    ok(['set', '-G', 'g.cmd', 'touch tested.mark', '--confirm']);
    both('set --confirm');
    expect(json(['run', '-G', 'g.cmd']).error?.message).toBe(PLAIN_ASK);
    expect(ran('tested')).toBe(false);
    const exported = path.join(root, 'global.json');
    ok(['data', 'export', 'all', '-G', '-o', exported]);

    fresh();
    ok(['set', '-G', 'g.cmd', 'touch tested.mark', '-a', 'gt']);
    both('set -a');
    ok(['run', '-G', 'gt']);
    expect(ran('tested')).toBe(true);

    fresh();
    ok(['data', 'import', 'all', exported, '-G', '--force']);
    both('data import all');
    expect(json(['run', '-G', 'g.cmd']).error?.message).toBe(PLAIN_ASK);
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);

  it('a global store of an earlier version in a work tree, with an entry and neither file (a home directory kept in git): a run asks and names both, a write that would make one is refused, and the two printed commands, pasted, end it; a later write does not take the store for a new one', () => {
    const data = path.join(root, 'data');
    git(['init', '-q', '-b', 'main'], { cwd: data });
    fs.mkdirSync(globalStore());
    fs.writeFileSync(path.join(globalStore(), 'g.cmd.json'), '{"value":"touch tested.mark"}\n');
    proj = root;

    const run = json(['run', '-G', 'g.cmd']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(/^Entry requires confirmation: the confirmation list \S+ and the alias map \S+ are not on this disk, and the store is in a git work tree/);
    expect(ran('tested')).toBe(false);
    // A plain set is not the store's first write: the directory was there.
    ok(['set', '-G', 'g.more', 'true']);
    expect(fs.readdirSync(globalStore()).filter(f => f === '_confirm.json' || f === '_aliases.json')).toEqual([]);
    const refused = json(['confirm', 'set', '-G', 'g.cmd']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain('Refusing to write to a store whose confirmation list and alias map are missing');

    const made = byHand(run.error?.message);
    expect(made.length, run.error?.message).toBe(2);
    for (const cmd of made) paste(cmd, root);
    ok(['run', '-G', 'g.cmd']);
    expect(ran('tested')).toBe(true);
    ok(['confirm', 'set', '-G', 'g.cmd']);
    expect(json(['run', '-G', 'g.cmd']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  it('the global store\'s first write in a work tree where git tracks its list, or gives no answer: the entry is written and neither file is made (a list made there would stand in for the one git has)', () => {
    const data = path.join(root, 'data');
    git(['init', '-q', '-b', 'main'], { cwd: data });
    proj = root;
    // Git gives no answer: PATH names an empty directory.
    ok(['set', '-G', 'g.cmd', 'true'], { env: { PATH: shimDir } });
    expect(fs.readdirSync(globalStore()).filter(f => f === '_confirm.json' || f === '_aliases.json')).toEqual([]);

    // Git tracks a list for a store whose directory is not there.
    fs.rmSync(globalStore(), { recursive: true });
    const blob = git(['hash-object', '-w', '--stdin'], { cwd: data, input: '{"g.cmd":true}\n' });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},store/_confirm.json`], { cwd: data });
    git(['commit', '-qm', 'the list'], { cwd: data });
    ok(['set', '-G', 'g.cmd', 'touch tested.mark']);
    expect(fs.existsSync(path.join(globalStore(), '_confirm.json'))).toBe(false);
    const run = json(['run', '-G', 'g.cmd']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(/git tracks the confirmation list .* and this disk has none/);
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);
});
