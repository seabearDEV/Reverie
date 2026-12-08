// #305 F138, what #342 left: a store directory that holds nothing, beside the
// data directory's legacy files (`data.json`, or `entries.json`,
// `aliases.json`, `confirm.json`). It was a store that exists, so the legacy
// files were renamed aside unmigrated: the entries were out of the store,
// and an entry only the legacy list flagged ran unasked. 1.3.0 leaves such a
// directory, holding a `_README.md`, when a write fails beside a migration
// that was killed.
//
// The rule (owner, 2026-12-07): refuse, as for a legacy file that cannot be
// read. The global store is not available until the directory is removed;
// nothing is migrated into it, renamed or overwritten.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR; every spawn has a kill timeout.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const KILL_MS = 10_000;
const LEGACY = ['data.json', 'entries.json', 'aliases.json', 'confirm.json'];

let root: string;
let proj: string;
let dataDir: string;
const at = (name: string) => path.join(dataDir, name);
const store = () => at('store');
/** What a flagged entry leaves behind when it runs. */
const ran = () => path.join(root, 'ran');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'DEBUG']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], extraEnv: Record<string, string> = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: { ...env(), ...extraEnv }, input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[]): ReturnType<typeof rvr> {
  const r = rvr(args);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

/** A unified legacy store: the global entry `a.b`, flagged, with an alias, and a flag for the project's `k.v`. */
const unified = (): string => JSON.stringify({ entries: { a: { b: `touch ${ran()}` } }, aliases: { al: 'a.b' }, confirm: { 'a.b': true, 'k.v': true } });
/** The same store as the three files from before it. */
const threeFiles = (): Record<string, string> => ({
  'entries.json': JSON.stringify({ a: { b: `touch ${ran()}` } }),
  'aliases.json': JSON.stringify({ al: 'a.b' }),
  'confirm.json': JSON.stringify({ 'a.b': true, 'k.v': true }),
});

/** The project entry that only the legacy list flags. Written before any legacy file is there: the write would migrate it. */
function projectEntry(): void {
  ok(['set', 'k.v', `touch ${ran()}`]);
  expect(fs.existsSync(store()), 'a project write makes no global store').toBe(false);
}

function writeLegacy(files: Record<string, string>): void {
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(at(name), bytes);
}

const refusal = (files: string[]) =>
  `The global store is not available: the store directory ${store()} holds no entry, alias or flag, and the legacy store beside it (${files.join(', ')} in ${dataDir}) was not migrated. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. Remove ${store()} and run the command again: the legacy store is then migrated, with its flags.`;

function refused(r: ReturnType<typeof rvr>, files: string[], what: string): void {
  expect(r.status, `${what}: ${r.all}`).toBe(1);
  expect(r.stderr, what).toContain(`✗ ${refusal(files)}`);
}

/** Each legacy file as written, none renamed aside, none made, and no backup taken. */
function expectUntouched(files: Record<string, string>, storeHolds: string[]): void {
  for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(bytes);
  expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup'))).toEqual([]);
  expect(fs.readdirSync(dataDir).filter(n => LEGACY.includes(n)).sort()).toEqual(Object.keys(files).sort());
  expect(fs.readdirSync(store()).sort(), 'the store directory is as it was').toEqual([...storeHolds].sort());
  expect(fs.existsSync(at('.backups')), 'no backup').toBe(false);
  expect(fs.existsSync(ran()), 'nothing ran').toBe(false);
}

/** The legacy store migrated whole, each of `names` renamed aside, and both flagged entries asking. */
function expectMigratesOnceRemoved(names: string[]): void {
  fs.rmSync(store(), { recursive: true });
  expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
  expect(JSON.parse(fs.readFileSync(path.join(store(), '_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
  expect(JSON.parse(fs.readFileSync(path.join(store(), '_aliases.json'), 'utf8'))).toEqual({ al: 'a.b' });
  for (const n of names) {
    expect(fs.existsSync(at(n)), `${n} renamed aside`).toBe(false);
    expect(fs.existsSync(at(`${n}.backup`)), `${n}.backup`).toBe(true);
  }
  for (const args of [['run', 'k.v'], ['run', '-G', 'a.b'], ['run', 'al']]) {
    const asked = rvr(args);
    expect(asked.status, `${args.join(' ')}: ${asked.all}`).toBe(1);
    expect(asked.stderr, args.join(' ')).toContain('requires confirmation');
  }
  expect(fs.existsSync(ran())).toBe(false);
}

beforeAll(() => {
  assertDistHonorsDataDir();
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-f138-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(proj, '.reverie'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(dataDir);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F138: a store directory that holds nothing, beside a legacy store', () => {
  it('what 1.3.0 left (a _README.md): the project entry the legacy list flags does not run, in any output mode, and nothing is renamed', async () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(path.join(store(), '_README.md'), 'left by a write that failed\n');
    const files = { 'data.json': unified() };
    writeLegacy(files);

    for (const args of [['run', 'k.v'], ['run', 'k.v', '-y'], ['run', '-G', 'a.b', '-y'], ['run', 'al', '-y'], ['get', '-G'], ['get', 'k.v'], ['set', '-G', 'x', '1'], ['context']]) {
      refused(rvr(args), ['data.json'], args.join(' '));
    }
    for (const args of [['--json', 'run', 'k.v'], ['run', 'k.v', '--json']]) {
      const r = rvr(args);
      expect(r.status, args.join(' ')).toBe(1);
      const answer = JSON.parse(r.stdout) as { ok: boolean; error: { code: string; message: string } };
      expect(answer.ok).toBe(false);
      expect(answer.error.code).toBe('IO');
      expect(answer.error.message).toBe(refusal(['data.json']));
    }
    const byEnv = rvr(['run', 'k.v'], { RVR_OUTPUT: 'json' });
    expect((JSON.parse(byEnv.stdout) as { error: { code: string } }).error.code).toBe('IO');

    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      for (const [tool, args] of [['reverie_run', { key: 'k.v' }], ['reverie_run', { key: 'k.v', scope: 'project', force: true }], ['reverie_run', { key: 'a.b', scope: 'global', force: true }], ['reverie_set', { key: 'x', value: '1', scope: 'global' }]] as [string, Record<string, unknown>][]) {
        const r = await session.call(tool, args);
        expect(r.isError, tool).toBe(true);
        expect(r.content.map(c => c.text).join('\n'), tool).toStartWith(refusal(['data.json']));
      }
      expectUntouched(files, ['_README.md']);

      // Nothing is latched: the same server migrates on its next call once the directory is gone.
      fs.rmSync(store(), { recursive: true });
      const read = await session.call('reverie_get', { key: 'a.b', scope: 'global' });
      expect(read.isError).not.toBe(true);
      expect(read.content[0].text).toContain('touch');
      const run = await session.call('reverie_run', { key: 'k.v' });
      expect(run.content[0].text).toContain('requires confirmation');
      expect(fs.existsSync(ran())).toBe(false);
    } finally {
      session.close();
    }
  }, 60_000);

  it('a directory made by hand, beside the three files from before data.json: no first stage runs, and removing it migrates the store whole', () => {
    projectEntry();
    fs.mkdirSync(store());
    const files = threeFiles();
    writeLegacy(files);

    for (const args of [['run', 'k.v'], ['run', '-G', 'a.b', '-y'], ['get', '-G', 'a.b']]) refused(rvr(args), ['entries.json', 'aliases.json', 'confirm.json'], args.join(' '));
    expectUntouched(files, []);

    expectMigratesOnceRemoved(['data.json']);
    for (const n of Object.keys(files)) expect(fs.existsSync(at(`${n}.backup`)), `${n}.backup`).toBe(true);
  }, 60_000);

  it('a store emptied by `data reset`, with its seeds, empty lists and an empty reply directory: the same refusal', () => {
    projectEntry();
    ok(['set', '-G', 'gone', 'v', '-a', 'g', '--confirm']);
    ok(['reply', '-G', 'gone', 'a note']);
    ok(['data', 'reset', 'all', '-G', '-f']);
    fs.rmSync(at('.backups'), { recursive: true });   // the reset's own backup, taken while the store was healthy
    const holds = fs.readdirSync(store());
    expect(holds.sort()).toEqual(['.gitignore', '_README.md', '_aliases.json', '_confirm.json', '_epoch.json', '_replies']);
    const files = { 'data.json': unified() };
    writeLegacy(files);

    refused(rvr(['run', 'k.v']), ['data.json'], 'run k.v');
    refused(rvr(['run', '-G', 'a.b', '-y']), ['data.json'], 'run -G a.b -y');
    expectUntouched(files, holds);

    expectMigratesOnceRemoved(['data.json']);
  }, 60_000);

  it('a reset, an import and an export are refused before a backup or a file is written', () => {
    fs.mkdirSync(store());
    const files = { 'data.json': unified() };
    writeLegacy(files);
    const out = path.join(root, 'out.json');
    const imp = path.join(root, 'imp-confirm.json');
    fs.writeFileSync(imp, JSON.stringify({ 'z.z': true }));

    for (const args of [['data', 'reset', 'all', '-G', '-f'], ['data', 'reset', 'confirm', '-G', '-f'], ['data', 'import', 'confirm', imp, '-G', '-f'], ['data', 'export', 'confirm', '-G', '-o', out], ['data', 'export', 'all', '-G', '-o', out]]) {
      refused(rvr(args), ['data.json'], args.join(' '));
    }
    const json = JSON.parse(rvr(['--json', 'data', 'import', 'confirm', imp, '-G', '-p']).stdout) as { error: { code: string } };
    expect(json.error.code).toBe('IO');
    expect(fs.existsSync(out), 'no export was written').toBe(false);
    expectUntouched(files, []);
  }, 60_000);

  it('a legacy file that cannot be read, beside such a directory: refused too, where the empty store was read with a warning', () => {
    projectEntry();
    fs.mkdirSync(store());
    const files = { 'entries.json': threeFiles()['entries.json'], 'confirm.json': '{"a.b": tr' };
    writeLegacy(files);

    refused(rvr(['run', 'k.v']), ['entries.json', 'confirm.json'], 'run k.v');
    refused(rvr(['get', '-G']), ['entries.json', 'confirm.json'], 'get -G');
    expectUntouched(files, []);

    // With the directory gone it is the unreadable file's own refusal (F136).
    fs.rmSync(store(), { recursive: true });
    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`the legacy store file ${at('confirm.json')} is not valid JSON`);
    expect(fs.existsSync(store())).toBe(false);
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);
});

describe('#305 F138: what is unchanged beside a legacy store', () => {
  /** A store that holds `what`, beside a readable legacy store: read as it is, and the legacy file renamed aside, as before. */
  function readAsItIs(what: string, hold: () => void): void {
    it(`a store directory that holds ${what} is a store: it is read, and the legacy file is renamed aside unmigrated`, () => {
      hold();
      fs.writeFileSync(at('data.json'), unified());
      const r = ok(['get', '-G']);
      expect(r.all).not.toContain('The global store is not available');
      expect(fs.existsSync(at('data.json'))).toBe(false);
      expect(fs.existsSync(at('data.json.backup'))).toBe(true);
      expect(rvr(['get', '-G', 'a.b']).status, 'the legacy entry was not migrated').toBe(1);
    }, 60_000);
  }
  readAsItIs('an entry', () => { ok(['set', '-G', 'mine', 'v']); });
  readAsItIs('only an alias', () => { ok(['set', '-G', 'mine', 'v', '-a', 'm']); fs.rmSync(path.join(store(), 'mine.json')); });
  readAsItIs('only a flag', () => { ok(['set', '-G', 'mine', 'v', '--confirm']); fs.rmSync(path.join(store(), 'mine.json')); });
  readAsItIs('a file it does not know', () => { fs.mkdirSync(store()); fs.writeFileSync(path.join(store(), 'notes.txt'), 'mine\n'); });
  readAsItIs('a reply', () => {
    ok(['set', '-G', 'mine', 'v']);
    ok(['reply', '-G', 'mine', 'a note']);
    fs.rmSync(path.join(store(), 'mine.json'));
    expect(fs.readdirSync(path.join(store(), '_replies')).length).toBe(1);
  });

  it('a list that cannot be read is not nothing: the store is read, and every run asks', () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(path.join(store(), '_confirm.json'), '{"k.v": tr');
    fs.writeFileSync(at('data.json'), unified());
    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(1);
    expect(r.all).not.toContain('The global store is not available');
    expect(fs.existsSync(ran()), 'a list that cannot be read gates every run').toBe(false);
  }, 60_000);

  it('with no legacy file, an empty store directory is an empty global store', () => {
    fs.mkdirSync(store());
    expect(ok(['get', '-G']).all).not.toContain('The global store is not available');
    ok(['set', '-G', 'x', '1']);
    expect(ok(['get', '-G', 'x', '-p']).stdout.trim()).toBe('1');
  }, 60_000);

  it('with no store directory, a legacy store migrates as before', () => {
    projectEntry();
    fs.writeFileSync(at('data.json'), unified());
    expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
    const asked = rvr(['run', 'k.v']);
    expect(asked.status).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);
});
