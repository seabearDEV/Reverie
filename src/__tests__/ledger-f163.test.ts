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

const list = () => path.join(proj, '.reverie', '_confirm.json');
const aliasMap = () => path.join(proj, '.reverie', '_aliases.json');
const globalFile = (name: string) => path.join(root, 'data', 'store', name);
const mark = (which: string) => path.join(root, `${which}.mark`);
/** Did the command of that entry run? Each leaves a file, which this takes away. */
function ran(which: 'deployed' | 'tested' | 'global' | 'gdep'): boolean {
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

  it('the global store\'s map of no bytes: a run in a project asks, as for a global map that does not parse; -G and a run outside the project go on', () => {
    fs.writeFileSync(globalFile('_aliases.json'), '');
    const run = json(['run', 'cmd.test']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('the global alias map cannot be read');
    expect(ran('tested')).toBe(false);
    ok(['run', '-G', 'd']);
    expect(ran('global')).toBe(true);
    ok(['run', 'd'], root);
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
