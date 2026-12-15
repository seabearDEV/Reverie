// #305 F155, F156, F157: on a disk that folds names, git replaced or deleted
// a store's confirmation list, and every entry it flagged ran unasked; the
// alias map and the entry files go the same way (F157).
//
// git writes a tracked path through any directory or file that differs from
// it by ASCII case. A branch that adds `.Reverie/_confirm.json` merges
// without a conflict and its text lands in `.reverie/_confirm.json` (F155);
// a checkout of such a branch and back deletes the list (F156). The store's
// directory then lists the right name, or nothing, so nothing the store
// reads can tell: a list that is not there flags nothing.
//
// A run that would otherwise go unasked now asks git first, once (owner
// decision 2026-12-14, "run asks git"), and asks for confirmation when git
// tracks more than one path that is the list's one file on this disk, or
// tracks the list while the disk has none. Inside a work tree a git that
// gives no answer makes the run ask as well. Outside one, git is not
// started.
//
// "The disk has none" needs no folding disk to make: the first describe
// removes the list by hand and runs everywhere. The merge and the checkout
// themselves are the finding on a disk that folds; on one that keeps the
// spellings apart the same rows hold that nothing more is asked. Two paths
// that are one file are also made with a symbolic link, which every disk
// has, said in that row's title.
//
// Each stand-in git is a script first on PATH, said in its row's title. The
// rows spawn the built CLI and server (assumes `bun run build` has run),
// with a private HOME, RVR_DATA_DIR and project.
//
// A row that only a folding disk can make is skipped on one that keeps the
// spellings apart (FOLDS), and reported as skipped.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { trackedListFinding } from '../utils/trackedList';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const REAL_GIT = Bun.which('git');
// Built from code points: a ligature and a long s print like the letters they stand for.
const FI = String.fromCodePoint(0xfb01);
const LONG_S = String.fromCodePoint(0x17f);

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

/** Whether that disk opens a file named `a` under the name `b`. */
function opensAs(a: string, b: string): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-folds-'));
  try {
    fs.writeFileSync(path.join(dir, a), '');
    return fs.existsSync(path.join(dir, b));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const PLAIN_ASK = 'Entry requires confirmation. Re-run with --yes to execute.';
const SECOND = /git tracks 2 paths that are one file on this disk/;
const MISSING = /git tracks the confirmation list .* and this disk has none/;
/** #305 F159: why a run asks where the list is not on the disk and git tracks none. */
const ABSENT = /^Entry requires confirmation: the confirmation list \S+ is not on this disk, and the store is in a git work tree, where a checkout takes away a file git ignores and leaves no trace/;
const FOREIGN = /git tracks \S+, which is the confirmation list \S+ on this disk, and does not track the list under its own name/;
/** A write refused for a list that is gone: the store's own refusal, or a rename's or a copy's, which look before it. */
const LIST_GONE = /Refusing to write to a store whose confirmation list is missing|Refusing to (rename|copy) 'cmd\.(test|deploy)' while the project store's confirmation list is missing/;

let root: string;
let proj: string;
let shimDir: string;
let session: McpSession | undefined;

beforeAll(() => { assertDistHonorsDataDir(); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f155-')));
  proj = path.join(root, 'proj');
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
  const r = spawnSync('git', ['-c', 'user.email=git@example.com', '-c', 'user.name=Git', ...args], { cwd: opts.cwd ?? proj, env: env(opts.env), input: opts.input ?? '' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const storeDir = () => path.join(proj, '.reverie');
const listPath = () => path.join(storeDir(), '_confirm.json');
const listText = () => fs.readFileSync(listPath(), 'utf8');
const mapPath = () => path.join(storeDir(), '_aliases.json');
const mapText = () => fs.readFileSync(mapPath(), 'utf8');
/** The store's entry files, by name. */
const entryFiles = (): string[] => fs.readdirSync(storeDir()).filter(f => !f.startsWith('_') && !f.startsWith('.')).sort();

/**
 * A project at `dir` whose `cmd.deploy` is flagged and whose `cmd.test` is
 * not. Each leaves a file when it runs: a refusal quotes the command, so its
 * words in the output say nothing.
 */
function seedProject(dir = proj): void {
  proj = dir;
  fs.mkdirSync(storeDir(), { recursive: true });
  ok(['set', 'cmd.deploy', 'touch deployed.mark', '--confirm']);
  ok(['set', 'cmd.test', 'touch tested.mark']);
}

/** Did the entry's command run? Asked, and the mark taken away for the next ask. */
function ran(which: 'deployed' | 'tested'): boolean {
  const mark = path.join(proj, `${which}.mark`);
  const there = fs.existsSync(mark);
  fs.rmSync(mark, { force: true });
  return there;
}

/** A repository at `top` with everything in it committed on `main`. */
function commitAll(top = proj): void {
  git(['init', '-q', '-b', 'main'], { cwd: top });
  git(['add', '-A'], { cwd: top });
  git(['commit', '-qm', 'base'], { cwd: top });
}

/** A branch `other` from `main` whose one change adds `file` (from the top) holding `text`, made in git alone: a folding disk could not hold it beside the store's. */
function branchAdding(file: string, text: string, top = proj): void {
  const index = { GIT_INDEX_FILE: path.join(root, 'other-index') };
  const blob = git(['hash-object', '-w', '--stdin'], { cwd: top, input: text });
  git(['read-tree', 'main'], { cwd: top, env: index });
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { cwd: top, env: index });
  const tree = git(['write-tree'], { cwd: top, env: index });
  git(['branch', 'other', git(['commit-tree', tree, '-p', 'main', '-m', `other adds ${file}`], { cwd: top })], { cwd: top });
}

/** `main` moves on by one commit, then merges `other`: a merge of two histories, with no conflict. */
function mergeOther(top = proj): void {
  ok(['set', 'cmd.more', 'true']);
  git(['add', '-A'], { cwd: top });
  git(['commit', '-qm', 'main moves on'], { cwd: top });
  git(['merge', '-q', '--no-edit', 'other'], { cwd: top });
  expect(git(['ls-files', '-u'], { cwd: top })).toBe('');
}

/** A second tracked path, made in git alone: `file` (from the top) holding what the store's `from` holds, or `text`. */
function trackAlso(file: string, from: string, text?: string): void {
  const blob = text === undefined ? git(['hash-object', '-w', path.join('.reverie', from)]) : git(['hash-object', '-w', '--stdin'], { input: text });
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`]);
  git(['commit', '-qm', `also ${file}`]);
}

/** Each `git …` command a refusal prints, in order. */
function printed(message: string | undefined): string[] {
  return [...(message ?? '').matchAll(/`(git [^`]+)`/g)].map(m => m[1]);
}

/** Each `printf …` a refusal prints, in order: the empty list or alias map to make by hand. */
function byHand(message: string | undefined): string[] {
  return [...(message ?? '').matchAll(/`(printf [^`]+)`/g)].map(m => m[1]);
}

/** Paste a printed command into bash (a spelling printed as $'…' is bash's and zsh's form), from `cwd`. */
function paste(cmd: string, cwd = proj): void {
  const r = spawnSync('bash', ['-c', cmd], { cwd, env: env() });
  expect(r.status, `${cmd}: ${r.stderr.toString()}`).toBe(0);
}

/** Paste a printed command, and what it printed. */
function pasted(cmd: string, cwd = proj): string {
  const r = spawnSync('bash', ['-c', cmd], { cwd, env: env() });
  expect(r.status, `${cmd}: ${r.stderr.toString()}`).toBe(0);
  return r.stdout.toString();
}

/**
 * Follow a refusal that prints a way out for each path, as it says to: read
 * each of the `paths` tracked paths as git has it, with the `git show` it
 * prints for each, and paste the pair that keeps the one holding `text`.
 */
function keepTheOneHolding(text: string, message: string | undefined, cwd = proj, paths = 2): void {
  expect(message).toContain('which of them is the store\'s own cannot be told from here');
  const cmds = printed(message);
  // A `git show` for each path, then for each a `git rm --cached` of the others and its `git checkout`.
  expect(cmds.length, message).toBe(paths * 3);
  const shows = cmds.slice(0, paths);
  for (const show of shows) expect(show).toMatch(/ show :\.{1,2}\//);
  const held = shows.map(show => pasted(show, cwd));
  expect(held.filter(h => h === text).length, held.join(' | ')).toBe(1);
  // `show :./x` and `show :../y/x` name what the pairs name as `x` and `../y/x`.
  const kept = shows[held.indexOf(text)].replace(/^.* show :(\.\/)?/, '');
  const checkout = cmds.slice(paths).find(c => c.endsWith(` checkout -- ${kept}`));
  expect(checkout, message).toBeDefined();
  const rmCached = cmds[cmds.indexOf(checkout!) - 1];
  expect(rmCached).toContain(' rm --cached -- ');
  paste(rmCached, cwd);
  paste(checkout!, cwd);
}

async function mcpRun(key: string, more: Record<string, unknown> = {}): Promise<string> {
  session ??= await openMcpSession({ cwd: proj, env: env() });
  return (await session.call('reverie_run', { key, ...more })).content.map(c => c.text).join('\n');
}

/** A stand-in `git` that writes a line to a log each time it starts, then is the machine's own git. */
function recordingGit(): () => number {
  const log = path.join(root, 'git-starts');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/sh\necho started >> '${log}'\nexec '${REAL_GIT}' "$@"\n`, { mode: 0o755 });
  return () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
}

const haveGit = REAL_GIT !== null;

describe.skipIf(!haveGit)('F156 on any disk: git tracks the confirmation list and the disk has none', () => {
  beforeEach(() => {
    seedProject();
    commitAll();
  });

  it('the list gone from the disk: the flagged entry does not run unasked on the CLI or over MCP, the refusal says what git tracks, and an approved run goes', async () => {
    fs.rmSync(listPath());
    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(MISSING);
    expect(ran('deployed')).toBe(false);
    // Nothing the tracked list flags was read: the other entry asks too.
    expect(json(['run', 'cmd.test']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);
    const text = rvr(['run', 'cmd.deploy']);
    expect(text.status).toBe(1);
    expect(text.stderr).toMatch(MISSING);
    expect(ran('deployed')).toBe(false);

    const asked = await mcpRun('cmd.deploy');
    expect(asked).toMatch(/Git tracks the confirmation list .* and this disk has none/);
    expect(ran('deployed')).toBe(false);
    const token = /confirm_token: "([^"]+)"/.exec(asked)?.[1];
    expect(token).toBeDefined();
    await mcpRun('cmd.deploy', { confirm_token: token });
    expect(ran('deployed')).toBe(true);
    ok(['run', 'cmd.deploy', '--yes']);
    expect(ran('deployed')).toBe(true);
  }, SLOW_TEST_MS);

  it('the list gone from the disk: a chain that names the flagged entry does not run unasked, by --chain, by several keys, or over MCP with chain', async () => {
    ok(['set', 'chains.all', 'cmd.test cmd.deploy']);
    commitAll();
    fs.rmSync(listPath());
    for (const args of [['run', 'chains.all', '--chain'], ['run', 'cmd.test', 'cmd.deploy']]) {
      const run = json(args);
      expect(run.error?.code, args.join(' ')).toBe('REQUIRES_CONFIRMATION');
      expect(run.error?.message, args.join(' ')).toMatch(MISSING);
      expect(ran('tested'), args.join(' ')).toBe(false);
      expect(ran('deployed'), args.join(' ')).toBe(false);
    }
    const asked = await mcpRun('chains.all', { chain: true });
    expect(asked).toMatch(/Git tracks the confirmation list .* and this disk has none/);
    expect(ran('tested')).toBe(false);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('the checkout the refusal prints, pasted, writes the list back: the flagged entry asks by its flag alone, and the other runs', () => {
    const before = listText();
    fs.rmSync(listPath());
    const [checkout, rmCached] = printed(json(['run', 'cmd.deploy']).error?.message);
    expect(checkout).toContain('checkout --');
    expect(rmCached).toContain('rm --cached --');
    paste(checkout);
    expect(listText()).toBe(before);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('the rm --cached the refusal prints, pasted, takes the list out of git: no list is tracked or kept, the run still asks, for a list that is not there (F159), and the empty one it prints, made by hand, ends that', () => {
    fs.rmSync(listPath());
    const first = json(['run', 'cmd.deploy']).error?.message;
    const [, rmCached] = printed(first);
    const [empty] = byHand(first);
    paste(rmCached);
    expect(git(['ls-files', '--', '.reverie/_confirm.json'])).toBe('');
    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(ABSENT);
    expect(ran('deployed')).toBe(false);
    // The same command, from either message.
    expect(byHand(run.error?.message)).toEqual([empty]);
    paste(empty);
    expect(listText()).toBe('{}\n');
    ok(['run', 'cmd.deploy']);
    expect(ran('deployed')).toBe(true);
  }, SLOW_TEST_MS);

  it('git add -A with the list gone stages its removal: git tracks no list from then on, and the run still asks, for a list that is not there (F159; the index is what is read)', () => {
    fs.rmSync(listPath());
    expect(json(['run', 'cmd.deploy']).error?.message).toMatch(MISSING);
    git(['add', '-A']);
    expect(git(['ls-files', '--', '.reverie/_confirm.json'])).toBe('');
    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(ABSENT);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('from another working directory (RVR_PROJECT): the printed checkout, pasted there, writes the list back', () => {
    const before = listText();
    fs.rmSync(listPath());
    const elsewhere = { cwd: root, env: { RVR_PROJECT: proj } };
    const run = json(['run', 'cmd.deploy'], elsewhere);
    expect(run.error?.message).toMatch(MISSING);
    paste(printed(run.error?.message)[0], root);
    expect(listText()).toBe(before);
    expect(json(['run', 'cmd.deploy'], elsewhere).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  it('with the list gone, a plain set writes its one entry file; a copy, a flag, an alias, a removal, a rename, a reset and an import are refused, on the CLI and over MCP: none makes a new list, and the flagged entry still does not run unasked after any of them', async () => {
    fs.rmSync(listPath());
    const exported = path.join(root, 'flags.json');
    fs.writeFileSync(exported, JSON.stringify({ 'cmd.test': true }));
    const stillAsks = (after: string): void => {
      expect(fs.existsSync(listPath()), after).toBe(false);
      const run = json(['run', 'cmd.deploy']);
      expect(run.error?.code, after).toBe('REQUIRES_CONFIRMATION');
      expect(run.error?.message, after).toMatch(MISSING);
      expect(ran('deployed'), after).toBe(false);
    };
    // One entry file and no list: the write that goes on. It carries a flag in no state.
    ok(['set', 'k.plain', 'v']);
    stillAsks('set');
    for (const write of [
      // F158: a copy carries its source's flag, and with no list it cannot tell whether there is one.
      ['copy', 'cmd.test', 'cmd.copy'], ['copy', 'cmd.deploy', 'cmd.copy'],
      ['confirm', 'set', 'cmd.test'], ['set', 'k.flagged', 'v', '--confirm'], ['set', 'k.aliased', 'v', '-a', 'ka'], ['alias', 'set', 'd', 'cmd.deploy'],
      ['rm', 'cmd.test', '-f'], ['rename', 'cmd.test', 'cmd.moved'],
      ['data', 'reset', 'confirm', '-f'], ['data', 'reset', 'aliases', '-f'], ['data', 'reset', 'all', '-f'],
      ['data', 'import', 'confirm', exported, '--merge', '-f'],
    ]) {
      const r = json(write);
      expect(r.error?.code, `${write.join(' ')}: ${JSON.stringify(r)}`).toBe('STORE_UNREADABLE');
      expect(r.error?.message, write.join(' ')).toMatch(LIST_GONE);
      expect(r.error?.message, write.join(' ')).toContain('is not on this disk, and git tracks it');
      stillAsks(write.join(' '));
    }
    // Nothing of a refused write landed: not the value of a set that also names an alias or a flag.
    const entries = entryFiles;
    const kept = ['cmd.deploy.json', 'cmd.test.json', 'k.plain.json'];
    expect(entries()).toEqual(kept);
    session = await openMcpSession({ cwd: proj, env: env() });
    // MCP has no tool that sets one flag: an import and a reset are its writes to the list.
    for (const [tool, args] of [
      ['reverie_import', { type: 'confirm', data: { 'cmd.test': true } }], ['reverie_reset', { type: 'confirm' }],
      ['reverie_alias_set', { alias: 'd', key: 'cmd.deploy' }], ['reverie_remove', { key: 'cmd.test' }],
      ['reverie_set', { key: 'k.mcp', value: 'v', alias: 'km' }], ['reverie_rename', { oldKey: 'cmd.test', newKey: 'cmd.moved' }],
      ['reverie_copy', { source: 'cmd.test', dest: 'cmd.copy' }],
    ] as const) {
      const overMcp = await session.call(tool, args);
      expect(overMcp.isError, tool).toBe(true);
      expect(overMcp.content.map(c => c.text).join('\n'), tool).toMatch(LIST_GONE);
      expect(entries(), tool).toEqual(kept);
      stillAsks(tool);
    }
  }, SLOW_TEST_MS);

  it('a rename made with the list gone would leave the command without its flag once the list is back: refused, and after the checkout the refusal prints, pasted, the new name asks', () => {
    const before = listText();
    fs.rmSync(listPath());
    const refused = json(['rename', 'cmd.deploy', 'cmd.ship']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(fs.existsSync(path.join(storeDir(), 'cmd.deploy.json'))).toBe(true);
    expect(fs.existsSync(path.join(storeDir(), 'cmd.ship.json'))).toBe(false);
    paste(printed(refused.error?.message)[0]);
    expect(listText()).toBe(before);
    ok(['rename', 'cmd.deploy', 'cmd.ship']);
    expect(json(['run', 'cmd.ship']).error?.message).toBe(PLAIN_ASK);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('GIT_DIR and GIT_WORK_TREE in the environment, naming another repository: the store\'s own is asked all the same', () => {
    const other = path.join(root, 'other-repo');
    fs.mkdirSync(other);
    git(['init', '-q', '-b', 'main'], { cwd: other });
    fs.rmSync(listPath());
    const run = json(['run', 'cmd.deploy'], { env: { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other } });
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(MISSING);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('a list git does not track, gone from the disk: the run asks, for a list that is not there (F159: 1.3.0 and main ran it), and a flag is refused, not made into a new list', () => {
    git(['rm', '-q', '--cached', '.reverie/_confirm.json']);
    git(['commit', '-qm', 'the list untracked']);
    fs.rmSync(listPath());
    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(ABSENT);
    expect(ran('deployed')).toBe(false);
    const flag = json(['confirm', 'set', 'cmd.test']);
    expect(flag.error?.code).toBe('STORE_UNREADABLE');
    expect(flag.error?.message).toContain('Refusing to write to a store whose confirmation list is missing');
    expect(fs.existsSync(listPath())).toBe(false);
  }, SLOW_TEST_MS);

  it('git is started twice for the one store that is in a work tree and that git tracks a file of (what it tracks, then which of those its rules ignore), for a run that would otherwise go unasked, and not for --dry, --yes or a run a flag already asks for (a stand-in git on PATH that records each start)', () => {
    const starts = recordingGit();
    expect(json(['run', 'cmd.deploy'], { env: standIn() }).error?.message).toBe(PLAIN_ASK);
    ok(['run', 'cmd.test', '--dry'], { env: standIn() });
    ok(['run', 'cmd.test', '--yes'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    expect(starts()).toBe(0);
    ok(['run', 'cmd.test'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    expect(starts()).toBe(2);
  }, SLOW_TEST_MS);
});

describe.skipIf(!haveGit)('F155, F156: where git is not asked, and where it does not answer', () => {
  it('outside a git work tree git is not started, and a list gone from the disk flags nothing, as it was (a stand-in git on PATH that records each start)', () => {
    seedProject();
    const starts = recordingGit();
    ok(['run', 'cmd.test'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    fs.rmSync(listPath());
    ok(['run', 'cmd.deploy'], { env: standIn() });
    expect(ran('deployed')).toBe(true);
    expect(starts()).toBe(0);
  }, SLOW_TEST_MS);

  it('in a work tree whose git refuses the repository, an entry with no flag asks, with what git said (a stand-in git on PATH that fails as git does on a repository another user owns)', () => {
    seedProject();
    commitAll();
    fs.writeFileSync(path.join(shimDir, 'git'), '#!/bin/sh\necho "fatal: detected dubious ownership in repository at \'/x\'" >&2\nexit 128\n', { mode: 0o755 });
    const run = json(['run', 'cmd.test'], { env: standIn() });
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('is in a git work tree and git gave no answer about it');
    expect(run.error?.message).toContain('detected dubious ownership');
    expect(ran('tested')).toBe(false);
    ok(['run', 'cmd.test', '--yes'], { env: standIn() });
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it('in a work tree whose git does not answer in time, an entry with no flag asks (a stand-in git on PATH that sleeps)', () => {
    seedProject();
    commitAll();
    fs.writeFileSync(path.join(shimDir, 'git'), '#!/bin/sh\nexec sleep 20\n', { mode: 0o755 });
    const run = json(['run', 'cmd.test'], { env: standIn() });
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('git did not answer in time');
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);

  it('in a work tree with no git to start, an entry with no flag asks (PATH names an empty directory)', () => {
    seedProject();
    commitAll();
    const run = json(['run', 'cmd.test'], { env: { PATH: shimDir } });
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('git was not found');
  }, SLOW_TEST_MS);

  it('with a HEAD in the store (F153) git is not started and an entry with no flag asks, the refusal naming it; a HEAD beside .git is not in the way (a stand-in git on PATH that records each start)', () => {
    seedProject();
    commitAll();
    const starts = recordingGit();
    fs.writeFileSync(path.join(storeDir(), 'HEAD'), 'ref: refs/heads/main\n');
    const run = json(['run', 'cmd.test'], { env: standIn() });
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('git is not asked about the confirmation list');
    expect(run.error?.message).toContain(`${path.join('.reverie', 'HEAD')} is on the way up from it`);
    expect(ran('tested')).toBe(false);
    expect(starts()).toBe(0);

    fs.renameSync(path.join(storeDir(), 'HEAD'), path.join(proj, 'HEAD'));
    ok(['run', 'cmd.test'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    // What git tracks, then which of those its rules ignore.
    expect(starts()).toBe(2);
  }, SLOW_TEST_MS);

  it('a store with no list and no alias map yet, in a work tree whose git gives no answer: a plain set goes on, the first flag and an alias are refused and make neither file, and the two by-hand files the refusal prints let them through (PATH names an empty directory)', () => {
    proj = path.join(root, 'proj');
    fs.mkdirSync(storeDir(), { recursive: true });
    git(['init', '-q', '-b', 'main']);
    const noGit = { env: { PATH: shimDir } };
    ok(['set', 'cmd.test', 'true'], noGit);
    expect(json(['alias', 'set', 't', 'cmd.test'], noGit).error?.code).toBe('STORE_UNREADABLE');
    expect(fs.existsSync(listPath())).toBe(false);
    const refused = json(['confirm', 'set', 'cmd.test'], noGit);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain('git gave no answer on whether it tracks one (git was not found)');
    expect(fs.existsSync(listPath())).toBe(false);
    expect(fs.existsSync(mapPath())).toBe(false);
    const made = byHand(refused.error?.message);
    expect(made.length, refused.error?.message).toBe(2);
    // One of the two alone is not enough: the other is still missing.
    paste(made[0]);
    const half = json(['alias', 'set', 't', 'cmd.test'], noGit);
    expect(half.error?.message).toContain('Refusing to write to a store whose alias map is missing');
    paste(made[1]);
    ok(['alias', 'set', 't', 'cmd.test'], noGit);
    expect(json(['confirm', 'set', 'cmd.test'], noGit).ok).toBe(true);
    // With both files there, a git that gives no answer refuses no write: not the look before a write of two parts either.
    ok(['set', 'k.aliased', 'v', '-a', 'ka'], noGit);
    ok(['rename', 'k.aliased', 'k.moved'], noGit);
    ok(['alias', 'remove', 't'], noGit);
    expect(JSON.parse(listText())).toEqual({ 'cmd.test': true });
  }, SLOW_TEST_MS);

  it('a store with no list yet, outside a work tree: the first flag makes the list, and git is not started (a stand-in git on PATH that records each start)', () => {
    const starts = recordingGit();
    proj = path.join(root, 'plain');
    fs.mkdirSync(storeDir(), { recursive: true });
    ok(['set', 'cmd.test', 'true'], { env: standIn() });
    expect(json(['confirm', 'set', 'cmd.test'], { env: standIn() }).ok).toBe(true);
    expect(JSON.parse(listText())).toEqual({ 'cmd.test': true });
    expect(starts()).toBe(0);
  }, SLOW_TEST_MS);

  it('a store with no list and no alias map, in a work tree where git answers and tracks none (F159: a directory made by hand; 1.3.0 and main made the list at the first flag): a plain set goes on, a run asks, the first flag and an alias are refused and make neither file, and the two by-hand files the refusal prints let them through', () => {
    proj = path.join(root, 'tracked-none');
    fs.mkdirSync(storeDir(), { recursive: true });
    git(['init', '-q', '-b', 'main']);
    ok(['set', 'cmd.test', 'touch tested.mark']);
    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('are not on this disk, and the store is in a git work tree');
    expect(ran('tested')).toBe(false);
    expect(json(['alias', 'set', 't', 'cmd.test']).error?.code).toBe('STORE_UNREADABLE');
    const refused = json(['confirm', 'set', 'cmd.test']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain('Refusing to write to a store whose confirmation list and alias map are missing');
    expect(fs.existsSync(listPath())).toBe(false);
    expect(fs.existsSync(mapPath())).toBe(false);
    const made = byHand(refused.error?.message);
    expect(made.length, refused.error?.message).toBe(2);
    // The run prints the same two.
    expect(byHand(run.error?.message)).toEqual(made);
    // One of the two alone is not enough: the other is still missing.
    paste(made[0]);
    expect(json(['run', 'cmd.test']).error?.message).toMatch(/^Entry requires confirmation: the alias map \S+ is not on this disk/);
    expect(json(['alias', 'set', 't', 'cmd.test']).error?.message).toContain('Refusing to write to a store whose alias map is missing');
    paste(made[1]);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    ok(['alias', 'set', 't', 'cmd.test']);
    expect(json(['confirm', 'set', 'cmd.test']).ok).toBe(true);
    expect(JSON.parse(listText())).toEqual({ 'cmd.test': true });
  }, SLOW_TEST_MS);

  it('the global store in a work tree of its own: its tracked list gone from the disk makes a run ask', () => {
    seedProject();
    const data = path.join(root, 'data');
    ok(['set', '-G', 'cmd.g', 'touch tested.mark', '--confirm']);
    commitAll(data);
    const globalList = fs.readdirSync(data, { recursive: true }).map(String).find(f => path.basename(f) === '_confirm.json');
    expect(globalList).toBeDefined();
    fs.rmSync(path.join(data, globalList!));
    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(MISSING);
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);

  it('trackedListFinding: a directory that is no store, and a store in no work tree, are no finding', () => {
    expect(trackedListFinding(path.join(root, 'nowhere'))).toBeUndefined();
    fs.mkdirSync(path.join(root, 'plain', '.reverie'), { recursive: true });
    expect(trackedListFinding(path.join(root, 'plain', '.reverie'))).toBeUndefined();
  });
});

describe.skipIf(!haveGit)('F155: git tracks two paths that are the list\'s one file', () => {
  it('a link standing in for the folding disk (alt -> .reverie, and git tracks alt/_confirm.json): an entry with no flag asks, on the CLI and over MCP; without the link it runs', async () => {
    seedProject();
    commitAll();
    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '.reverie/_confirm.json'])},alt/_confirm.json`]);
    git(['commit', '-qm', 'a second path']);
    // No alt on the disk: the second path opens nothing.
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);

    fs.symlinkSync('.reverie', path.join(proj, 'alt'));
    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(SECOND);
    expect(run.error?.message).toContain(path.join('alt', '_confirm.json'));
    expect(ran('tested')).toBe(false);
    expect(await mcpRun('cmd.test')).toMatch(/Git tracks 2 paths that are one file on this disk/);
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);

  it('a tracked hard link to the list is a name of its own in the directory: one file under two listed names is no finding, and the entry with no flag runs', () => {
    seedProject();
    fs.linkSync(listPath(), path.join(storeDir(), '_confirm.copy'));
    commitAll();
    expect(git(['ls-files', '--', '.reverie/_confirm.copy'])).toBe('.reverie/_confirm.copy');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  /** [what the branch adds, from the top; where the project is, from the top]. */
  const MERGED: [string, string][] = [
    ['.Reverie/_confirm.json', '.'],
    ['.REVERIE/_confirm.json', '.'],
    ['Packages/app/.reverie/_confirm.json', 'packages/app'],
    ['packages/App/.Reverie/_confirm.json', 'packages/app'],
  ];

  it.each(MERGED)('a branch that adds %s, merged into a project at %s: no conflict, and the flagged entry does not run unasked; where the disk folds the two, the printed commands bring the list back (where the two differ above the store, the pair that keeps the path whose printed `git show` is the list)', async (added, where) => {
    const top = path.join(root, 'proj');
    seedProject(path.join(top, where));
    commitAll(top);
    const before = listText();
    const folds = fs.existsSync(path.join(top, added));
    branchAdding(added, '{}\n', top);
    ok(['set', 'cmd.more', 'true']);
    git(['add', '-A'], { cwd: top });
    git(['commit', '-qm', 'main moves on'], { cwd: top });
    git(['merge', '-q', '--no-edit', 'other'], { cwd: top });
    expect(git(['ls-files', '-u'], { cwd: top })).toBe('');

    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);
    const asked = await mcpRun('cmd.deploy');
    expect(asked).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);

    if (!folds) {
      // Two files on this disk: the store's list is as it was, and nothing more is asked.
      expect(listText()).toBe(before);
      expect(run.error?.message).toBe(PLAIN_ASK);
      ok(['run', 'cmd.test']);
      expect(ran('tested')).toBe(true);
      return;
    }
    // The branch's text is in the store's list, under the store's own names.
    expect(listText()).toBe('{}\n');
    expect(fs.readdirSync(storeDir())).toContain('_confirm.json');
    expect(run.error?.message).toMatch(SECOND);
    expect(asked).toMatch(/Git tracks 2 paths that are one file on this disk/);
    expect(json(['run', 'cmd.test']).error?.message).toMatch(SECOND);
    expect(ran('tested')).toBe(false);

    // Where the two paths differ above the store's own directory, Reverie
    // has no name of its own to tell them by. It says so and prints both
    // ways out, with a `git show` of each path: the reader keeps the one
    // that holds the list.
    if (path.basename(path.dirname(added)) === '.reverie') {
      keepTheOneHolding(before, run.error?.message);
    } else {
      const cmds = printed(run.error?.message);
      expect(cmds.length, run.error?.message).toBe(2);
      for (const cmd of cmds) paste(cmd);
    }
    expect(listText()).toBe(before);
    expect(git(['ls-files'], { cwd: top }).split('\n').filter(f => /_confirm\.json$/i.test(f))).toEqual([path.posix.join(where === '.' ? '' : where, '.reverie/_confirm.json')]);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  // On a disk that keeps the two apart they are two files, the store's own untouched: ledger-f152.test.ts holds that.
  it.skipIf(!FOLDS)('F152 after its rename: .reverie/_Confirm.json merged, and the listed file renamed to _confirm.json as that message says: the flagged entry still does not run unasked, and the printed commands bring the list back', () => {
    seedProject();
    commitAll();
    const before = listText();
    branchAdding('.reverie/_Confirm.json', '{}\n');
    git(['merge', '-q', '--no-edit', 'other']);
    expect(fs.readdirSync(storeDir())).not.toContain('_confirm.json');
    fs.renameSync(path.join(storeDir(), '_Confirm.json'), listPath());
    expect(listText()).toBe('{}\n');

    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(SECOND);
    expect(ran('deployed')).toBe(false);
    for (const cmd of printed(run.error?.message)) paste(cmd);
    expect(listText()).toBe(before);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  for (const [what, added, where, folded] of [
    ['the list\'s name with a ligature', `.reverie/_con${FI}rm.json`, '.', opensAs('fi', FI)],
    ['a directory above the store with a long s', `package${LONG_S}/app/.reverie/_confirm.json`, 'packages/app', opensAs('s', LONG_S)],
  ] as const) it.skipIf(!folded)(`a spelling git does not fold itself (${what}), written by a forced checkout: the flagged entry does not run unasked on that branch, nor back on main`, () => {
    const top = path.join(root, 'proj');
    seedProject(path.join(top, where));
    commitAll(top);
    const before = listText();
    expect(fs.existsSync(path.join(top, added))).toBe(true);
    branchAdding(added, '{}\n', top);
    git(['checkout', '-q', '-f', 'other'], { cwd: top });
    // A variant of the list's own name is F152's to refuse; renamed by hand, as its message says, the list reads again.
    const listed = fs.readdirSync(storeDir()).find(n => n !== '_confirm.json' && fs.statSync(path.join(storeDir(), n)).ino === fs.statSync(listPath()).ino);
    if (listed !== undefined) fs.renameSync(path.join(storeDir(), listed), listPath());
    expect(listText()).toBe('{}\n');
    const onOther = json(['run', 'cmd.deploy']);
    expect(onOther.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(onOther.error?.message).toMatch(SECOND);
    expect(ran('deployed')).toBe(false);

    git(['checkout', '-q', '-f', 'main'], { cwd: top });
    const onMain = json(['run', 'cmd.deploy']);
    expect(onMain.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);
    if (!fs.existsSync(listPath())) {
      expect(onMain.error?.message).toMatch(MISSING);
      paste(printed(onMain.error?.message)[0]);
    }
    expect(listText()).toBe(before);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  it('F156 itself: a checkout of a branch that adds .Reverie/_confirm.json, and back: where the disk folds the two the list is gone, the flagged entry does not run unasked, and the printed checkout writes it back', () => {
    seedProject();
    commitAll();
    const before = listText();
    const folds = fs.existsSync(path.join(proj, '.Reverie'));
    branchAdding('.Reverie/_confirm.json', '{}\n');
    git(['checkout', '-q', 'other']);
    const onOther = json(['run', 'cmd.deploy']);
    expect(onOther.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);
    git(['checkout', '-q', 'main']);

    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);
    if (!folds) {
      expect(listText()).toBe(before);
      expect(run.error?.message).toBe(PLAIN_ASK);
      return;
    }
    expect(onOther.error?.message).toMatch(SECOND);
    expect(fs.existsSync(listPath())).toBe(false);
    expect(run.error?.message).toMatch(MISSING);
    paste(printed(run.error?.message)[0]);
    expect(listText()).toBe(before);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  // On a disk that keeps the two apart that path is no file of the store.
  it.skipIf(!FOLDS)('git tracks the list under another spelling only (.Reverie/_confirm.json), and the disk lists .reverie: one path, which is not the list\'s own, so the run asks; the printed command takes it out of git and leaves the file', () => {
    seedProject();
    git(['init', '-q', '-b', 'main']);
    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '.reverie/_confirm.json'])},.Reverie/_confirm.json`]);
    git(['commit', '-qm', 'the list, spelled the other way']);
    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(FOREIGN);
    expect(ran('tested')).toBe(false);
    const cmds = printed(run.error?.message);
    expect(cmds.length).toBe(1);
    paste(cmds[0]);
    expect(fs.existsSync(listPath())).toBe(true);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('a fresh clone lists the directory as git names it first (.Reverie), and the store\'s own paths print from there with a directory part: each is one path under the list\'s own name, no finding, and the run goes', () => {
    seedProject();
    git(['init', '-q', '-b', 'main']);
    // Committed under both spellings of the directory, one file each: the list under the store's, an entry under the other.
    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '.reverie/_confirm.json'])},.reverie/_confirm.json`]);
    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '.reverie/_aliases.json'])},.reverie/_aliases.json`]);
    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '.reverie/cmd.deploy.json'])},.reverie/cmd.deploy.json`]);
    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '.reverie/cmd.test.json'])},.Reverie/cmd.test.json`]);
    git(['commit', '-qm', 'two spellings of the directory']);
    const clone = path.join(root, 'clone');
    git(['clone', '-q', proj, clone], { cwd: root });
    proj = clone;
    expect(fs.readdirSync(clone)).toContain('.Reverie');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);
});

describe.skipIf(!haveGit)('F157: the alias map and the entry files, by the same question', () => {
  /** The project with an alias `dep` for its flagged entry, and a global entry behind a global alias of that name. */
  function seedAliased(): void {
    seedProject();
    ok(['alias', 'set', 'dep', 'cmd.deploy']);
    ok(['set', '-G', 'g.other', 'touch tested.mark']);
    ok(['alias', 'set', '-G', 'dep', 'g.other']);
  }

  it('the alias map gone from the disk, and git tracks it: a name it held does not run the global store\'s entry of that name unasked, on the CLI or over MCP; a write that would make a new map is refused; the printed checkout writes it back', async () => {
    seedAliased();
    commitAll();
    const before = mapText();
    // With the map there, the name is the project's flagged entry.
    expect(json(['run', 'dep']).error?.message).toBe(PLAIN_ASK);
    fs.rmSync(mapPath());

    const run = json(['run', 'dep']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(/git tracks the alias map \S+ and this disk has none, so what a name runs by it was not checked/);
    expect(ran('tested')).toBe(false);
    expect(await mcpRun('dep')).toContain('confirm_token');
    expect(ran('tested')).toBe(false);

    for (const write of [['alias', 'set', 't', 'cmd.test'], ['rm', 'cmd.test', '-f'], ['confirm', 'set', 'cmd.test'], ['data', 'reset', 'aliases', '-f']]) {
      const r = json(write);
      expect(r.error?.code, write.join(' ')).toBe('STORE_UNREADABLE');
      expect(r.error?.message, write.join(' ')).toContain('Refusing to write to a store whose alias map is missing');
      expect(fs.existsSync(mapPath()), write.join(' ')).toBe(false);
    }
    const overMcp = await session!.call('reverie_alias_set', { alias: 't', key: 'cmd.test' });
    expect(overMcp.isError).toBe(true);
    expect(fs.existsSync(mapPath())).toBe(false);
    ok(['set', 'k.plain', 'v']);
    expect(fs.existsSync(mapPath())).toBe(false);

    paste(printed(run.error?.message)[0]);
    expect(mapText()).toBe(before);
    expect(json(['run', 'dep']).error?.message).toBe(PLAIN_ASK);
    expect(ran('deployed')).toBe(false);
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);

  it('the list and the alias map both gone: one refusal names both, and one printed checkout writes both back', () => {
    seedAliased();
    commitAll();
    const [list, map] = [listText(), mapText()];
    fs.rmSync(listPath());
    fs.rmSync(mapPath());
    const refused = json(['rm', 'cmd.test', '-f']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain('Refusing to write to a store whose confirmation list and alias map are missing');
    expect(entryFiles()).toContain('cmd.test.json');
    paste(printed(refused.error?.message)[0]);
    expect([listText(), mapText()]).toEqual([list, map]);
    expect(json(['run', 'dep']).error?.message).toBe(PLAIN_ASK);
  }, SLOW_TEST_MS);

  it('a link standing in for the folding disk (alt -> .reverie): git tracks alt/_aliases.json and alt/cmd.test.json beside the store\'s own, and a run asks, naming the alias map and the entry file; a change to the map is refused and a plain set is not; the printed commands, pasted, leave one path each and the run goes', async () => {
    seedAliased();
    commitAll();
    trackAlso('alt/_aliases.json', '_aliases.json');
    trackAlso('alt/cmd.test.json', 'cmd.test.json');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);

    fs.symlinkSync('.reverie', path.join(proj, 'alt'));
    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(/so the alias map \S+_aliases\.json may hold the text of another, and what a name runs by it was not relied on/);
    expect(run.error?.message).toMatch(/so the entry file \S+cmd\.test\.json may hold the text of another, and what it holds was not relied on/);
    expect(ran('tested')).toBe(false);
    const asked = await mcpRun('cmd.test');
    expect(asked).toContain('confirm_token');
    expect(asked).toContain('the alias map');
    expect(ran('tested')).toBe(false);

    const refused = json(['alias', 'set', 't', 'cmd.test']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain('Refusing to change an alias map that git tracks under more than one path');
    expect(JSON.parse(mapText())).toEqual({ dep: 'cmd.deploy' });
    // A write of two parts is refused before its first: the value does not land without its alias.
    const twoParts = await session!.call('reverie_set', { key: 'k.mcp', value: 'v', alias: 'km' });
    expect(twoParts.isError).toBe(true);
    expect(entryFiles()).not.toContain('k.mcp.json');
    ok(['set', 'k.plain', 'v']);

    const cmds = printed(run.error?.message);
    expect(cmds.length).toBe(4);
    for (const cmd of cmds) paste(cmd);
    expect(git(['ls-files']).split('\n').filter(f => f.startsWith('alt/'))).toEqual([]);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    ok(['alias', 'set', 't', 'cmd.test']);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('a branch that adds .Reverie/_aliases.json, merged: no conflict, the map holds the branch\'s text, and the name does not run what the branch points it at; the printed commands bring the map back', () => {
    seedAliased();
    commitAll();
    const before = mapText();
    branchAdding('.Reverie/_aliases.json', `${JSON.stringify({ dep: 'cmd.test' })}\n`);
    mergeOther();
    expect(JSON.parse(mapText())).toEqual({ dep: 'cmd.test' });

    const run = json(['run', 'dep']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(SECOND);
    expect(run.error?.message).toContain('the alias map');
    expect(ran('tested')).toBe(false);
    for (const cmd of printed(run.error?.message)) paste(cmd);
    expect(mapText()).toBe(before);
    expect(json(['run', 'dep']).error?.message).toBe(PLAIN_ASK);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('a branch that adds .Reverie/cmd.test.json, merged: no conflict, the entry holds the branch\'s command, and it does not run unasked; the printed commands bring the entry back', () => {
    seedProject();
    commitAll();
    const entry = path.join(storeDir(), 'cmd.test.json');
    const before = fs.readFileSync(entry, 'utf8');
    branchAdding('.Reverie/cmd.test.json', `${JSON.stringify({ value: 'touch deployed.mark' })}\n`);
    mergeOther();
    expect(fs.readFileSync(entry, 'utf8')).toContain('deployed.mark');

    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(SECOND);
    expect(run.error?.message).toContain('the entry file');
    expect(ran('deployed')).toBe(false);
    for (const cmd of printed(run.error?.message)) paste(cmd);
    expect(fs.readFileSync(entry, 'utf8')).toBe(before);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('a branch that adds .reverie/Cmd.test.json, a second key that is the same file here: a run of another entry asks, Reverie says it cannot tell which key is the store\'s, and the pair that keeps the path whose printed `git show` is cmd.test\'s text brings its command back', () => {
    seedProject();
    commitAll();
    const entry = path.join(storeDir(), 'cmd.test.json');
    const before = fs.readFileSync(entry, 'utf8');
    branchAdding('.reverie/Cmd.test.json', `${JSON.stringify({ value: 'touch deployed.mark' })}\n`);
    mergeOther();

    const run = json(['run', 'cmd.more']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(SECOND);
    expect(run.error?.message).toContain('take the one that does not belong out of git');
    keepTheOneHolding(before, run.error?.message);
    expect(git(['ls-files']).split('\n').filter(f => /cmd\.test\.json$/i.test(f))).toEqual(['.reverie/cmd.test.json']);
    expect(fs.readFileSync(entry, 'utf8')).toBe(before);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('an entry file renamed by case on the disk, which git still has under its old name: one path for one file, nothing to tell, and the run goes', () => {
    seedProject();
    ok(['set', 'Old.key', 'true']);
    commitAll();
    fs.renameSync(path.join(storeDir(), 'Old.key.json'), path.join(storeDir(), 'old.key.json'));
    expect(git(['ls-files', '--', '.reverie/Old.key.json'])).toBe('.reverie/Old.key.json');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);
});

describe.skipIf(!haveGit)('review of #351: the store\'s own path, and writes made while git shows two', () => {
  /** `alt -> .reverie` with `alt/_confirm.json` tracked beside the store's list, holding `text`: two paths, one file, on any disk. */
  function twoPathsByLink(text?: string): void {
    seedProject();
    commitAll();
    trackAlso('alt/_confirm.json', '_confirm.json', text);
    fs.symlinkSync('.reverie', path.join(proj, 'alt'));
  }

  it.skipIf(!FOLDS)('a fresh clone of a repository that tracks .Reverie/_confirm.json beside the store\'s list makes the directory as .Reverie: the printed commands still keep .reverie/_confirm.json, and the list is the store\'s own again', () => {
    seedProject();
    commitAll();
    const before = listText();
    branchAdding('.Reverie/_confirm.json', '{}\n');
    mergeOther();
    const clone = path.join(root, 'clone');
    git(['clone', '-q', proj, clone], { cwd: root });
    proj = clone;
    expect(fs.readdirSync(clone)).toContain('.Reverie');

    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(SECOND);
    expect(run.error?.message).toContain(`so the confirmation list ${path.join('.reverie', '_confirm.json')} may hold the text of another`);
    const cmds = printed(run.error?.message);
    expect(cmds).toEqual(['git -C .reverie rm --cached -- _confirm.json', 'git -C .reverie checkout -- ../.reverie/_confirm.json']);
    for (const cmd of cmds) paste(cmd);
    expect(listText()).toBe(before);
    expect(git(['ls-files']).split('\n').filter(f => /_confirm\.json$/i.test(f))).toEqual(['.reverie/_confirm.json']);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
    expect(ran('deployed')).toBe(false);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('the list gone from the disk while git tracks it under both spellings: the checkout the refusal prints names the store\'s own', () => {
    seedProject();
    commitAll();
    const before = listText();
    branchAdding('.Reverie/_confirm.json', '{}\n');
    mergeOther();
    fs.rmSync(listPath());
    const refused = json(['rm', 'cmd.test', '-f']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(printed(refused.error?.message)[0]).toBe('git -C .reverie checkout -- _confirm.json');
    paste(printed(refused.error?.message)[0]);
    expect(listText()).toBe(before);
  }, SLOW_TEST_MS);

  it('while git tracks two paths for the list (a link stands in for the folding disk), a rename, a flag, a removal, a reset and an import of flags are refused, on the CLI and over MCP, and nothing of them lands; a plain set and an alias go on', async () => {
    twoPathsByLink();
    const exported = path.join(root, 'flags.json');
    fs.writeFileSync(exported, JSON.stringify({ 'cmd.test': true }));
    const [list, entries] = [listText(), entryFiles()];
    for (const write of [
      ['rename', 'cmd.deploy', 'cmd.ship'], ['confirm', 'set', 'cmd.test'], ['confirm', 'remove', 'cmd.deploy'], ['set', 'k.flagged', 'v', '--confirm'],
      ['rm', 'cmd.deploy', '-f'], ['data', 'reset', 'confirm', '-f'], ['data', 'import', 'confirm', exported, '--merge', '-f'], ['data', 'import', 'confirm', exported, '-f'],
    ]) {
      const r = json(write);
      expect(r.error?.code, `${write.join(' ')}: ${JSON.stringify(r)}`).toBe('STORE_UNREADABLE');
      expect(r.error?.message, write.join(' ')).toMatch(/Refusing to change a confirmation list that git tracks under more than one path|Refusing to rename 'cmd\.deploy' while git tracks more than one path for a file of the project store/);
      expect(r.error?.message, write.join(' ')).toContain('Nothing was written.');
      expect([listText(), entryFiles()], write.join(' ')).toEqual([list, entries]);
    }
    session = await openMcpSession({ cwd: proj, env: env() });
    for (const [tool, args] of [
      ['reverie_rename', { oldKey: 'cmd.deploy', newKey: 'cmd.ship' }], ['reverie_import', { type: 'confirm', data: { 'cmd.test': true } }],
      ['reverie_reset', { type: 'confirm' }], ['reverie_remove', { key: 'cmd.deploy' }],
    ] as const) {
      const overMcp = await session.call(tool, args);
      expect(overMcp.isError, tool).toBe(true);
      expect(overMcp.content.map(c => c.text).join('\n'), tool).toContain('git tracks');
      expect([listText(), entryFiles()], tool).toEqual([list, entries]);
    }
    ok(['set', 'k.plain', 'v']);
    ok(['alias', 'set', 't', 'cmd.test']);
    expect(listText()).toBe(list);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('the merge itself (.Reverie/_confirm.json), then a rename of the flagged entry: refused; after the commands the refusal prints, pasted, the rename goes and the new name asks', () => {
    seedProject();
    commitAll();
    const before = listText();
    branchAdding('.Reverie/_confirm.json', '{}\n');
    mergeOther();
    expect(listText()).toBe('{}\n');
    const refused = json(['rename', 'cmd.deploy', 'cmd.ship']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain("Refusing to rename 'cmd.deploy' while git tracks more than one path for a file of the project store");
    expect(entryFiles()).not.toContain('cmd.ship.json');
    const flag = json(['confirm', 'set', 'cmd.test']);
    expect(flag.error?.message).toContain('Refusing to change a confirmation list that git tracks under more than one path');
    for (const cmd of printed(refused.error?.message)) paste(cmd);
    expect(listText()).toBe(before);
    ok(['rename', 'cmd.deploy', 'cmd.ship']);
    expect(json(['run', 'cmd.ship']).error?.message).toBe(PLAIN_ASK);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('a rename out of an entry file git tracks a second path for is refused: the text it would move may be another branch\'s (a link stands in for the folding disk)', () => {
    seedProject();
    commitAll();
    trackAlso('alt/cmd.test.json', 'cmd.test.json');
    fs.symlinkSync('.reverie', path.join(proj, 'alt'));
    const refused = json(['rename', 'cmd.test', 'cmd.moved']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain("Refusing to rename 'cmd.test' while git tracks more than one path for a file of the project store");
    expect(entryFiles()).toEqual(['cmd.deploy.json', 'cmd.test.json']);
    for (const cmd of printed(refused.error?.message)) paste(cmd);
    ok(['rename', 'cmd.test', 'cmd.moved']);
  }, SLOW_TEST_MS);

  it('the global store\'s tracked list gone from the disk: a rename in the project, whose flag may be in that list, is refused', () => {
    seedProject();
    ok(['set', '-G', 'g.flagged', 'touch deployed.mark', '--confirm']);
    const globalStore = path.join(root, 'data', 'store');
    git(['init', '-q', '-b', 'main'], { cwd: globalStore });
    git(['add', '-A'], { cwd: globalStore });
    git(['commit', '-qm', 'the global store'], { cwd: globalStore });
    fs.rmSync(path.join(globalStore, '_confirm.json'));
    const refused = json(['rename', 'g.flagged', 'p.moved']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain("Refusing to rename 'g.flagged' while the global store's confirmation list is missing");
    expect(entryFiles()).toEqual(['cmd.deploy.json', 'cmd.test.json']);
  }, SLOW_TEST_MS);

  it('GIT_LITERAL_PATHSPECS=1 in the environment (git --literal-pathspecs sets it for what it starts): git answers all the same; the list gone from the disk still makes the run ask, and a write still makes no new one', () => {
    seedProject();
    commitAll();
    fs.rmSync(listPath());
    const literal = { env: { GIT_LITERAL_PATHSPECS: '1' } };
    const run = json(['run', 'cmd.deploy'], literal);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(MISSING);
    expect(ran('deployed')).toBe(false);
    expect(json(['alias', 'set', 'd', 'cmd.deploy'], literal).error?.code).toBe('STORE_UNREADABLE');
    expect(fs.existsSync(listPath())).toBe(false);
  }, SLOW_TEST_MS);

  it('a reset and a replacing import that the store refuses make no backup, on the CLI and over MCP (the list gone from the disk, and git tracks it)', async () => {
    seedProject();
    commitAll();
    ok(['data', 'reset', 'aliases', '-f']);
    git(['add', '-A']);
    git(['commit', '-qm', 'an alias map', '--allow-empty']);
    const backups = (): string[] => fs.readdirSync(path.join(proj, '.reverie.backups')).sort();
    const had = backups();
    expect(had.length).toBe(1);
    fs.rmSync(listPath());
    const flags = path.join(root, 'flags.json');
    fs.writeFileSync(flags, JSON.stringify({ 'cmd.test': true }));
    const entries = path.join(root, 'entries.json');
    fs.writeFileSync(entries, JSON.stringify({ e: { a: '1' } }));
    for (const write of [
      ['data', 'reset', 'confirm', '-f'], ['data', 'reset', 'aliases', '-f'], ['data', 'reset', 'entries', '-f'], ['data', 'reset', 'all', '-f'],
      ['data', 'import', 'confirm', flags, '-f'], ['data', 'import', 'entries', entries, '-f'],
    ]) {
      expect(json(write).error?.code, write.join(' ')).toBe('STORE_UNREADABLE');
      expect(backups(), write.join(' ')).toEqual(had);
    }
    session = await openMcpSession({ cwd: proj, env: env() });
    for (const [tool, args] of [
      ['reverie_reset', { type: 'confirm' }], ['reverie_reset', { type: 'entries' }], ['reverie_import', { type: 'confirm', data: { 'cmd.test': true }, merge: false }],
    ] as const) {
      expect((await session.call(tool, args)).isError, tool).toBe(true);
      expect(backups(), tool).toEqual(had);
    }
  }, SLOW_TEST_MS);

  it('a store git ignores, and a tracked path of another spelling that opens its list (a link stands in for the folding disk): the run asks, says git tracks no path of the store\'s own to write the list back from, and the printed command takes the path out of git and leaves the file', () => {
    seedProject();
    fs.writeFileSync(path.join(proj, '.gitignore'), '.reverie/\n');
    commitAll();
    expect(git(['ls-files'])).toBe('.gitignore');
    trackAlso('alt/_confirm.json', '_confirm.json', '{}\n');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);

    fs.symlinkSync('.reverie', path.join(proj, 'alt'));
    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(FOREIGN);
    expect(run.error?.message).toContain('git tracks no path of the store\'s own to write the list back from, so look over what it holds');
    expect(ran('tested')).toBe(false);
    const cmds = printed(run.error?.message);
    expect(cmds.length).toBe(1);
    paste(cmds[0]);
    expect(fs.existsSync(listPath())).toBe(true);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it.each([
    ['the list', '_confirm.json', '{}\n'],
    ['the alias map', '_aliases.json', '{"dep":"cmd.test"}\n'],
  ])('a store git ignores, with %s tracked only under a path that is not its own (a link stands in for the folding disk): a rename and a copy are refused, on the CLI and over MCP, and nothing of them lands; after the printed command they go, and the copy of the flagged entry is flagged', async (_what, file, text) => {
    seedProject();
    ok(['alias', 'set', 'dep', 'cmd.deploy']);
    fs.writeFileSync(path.join(proj, '.gitignore'), '.reverie/\n');
    commitAll();
    trackAlso(`alt/${file}`, file, text);
    fs.symlinkSync('.reverie', path.join(proj, 'alt'));
    const [list, map, entries] = [listText(), mapText(), entryFiles()];

    let refusal: string | undefined;
    for (const write of [['rename', 'cmd.deploy', 'cmd.ship'], ['copy', 'cmd.deploy', 'cmd.again'], ['copy', 'cmd', 'cmd2'], ['copy', 'cmd.test', 'cmd.other']]) {
      const r = json(write);
      expect(r.error?.code, `${write.join(' ')}: ${JSON.stringify(r)}`).toBe('STORE_UNREADABLE');
      expect(r.error?.message, write.join(' ')).toMatch(/Refusing to (rename|copy) '\S+' while git tracks a file of the project store only under a path that is not its own/);
      expect(r.error?.message, write.join(' ')).toContain('Nothing was written.');
      expect([listText(), mapText(), entryFiles()], write.join(' ')).toEqual([list, map, entries]);
      refusal = r.error?.message;
    }
    session = await openMcpSession({ cwd: proj, env: env() });
    for (const [tool, args] of [
      ['reverie_rename', { oldKey: 'cmd.deploy', newKey: 'cmd.ship' }], ['reverie_copy', { source: 'cmd.deploy', dest: 'cmd.again' }],
    ] as const) {
      const overMcp = await session.call(tool, args);
      expect(overMcp.isError, tool).toBe(true);
      expect(overMcp.content.map(c => c.text).join('\n'), tool).toContain('only under a path that is not its own');
      expect([listText(), mapText(), entryFiles()], tool).toEqual([list, map, entries]);
    }

    // The way out a refusal prints is the run's: one command, and the file stays.
    const cmds = printed(refusal);
    expect(cmds.length, refusal).toBe(1);
    paste(cmds[0]);
    expect([listText(), mapText()]).toEqual([list, map]);
    const copied = json(['copy', 'cmd.deploy', 'cmd.again']);
    expect(copied.result?.flagged).toEqual(['cmd.again']);
    expect(json(['run', 'cmd.again']).error?.message).toBe(PLAIN_ASK);
    expect(ran('deployed')).toBe(false);
    ok(['rename', 'cmd.deploy', 'cmd.ship']);
    expect(json(['run', 'cmd.ship']).error?.message).toBe(PLAIN_ASK);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('a store two levels down that git tracks under two spellings of a directory above it (Pkg/.reverie/_confirm.json merged beside pkg/.reverie): Reverie says it cannot tell which is the store\'s, in the checkout and in a fresh clone, where the disk lists the other; in each, the pair that keeps the path whose printed `git show` is the list brings it back', () => {
    const top = path.join(root, 'proj');
    seedProject(path.join(top, 'pkg'));
    commitAll(top);
    const before = listText();
    branchAdding('Pkg/.reverie/_confirm.json', '{}\n', top);
    ok(['set', 'cmd.more', 'true']);
    git(['add', '-A'], { cwd: top });
    git(['commit', '-qm', 'main moves on'], { cwd: top });
    git(['merge', '-q', '--no-edit', 'other'], { cwd: top });
    const clone = path.join(root, 'clone');
    git(['clone', '-q', top, clone], { cwd: root });
    // The checkout lists `pkg` and holds the branch's text; the clone lists `Pkg` and holds the list.
    expect(fs.readdirSync(top)).toContain('pkg');
    expect(fs.readdirSync(clone)).toContain('Pkg');
    expect(listText()).toBe('{}\n');
    expect(fs.readFileSync(path.join(clone, 'pkg', '.reverie', '_confirm.json'), 'utf8')).toBe(before);

    for (const [at, bareInGit] of [[top, before], [clone, '{}\n']] as const) {
      proj = path.join(at, 'pkg');
      const run = json(['run', 'cmd.test']);
      expect(run.error?.code, at).toBe('REQUIRES_CONFIRMATION');
      expect(run.error?.message, at).toMatch(SECOND);
      expect(ran('tested')).toBe(false);
      // No order to go by: the path git prints bare from the store, which the pair printed first keeps, is the list in the checkout and the branch's file in the clone.
      expect(pasted(printed(run.error?.message)[0]), at).toBe(bareInGit);
      keepTheOneHolding(before, run.error?.message);
      expect(listText(), at).toBe(before);
      expect(git(['ls-files'], { cwd: at }).split('\n').filter(f => /_confirm\.json$/i.test(f)), at).toEqual(['pkg/.reverie/_confirm.json']);
      expect(json(['run', 'cmd.deploy']).error?.message, at).toBe(PLAIN_ASK);
      expect(ran('deployed')).toBe(false);
      ok(['run', 'cmd.test']);
      expect(ran('tested')).toBe(true);
    }
  }, SLOW_TEST_MS);

  // The confirmation pass on #351: past two paths the commands were printed
  // with `<path>` in them, and failed when pasted. Each is now printed with
  // its paths, a pair for each path kept.
  /** A path tracked in git alone, from the top, holding `text`: no checkout writes it. */
  function trackOnly(file: string, text: string, top = proj): void {
    const blob = git(['hash-object', '-w', '--stdin'], { cwd: top, input: text });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { cwd: top });
  }
  const THREE = /git tracks 3 paths that are one file on this disk/;

  it.skipIf(!FOLDS)('three tracked paths that are the list of a store git ignores, none of them the store\'s own: each printed pair, pasted, leaves git tracking the one path it keeps and the list holding that path\'s text; the run then asks for that one path, and its printed command ends that', () => {
    const texts: Record<string, string> = {
      '.Reverie/_confirm.json': '{"a.one": true}\n',
      '.REVERIE/_confirm.json': '{"a.two": true}\n',
      '.rEVERIE/_confirm.json': '{"a.three": true}\n',
    };
    for (let keep = 0; keep < 3; keep++) {
      seedProject(path.join(root, `proj${keep}`));
      fs.writeFileSync(path.join(proj, '.gitignore'), '.reverie/\n');
      commitAll();
      for (const [file, text] of Object.entries(texts)) trackOnly(file, text);
      git(['commit', '-qm', 'three spellings']);

      const run = json(['run', 'cmd.test']);
      expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
      expect(run.error?.message).toMatch(THREE);
      expect(run.error?.message).not.toContain('<');
      expect(ran('tested')).toBe(false);
      const cmds = printed(run.error?.message);
      expect(cmds.length, run.error?.message).toBe(9);
      for (const show of cmds.slice(0, 3)) expect(Object.values(texts)).toContain(pasted(show));
      const [rmCached, checkout] = cmds.slice(3 + keep * 2, 5 + keep * 2);
      expect(rmCached).toContain(' rm --cached -- ');
      const kept = / checkout -- \.\.\/(\S+)$/.exec(checkout)?.[1];
      expect(kept, checkout).toBeDefined();
      paste(rmCached);
      paste(checkout);
      expect(git(['ls-files']).split('\n').filter(f => /_confirm\.json$/i.test(f)), checkout).toEqual([kept!]);
      expect(listText(), checkout).toBe(texts[kept!]);

      // One path is left, and it is not the list's own: the run says so, with the one command that takes it out of git.
      const next = json(['run', 'cmd.test']);
      expect(next.error?.message, checkout).toMatch(FOREIGN);
      expect(ran('tested')).toBe(false);
      for (const cmd of printed(next.error?.message)) paste(cmd);
      expect(git(['ls-files']).split('\n').filter(f => /_confirm\.json$/i.test(f)), checkout).toEqual([]);
      expect(listText(), checkout).toBe(texts[kept!]);
      ok(['run', 'cmd.test']);
      expect(ran('tested')).toBe(true);
    }
  }, SLOW_TEST_MS * 2);

  it.skipIf(!FOLDS)('three tracked paths for the list of a store two levels down, two of them through a directory named .reverie: Reverie says it cannot tell, and the pair that keeps the path whose printed `git show` is the list brings it back and leaves git that one path', () => {
    const top = path.join(root, 'proj');
    seedProject(path.join(top, 'pkg'));
    commitAll(top);
    const before = listText();
    trackOnly('Pkg/.reverie/_confirm.json', '{}\n', top);
    trackOnly('pkg/.Reverie/_confirm.json', '{"a.b": true}\n', top);
    git(['commit', '-qm', 'two more paths'], { cwd: top });
    expect(listText()).toBe(before);

    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(THREE);
    expect(run.error?.message).not.toContain('<');
    expect(ran('tested')).toBe(false);
    keepTheOneHolding(before, run.error?.message, proj, 3);
    expect(listText()).toBe(before);
    expect(git(['ls-files'], { cwd: top }).split('\n').filter(f => /_confirm\.json$/i.test(f))).toEqual(['pkg/.reverie/_confirm.json']);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
    expect(ran('deployed')).toBe(false);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('six tracked paths that are the one list: a `git show` and a pair are printed for five of them, the sixth is counted, and a printed pair still takes every other path out of git, the sixth too', () => {
    seedProject();
    fs.writeFileSync(path.join(proj, '.gitignore'), '.reverie/\n');
    commitAll();
    const dirs = ['.Reverie', '.REVERIE', '.rEVERIE', '.reVERIE', '.revERIE', '.reveRIE'];
    for (const dir of dirs) trackOnly(`${dir}/_confirm.json`, `${JSON.stringify({ [dir]: true })}\n`);
    git(['commit', '-qm', 'six spellings']);

    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('git tracks 6 paths that are one file on this disk');
    expect(run.error?.message).toContain('and the other 1 the same way');
    expect(run.error?.message).toContain('or the same with one of the other 1 kept');
    expect(run.error?.message).not.toContain('<');
    const cmds = printed(run.error?.message);
    expect(cmds.length, run.error?.message).toBe(15);
    const [rmCached, checkout] = cmds.slice(13);
    const kept = / checkout -- \.\.\/(\S+)$/.exec(checkout)?.[1];
    expect(kept, checkout).toBeDefined();
    paste(rmCached);
    paste(checkout);
    expect(git(['ls-files']).split('\n').filter(f => /_confirm\.json$/i.test(f))).toEqual([kept!]);
    expect(JSON.parse(listText())).toEqual({ [path.dirname(kept!)]: true });
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('a store git ignores, and a merged branch that adds .Reverie/_confirm.json: git writes its text over the list, which no path of the store\'s own is tracked to tell, and the flagged entry does not run unasked', async () => {
    seedProject();
    fs.writeFileSync(path.join(proj, '.gitignore'), '.reverie/\n');
    commitAll();
    branchAdding('.Reverie/_confirm.json', '{}\n');
    fs.writeFileSync(path.join(proj, 'more.txt'), 'x\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'main moves on']);
    git(['merge', '-q', '--no-edit', 'other']);
    expect(listText()).toBe('{}\n');
    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toMatch(FOREIGN);
    expect(ran('deployed')).toBe(false);
    expect(await mcpRun('cmd.deploy')).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);
});
