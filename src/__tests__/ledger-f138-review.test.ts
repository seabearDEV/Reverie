// #305, what the review of F138's fix found in #342 (its second fix round,
// owner 2026-12-07). The letters are the review's, as the ledger lists them.
//
// B. The fix made the first stage's reads throw, and on a `data.json` that
//    holds entries only the throw landed in the catch that is there for a
//    missing `data.json`. A list (`aliases.json`, `confirm.json`) another
//    program changed between the look and that read: if the read after it
//    succeeded, the unified file was written and then renamed aside, with no
//    store and no error; if not, the second stage ran on the file the first
//    had not unified (F139). Either way a flagged entry ran unasked.
// C. A list that is JSON but no object at that read (`null`, `[]`) was
//    migrated as a list that flags nothing.
// D. The look stats a file, then reads it. Another command's first stage
//    renames the file between the two, and the look took it for a file that
//    cannot be read: one of several commands at once on a healthy legacy
//    store failed.
// E. The refusal said "Run the command again" for a failure no retry clears.
// F. MCP `reverie_context` in a project gave the page with no word of a
//    global store that is refused.
//
// And tests for what the first fix round left without one.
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

/** A legacy file that changes on disk during the command: helpers/legacyFileChanges. */
interface Change { file: string; at: 'look' | 'migration'; change: 'cut' | 'cut-once' | 'null' | 'array' | 'migrated' | 'target-gone' }

function rvr(args: string[], opts: { change?: Change; env?: Record<string, string> } = {}) {
  const pre = opts.change ? ['--preload', HOOK] : [];
  const extra = opts.change ? { LEGACY_CHANGE_FILE: opts.change.file, LEGACY_CHANGE_AT: opts.change.at, LEGACY_CHANGE: opts.change.change } : {};
  const r = spawnSync('bun', [...pre, CLI, ...args], { cwd: proj, env: env({ ...extra, ...opts.env }), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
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
/** The store from before the unified file: `data.json` holds the entries and nothing else. */
const entriesOnly = (): Record<string, string> => ({ 'data.json': entries(), ...LISTS });
/** The same store with its entries in `entries.json`. */
const threeFiles = (): Record<string, string> => ({ 'entries.json': entries(), ...LISTS });
/** The same store as one unified file. */
const unified = (): Record<string, string> => ({
  'data.json': JSON.stringify({ entries: JSON.parse(entries()) as unknown, aliases: { al: 'a.b' }, confirm: { 'a.b': true, 'k.v': true } }),
});
/** Each layout, with the file that holds its entries: named here, since a describe is read before there is a directory to put them in. */
const LAYOUTS: [string, () => Record<string, string>, string][] = [['a data.json of entries only', entriesOnly, 'data.json'], ['the three files from before data.json', threeFiles, 'entries.json']];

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

const NOT_MIGRATED = (): string => `The global store is not available: the legacy store in ${dataDir} was not migrated, and nothing reads or writes an empty store in its place. What stopped it: `;
const RETRIED = 'Each command tries the migration again: it goes through once what stopped it is gone.';

/** The command refused as a migration that did not finish; nothing ran, no store directory, no file renamed aside. */
function expectNotMigrated(r: ReturnType<typeof rvr>, what: string): void {
  const error = failure(r);
  expect(error.code, `${what}: ${r.all}`).toBe('IO');
  expect(error.message, what).toStartWith(NOT_MIGRATED());
  expect(error.message, what).toEndWith(RETRIED);
  expect(fs.existsSync(ran()), `${what}: nothing ran`).toBe(false);
  expect(fs.existsSync(store()), `${what}: no store directory`).toBe(false);
  expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup')), `${what}: nothing renamed aside`).toEqual([]);
}

/** `files` but for the one the test changed. */
function without(files: Record<string, string>, name: string): Record<string, string> {
  return Object.fromEntries(Object.entries(files).filter(([n]) => n !== name));
}

/** Each of `files` as written. */
function expectAsWritten(files: Record<string, string>): void {
  for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(bytes);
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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-f138r-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(proj, '.reverie'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(dataDir);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F138 review, B: a legacy file another program changes between the look and the first stage\'s read', () => {
  for (const [layout, files, entriesFile] of LAYOUTS) {
    for (const file of [entriesFile, ...Object.keys(LISTS)]) {
      it(`${layout}, ${file} cut off for that one read: refused, nothing renamed, and the next command migrates the store whole`, () => {
        projectEntry();
        writeLegacy(files());
        expectNotMigrated(rvr(['--json', 'run', 'k.v'], { change: { file, at: 'migration', change: 'cut-once' } }), file);
        expectAsWritten(files());
        expectWhole();
      }, 60_000);
    }

    for (const file of Object.keys(LISTS)) {
      it(`${layout}, ${file} cut off from then on: refused; the next command names the file; repaired, the store migrates whole`, () => {
        projectEntry();
        writeLegacy(files());
        expectNotMigrated(rvr(['--json', 'run', 'k.v'], { change: { file, at: 'migration', change: 'cut' } }), file);
        expectAsWritten(without(files(), file));

        const next = failure(rvr(['--json', 'run', 'k.v']));
        expect(next.code).toBe('IO');
        expect(next.message).toContain(`the legacy store file ${at(file)} is not valid JSON`);
        expect(fs.existsSync(ran())).toBe(false);
        expect(fs.existsSync(store())).toBe(false);

        fs.writeFileSync(at(file), files()[file]);
        expectWhole();
      }, 60_000);
    }
  }
});

describe('#305 F138 review, C: a list that is JSON but no object at the first stage\'s read', () => {
  for (const [layout, files] of LAYOUTS) {
    for (const change of ['null', 'array'] as const) {
      it(`${layout}, confirm.json turned into ${change === 'null' ? 'null' : '[]'}: no store is migrated without its flags`, () => {
        projectEntry();
        writeLegacy(files());
        expectNotMigrated(rvr(['--json', 'run', 'k.v'], { change: { file: 'confirm.json', at: 'migration', change } }), change);
        expectAsWritten(without(files(), 'confirm.json'));

        const next = failure(rvr(['--json', 'run', 'k.v']));
        expect(next.code).toBe('IO');
        expect(next.message).toContain(`the legacy store file ${at('confirm.json')} does not hold a JSON object`);
        expect(fs.existsSync(ran())).toBe(false);

        fs.writeFileSync(at('confirm.json'), LISTS['confirm.json']);
        expectWhole();
      }, 60_000);
    }
  }
});

describe('#305 F138 review, D: another command\'s first stage finishes between the look\'s stat of a file and its read', () => {
  for (const file of ['entries.json', ...Object.keys(LISTS)]) {
    it(`${file} renamed aside by then is no file that cannot be read: the command goes on, and the store is whole`, () => {
      projectEntry();
      writeLegacy(threeFiles());
      const r = rvr(['--json', 'run', 'k.v'], { change: { file, at: 'look', change: 'migrated' } });
      expect(failure(r).code, r.all).toBe('REQUIRES_CONFIRMATION');
      expect(fs.existsSync(ran())).toBe(false);
      expectWhole();
    }, 60_000);
  }

  it('a symbolic link whose target is gone by then is still there, and cannot be read', () => {
    projectEntry();
    writeLegacy(threeFiles());
    const target = path.join(root, 'confirm-target.json');
    fs.renameSync(at('confirm.json'), target);
    fs.symlinkSync(target, at('confirm.json'));
    const error = failure(rvr(['--json', 'run', 'k.v'], { change: { file: 'confirm.json', at: 'look', change: 'target-gone' } }));
    expect(error.code).toBe('IO');
    expect(error.message).toContain(`the legacy store file ${at('confirm.json')} cannot be read (no such file or directory, ENOENT)`);
    expect(fs.existsSync(ran())).toBe(false);
    expect(fs.existsSync(store())).toBe(false);
  }, 60_000);
});

describe('#305 F138 review, E: what the refusal advises', () => {
  it('a legacy key too long for a file name: the message says what stopped the migration, and not that running the command again is enough', () => {
    projectEntry();
    const long = 'k'.repeat(300);
    fs.writeFileSync(at('data.json'), JSON.stringify({ entries: { [long]: 'v', ok: '1' }, aliases: {}, confirm: { 'k.v': true } }));
    for (const args of [['run', 'k.v'], ['get', '-G']]) {
      const error = failure(rvr(['--json', ...args]));
      expect(error.code, args.join(' ')).toBe('IO');
      expect(error.message, args.join(' ')).toStartWith(`${NOT_MIGRATED()}ENAMETOOLONG`);
      expect(error.message, args.join(' ')).toEndWith(`. ${RETRIED}`);
      expect(error.message, args.join(' ')).not.toContain('Run the command again');
    }
    expect(fs.existsSync(ran())).toBe(false);
    expect(fs.existsSync(store())).toBe(false);
  }, 60_000);

  it('the store lock held: the reason is the lock\'s own sentence, which says to try again', () => {
    projectEntry();
    writeLegacy(unified());
    holdStoreLock();
    const error = failure(rvr(['--json', 'run', 'k.v']));
    expect(error.message).toBe(`${NOT_MIGRATED()}Unable to acquire lock on ${store()} after 1000ms: another process held it the whole time, so nothing was written. Try again; a lock left by a process that crashed clears after 10 seconds. ${RETRIED}`);
  }, 60_000);
});

describe('#305 F138 review, F: reverie_context in a project while the global store is refused', () => {
  it('a migration that does not finish: the page says so, in each tier and in the size report', async () => {
    projectEntry();
    writeLegacy(unified());
    holdStoreLock();
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      for (const args of [{}, { tier: 'full' }, { tier: 'essential' }, { sizeOnly: true }]) {
        const r = await session.call('reverie_context', args);
        const text = r.content.map(c => c.text).join('\n');
        expect(r.isError, JSON.stringify(args)).not.toBe(true);
        expect(text, JSON.stringify(args)).toContain(`warning: ${NOT_MIGRATED()}Unable to acquire lock`);
      }
      // The project's page is still there.
      expect((await session.call('reverie_context', { tier: 'full' })).content[0].text).toContain('k.v');
    } finally {
      session.close();
    }
  }, 120_000);

  it('a legacy file that cannot be read: the page names it', async () => {
    projectEntry();
    writeLegacy({ ...threeFiles(), 'confirm.json': '{"a.b": tr' });
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      const r = await session.call('reverie_context', {});
      expect(r.isError).not.toBe(true);
      expect(r.content.map(c => c.text).join('\n')).toContain(`warning: The global store is not available: the legacy store file ${at('confirm.json')} is not valid JSON`);
    } finally {
      session.close();
    }
  }, 60_000);

  it('a healthy store: no such line', async () => {
    projectEntry();
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      const r = await session.call('reverie_context', {});
      expect(r.content.map(c => c.text).join('\n')).not.toContain('The global store is not available');
    } finally {
      session.close();
    }
  }, 60_000);
});

describe('#305 F138 review: what the first fix round left without a test', () => {
  it('a replace import of a file that holds replies is refused as IO, not as a file that is wrong', () => {
    projectEntry();
    ok(['reply', 'k.v', 'a note']);
    const file = path.join(root, 'all.json');
    ok(['data', 'export', 'all', '-P', '-o', file]);
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')) as object)).toContain('replies');
    writeLegacy(unified());
    holdStoreLock();
    for (const args of [['data', 'import', 'all', file, '--force', '-G'], ['data', 'import', 'all', file, '-G', '-p'], ['data', 'import', 'all', file, '--merge', '--force', '-G']]) {
      const error = failure(rvr(['--json', ...args]));
      expect(error.code, args.join(' ')).toBe('IO');
      expect(error.message, args.join(' ')).toStartWith(NOT_MIGRATED());
    }
    expect(fs.existsSync(store())).toBe(false);
  }, 60_000);
});
