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
// The review of #344 (2026-12-07): "holds nothing" was "holds only what rvr
// seeds", so a directory with a `.DS_Store`, a leftover `.tmp`, a `.git/`
// or a list that cannot be read was still a store, and the entry ran. The
// rule is now what the store reads: beside a legacy file a directory is a
// store only when it holds an entry, an alias, a flag or a reply that can
// be read. One that cannot be listed is refused too. Each shape below is
// scored on whether the entry ran.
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

/** The refusal. `others`: the names in the directory that `rvr` did not seed, none of them an entry, alias, flag or reply that can be read. `then`: how it ends when a legacy file cannot be read either. */
const refusal = (files: string[], others?: string[], then = 'the legacy store is then migrated, with its flags.') => {
  const holds = others ? ` that can be read (it holds ${others.map(n => JSON.stringify(n)).join(', ')})` : '';
  const wayOut = others ? `Move ${store()} aside, or remove it if nothing in it is wanted,` : `Remove ${store()}`;
  return `The global store is not available: the store directory ${store()} holds no entry, alias or flag${holds}, and the legacy store beside it (${files.join(', ')} in ${dataDir}) was not migrated. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. ${wayOut} and run the command again: ${then}`;
};

function refused(r: ReturnType<typeof rvr>, files: string[], what: string, others?: string[], then?: string): void {
  expect(r.status, `${what}: ${r.all}`).toBe(1);
  expect(r.stderr, what).toContain(`✗ ${refusal(files, others, then)}`);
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

    // The review's D: it promised a migration once the directory was removed, and the next command refused again.
    const then = `the legacy store is migrated, with its flags, once ${at('confirm.json')} can be read too (it is not valid JSON).`;
    refused(rvr(['run', 'k.v']), ['entries.json', 'confirm.json'], 'run k.v', undefined, then);
    refused(rvr(['get', '-G']), ['entries.json', 'confirm.json'], 'get -G', undefined, then);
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

/** Each legacy layout, by its files. */
const LAYOUTS: [string, () => Record<string, string>][] = [
  ['a unified data.json', () => ({ 'data.json': unified() })],
  ['a data.json of entries only', () => ({ 'data.json': threeFiles()['entries.json'], 'aliases.json': threeFiles()['aliases.json'], 'confirm.json': threeFiles()['confirm.json'] })],
  ['the three files from before data.json', threeFiles],
];
const inStore = (name: string) => path.join(store(), name);
const put = (name: string, bytes: string) => { fs.mkdirSync(path.dirname(inStore(name)), { recursive: true }); fs.writeFileSync(inStore(name), bytes); };

/**
 * A store directory that holds no entry, alias, flag or reply the store can
 * read, with what else it holds: [what, how it is made, the names the
 * refusal lists]. The first nine are the review's; each ran `k.v` unasked.
 */
const NO_STORE: [string, () => void, string[]][] = [
  ['a .DS_Store', () => put('.DS_Store', 'x'), ['.DS_Store']],
  ['its _README.md and a .DS_Store', () => { put('_README.md', 'x'); put('.DS_Store', 'x'); }, ['.DS_Store']],
  ['a list write that was cut off (_confirm.json.<hex>.tmp)', () => put('_confirm.json.1a2b3c4d.tmp', '{"k.v": true}'), ['_confirm.json.1a2b3c4d.tmp']],
  ['an entry write that was cut off (x.json.<hex>.tmp)', () => put('x.json.1a2b3c4d.tmp', '{"value": "v"}'), ['x.json.1a2b3c4d.tmp']],
  ['_replies/ with an empty directory in it', () => fs.mkdirSync(inStore('_replies/sub'), { recursive: true }), ['_replies']],
  ['_replies/ with a .DS_Store in it', () => put('_replies/.DS_Store', 'x'), ['_replies']],
  ['_replies as a link to an empty directory', () => { fs.mkdirSync(store()); fs.mkdirSync(path.join(root, 'elsewhere')); fs.symlinkSync(path.join(root, 'elsewhere'), inStore('_replies')); }, ['_replies']],
  ['a directory it does not know', () => fs.mkdirSync(inStore('stuff'), { recursive: true }), ['stuff']],
  ['a .git directory', () => put('.git/HEAD', 'ref: refs/heads/main\n'), ['.git']],
  ['a file it does not know', () => put('notes.txt', 'mine\n'), ['notes.txt']],
  ['an alias map that cannot be read', () => put('_aliases.json', '{"m": '), ['_aliases.json']],
  ['a confirmation list that cannot be read', () => put('_confirm.json', '{"k.v": tr'), ['_confirm.json']],
  ['a confirmation list with no flag in it', () => put('_confirm.json', '{"k.v": false}'), ['_confirm.json']],
  ['a directory named as an entry', () => fs.mkdirSync(inStore('x.json'), { recursive: true }), ['x.json']],
  ['an entry file that does not parse', () => put('x.json', '{"value": '), ['x.json']],
  ['a name in _replies/ that is no reply', () => put('_replies/notes.txt', 'mine\n'), ['_replies']],
  ['a reply-named file in _replies/ that holds no JSON object', () => put('_replies/mine@20261201T101010123Z-n-ada-0a1b2c.json', '[]'), ['_replies']],
];

describe('#305 F138, the review of #344: a directory that holds no entry, alias, flag or reply is no store, whatever else it holds', () => {
  /** In each layout: the entry the legacy list flags does not run, nothing is renamed, and with the directory moved aside the store is migrated with its flags. */
  function scoreEachLayout(make: () => void, refusedWith: (files: string[]) => string): void {
    projectEntry();
    for (const [layout, legacy] of LAYOUTS) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.mkdirSync(dataDir);
      for (const name of ['elsewhere', 'aside']) fs.rmSync(path.join(root, name), { recursive: true, force: true });
      make();
      const files = legacy();
      writeLegacy(files);

      const r = rvr(['run', 'k.v']);
      expect(fs.existsSync(ran()), `${layout}: the entry ran`).toBe(false);
      expect(r.status, `${layout}: ${r.all}`).toBe(1);
      expect(r.stderr, layout).toContain(`✗ ${refusedWith(LEGACY.filter(n => n in files))}`);
      for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), `${layout}: ${name}`).toBe(bytes);
      expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup') || n === '.backups'), layout).toEqual([]);

      // The way out the message gives: the directory out of the way (one with no permission takes its mode back first: it cannot be moved without).
      fs.chmodSync(store(), 0o755);
      fs.renameSync(store(), path.join(root, 'aside'));
      const asked = rvr(['run', 'k.v']);
      expect(asked.status, `${layout}: ${asked.all}`).toBe(1);
      expect(asked.stderr, layout).toContain('requires confirmation');
      expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8')), layout).toEqual({ 'a.b': true, 'k.v': true });
      expect(fs.existsSync(ran()), `${layout}: the entry ran once migrated`).toBe(false);
    }
  }

  for (const [what, make, others] of NO_STORE) {
    it(`${what}: the entry does not run, in each legacy layout`, () => {
      scoreEachLayout(make, files => refusal(files, others));
    }, 120_000);
  }

  const cannotBeRead = (files: string[], why: string) =>
    `The global store is not available: the store directory ${store()} cannot be read (${why}), and the legacy store beside it (${files.join(', ')} in ${dataDir}) was not migrated. Nothing was renamed or overwritten. Make ${store()} a directory that can be read, or move it aside, and run the command again.`;

  // Mode 000: the command ended with a runtime error, the legacy file renamed aside; with the mode restored the entry ran.
  it.skipIf(process.getuid?.() === 0)('a directory that cannot be listed: the entry does not run, in each legacy layout', () => {
    try {
      scoreEachLayout(() => { fs.mkdirSync(store()); fs.chmodSync(store(), 0o000); }, files => cannotBeRead(files, 'permission denied, EACCES'));
    } finally {
      try { fs.chmodSync(store(), 0o755); } catch { /* moved aside, with its mode restored */ }
    }
  }, 120_000);

  // A regular file named `store`: every command ended with an uncaught ENOTDIR and its stack.
  it('a regular file where the directory goes: the entry does not run, in each legacy layout', () => {
    scoreEachLayout(() => fs.writeFileSync(store(), 'not a directory\n'), files => cannotBeRead(files, 'not a directory, ENOTDIR'));
  }, 120_000);

  it('a name that holds a control character is spelled in the refusal, not printed', () => {
    projectEntry();
    put('odd\x1b[2Kname', 'x');
    writeLegacy({ 'data.json': unified() });
    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(1);
    expect(r.all).not.toContain('\x1b[2K');
    expect(r.stderr).toContain('(it holds "odd\\u001b[2Kname")');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('more than five such names: five are listed, and the rest counted', () => {
    projectEntry();
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) put(`${n}.txt`, 'x');
    writeLegacy({ 'data.json': unified() });
    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain('(it holds "a.txt", "b.txt", "c.txt", "d.txt", "e.txt" and 2 more)');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);
});

describe('#305 F138, the review of #344 (C): what the second stage leaves for a moment is not refused', () => {
  // The second stage puts the directory in place before it renames the
  // unified file aside. A command arriving in between, on a legacy store with
  // no entry, alias or flag, met a directory that holds nothing beside a
  // legacy file, and was refused. That state alone is let through: the
  // unified `data.json` on its own, its sections empty, and no
  // `data.json.backup` for the rename to replace.
  //
  // The first answer let any legacy store that holds nothing through (the
  // confirmation pass on that round): with two empty lists beside the
  // directory and the entries in `data.json.backup`, a read replaced that
  // file. ledger-f139.test.ts has that state.
  const seeded = () => {
    fs.mkdirSync(store());
    for (const [name, bytes] of Object.entries({ '_README.md': 'x', '_aliases.json': '{}', '_confirm.json': '{}', '_epoch.json': '{"epoch":0}' })) put(name, bytes);
  };
  const EMPTY_UNIFIED = JSON.stringify({ aliases: {}, confirm: {}, entries: {} });

  it('a unified data.json with three empty sections, beside the directory the migration has just put in place: read, not refused', () => {
    projectEntry();
    seeded();
    writeLegacy({ 'data.json': EMPTY_UNIFIED });
    const r = ok(['get', '-G']);
    expect(r.all).not.toContain('The global store is not available');
    ok(['set', '-G', 'x', '1']);
    expect(ok(['get', '-G', 'x', '-p']).stdout.trim()).toBe('1');
  }, 60_000);

  const STILL_REFUSED: [string, Record<string, string>, string[]][] = [
    ['an empty data.json', { 'data.json': '' }, ['data.json']],
    ['a data.json that holds {}', { 'data.json': '{}' }, ['data.json']],
    ['three files that each hold {}', { 'entries.json': '{}', 'aliases.json': '{}', 'confirm.json': '{}' }, ['entries.json', 'aliases.json', 'confirm.json']],
    ['two lists that hold {}', { 'aliases.json': '{}', 'confirm.json': '{}' }, ['aliases.json', 'confirm.json']],
    ['the empty unified file and a list beside it', { 'data.json': EMPTY_UNIFIED, 'confirm.json': '{}' }, ['data.json', 'confirm.json']],
    ['a unified file with one flag and nothing else', { 'data.json': JSON.stringify({ aliases: {}, confirm: { 'k.v': true }, entries: {} }) }, ['data.json']],
    ['a legacy store with one flag and nothing else', { 'entries.json': '{}', 'confirm.json': JSON.stringify({ 'k.v': true }) }, ['entries.json', 'confirm.json']],
  ];
  for (const [what, files, named] of STILL_REFUSED) {
    it(`${what}: refused, as before`, () => {
      projectEntry();
      seeded();
      writeLegacy(files);
      refused(rvr(['get', '-G']), named, 'get -G');
      refused(rvr(['run', 'k.v']), named, 'run k.v');
      for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(bytes);
      expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup'))).toEqual([]);
    }, 60_000);
  }

  it('the empty unified file with a data.json.backup beside it: refused, and the backup is as it was', () => {
    projectEntry();
    seeded();
    writeLegacy({ 'data.json': EMPTY_UNIFIED });
    fs.writeFileSync(at('data.json.backup'), '{"c": "the only copy"}');
    refused(rvr(['get', '-G']), ['data.json'], 'get -G');
    expect(fs.readFileSync(at('data.json.backup'), 'utf8')).toBe('{"c": "the only copy"}');
    expect(fs.readFileSync(at('data.json'), 'utf8')).toBe(EMPTY_UNIFIED);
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
  readAsItIs('a reply', () => {
    ok(['set', '-G', 'mine', 'v']);
    ok(['reply', '-G', 'mine', 'a note']);
    fs.rmSync(path.join(store(), 'mine.json'));
    expect(fs.readdirSync(path.join(store(), '_replies')).length).toBe(1);
  });

  it('a store that holds an entry and a list that cannot be read is a store: it is read, and every run asks', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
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
