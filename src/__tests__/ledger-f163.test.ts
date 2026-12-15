// #305 F163: a confirmation list or an alias map of no bytes, or of white
// space only, was read as one that holds nothing.
//
// A project flags `cmd.deploy`. Its `_confirm.json` is then cut to no bytes
// (a write by another program cut short, a `>` whose command failed, a full
// disk), and `rvr run cmd.deploy` ran with no question and no warning, in
// 1.3.0 and until now. The same file for the alias map let a name it held
// run the other store's entry of that name (F160's harm, by its nearest
// neighbour).
//
// The store never writes such a file: a list or a map with nothing in it is
// `{}`, written by a rename over the old one. So an empty file is not one of
// the store's (F128's reason), and it is reported like any other file that
// is not a valid store file (owner decision 2026-12-14): every run asks
// while a list is one, a run that reads an alias map asks while that map is
// one, and a write that would replace the file is refused. `{}` is still a
// list that flags nothing, and a file that is not there is still an empty
// one outside a git work tree.
//
// The rows spawn the built CLI and MCP server (`bun run build` first); each
// has a private HOME, RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
/** Files the store took for an empty list or map. */
const BLANKS: [string, string][] = [['no bytes', ''], ['one newline', '\n'], ['spaces and a tab', ' \t \n'], ['a byte order mark alone', '﻿']];

let root: string;
let proj: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: path.join(root, 'data'), NO_COLOR: '1', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd: string = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[], cwd?: string): void {
  const r = rvr(args, cwd);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

function json(args: string[], cwd?: string): Envelope {
  return JSON.parse(rvr(['--json', ...args], cwd).stdout) as Envelope;
}

const haveGit = Bun.which('git') !== null;
const GIT_WHO = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
/** git in the project; `mayFail` for a merge that is meant to conflict. */
function git(args: string[], mayFail = false): string {
  const r = spawnSync('git', args, { cwd: proj, env: { ...env(), ...GIT_WHO } });
  if (!mayFail) expect(r.status, `git ${args.join(' ')}: ${r.stderr.toString()}`).toBe(0);
  return r.stdout.toString() + r.stderr.toString();
}
/** The global alias map's reason for a run that reads no other map (the review of #354, 1.2). */
const ALONE = 'the global alias map cannot be read, so the gate cannot see whether a name is an alias there of an entry that requires confirmation';
const sentence = (reason: string): string => `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`;

const list = () => path.join(proj, '.reverie', '_confirm.json');
const aliasMap = () => path.join(proj, '.reverie', '_aliases.json');
const globalFile = (name: string) => path.join(root, 'data', 'store', name);
const mark = (which: string) => path.join(root, `${which}.mark`);
/** Did the command of that entry run? Each leaves a file, which this takes away. */
function ran(which: 'deployed' | 'tested' | 'global' | 'gdep' | 'y' | 'mine' | 'o'): boolean {
  const there = fs.existsSync(mark(which));
  fs.rmSync(mark(which), { force: true });
  return there;
}

beforeAll(() => { assertDistHonorsDataDir(); });
/**
 * A project whose `cmd.deploy` is flagged and reached by the alias `d`, and
 * whose `cmd.test` is not flagged; a global entry `d`, not flagged, and a
 * global `g.dep`, flagged.
 */
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f163-')));
  proj = path.join(root, 'proj');
  for (const d of [path.join(root, 'home'), path.join(root, 'data'), path.join(proj, '.reverie')]) fs.mkdirSync(d, { recursive: true });
  ok(['set', 'cmd.deploy', `touch ${mark('deployed')}`, '--confirm']);
  ok(['set', 'cmd.test', `touch ${mark('tested')}`]);
  ok(['alias', 'set', 'd', 'cmd.deploy']);
  ok(['set', '-G', 'd', `touch ${mark('global')}`], root);
  ok(['set', '-G', 'g.dep', `touch ${mark('gdep')}`, '--confirm'], root);
});
afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('F163: a confirmation list that is an empty file', () => {
  it.each(BLANKS)('the project\'s list holding %s: the entry it flagged asks and does not run, and so does every other run; --yes runs; the warning says the file is empty', (_what, text) => {
    expect(json(['run', 'cmd.deploy']).error?.code).toBe('REQUIRES_CONFIRMATION');
    fs.writeFileSync(list(), text);

    const flagged = json(['run', 'cmd.deploy']);
    expect(flagged.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);
    // While a list cannot be read every run asks: any entry may have been in it.
    const other = json(['run', 'cmd.test']);
    expect(other.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);
    const said = rvr(['run', 'cmd.deploy']).all;
    expect(said).toContain('.reverie/_confirm.json is an empty file, which is not a valid store file');
    expect(said).toContain('every entry is treated as requiring confirmation to run');
    ok(['run', 'cmd.deploy', '--yes']);
    expect(ran('deployed')).toBe(true);
    // Reads go on, and say so.
    const read = rvr(['get', 'cmd.test', '-p']);
    expect(read.status).toBe(0);
    expect(read.all).toContain('is an empty file');
  }, SLOW_TEST_MS);

  it('the way out its message prints, pasted, ends it; the list put back as it was, its flag asks again', () => {
    const good = fs.readFileSync(list(), 'utf8');
    fs.writeFileSync(list(), '');
    const said = rvr(['run', 'cmd.test']).all;
    expect(said).toContain('Restore .reverie/_confirm.json from version control or a backup copy of it');
    const printed = /If this store has no flag to keep, a list that holds none ends this: `(printf '\{\}\\n' > \.reverie\/_confirm\.json)`\./.exec(said);
    expect(printed, said).not.toBeNull();
    // It names no way that keeps a line of a file that has none.
    expect(said).not.toContain('keeping every');
    const pasted = spawnSync('bash', ['-c', printed![1]], { cwd: proj });
    expect(pasted.status).toBe(0);
    expect(fs.readFileSync(list(), 'utf8')).toBe('{}\n');
    // `{}` is a list that flags nothing: nothing asks, and nothing warns.
    const plain = rvr(['run', 'cmd.test']);
    expect(plain.status).toBe(0);
    expect(plain.all).not.toContain('_confirm.json');
    expect(ran('tested')).toBe(true);
    ok(['run', 'cmd.deploy']);
    expect(ran('deployed')).toBe(true);

    fs.writeFileSync(list(), good);
    const again = json(['run', 'cmd.deploy']);
    expect(again.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it('a write that would replace it is refused and leaves it as it is; a plain set goes on', () => {
    fs.writeFileSync(list(), '');
    const flag = json(['confirm', 'set', 'cmd.test']);
    expect(flag.error?.code).toBe('STORE_UNREADABLE');
    // Nothing in an empty file to discard, and the message does not say there is.
    expect(flag.error?.message).toContain('Refusing to write the confirmation list: .reverie/_confirm.json is an empty file, which is not a valid store file. Nothing was written.');
    expect(flag.error?.message).not.toContain('would discard');
    const withFlag = json(['set', 'k.flag', 'v', '--confirm']);
    expect(withFlag.error?.code).toBe('STORE_UNREADABLE');
    expect(fs.existsSync(path.join(proj, '.reverie', 'k.flag.json'))).toBe(false);
    expect(fs.readFileSync(list(), 'utf8')).toBe('');
    // One entry file, and no list written: as for any list that cannot be read.
    ok(['set', 'k.plain', 'v']);
    expect(fs.readFileSync(list(), 'utf8')).toBe('');
  }, SLOW_TEST_MS);

  it('the global store\'s list of no bytes: a global entry it flagged asks from a project and from outside one, and a project run asks too', () => {
    expect(json(['run', '-G', 'g.dep']).error?.code).toBe('REQUIRES_CONFIRMATION');
    fs.writeFileSync(globalFile('_confirm.json'), '');
    expect(json(['run', '-G', 'g.dep']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('gdep')).toBe(false);
    expect(json(['run', 'g.dep'], root).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('gdep')).toBe(false);
    // A flag in either store's list gates a project run.
    expect(json(['run', 'cmd.test']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);

  it('lint fails and names it, with the same way out', () => {
    fs.writeFileSync(list(), '');
    const lint = rvr(['lint']);
    expect(lint.status).toBe(1);
    expect(lint.all).toContain('.reverie/_confirm.json is an empty file, which is not a valid store file');
    expect(lint.all).toContain("`printf '{}\\n' > .reverie/_confirm.json`");
  }, SLOW_TEST_MS);

  it('the front page names it, with the same way out; with the global list empty too, it prints one command for each', () => {
    fs.writeFileSync(list(), '');
    const page = rvr(['context', '-p']);
    expect(page.status).toBe(0);
    expect(page.all).toContain('.reverie/_confirm.json is an empty file, which is not a valid store file');
    expect(page.all).toContain("Restore it from version control or a backup copy of it (not a `data export` file: that is no list, and the store refuses it too). If this store has no flag to keep, a list that holds none ends this: `printf '{}\\n' > .reverie/_confirm.json`.");
    expect(page.all).not.toContain('keeping every');

    fs.writeFileSync(globalFile('_confirm.json'), '');
    const both = rvr(['context', '-p']).all;
    const printed = [...both.matchAll(/`(printf '\{\}\\n' > [^`]+)`/g)].map(m => m[1]);
    expect(printed, both).toHaveLength(2);
    for (const command of printed) expect(spawnSync('bash', ['-c', command], { cwd: proj }).status).toBe(0);
    expect(fs.readFileSync(list(), 'utf8')).toBe('{}\n');
    expect(fs.readFileSync(globalFile('_confirm.json'), 'utf8')).toBe('{}\n');
    const after = rvr(['context', '-p']);
    expect(after.all).not.toContain('cannot be read');
  }, SLOW_TEST_MS);

  it('over MCP: reverie_run of the entry it flagged asks and does not run, on a server that had read the list and on a new one', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    const call = async (tool: string, args: Record<string, unknown>) => {
      const r = await session!.call(tool, args);
      return { isError: r.isError, text: r.content.map(c => c.text).join('\n') };
    };
    expect((await call('reverie_run', { key: 'cmd.deploy' })).text).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);
    fs.writeFileSync(list(), '');
    const live = await call('reverie_run', { key: 'cmd.deploy' });
    expect(live.text).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);
    const other = await call('reverie_run', { key: 'cmd.test' });
    expect(other.text).toContain('confirm_token');
    expect(ran('tested')).toBe(false);
    session.close();
    session = await openMcpSession({ cwd: proj, env: env() });
    const fresh = await call('reverie_run', { key: 'cmd.deploy' });
    expect(fresh.text).toContain('confirm_token');
    expect(fresh.text).toContain('is an empty file');
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);
});

describe('F163: an alias map that is an empty file', () => {
  it.each(BLANKS)('the project\'s map holding %s: a run by a name it held asks and runs neither entry, and so does a run of another name; -G goes on; a copy by the name and an alias set are refused; the reset its message prints ends it', (_what, text) => {
    fs.writeFileSync(aliasMap(), text);
    const run = json(['run', 'd']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain("the project's alias map cannot be read");
    expect(run.error?.message).toContain('.reverie/_aliases.json is an empty file, which is not a valid store file');
    expect(ran('global')).toBe(false);
    expect(ran('deployed')).toBe(false);
    expect(json(['run', 'cmd.test']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);
    ok(['run', '-G', 'd']);
    expect(ran('global')).toBe(true);

    const copy = json(['copy', 'd', 'c.x']);
    expect(copy.error?.code).toBe('STORE_UNREADABLE');
    expect(fs.existsSync(path.join(proj, '.reverie', 'c.x.json'))).toBe(false);
    const set = json(['alias', 'set', 'e', 'cmd.test']);
    expect(set.error?.code).toBe('STORE_UNREADABLE');
    expect(set.error?.message).not.toContain('would discard');
    expect(fs.readFileSync(aliasMap(), 'utf8')).toBe(text);

    const printed = /or remove it: `\S+ (data reset aliases)`, which empties it \(it asks first; where there is no terminal to answer at, add `(--force)`\)/.exec(copy.error?.message ?? '');
    expect(printed, copy.error?.message).not.toBeNull();
    ok([...printed![1].split(' '), printed![2]]);
    expect(fs.readFileSync(aliasMap(), 'utf8').trim()).toBe('{}');
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it('the global store\'s map of no bytes: a run in a project asks, as for a global map that does not parse; so do -G and a run outside the project, for the map itself (the review of #354, 1.2); --yes runs', () => {
    fs.writeFileSync(globalFile('_aliases.json'), '');
    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('the global alias map cannot be read, so the gate cannot see whether a project alias stands in front of a global alias');
    expect(ran('tested')).toBe(false);
    for (const [args, cwd] of [[['run', '-G', 'd'], proj], [['run', 'd'], root]] as const) {
      const alone = json([...args], cwd);
      expect(alone.error?.code).toBe('REQUIRES_CONFIRMATION');
      expect(alone.error?.message).toContain(ALONE);
      expect(alone.error?.message).toContain('is an empty file, which is not a valid store file');
      expect(ran('global')).toBe(false);
    }
    ok(['run', '-G', 'd', '--yes']);
    expect(ran('global')).toBe(true);
  }, SLOW_TEST_MS);

  it('over MCP: reverie_run by a name it held asks and runs neither entry', async () => {
    fs.writeFileSync(aliasMap(), '');
    session = await openMcpSession({ cwd: proj, env: env() });
    const r = await session.call('reverie_run', { key: 'd' });
    const text = r.content.map(c => c.text).join('\n');
    expect(text).toContain('confirm_token');
    expect(text).toContain("The project's alias map cannot be read");
    expect(ran('global')).toBe(false);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);
});

describe('F163: what is still a list or a map that holds nothing', () => {
  it.each([['{}', '{}'], ['{} and a newline', '{}\n'], ['{ } spread over lines', '{\n}\n']])('a list and a map holding %s: nothing asks and nothing warns', (_what, text) => {
    fs.writeFileSync(list(), text);
    fs.writeFileSync(aliasMap(), text);
    for (const key of ['cmd.test', 'cmd.deploy']) {
      const r = rvr(['run', key]);
      expect(r.status, r.all).toBe(0);
      expect(r.all).not.toContain('warning');
    }
    expect(ran('tested')).toBe(true);
    expect(ran('deployed')).toBe(true);
    expect(rvr(['lint']).all).not.toContain('_confirm.json');
  }, SLOW_TEST_MS);

  it('outside a git work tree, a list and a map that are not there: nothing asks, as before', () => {
    fs.rmSync(list());
    fs.rmSync(aliasMap());
    const r = rvr(['run', 'cmd.test']);
    expect(r.status, r.all).toBe(0);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);
});

/**
 * The review of #354, 1.2 (owner decision 2026-12-14: "Fix in #354"). A run
 * that reads only the global alias map (-G, MCP scope "global", a run outside
 * a project) went on, with a warning, while that map could not be read. The
 * global store of a user of 1.3.0 can hold an alias and an entry of one name;
 * with the map not read the name was the entry, and it ran unasked where the
 * alias led to a flagged entry. Every run asks now while an alias map it
 * reads cannot be read.
 */
describe('F163, the review 1.2: the global alias map cannot be read and the run reads no other', () => {
  const CONFLICT = '<<<<<<< ours\n{"y":"g.dep"}\n=======\n{}\n>>>>>>> theirs\n';
  /** The global store holds the entry `y` and, as 1.3.0 could leave it, an alias `y` of the flagged `g.dep`. */
  beforeEach(() => {
    ok(['set', '-G', 'y', `touch ${mark('y')}`], root);
    fs.writeFileSync(globalFile('_aliases.json'), '{"y": "g.dep"}\n');
    const healthy = json(['run', 'y'], root);
    expect(healthy.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(healthy.error?.message).not.toContain('alias map');
    expect(ran('y') || ran('gdep')).toBe(false);
  });

  it.each([['no bytes', ''], ['text that is not JSON', '{'], ['the markers of a merge conflict', CONFLICT]])('holding %s: a run by the name asks and runs neither entry, outside a project and with -G in one; so does a run of another name; a copy with -G is refused; --yes runs', (_what, text) => {
    fs.writeFileSync(globalFile('_aliases.json'), text);
    for (const [args, cwd] of [[['run', 'y'], root], [['run', '-G', 'y'], proj], [['run', '-G', 'd'], proj], [['run', 'd'], root]] as const) {
      const run = json([...args], cwd);
      expect(run.error?.code, args.join(' ')).toBe('REQUIRES_CONFIRMATION');
      expect(run.error?.message).toContain(ALONE);
      expect(ran('y') || ran('gdep') || ran('global')).toBe(false);
    }
    // In a project without -G the reason is #303's, as before.
    const inProject = json(['run', 'cmd.test']);
    expect(inProject.error?.message).toContain('whether a project alias stands in front of a global alias');
    expect(ran('tested')).toBe(false);

    const copy = json(['copy', '-G', 'd', 'd.copy']);
    expect(copy.error?.code).toBe('STORE_UNREADABLE');
    expect(fs.existsSync(globalFile('d.copy.json'))).toBe(false);

    ok(['run', 'd', '--yes'], root);
    expect(ran('global')).toBe(true);
  }, SLOW_TEST_MS);

  it('the way out its message prints, typed as printed where there is no terminal, ends it', () => {
    fs.writeFileSync(globalFile('_aliases.json'), '{');
    const asked = rvr(['run', 'd'], root);
    expect(asked.status).toBe(1);
    expect(asked.all).toContain(ALONE);
    const printed = /or remove it: `\S+ (data reset aliases -G)`, which empties it \(it asks first; where there is no terminal to answer at, add `(--force)`\)/.exec(asked.all);
    expect(printed, asked.all).not.toBeNull();
    ok([...printed![1].split(' '), printed![2]], root);
    expect(fs.readFileSync(globalFile('_aliases.json'), 'utf8').trim()).toBe('{}');
    ok(['run', 'd'], root);
    expect(ran('global')).toBe(true);
  }, SLOW_TEST_MS);

  it('over MCP: reverie_run with scope "global" asks and runs neither entry, on a server that had read the map and on a new one', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    const text = async (): Promise<string> => (await session!.call('reverie_run', { key: 'y', scope: 'global' })).content.map(c => c.text).join('\n');
    expect(await text()).toContain('confirm_token');
    expect(await text()).not.toContain('alias map');
    fs.writeFileSync(globalFile('_aliases.json'), '');
    for (const fresh of [false, true]) {
      if (fresh) {
        session.close();
        session = await openMcpSession({ cwd: proj, env: env() });
      }
      const asked = await text();
      expect(asked).toContain('confirm_token');
      expect(asked).toContain(sentence(ALONE));
      expect(ran('y') || ran('gdep')).toBe(false);
    }
  }, SLOW_TEST_MS);

  it.skipIf(!haveGit)('git is still asked, as before this rule, and what it shows is named first: a project store git tracks that its rules ignore', () => {
    git(['init', '-q']);
    git(['add', '-f', '.reverie']);
    git(['commit', '-qm', 'base']);
    fs.writeFileSync(path.join(proj, '.gitignore'), '.reverie/\n');
    fs.writeFileSync(globalFile('_aliases.json'), '{');
    const IGNORED = 'git tracks 4 files of the store .reverie that its own rules ignore';
    const run = json(['run', '-G', 'd']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    const message = run.error?.message ?? '';
    expect(message).toContain(`Entry requires confirmation: ${IGNORED}`);
    expect(message).toContain(ALONE);
    expect(message.indexOf(IGNORED)).toBeLessThan(message.indexOf(ALONE));
    expect(ran('global')).toBe(false);
  }, SLOW_TEST_MS);
});

/**
 * The review of #354, 1.1. `resolve` had its own copy of the line F163
 * changed: a side of a conflict that is an empty file was merged as a list,
 * or a map, that holds nothing. The merge then dropped every flag the file
 * held before it was cut, said it kept them all, and ended the asking.
 */
describe('F163, the review 1.1: resolve and a side that is an empty file', () => {
  /** `main` flags cmd.mine and `other` flags cmd.o, each in its own commit; then `cut` is committed on main and `other` merged. */
  function conflictWith(cut: () => void): void {
    git(['init', '-q', '-b', 'main']);
    git(['add', '-A']);
    git(['commit', '-qm', 'one']);
    git(['checkout', '-q', '-b', 'other']);
    ok(['set', 'cmd.o', `touch ${mark('o')}`, '--confirm']);
    ok(['alias', 'set', 't', 'cmd.test']);
    git(['add', '-A']);
    git(['commit', '-qm', 'other']);
    git(['checkout', '-q', 'main']);
    ok(['set', 'cmd.mine', `touch ${mark('mine')}`, '--confirm']);
    git(['add', '-A']);
    git(['commit', '-qm', 'main']);
    cut();
    git(['commit', '-qam', 'cut']);
    expect(git(['merge', 'other'], true)).toContain('CONFLICT');
  }

  it.skipIf(!haveGit).each([['resolve', ['resolve', '_confirm']], ['resolve --keep ours', ['resolve', '_confirm', '--keep', 'ours']]])('a merge whose side of the list is the empty file: %s is refused and merges nothing, and the entry that side had flagged still asks', (_what, args) => {
    conflictWith(() => fs.writeFileSync(list(), ''));
    const conflicted = fs.readFileSync(list(), 'utf8');
    expect(conflicted).toContain('<<<<<<<');
    const resolved = json(args);
    expect(resolved.error?.code).toBe('STORE_UNREADABLE');
    expect(resolved.error?.message).toContain("git's stages for it are not two valid store files");
    expect(fs.readFileSync(list(), 'utf8')).toBe(conflicted);
    expect(json(['run', 'cmd.mine']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('mine')).toBe(false);
  }, SLOW_TEST_MS);

  it.skipIf(!haveGit)('a merge whose side of the alias map is the empty file: resolve is refused, and a run by a name that side held asks and runs neither entry', () => {
    conflictWith(() => fs.writeFileSync(aliasMap(), ''));
    const conflicted = fs.readFileSync(aliasMap(), 'utf8');
    expect(conflicted).toContain('<<<<<<<');
    const resolved = json(['resolve', '_aliases']);
    expect(resolved.error?.code).toBe('STORE_UNREADABLE');
    expect(fs.readFileSync(aliasMap(), 'utf8')).toBe(conflicted);
    expect(json(['run', 'd']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('global') || ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('outside a git work tree, markers around a side of no bytes: resolve is refused, and a flagged entry still asks', () => {
    const text = '<<<<<<< ours\n=======\n{"cmd.test": true}\n>>>>>>> theirs\n';
    fs.writeFileSync(list(), text);
    const resolved = json(['resolve', '_confirm']);
    expect(resolved.error?.code).toBe('STORE_UNREADABLE');
    expect(resolved.error?.message).toContain('its conflict markers do not give two valid store files');
    expect(fs.readFileSync(list(), 'utf8')).toBe(text);
    expect(json(['run', 'cmd.deploy']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('a list that is an empty file with no conflict in it: the refusal itself says the file is empty, with the way out, where it said only that there was no conflict and left the file to the warning under it', () => {
    fs.writeFileSync(list(), '');
    const resolved = rvr(['resolve', '_confirm']);
    expect(resolved.status).toBe(1);
    const refusal = resolved.all.split('\n').find(line => line.includes('has no merge conflict to resolve')) ?? '';
    expect(refusal).toContain('.reverie/_confirm.json is an empty file, which is not a valid store file');
    expect(refusal).toContain("`printf '{}\\n' > .reverie/_confirm.json`");
    expect(fs.readFileSync(list(), 'utf8')).toBe('');
  }, SLOW_TEST_MS);
});

/**
 * The review of #354, 1.3. With one list an empty file and the other not
 * valid in another way, the message for the two printed F122's way alone:
 * edit the file by hand, keeping every line, which says nothing for a file
 * that has none. Each list gets its own way now.
 */
describe('F163, the review 1.3: one list an empty file and the other not valid in another way', () => {
  const KEEP = 'edit the file by hand, keeping every `"<key>": true` line in it';
  it.each([
    ['the project\'s list empty, the global one holding a value that is not true', () => { fs.writeFileSync(list(), ''); fs.writeFileSync(globalFile('_confirm.json'), '{"g.dep": false}\n'); }, () => '.reverie/_confirm.json'],
    ['the global list empty, the project\'s holding text that is not JSON', () => { fs.writeFileSync(globalFile('_confirm.json'), ''); fs.writeFileSync(list(), '{'); }, () => globalFile('_confirm.json')],
  ])('%s: the message for the two prints both ways, the printf for the empty one alone; pasted, the empty one is no longer named', (_what, make, emptyPath) => {
    make();
    const command = `\`printf '{}\\n' > ${emptyPath()}\``;
    for (const args of [['run', 'cmd.test'], ['context', '-p']]) {
      const out = rvr(args);
      expect(out.all).toContain('2 store files cannot be read');
      expect(out.all).toContain(KEEP);
      expect(out.all).toContain(`The empty file has no line to keep: if its store has no flag to keep, a list that holds none ends this for it: ${command}.`);
      expect(out.all.split("printf '{}").length - 1).toBe(1);
    }
    expect(ran('tested')).toBe(false);
    const pasted = spawnSync('bash', ['-c', command.slice(1, -1)], { cwd: proj, env: env() });
    expect(pasted.status, pasted.stderr.toString()).toBe(0);
    const after = rvr(['run', 'cmd.test']);
    expect(after.status).toBe(1);
    expect(after.all).not.toContain('is an empty file');
    expect(after.all).not.toContain("printf '{}");
    expect(after.all).toContain(KEEP);
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);
});
