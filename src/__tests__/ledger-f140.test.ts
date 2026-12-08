// #305 F140: two commands migrating a legacy store at once.
//
// The first stage read the legacy files, wrote the unified `data.json` and
// renamed the lists aside, with a lock around the write alone. A second
// command that read the entries before the first wrote, and the lists after
// the first had renamed them, took the lists for absent and wrote a unified
// file with no alias and no flag over the first's. When the command in the
// second stage then died, the next one migrated that file, and every entry
// the list had flagged ran unasked (found with real processes: 11 of 160
// rounds left such a file, at 20,000 entries).
//
// The first stage now runs under the store's lock, as the second does. Two
// things show it without a race: with the lock held the stage writes and
// renames nothing, and a second command that takes the lock before it
// writes (helpers/legacyFileChanges, `migrated-under-lock`) cannot get in
// between this command's reads.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR; every spawn has a kill timeout.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

const CLI = path.resolve('dist/index.js');
const HOOK = path.resolve('src/__tests__/helpers/legacyFileChanges.ts');
const KILL_MS = 10_000;

let root: string;
let proj: string;
let dataDir: string;
const at = (name: string) => path.join(dataDir, name);
const store = () => at('store');
/** What a flagged entry leaves behind when it runs. */
const ran = () => path.join(root, 'ran');

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'DEBUG']) delete e[name];
  return { ...e, ...extra } as NodeJS.ProcessEnv;
}

/** Run the CLI; with `secondCommandAt`, another command's first stage is run just before this one's read of that file. */
function rvr(args: string[], secondCommandAt?: string) {
  const pre = secondCommandAt !== undefined ? ['--preload', HOOK] : [];
  const extra = secondCommandAt !== undefined ? { LEGACY_CHANGE_FILE: secondCommandAt, LEGACY_CHANGE_AT: 'migration', LEGACY_CHANGE: 'migrated-under-lock' } : {};
  const r = spawnSync('bun', [...pre, CLI, ...args], { cwd: proj, env: env(extra), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[]): ReturnType<typeof rvr> {
  const r = rvr(args);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

/** The `error` of a `--json` answer. */
function failure(r: ReturnType<typeof rvr>): { code: string; message: string } {
  const error = (JSON.parse(r.stdout) as { error?: { code: string; message: string } }).error;
  expect(error, r.all).toBeDefined();
  return error!;
}

const LISTS = { 'aliases.json': JSON.stringify({ al: 'a.b' }), 'confirm.json': JSON.stringify({ 'a.b': true, 'k.v': true }) };
const entries = (): string => JSON.stringify({ a: { b: `touch ${ran()}` }, c: 'plain' });
/** Each layout from before the unified file, by the file that holds its entries. */
const LAYOUTS: [string, string][] = [['a data.json of entries only', 'data.json'], ['the three files from before data.json', 'entries.json']];
const layout = (entriesFile: string): Record<string, string> => ({ [entriesFile]: entries(), ...LISTS });

function writeLegacy(files: Record<string, string>): void {
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(at(name), bytes);
}

/** The project entry that only the legacy list flags. Written before any legacy file is there: the write would migrate it. */
function projectEntry(): void {
  ok(['set', 'k.v', `touch ${ran()}`]);
  expect(fs.existsSync(store()), 'a project write makes no global store').toBe(false);
}

/** The store lock, as a command that is migrating holds it: fresh for the whole test. */
function holdStoreLock(): void {
  fs.writeFileSync(at('store.lock'), '');
  const later = new Date(Date.now() + 600_000);
  fs.utimesSync(at('store.lock'), later, later);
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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-f140-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(proj, '.reverie'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(dataDir);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F140: the first stage of the legacy migration runs under the store\'s lock', () => {
  for (const [name, entriesFile] of LAYOUTS) {
    it(`${name}, the store lock held: the stage writes no unified file and renames no list`, () => {
      projectEntry();
      const files = layout(entriesFile);
      writeLegacy(files);
      holdStoreLock();

      for (const args of [['run', 'k.v'], ['run', 'k.v', '-y'], ['get', '-G'], ['set', '-G', 'x', '1']]) {
        const error = failure(rvr(['--json', ...args]));
        expect(error.code, args.join(' ')).toBe('IO');
        expect(error.message, args.join(' ')).toContain(`was not migrated, and nothing reads or writes an empty store in its place. What stopped it: Unable to acquire lock on ${store()}`);
      }
      for (const [file, bytes] of Object.entries(files)) expect(fs.readFileSync(at(file), 'utf8'), file).toBe(bytes);
      expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup')), 'nothing renamed aside').toEqual([]);
      expect(fs.existsSync(at('data.json')), 'a unified file only where data.json was the entries').toBe(entriesFile === 'data.json');
      expect(fs.existsSync(store())).toBe(false);
      expect(fs.existsSync(ran())).toBe(false);

      fs.rmSync(at('store.lock'));
      expectWhole();
    }, 60_000);

    for (const list of Object.keys(LISTS)) {
      it(`${name}: a second command cannot run its first stage between this one's read of the entries and of ${list}`, () => {
        projectEntry();
        writeLegacy(layout(entriesFile));
        // The other command takes the lock before it writes, as this build does: it gets none while this one holds it.
        const r = rvr(['--json', 'run', 'k.v'], list);
        expect(failure(r).code, r.all).toBe('REQUIRES_CONFIRMATION');
        expect(fs.existsSync(ran()), 'the entry the legacy list flags did not run').toBe(false);
        expect(fs.existsSync(at('store.lock')), 'the lock is released').toBe(false);
        expectWhole();
      }, 60_000);
    }
  }

  it('with no legacy file the stage takes no lock: a held one is the second stage\'s to report, once', () => {
    projectEntry();
    holdStoreLock();
    const r = rvr(['get', '-G'], undefined);
    expect(r.status, r.all).toBe(0);
    expect(r.all.split('store migration failed and no store directory was created').length - 1, r.all).toBe(1);
    expect(fs.readdirSync(dataDir).filter(n => n === 'data.json' || n === 'store')).toEqual([]);
  }, 60_000);
});

describe('#305 F138, the confirmation pass on its second round: a refusal names the file', () => {
  for (const [name, entriesFile] of LAYOUTS) {
    it(`${name}: a file cut off at the first stage's read is named`, () => {
      projectEntry();
      writeLegacy(layout(entriesFile));
      for (const file of [entriesFile, ...Object.keys(LISTS)]) {
        const r = spawnSync('bun', ['--preload', HOOK, CLI, '--json', 'run', 'k.v'], {
          cwd: proj, env: env({ LEGACY_CHANGE_FILE: file, LEGACY_CHANGE_AT: 'migration', LEGACY_CHANGE: 'cut-once' }), input: '', timeout: KILL_MS, killSignal: 'SIGKILL',
        });
        const error = (JSON.parse(r.stdout.toString()) as { error: { code: string; message: string } }).error;
        expect(error.code, file).toBe('IO');
        expect(error.message, file).toContain(`What stopped it: ${at(file)} is not valid JSON. Each command tries the migration again`);
      }
      expect(fs.existsSync(ran())).toBe(false);
      expectWhole();
    }, 60_000);
  }

  // The stage's first read of `data.json` took JSON that is no object as a
  // store of no entry (`[]`), or failed on it with a TypeError that named
  // no file (`null`). Its reads of the lists refused both since the review's C.
  for (const [change, bytes] of [['array', '[]'], ['null', 'null']]) {
    it(`a data.json of entries only that has become ${bytes} by the stage's read is refused by name, not migrated as no entry`, () => {
      projectEntry();
      writeLegacy(layout('data.json'));
      const r = spawnSync('bun', ['--preload', HOOK, CLI, '--json', 'get', '-G'], {
        cwd: proj, env: env({ LEGACY_CHANGE_FILE: 'data.json', LEGACY_CHANGE_AT: 'migration', LEGACY_CHANGE: change }), input: '', timeout: KILL_MS, killSignal: 'SIGKILL',
      });
      const error = (JSON.parse(r.stdout.toString()) as { error: { code: string; message: string } }).error;
      expect(error.code).toBe('IO');
      expect(error.message).toContain(`What stopped it: ${at('data.json')} does not hold a JSON object. Each command tries the migration again`);
      expect(fs.readFileSync(at('data.json'), 'utf8')).toBe(bytes);
      for (const [file, was] of Object.entries(LISTS)) expect(fs.readFileSync(at(file), 'utf8'), file).toBe(was);
      expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup') || n === 'store'), 'nothing migrated or renamed').toEqual([]);
    }, 60_000);
  }
});
