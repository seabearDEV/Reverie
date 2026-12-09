// #305 F139: F138 where only the first stage of the legacy migration fails.
//
// A `data.json` that holds entries only (the layout before the unified
// file), beside `aliases.json` and `confirm.json`, with `data.json.lock`
// held: by a command killed while it wrote the unified file, for the ten
// seconds the lock stays fresh, or on a volume with no room. The first stage
// failed and the second ran all the same: it read `data.json` as a unified
// file with no `entries`, made an empty store directory and renamed the file
// aside. An entry the legacy list flagged ran unasked, with no warning, and
// the next command's migration replaced `data.json.backup`, the only copy
// of the entries.
//
// The second stage no longer runs after a first stage that failed, so the
// F138 refusal answers: the global store is not available (IO), nothing is
// renamed, and the next command migrates the store whole.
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

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[]): ReturnType<typeof rvr> {
  const r = rvr(args);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

/** The store from before the unified file: `data.json` holds the entries and nothing else, the two lists are files of their own. */
const entriesOnly = (): Record<string, string> => ({
  'data.json': JSON.stringify({ a: { b: `touch ${ran()}` }, c: 'plain' }),
  'aliases.json': JSON.stringify({ al: 'a.b' }),
  'confirm.json': JSON.stringify({ 'a.b': true, 'k.v': true }),
});
/** The same store with its entries in `entries.json`. */
const threeFiles = (): Record<string, string> => ({
  'entries.json': JSON.stringify({ a: { b: `touch ${ran()}` }, c: 'plain' }),
  'aliases.json': JSON.stringify({ al: 'a.b' }),
  'confirm.json': JSON.stringify({ 'a.b': true, 'k.v': true }),
});

function writeLegacy(files: Record<string, string>): void {
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(at(name), bytes);
}

/** The project entry that only the legacy list flags. Written before any legacy file is there: the write would migrate it. */
function projectEntry(): void {
  ok(['set', 'k.v', `touch ${ran()}`]);
  expect(fs.existsSync(store()), 'a project write makes no global store').toBe(false);
}

const lock = () => at('data.json.lock');
/** The lock of the unified file, as a command writing that file holds it: fresh for the whole test. */
function holdLock(): void {
  fs.writeFileSync(lock(), '');
  const later = new Date(Date.now() + 600_000);
  fs.utimesSync(lock(), later, later);
}

const NOT_MIGRATED = (): string => `The global store is not available: the legacy store in ${dataDir} was not migrated, and nothing reads or writes an empty store in its place.`;

/** Each legacy file as written, none renamed aside, no store directory, and nothing run. */
function expectUntouched(files: Record<string, string>): void {
  for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(bytes);
  expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup'))).toEqual([]);
  expect(fs.existsSync(store()), 'no store directory').toBe(false);
  expect(fs.existsSync(ran()), 'nothing ran').toBe(false);
}

/** The store migrated whole: both entries, the alias, both flags, and every flagged name asking. */
function expectWhole(): void {
  expect(ok(['get', '-G', 'a.b', '-p']).stdout.trim()).toBe(`touch ${ran()}`);
  expect(ok(['get', '-G', 'c', '-p']).stdout.trim()).toBe('plain');
  expect(JSON.parse(fs.readFileSync(path.join(store(), '_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
  expect(JSON.parse(fs.readFileSync(path.join(store(), '_aliases.json'), 'utf8'))).toEqual({ al: 'a.b' });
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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-f139-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(proj, '.reverie'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(dataDir);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F139: the first stage of the legacy migration fails', () => {
  it('a data.json of entries only, its lock held: the entry the legacy list flags does not run, no store is made, nothing is renamed', async () => {
    projectEntry();
    const files = entriesOnly();
    writeLegacy(files);
    holdLock();

    for (const args of [['run', 'k.v'], ['run', 'k.v', '-y'], ['run', '-G', 'a.b', '-y'], ['run', 'al', '-y'], ['get', '-G'], ['set', '-G', 'x', '1'], ['data', 'export', 'confirm', '-G']]) {
      const r = rvr(['--json', ...args]);
      const error = (JSON.parse(r.stdout) as { error?: { code: string; message: string } }).error;
      expect(error?.code, `${args.join(' ')}: ${r.all}`).toBe('IO');
      expect(error?.message, args.join(' ')).toStartWith(NOT_MIGRATED());
    }
    expectUntouched(files);

    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      for (const [tool, args] of [['reverie_run', { key: 'k.v' }], ['reverie_run', { key: 'a.b', scope: 'global', force: true }], ['reverie_export', { type: 'confirm', scope: 'global' }]] as const) {
        const r = await session.call(tool, args);
        expect(r.isError, tool).toBe(true);
        expect(r.content.map(c => c.text).join('\n'), tool).toStartWith(NOT_MIGRATED());
      }
      expectUntouched(files);
    } finally {
      session.close();
    }

    // The lock released: both stages run, and the store is whole.
    fs.rmSync(lock());
    expectWhole();
    expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup')).sort()).toEqual(['aliases.json.backup', 'confirm.json.backup', 'data.json.backup']);
  }, 120_000);

  it('the three files from before data.json, the lock of the file the first stage writes held: refused the same way', () => {
    projectEntry();
    const files = threeFiles();
    writeLegacy(files);
    holdLock();

    for (const args of [['run', 'k.v'], ['run', '-G', 'a.b', '-y'], ['get', '-G']]) {
      const r = rvr(['--json', ...args]);
      const error = (JSON.parse(r.stdout) as { error?: { code: string; message: string } }).error;
      expect(error?.code, `${args.join(' ')}: ${r.all}`).toBe('IO');
      expect(error?.message, args.join(' ')).toStartWith(NOT_MIGRATED());
    }
    expectUntouched(files);

    fs.rmSync(lock());
    expectWhole();
  }, 60_000);

  // F141: the store was read, and with the lock released the legacy files
  // were renamed aside unmigrated. Beside a store directory the global store
  // is not available, whoever holds `data.json.lock` (ledger-f141.test.ts
  // has the rule, and the store's own lock).
  it('beside a store that holds an entry: refused with the lock held and without it, and no legacy file is renamed', () => {
    ok(['set', '-G', 'g.x', 'kept']);
    const files = entriesOnly();
    writeLegacy(files);
    const refusedAsWritten = (): void => {
      for (const args of [['get', '-G', 'g.x', '-p'], ['set', '-G', 'g.y', 'written']]) {
        const r = rvr(args);
        expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
        expect(r.stderr, args.join(' ')).toContain(`✗ The global store is not available: the store directory ${path.join(dataDir, 'store')} holds a store, and the legacy store beside it (data.json, aliases.json, confirm.json in ${dataDir}) was not migrated`);
        for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(bytes);
        expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup'))).toEqual([]);
        expect(fs.existsSync(path.join(dataDir, 'store', 'g.y.json')), 'the refused write wrote nothing').toBe(false);
      }
    };
    holdLock();
    refusedAsWritten();
    fs.rmSync(lock());
    refusedAsWritten();
  }, 60_000);
});

describe('#305 F139: what a first stage that failed left behind (1.3.0)', () => {
  /** An empty store directory, the two lists, and the entries renamed aside as `data.json.backup`. */
  function leftBehind(): Record<string, string> {
    const { 'data.json': entries, ...lists } = entriesOnly();
    fs.mkdirSync(store());
    fs.writeFileSync(path.join(store(), '_README.md'), 'left by a migration that did not finish\n');
    writeLegacy(lists);
    fs.writeFileSync(at('data.json.backup'), entries);
    return { ...lists, 'data.json.backup': entries };
  }

  it('the refusal names data.json.backup, and renaming it back before the directory is removed migrates the store whole', () => {
    projectEntry();
    const files = leftBehind();

    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`holds no entry, alias or flag, and the legacy store beside it (aliases.json, confirm.json in ${dataDir}) was not migrated.`);
    expect(r.stderr).toContain(`No data.json or entries.json is among them, and data.json.backup is there: if it holds the entries (a migration that did not finish may have renamed it aside), rename it back (to its name without .backup) first. Otherwise the store is migrated with no entry, and data.json.backup is replaced. Renamed back, a file of entries is migrated with the flags of the confirm.json that is there and no others, and an entry that list does not flag runs unasked unless a project's own list flags it; a data.json that holds a whole store is migrated alone, with its own flags. Remove ${store()} and run the command again: the legacy store is then migrated, if each of its files can be read.`);
    for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(bytes);
    expect(fs.existsSync(ran()), 'nothing ran').toBe(false);

    // As the message says.
    fs.renameSync(at('data.json.backup'), at('data.json'));
    fs.rmSync(store(), { recursive: true });
    expectWhole();
  }, 60_000);

  // The review of #344 (D): "that file is replaced" was said of `entries.json.backup` too, which nothing replaces.
  it('with entries.json.backup alone, the refusal does not say it is replaced, and it is not', () => {
    projectEntry();
    leftBehind();
    fs.renameSync(at('data.json.backup'), at('entries.json.backup'));
    const aside = fs.readFileSync(at('entries.json.backup'), 'utf8');

    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`and entries.json.backup is there: if it holds the entries (a migration that did not finish may have renamed it aside), rename it back (to its name without .backup) first. Otherwise the store is migrated with no entry. Renamed back, a file of entries is migrated with the flags of the confirm.json that is there and no others, and an entry that list does not flag runs unasked unless a project's own list flags it. Remove ${store()} and run the command again: the legacy store is then migrated, if each of its files can be read.`);

    // Not followed: the lists alone are migrated, and the file is as it was.
    fs.rmSync(store(), { recursive: true });
    const asked = rvr(['run', 'k.v']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(rvr(['get', '-G', 'a.b']).status, 'no entry was migrated').toBe(1);
    expect(fs.readFileSync(at('entries.json.backup'), 'utf8')).toBe(aside);
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // The confirmation pass on #344's fix round: that round skipped the refusal
  // for a legacy store that holds nothing. With lists that hold nothing the
  // skip applied here, the lists were unified into an empty data.json, and
  // the second stage renamed it over data.json.backup: a read replaced the
  // only copy of the entries.
  for (const [what, bytes] of [['{}', '{}'], ['nothing (0 bytes)', '']] as const) {
    it(`with lists that hold ${what}: still refused, and data.json.backup is not replaced`, () => {
      projectEntry();
      leftBehind();
      fs.writeFileSync(at('aliases.json'), bytes);
      fs.writeFileSync(at('confirm.json'), bytes);
      const aside = fs.readFileSync(at('data.json.backup'), 'utf8');
      expect(aside).toContain('plain');

      for (const args of [['get', '-G'], ['run', 'k.v'], ['set', '-G', 'x', '1']]) {
        const r = rvr(args);
        expect(fs.readFileSync(at('data.json.backup'), 'utf8'), `${args.join(' ')}: data.json.backup`).toBe(aside);
        expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
        expect(r.stderr, args.join(' ')).toContain("and data.json.backup is there: if it holds the entries (a migration that did not finish may have renamed it aside), rename it back (to its name without .backup) first.");
      }
      expect(fs.existsSync(at('data.json')), 'no unified file was written').toBe(false);
      expect(fs.readFileSync(at('aliases.json'), 'utf8')).toBe(bytes);
      expect(fs.readFileSync(at('confirm.json'), 'utf8')).toBe(bytes);

      // As the message says: the entries are back in the store.
      fs.renameSync(at('data.json.backup'), at('data.json'));
      fs.rmSync(store(), { recursive: true });
      expect(ok(['get', '-G', 'c', '-p']).stdout.trim()).toBe('plain');
    }, 60_000);
  }

  it('with lists that hold {} and entries.json.backup: still refused, with the hint', () => {
    projectEntry();
    leftBehind();
    fs.renameSync(at('data.json.backup'), at('entries.json.backup'));
    fs.writeFileSync(at('aliases.json'), '{}');
    fs.writeFileSync(at('confirm.json'), '{}');
    const r = rvr(['get', '-G']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain('and entries.json.backup is there: if it holds the entries');
    expect(fs.readdirSync(dataDir).filter(n => n === 'data.json' || n === 'data.json.backup')).toEqual([]);
  }, 60_000);

  it('with an entries file there, or no file renamed aside, the refusal is as it was', () => {
    projectEntry();
    leftBehind();
    fs.writeFileSync(at('entries.json'), JSON.stringify({ a: { b: 'echo here' } }));
    const withEntries = rvr(['get', '-G']);
    expect(withEntries.status, withEntries.all).toBe(1);
    expect(withEntries.stderr).toContain('was not migrated. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. Remove ');

    fs.rmSync(at('entries.json'));
    fs.rmSync(at('data.json.backup'));
    const noneAside = rvr(['get', '-G']);
    expect(noneAside.status, noneAside.all).toBe(1);
    expect(noneAside.stderr).toContain('was not migrated. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. Remove ');
  }, 60_000);
});
