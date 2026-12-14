// #305 F155, F156: on a disk that folds names, git replaced or deleted a
// store's confirmation list, and every entry it flagged ran unasked.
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

const PLAIN_ASK = 'Entry requires confirmation. Re-run with --yes to execute.';
const SECOND = /git tracks 2 paths that are one file on this disk/;
const MISSING = /git tracks the confirmation list .* and this disk has none/;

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

/** Each `git …` command a refusal prints, in order. */
function printed(message: string | undefined): string[] {
  return [...(message ?? '').matchAll(/`(git [^`]+)`/g)].map(m => m[1]);
}

/** Paste a printed command into bash (a spelling printed as $'…' is bash's and zsh's form), from `cwd`. */
function paste(cmd: string, cwd = proj): void {
  const r = spawnSync('bash', ['-c', cmd], { cwd, env: env() });
  expect(r.status, `${cmd}: ${r.stderr.toString()}`).toBe(0);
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

  it('the rm --cached the refusal prints, pasted, takes the list out of git: no list is tracked or kept, and the entry runs', () => {
    fs.rmSync(listPath());
    const [, rmCached] = printed(json(['run', 'cmd.deploy']).error?.message);
    paste(rmCached);
    expect(git(['ls-files', '--', '.reverie/_confirm.json'])).toBe('');
    ok(['run', 'cmd.deploy']);
    expect(ran('deployed')).toBe(true);
  }, SLOW_TEST_MS);

  it('git add -A with the list gone stages its removal, as the printed rm --cached does: git tracks no list from then on, and the entry runs (the index is what is read)', () => {
    fs.rmSync(listPath());
    expect(json(['run', 'cmd.deploy']).error?.message).toMatch(MISSING);
    git(['add', '-A']);
    expect(git(['ls-files', '--', '.reverie/_confirm.json'])).toBe('');
    ok(['run', 'cmd.deploy']);
    expect(ran('deployed')).toBe(true);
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

  it('with the list gone, a plain set and a copy write their one entry file and every other write is refused, on the CLI and over MCP: none makes a new list, and the flagged entry still does not run unasked after any of them', async () => {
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
    // One entry file and no list: the writes that go on. Neither carries a flag in any state.
    ok(['set', 'k.plain', 'v']);
    stillAsks('set');
    ok(['copy', 'cmd.test', 'cmd.copy']);
    stillAsks('copy');
    for (const write of [
      ['confirm', 'set', 'cmd.test'], ['set', 'k.flagged', 'v', '--confirm'], ['set', 'k.aliased', 'v', '-a', 'ka'], ['alias', 'set', 'd', 'cmd.deploy'],
      ['rm', 'cmd.test', '-f'], ['rename', 'cmd.test', 'cmd.moved'],
      ['data', 'reset', 'confirm', '-f'], ['data', 'reset', 'aliases', '-f'], ['data', 'reset', 'all', '-f'],
      ['data', 'import', 'confirm', exported, '--merge', '-f'],
    ]) {
      const r = json(write);
      expect(r.error?.code, `${write.join(' ')}: ${JSON.stringify(r)}`).toBe('STORE_UNREADABLE');
      expect(r.error?.message, write.join(' ')).toContain('Refusing to write to a store whose confirmation list is missing');
      expect(r.error?.message, write.join(' ')).toContain('is not on this disk, and git tracks it');
      stillAsks(write.join(' '));
    }
    // Nothing of a refused write landed: not the value of a set that also names an alias or a flag.
    const entries = (): string[] => fs.readdirSync(storeDir()).filter(f => !f.startsWith('_') && !f.startsWith('.')).sort();
    const kept = ['cmd.copy.json', 'cmd.deploy.json', 'cmd.test.json', 'k.plain.json'];
    expect(entries()).toEqual(kept);
    session = await openMcpSession({ cwd: proj, env: env() });
    // MCP has no tool that sets one flag: an import and a reset are its writes to the list.
    for (const [tool, args] of [
      ['reverie_import', { type: 'confirm', data: { 'cmd.test': true } }], ['reverie_reset', { type: 'confirm' }],
      ['reverie_alias_set', { alias: 'd', key: 'cmd.deploy' }], ['reverie_remove', { key: 'cmd.test' }],
      ['reverie_set', { key: 'k.mcp', value: 'v', alias: 'km' }], ['reverie_rename', { oldKey: 'cmd.test', newKey: 'cmd.moved' }],
    ] as const) {
      const overMcp = await session.call(tool, args);
      expect(overMcp.isError, tool).toBe(true);
      expect(overMcp.content.map(c => c.text).join('\n'), tool).toContain('Refusing to write to a store whose confirmation list is missing');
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

  it('a list git does not track, gone from the disk: nothing is flagged, as it was', () => {
    git(['rm', '-q', '--cached', '.reverie/_confirm.json']);
    git(['commit', '-qm', 'the list untracked']);
    fs.rmSync(listPath());
    ok(['run', 'cmd.deploy']);
    expect(ran('deployed')).toBe(true);
  }, SLOW_TEST_MS);

  it('git is started once, for a run that would otherwise go unasked, and not for --dry, --yes or a run a flag already asks for (a stand-in git on PATH that records each start)', () => {
    const starts = recordingGit();
    expect(json(['run', 'cmd.deploy'], { env: standIn() }).error?.message).toBe(PLAIN_ASK);
    ok(['run', 'cmd.test', '--dry'], { env: standIn() });
    ok(['run', 'cmd.test', '--yes'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    expect(starts()).toBe(0);
    ok(['run', 'cmd.test'], { env: standIn() });
    expect(ran('tested')).toBe(true);
    expect(starts()).toBe(1);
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
    expect(starts()).toBe(1);
  }, SLOW_TEST_MS);

  it('a store with no list yet, in a work tree whose git gives no answer: a plain set goes on, the first flag and an alias are refused and make no list, and the by-hand list the refusal prints lets them through (PATH names an empty directory)', () => {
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
    const byHand = /`(printf [^`]+)`/.exec(refused.error?.message ?? '')?.[1];
    expect(byHand, refused.error?.message).toBeDefined();
    paste(byHand!);
    ok(['alias', 'set', 't', 'cmd.test'], noGit);
    expect(json(['confirm', 'set', 'cmd.test'], noGit).ok).toBe(true);
    // With a list there git is not asked for a write: not by the look before a write of two parts either.
    ok(['set', 'k.aliased', 'v', '-a', 'ka'], noGit);
    ok(['rename', 'k.aliased', 'k.moved'], noGit);
    ok(['alias', 'remove', 't'], noGit);
    expect(JSON.parse(listText())).toEqual({ 'cmd.test': true });
  }, SLOW_TEST_MS);

  it('a store with no list yet, where git answers and tracks none, and one outside a work tree: the first flag makes the list (a stand-in git on PATH that records each start)', () => {
    const starts = recordingGit();
    for (const [where, inWorkTree] of [['tracked-none', true], ['plain', false]] as const) {
      proj = path.join(root, where);
      fs.mkdirSync(storeDir(), { recursive: true });
      if (inWorkTree) git(['init', '-q', '-b', 'main']);
      const before = starts();
      ok(['set', 'cmd.test', 'true'], { env: standIn() });
      expect(json(['confirm', 'set', 'cmd.test'], { env: standIn() }).ok, where).toBe(true);
      expect(JSON.parse(listText()), where).toEqual({ 'cmd.test': true });
      expect(starts() - before, where).toBe(inWorkTree ? 1 : 0);
    }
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

  it.each(MERGED)('a branch that adds %s, merged into a project at %s: no conflict, and the flagged entry does not run unasked; where the disk folds the two, the printed commands bring the list back', async (added, where) => {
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

    const [rmCached, checkout] = printed(run.error?.message);
    expect(rmCached).toContain('rm --cached --');
    expect(checkout).toContain('checkout --');
    paste(rmCached);
    paste(checkout);
    expect(listText()).toBe(before);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('F152 after its rename: .reverie/_Confirm.json merged, and the listed file renamed to _confirm.json as that message says: the flagged entry still does not run unasked, and the printed commands bring the list back', () => {
    seedProject();
    commitAll();
    const before = listText();
    const folds = fs.existsSync(path.join(storeDir(), '_Confirm.json'));
    branchAdding('.reverie/_Confirm.json', '{}\n');
    git(['merge', '-q', '--no-edit', 'other']);
    if (!folds) return; // two files, the store's own untouched: ledger-f152.test.ts holds that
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

  it.each([
    ['the list\'s name with a ligature', `.reverie/_con${FI}rm.json`, '.'],
    ['a directory above the store with a long s', `package${LONG_S}/app/.reverie/_confirm.json`, 'packages/app'],
  ])('a spelling git does not fold itself (%s), written by a forced checkout: the flagged entry does not run unasked on that branch, nor back on main', (_what, added, where) => {
    const top = path.join(root, 'proj');
    seedProject(path.join(top, where));
    commitAll(top);
    const before = listText();
    if (!fs.existsSync(path.join(top, added))) return; // this disk keeps the two apart: the checkout writes a second file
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

  it('a repository that tracks the list under one spelling only, another than the disk\'s (.Reverie/_confirm.json): one path, no finding, and the entry with no flag runs', () => {
    seedProject();
    if (!fs.existsSync(path.join(proj, '.Reverie'))) return; // on a disk that keeps them apart that path is no file of the store
    git(['init', '-q', '-b', 'main']);
    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '.reverie/_confirm.json'])},.Reverie/_confirm.json`]);
    git(['commit', '-qm', 'the list, spelled the other way']);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
    expect(json(['run', 'cmd.deploy']).error?.message).toBe(PLAIN_ASK);
    // Gone from the disk, it is the tracked list all the same.
    fs.rmSync(listPath());
    expect(json(['run', 'cmd.test']).error?.message).toMatch(MISSING);
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);
});
