// #305 F141: a legacy file of the data directory (`data.json`, or
// `entries.json`, `aliases.json`, `confirm.json`) beside a store directory.
//
// Beside a directory that held an entry, an alias, a flag or a reply, a
// legacy file that read was renamed aside (`.backup`) without a word. Nothing
// is migrated into a store that exists, so its entries, aliases and flags
// were not taken, and an entry only that list flagged ran unasked. With the
// lists alone and a `data.json.backup` there, the backup was replaced.
//
// The rule (owner, 2026-12-07): refuse. With any legacy file beside any
// store directory the global store is not available until the files or the
// directory are moved; nothing is renamed aside or replaced; a migration
// killed between its last two renames then needs one manual step.
//
// What the confirmation pass on #344's third round left for this change:
//
// - a command arriving between the second stage's two renames is answered:
//   the question is asked with the store's lock held, which the migrating
//   command holds across both;
// - after a migration killed there, what the message says to do is true,
//   and no message says to remove a directory that is, or is about to be,
//   the store; the message names the legacy files it found;
// - the refusal's tails hold for a `data.json` that is a link;
// - the refusal of a directory that cannot be listed says to rename
//   `data.json.backup` back first where the lists stand alone.
//
// And F140's residue (owner, same day): the first stage writes nothing when
// a legacy file is no longer the one it found.
//
// The review of #346 (its findings 1 to 8, on #305 under F141): what the
// refusal says is true when it is followed, in each layout; a first stage
// killed after its write is finished by the next command; the first stage
// writes and renames nothing beside a store directory.
//
// The confirmation pass on that round (D1 to D5, same record): those
// finishing renames are made for all the older files or for none, and for
// none behind a `data.json` that is a link; an `entries.json.backup` that a
// finished migration left is not one to rename back; and where
// `data.json.backup` is replaced either way, that is said of both.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR; every spawn has a kill timeout.

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const HOOK = path.resolve('src/__tests__/helpers/legacyFileChanges.ts');
const PAUSE = path.resolve('src/__tests__/helpers/migrationPause.ts');
const PID = path.resolve('src/__tests__/helpers/pidMark.ts');
const KILL_MS = 10_000;
const LEGACY = ['data.json', 'entries.json', 'aliases.json', 'confirm.json'];

let root: string;
let proj: string;
let dataDir: string;
const at = (name: string) => path.join(dataDir, name);
const store = () => at('store');
const inStore = (name: string) => path.join(store(), name);
const put = (name: string, bytes: string) => { fs.mkdirSync(path.dirname(inStore(name)), { recursive: true }); fs.writeFileSync(inStore(name), bytes); };
/** What a flagged entry leaves behind when it runs. */
const ran = () => path.join(root, 'ran');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'DEBUG']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

/** `hook`: a change made on disk at one moment of the command (helpers/legacyFileChanges.ts). */
function rvr(args: string[], hook?: { file: string; at: string; change: string }) {
  const extra = hook ? { LEGACY_CHANGE_FILE: hook.file, LEGACY_CHANGE_AT: hook.at, LEGACY_CHANGE: hook.change } : {};
  const r = spawnSync('bun', [...(hook ? ['--preload', HOOK] : []), CLI, ...args], { cwd: proj, env: { ...env(), ...extra }, input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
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
/** The same store as a `data.json` of entries only, with its two lists. */
const entriesOnly = (): Record<string, string> => ({ 'data.json': threeFiles()['entries.json'], 'aliases.json': threeFiles()['aliases.json'], 'confirm.json': threeFiles()['confirm.json'] });
const EMPTY_UNIFIED = JSON.stringify({ aliases: {}, confirm: {}, entries: {} });

/** The project entry that only the legacy list flags. Written before any legacy file is there: the write would migrate it. */
function projectEntry(): void {
  ok(['set', 'k.v', `touch ${ran()}`]);
  expect(fs.existsSync(store()), 'a project write makes no global store').toBe(false);
}

function writeLegacy(files: Record<string, string>): void {
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(at(name), bytes);
}

/** The directory a migration of a legacy store that holds nothing puts in place. */
function seeded(): void {
  fs.mkdirSync(store());
  for (const [name, bytes] of Object.entries({ '_README.md': 'x', '_aliases.json': '{}', '_confirm.json': '{}', '_epoch.json': '{"epoch":0}' })) put(name, bytes);
}

/** The store lock, as a command that is migrating holds it: fresh for the whole test. */
function holdStoreLock(): void {
  fs.writeFileSync(at('store.lock'), '');
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(at('store.lock'), later, later);
}

/** That lock eleven seconds on, its holder dead: stale, and the next command clears it. */
function lockGoesStale(): void {
  const before = new Date(Date.now() - 11_000);
  fs.utimesSync(at('store.lock'), before, before);
}

const series = (names: string[]) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
const legacy = (files: string[]) => `the legacy store beside it (${files.join(', ')} in ${dataDir}) was not migrated`;
const THEN = 'the legacy store is then migrated, with its flags.';
/** Where no file among them holds a flag. */
const NO_FLAG = 'the legacy store is then migrated, with no flag: there is no confirm.json.';
const linkTail = () => `the legacy store is migrated, with its flags, once ${at('data.json')} is a regular file that holds the store (it is a symbolic link, and a unified store file is not read through one).`;
/** Whose flags a file of entries gets once it is renamed back: the hint says it of the `confirm.json` that is there, or of none. */
const ITS_LIST = "with the flags of the confirm.json that is there and no others, and an entry that list does not flag runs unasked unless a project's own list flags it";
const NO_LIST = "with no flag, there being no confirm.json, and every entry runs unasked unless a project's own list flags it";
/** What the hint adds where `data.json.backup` is named: renamed back, it may turn out to hold a whole store. */
const WHOLE = '; a data.json that holds a whole store is migrated alone, with its own flags';
/** The hint's middle, after the name of the file or files to rename back. */
const renameBack = () => 'holds the entries (a migration that did not finish may have renamed it aside), rename it back (to its name without .backup) first.';
/** The one copy of the aliases, where a migration renamed their file aside too. */
const aliasesBack = () => (dataDir !== undefined && fs.existsSync(at('aliases.json.backup')) && !fs.existsSync(at('aliases.json'))
  ? ' There is no aliases.json, and aliases.json.backup is there: rename it back too, or the store is migrated with no alias.' : '');
/** The hint's last sentences: the rule for the flags, by what the file renamed back holds, and the aliases. */
const rule = (flags = ITS_LIST, whole = '') => `Renamed back, a file of entries is migrated ${flags}${whole}.${aliasesBack()} `;
/** The tail after that hint: nothing of flags, and no migration promised of a file that may not read. */
const HINTED = 'the legacy store is then migrated, if each of its files can be read.';
/** F146: what moving the store directory aside costs, said wherever it is offered. */
const cost = () => ` What only ${store()} holds (an entry, an alias, a flag) is not in the migrated store.`;
const MOVED_ASIDE = ' Moved aside, what only it holds (an entry, an alias, a flag) is not in the migrated store.';
/** F139's hint, where the lists stand alone and `data.json.backup` is there. */
const RENAME_BACK = `No data.json or entries.json is among them, and data.json.backup is there: if it ${renameBack()} Otherwise the store is migrated with no entry, and data.json.backup is replaced. ${rule(ITS_LIST, WHOLE)}`;

/** What a unified `data.json.backup` gets where the lists stand alone: it is no file of entries to rename back, and it is replaced. */
const backupReplaced = () => `No data.json or entries.json is among them, so the store is migrated with no entry, and data.json.backup, which holds a store, is replaced: move it out of ${dataDir} first if it is wanted. `;
/** What keeping the store costs: said of any store, since nothing compares it with the files. */
const keepStore = (files: string[]) => `To keep the store that is in ${store()}, move ${series(files)} out of ${dataDir} and run the command again: the store is then read as it is, and what only ${files.length > 1 ? 'those files hold' : 'that file holds'} (an entry, an alias, a flag) is not in it.`;
const NO_LEGACY_STORE = 'No data.json or entries.json is among them, so there is no legacy store to keep instead.';
/** What follows a way out that leads to a migration: each `.backup` that migration replaces. */
const replaces = (names: string[]) => ` A migration renames each legacy file it takes to its name with .backup, and replaces a file that has that name: move ${series(names)} out of ${dataDir} first if ${names.length > 1 ? 'they are' : 'it is'} wanted.`;

/**
 * The refusal beside a directory that holds a store. `after`: asked once the
 * process has run its migration stages, which may have renamed a file aside.
 * With the lists alone the other way out is offered only with `hint`, for a
 * file of entries that was renamed aside.
 */
function storeRefusal(files: string[], opts: { hint?: string; then?: string; after?: boolean } = {}): string {
  const then = opts.then ?? (opts.hint ? HINTED : THEN);
  const instead = files.some(name => name === 'data.json' || name === 'entries.json')
    ? `To keep the legacy store instead, move ${store()} aside and run the command again: ${then}${cost()}`
    : opts.hint
      ? `To keep the legacy store instead: ${opts.hint}Then move ${store()} aside and run the command again: ${then}${cost()}`
      : NO_LEGACY_STORE;
  const untouched = opts.after ? 'no legacy file is renamed aside beside one' : 'nothing was renamed or overwritten';
  return `The global store is not available: the store directory ${store()} holds a store, and ${legacy(files)}. Nothing is migrated into a store directory that exists, and ${untouched}. ${keepStore(files)} ${instead}`;
}

/** The refusal beside a directory that holds no entry, alias, flag or reply (F138's). */
function emptyRefusal(files: string[], then = THEN, hint = ''): string {
  return `The global store is not available: the store directory ${store()} holds no entry, alias or flag, and ${legacy(files)}. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. ${hint}Remove ${store()} and run the command again: ${then}`;
}

/** The refusal while the store's lock cannot be taken: up to where the lock's own message begins. */
const lockRefusal = (files: string[]) => `The global store is not available: legacy store files (${files.join(', ')} in ${dataDir}) are beside the store directory ${store()}, and the store's lock could not be taken, so it is not known whether a migration is finishing there. What stopped it: Unable to acquire lock on ${store()} after 1000ms`;

function refusedWith(r: ReturnType<typeof rvr>, message: string, what: string): void {
  expect(r.status, `${what}: ${r.all}`).toBe(1);
  expect(r.stderr, what).toContain(`✗ ${message}`);
}

/** The names in the data directory that end `.backup`. */
const aside = () => fs.readdirSync(dataDir).filter(n => n.endsWith('.backup')).sort();

/** Each legacy file as written, none renamed aside, none made, no backup taken, and nothing run. */
function expectUntouched(files: Record<string, string>, what = ''): void {
  for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), `${what} ${name}`).toBe(bytes);
  expect(aside(), `${what}: nothing renamed aside`).toEqual([]);
  expect(fs.readdirSync(dataDir).filter(n => LEGACY.includes(n)).sort(), what).toEqual(Object.keys(files).sort());
  expect(fs.existsSync(at('.backups')), `${what}: no backup`).toBe(false);
  expect(fs.existsSync(ran()), `${what}: nothing ran`).toBe(false);
}

/** The legacy store migrated whole, each of `names` renamed aside, and both flagged entries asking. */
function expectMigrates(names: string[]): void {
  expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
  expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
  expect(JSON.parse(fs.readFileSync(inStore('_aliases.json'), 'utf8'))).toEqual({ al: 'a.b' });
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

/** The store directory moved out of the data directory, as the refusal says. */
function moveStoreAside(): void {
  fs.renameSync(store(), path.join(root, 'store-aside'));
}

beforeAll(() => {
  assertDistHonorsDataDir();
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-f141-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(proj, '.reverie'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(dataDir);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F141: a legacy file beside a store that holds data is refused, and nothing is renamed aside', () => {
  /** What makes a directory a store, each on its own. */
  const HOLDS: [string, () => void][] = [
    ['an entry', () => { ok(['set', '-G', 'mine', 'v']); }],
    ['only an alias', () => { ok(['set', '-G', 'mine', 'v', '-a', 'm']); fs.rmSync(inStore('mine.json')); }],
    ['only a flag', () => { ok(['set', '-G', 'mine', 'v', '--confirm']); fs.rmSync(inStore('mine.json')); }],
    ['only a reply', () => {
      ok(['set', '-G', 'mine', 'v']);
      ok(['reply', '-G', 'mine', 'a note']);
      fs.rmSync(inStore('mine.json'));
      expect(fs.readdirSync(inStore('_replies')).length).toBe(1);
    }],
  ];
  for (const [what, hold] of HOLDS) {
    it(`a store that holds ${what}, a unified data.json beside it: the entry its list flags does not run, in any output mode`, () => {
      projectEntry();
      hold();
      const held = fs.readdirSync(store()).sort();
      const files = { 'data.json': unified() };
      writeLegacy(files);
      const message = storeRefusal(['data.json']);

      for (const args of [['run', 'k.v'], ['run', 'k.v', '-y'], ['run', '-G', 'a.b', '-y'], ['get', '-G'], ['get', 'k.v'], ['set', '-G', 'x', '1'], ['context']]) {
        refusedWith(rvr(args), message, args.join(' '));
        expectUntouched(files, args.join(' '));
      }
      for (const args of [['--json', 'run', 'k.v'], ['run', 'k.v', '--json']]) {
        const r = rvr(args);
        expect(r.status, args.join(' ')).toBe(1);
        const answer = JSON.parse(r.stdout) as { ok: boolean; error: { code: string; message: string } };
        expect(answer.ok).toBe(false);
        expect(answer.error.code).toBe('IO');
        expect(answer.error.message).toBe(message);
      }
      expectUntouched(files);
      expect(fs.readdirSync(store()).sort(), 'the store is as it was').toEqual(held);
    }, 60_000);
  }

  for (const [layout, make] of [
    ['a data.json of entries only, with its lists', entriesOnly],
    ['the three files from before data.json', threeFiles],
  ] as [string, () => Record<string, string>][]) {
    it(`${layout}, beside a store that holds an entry: no first stage runs, and each way out is as the message says`, () => {
      projectEntry();
      ok(['set', '-G', 'mine', 'v']);
      const files = make();
      writeLegacy(files);
      const names = LEGACY.filter(n => n in files);
      for (const args of [['run', 'k.v'], ['run', 'k.v', '-y'], ['get', '-G', 'mine']]) {
        refusedWith(rvr(args), storeRefusal(names), args.join(' '));
        expectUntouched(files, args.join(' '));
      }

      // To keep the legacy store: the directory moved aside, it migrates whole.
      moveStoreAside();
      expectMigrates(names);
      expect(rvr(['get', '-G', 'mine']).status, 'the store moved aside is no longer read').toBe(1);
    }, 60_000);
  }

  it('the ledger\'s case, a legacy confirm.json that flags a project entry: refused; the file moved out, the store is read as it was', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    const files = { 'confirm.json': JSON.stringify({ 'k.v': true }) };
    writeLegacy(files);
    for (const args of [['run', 'k.v'], ['run', 'k.v', '-y']]) {
      refusedWith(rvr(args), storeRefusal(['confirm.json']), args.join(' '));
      expectUntouched(files, args.join(' '));
    }

    // To keep the store: the file moved out of the data directory.
    fs.renameSync(at('confirm.json'), path.join(root, 'confirm.json'));
    expect(ok(['get', '-G', 'mine', '-p']).stdout.trim()).toBe('v');
    expect(aside()).toEqual([]);
  }, 60_000);

  // The review of #346 (1). "The directory then holds everything that file
  // holds" was said of any unified `data.json` beside any store. Here the
  // store is the user's own and holds none of it: with the file moved out,
  // the entry its list flags ran.
  it('a unified data.json put beside a store that holds none of it: the message does not say the store holds what the file holds, and says what moving it out costs', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    writeLegacy({ 'data.json': unified() });
    const r = rvr(['run', 'k.v']);
    refusedWith(r, storeRefusal(['data.json']), 'run k.v');
    expect(r.stderr).not.toContain('holds everything');
    expect(r.stderr).not.toContain('stopped before its last step');
    expect(r.stderr).toContain(`move data.json out of ${dataDir} and run the command again: the store is then read as it is, and what only that file holds (an entry, an alias, a flag) is not in it.`);

    // As it says: the file moved out, the store is read as it is, and the flag only the file held is not in it.
    fs.renameSync(at('data.json'), path.join(root, 'data.json'));
    expect(ok(['get', '-G', 'mine', '-p']).stdout.trim()).toBe('v');
    expect(rvr(['get', '-G', 'a.b']).status, 'the entry only the file held').toBe(1);
    expect(ok(['confirm', 'list', '-G']).stdout).not.toContain('k.v');
  }, 60_000);

  // The review of #346 (2). With the lists alone, "to keep the legacy store
  // instead" was offered, and with a `data.json.backup` there, renaming it
  // back first. Every finished migration leaves a unified one: renamed
  // back, it was migrated alone, the list was refused beside the store it
  // made, and the same words were printed again.
  it('a stray confirm.json beside a store a migration made: no legacy store is offered to keep, and nothing is said of renaming the migration\'s own backup back', () => {
    projectEntry();
    writeLegacy({ 'data.json': unified() });
    ok(['get', '-G', 'a.b']);
    expect(aside()).toEqual(['data.json.backup']);
    const backup = fs.readFileSync(at('data.json.backup'), 'utf8');
    const files = { 'confirm.json': JSON.stringify({ 'x.y': true }) };
    writeLegacy(files);

    for (const args of [['run', 'k.v', '-y'], ['get', '-G']]) {
      const r = rvr(args);
      refusedWith(r, storeRefusal(['confirm.json']), args.join(' '));
      expect(r.stderr, args.join(' ')).not.toContain('rename it back');
      expect(r.stderr, args.join(' ')).not.toContain('To keep the legacy store instead');
      expect(r.stderr, args.join(' ')).toEndWith(`${NO_LEGACY_STORE}\n`);
      expect(fs.readFileSync(at('data.json.backup'), 'utf8'), args.join(' ')).toBe(backup);
      expect(fs.readFileSync(at('confirm.json'), 'utf8'), args.join(' ')).toBe(files['confirm.json']);
    }

    // The one way out it gives: the file moved out, and the store asks as before.
    fs.renameSync(at('confirm.json'), path.join(root, 'confirm.json'));
    expect(rvr(['run', 'k.v']).stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('the same file, the directory moved aside all the same: its flag is migrated, and the entry asks', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    writeLegacy({ 'confirm.json': JSON.stringify({ 'k.v': true }) });
    refusedWith(rvr(['run', 'k.v']), storeRefusal(['confirm.json']), 'run k.v');

    moveStoreAside();
    const asked = rvr(['run', 'k.v']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // The pass on #344's second round: the first stage unified the two lists,
  // and the second renamed that file over `data.json.backup`, the only copy
  // of the entries, beside a store that was read as before.
  it('the lists alone and a data.json.backup that holds the entries: the backup is not replaced, and the message says to rename it back first', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    const files = { 'aliases.json': threeFiles()['aliases.json'], 'confirm.json': threeFiles()['confirm.json'] };
    writeLegacy(files);
    const entries = threeFiles()['entries.json'];
    fs.writeFileSync(at('data.json.backup'), entries);

    for (const args of [['get', '-G'], ['run', 'k.v'], ['set', '-G', 'x', '1']]) {
      refusedWith(rvr(args), storeRefusal(['aliases.json', 'confirm.json'], { hint: RENAME_BACK }), args.join(' '));
      expect(fs.readFileSync(at('data.json.backup'), 'utf8'), `${args.join(' ')}: the only copy of the entries`).toBe(entries);
      expect(aside()).toEqual(['data.json.backup']);
      for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(bytes);
      expect(fs.existsSync(at('data.json')), 'no unified file was written').toBe(false);
      expect(fs.existsSync(ran())).toBe(false);
    }

    // As the message says: the file renamed back, then the directory moved aside.
    fs.renameSync(at('data.json.backup'), at('data.json'));
    refusedWith(rvr(['get', '-G']), storeRefusal(['data.json', 'aliases.json', 'confirm.json']), 'the file renamed back');
    moveStoreAside();
    expectMigrates(['data.json', 'aliases.json', 'confirm.json']);
  }, 60_000);

  it('a reset, an import and an export are refused before a backup or a file is written', () => {
    ok(['set', '-G', 'mine', 'v']);
    const files = { 'data.json': unified() };
    writeLegacy(files);
    const out = path.join(root, 'out.json');
    const imp = path.join(root, 'imp-confirm.json');
    fs.writeFileSync(imp, JSON.stringify({ 'z.z': true }));
    const message = storeRefusal(['data.json']);

    for (const args of [['data', 'reset', 'all', '-G', '-f'], ['data', 'reset', 'confirm', '-G', '-f'], ['data', 'import', 'confirm', imp, '-G', '-f'], ['data', 'export', 'confirm', '-G', '-o', out], ['data', 'export', 'all', '-G', '-o', out]]) {
      refusedWith(rvr(args), message, args.join(' '));
    }
    const json = JSON.parse(rvr(['--json', 'data', 'import', 'confirm', imp, '-G', '-p']).stdout) as { error: { code: string } };
    expect(json.error.code).toBe('IO');
    expect(fs.existsSync(out), 'no export was written').toBe(false);
    expectUntouched(files);
    expect(fs.existsSync(inStore('mine.json')), 'the store was not reset').toBe(true);
  }, 60_000);

  // A server that had the store open went on answering from it, the legacy
  // file unseen: the entry its list flags ran.
  it('MCP: a legacy file put beside the store a server has open is refused on its next call, and served again once the file is moved out', async () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      const before = await session.call('reverie_get', { key: 'mine', scope: 'global' });
      expect(before.isError).not.toBe(true);

      const files = { 'data.json': unified() };
      writeLegacy(files);
      const message = storeRefusal(['data.json']);
      for (const [tool, args] of [['reverie_run', { key: 'k.v' }], ['reverie_run', { key: 'k.v', scope: 'project', force: true }], ['reverie_get', { key: 'mine', scope: 'global' }], ['reverie_set', { key: 'x', value: '1', scope: 'global' }]] as [string, Record<string, unknown>][]) {
        const r = await session.call(tool, args);
        expect(r.isError, tool).toBe(true);
        expect(r.content.map(c => c.text).join('\n'), tool).toStartWith(message);
        expectUntouched(files, tool);
      }

      fs.renameSync(at('data.json'), path.join(root, 'data.json'));
      const after = await session.call('reverie_get', { key: 'mine', scope: 'global' });
      expect(after.isError).not.toBe(true);
      expect(after.content[0].text).toContain('v');
      expect(fs.existsSync(inStore('x.json')), 'the refused write wrote nothing').toBe(false);
    } finally {
      session.close();
    }
  }, 60_000);

  it('MCP: with the directory moved aside instead, the same server migrates the legacy store on its next call', async () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      expect((await session.call('reverie_get', { key: 'mine', scope: 'global' })).isError).not.toBe(true);
      writeLegacy({ 'data.json': unified() });
      expect((await session.call('reverie_run', { key: 'k.v' })).isError).toBe(true);

      moveStoreAside();
      const run = await session.call('reverie_run', { key: 'k.v' });
      expect(run.content[0].text).toContain('requires confirmation');
      const read = await session.call('reverie_get', { key: 'a.b', scope: 'global' });
      expect(read.content[0].text).toContain('touch');
      expect(fs.existsSync(ran())).toBe(false);
    } finally {
      session.close();
    }
  }, 60_000);
});

describe('#305 F141, the review of #346 (6): a server that migrated when it started does not say nothing was renamed', () => {
  // An MCP server reads its instructions from the store as it starts, and
  // so runs the stages then. With a unified `data.json` and an older list
  // that holds something else, it migrated the first, renamed it aside, and
  // its first call was told "nothing was renamed or overwritten".
  it('the first call\'s refusal says what the rule is, and not that nothing was renamed', async () => {
    projectEntry();
    writeLegacy({ 'data.json': unified(), 'confirm.json': JSON.stringify({ 'x.y': true }) });
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      const r = await session.call('reverie_get', { key: 'a.b', scope: 'global' });
      expect(fs.existsSync(at('data.json.backup')), 'the server migrated data.json and renamed it aside').toBe(true);
      expect(r.isError).toBe(true);
      const text = r.content.map(c => c.text).join('\n');
      expect(text).toStartWith(storeRefusal(['confirm.json'], { after: true }));
      expect(text).not.toContain('nothing was renamed or overwritten');
      expect(text).not.toContain('Nothing was renamed or overwritten');
      // And on every call after it.
      const again = await session.call('reverie_run', { key: 'k.v' });
      expect(again.content.map(c => c.text).join('\n')).toStartWith(storeRefusal(['confirm.json'], { after: true }));
      expect(fs.existsSync(ran())).toBe(false);
    } finally {
      session.close();
    }
  }, 60_000);

  // D5 of the pass on the round: the refusal while the store's lock cannot
  // be taken is built on another line, and said "nothing was renamed" there
  // with every test passing.
  it('with the store\'s lock held, that server\'s refusal does not say nothing was renamed either', async () => {
    projectEntry();
    writeLegacy({ 'data.json': unified() });
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      const served = await session.call('reverie_get', { key: 'a.b', scope: 'global' });
      expect(served.isError, `the server migrated when it started, and serves the store: ${JSON.stringify(served.content)}`).toBeFalsy();
      expect(aside()).toEqual(['data.json.backup']);
      fs.writeFileSync(at('confirm.json'), JSON.stringify({ 'x.y': true }));
      holdStoreLock();

      const r = await session.call('reverie_get', { key: 'a.b', scope: 'global' });
      expect(r.isError).toBe(true);
      const text = r.content.map(c => c.text).join('\n');
      expect(text).toStartWith(lockRefusal(['confirm.json']));
      expect(text).toContain('No legacy file is renamed aside beside a store directory.');
      expect(text).not.toContain('Nothing was renamed or overwritten');
      expect(text).not.toMatch(/\b(re)?mov(e|ing)\b/i);
    } finally {
      session.close();
    }
  }, 60_000);
});

describe('#305 F141: what a store directory holds only picks the advice', () => {
  const CONTROL = String.fromCharCode(1);
  /** Shapes the store's own reader rejects in part, and one it reaches only where a disk ignores case: each was a store, and the entry ran. */
  const SHAPES: [string, () => void][] = [
    ['a reply-named file whose body is no reply', () => put('_replies/mine@20261201T101010123Z-n-ada-0a1b2c.json', '{"x": 1}')],
    ['a list whose only name holds a control character', () => put('_confirm.json', JSON.stringify({ [`a${CONTROL}b`]: true }))],
    ['a list with one valid value and one that is not', () => put('_confirm.json', '{"other.key": true, "x": "no"}')],
    ['an alias map with one valid target and one that is not', () => put('_aliases.json', '{"m": "other.key", "n": 1}')],
    ['an entry file that holds {"value":{}}', () => put('x.json', '{"value":{}}')],
    ['an entry under a name in capitals (X.JSON)', () => put('X.JSON', '{"value": "v"}')],
    ['a list under a name in capitals (_CONFIRM.JSON)', () => put('_CONFIRM.JSON', '{"other.key": true}')],
    ['an entry, and a confirmation list that cannot be read', () => { ok(['set', '-G', 'mine', 'v']); put('_confirm.json', '{"k.v": tr'); }],
  ];
  for (const [what, make] of SHAPES) {
    it(`${what}: refused beside a legacy store, the entry does not run, and nothing is renamed aside`, () => {
      projectEntry();
      make();
      const files = { 'data.json': unified() };
      writeLegacy(files);
      for (const args of [['run', 'k.v'], ['run', 'k.v', '-y'], ['get', '-G']]) {
        const r = rvr(args);
        expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
        expect(r.stderr, args.join(' ')).toContain(`✗ The global store is not available: the store directory ${store()} holds `);
        expect(r.stderr, args.join(' ')).toContain(legacy(['data.json']));
        expectUntouched(files, args.join(' '));
      }
    }, 60_000);
  }

  it('store as a link that leads nowhere: refused, and the message says what it is', () => {
    projectEntry();
    fs.symlinkSync(path.join(root, 'no-such-directory'), store());
    const files = { 'data.json': unified() };
    writeLegacy(files);
    const message = `The global store is not available: the store directory ${store()} cannot be read (it is a symbolic link that leads to no directory), and ${legacy(['data.json'])}. Nothing was renamed or overwritten. Make ${store()} a directory that can be read, or move it aside, and run the command again.${MOVED_ASIDE}`;
    for (const args of [['run', 'k.v'], ['get', '-G'], ['set', '-G', 'x', '1']]) {
      refusedWith(rvr(args), message, args.join(' '));
      expectUntouched(files, args.join(' '));
      expect(fs.readlinkSync(store()), 'the link is as it was').toBe(path.join(root, 'no-such-directory'));
    }
    fs.rmSync(store());
    expectMigrates(['data.json']);
  }, 60_000);
});

describe('#305 F141: a migration between its last two renames', () => {
  // The second stage puts the directory in place and then renames its
  // unified file aside, with the store's lock held across both. A command
  // that arrives in between waits for that lock, and by the time it has it
  // the file is aside. It was refused there, on a legacy store that holds
  // nothing: 10 of 19,578 reads in the pass on #344's third round. The
  // second rename and the release are made at the command's first wait for
  // the lock by a preload (helpers/legacyFileChanges.ts).
  const ENDS = { file: 'store.lock', at: 'lock-wait', change: 'second-stage-ends' };

  for (const [what, make] of [
    ['', seeded],
    [', a .DS_Store in the directory', () => { seeded(); put('.DS_Store', 'x'); }],
  ] as [string, () => void][]) {
    it(`a command that arrives there on a legacy store that holds nothing${what} is answered, not refused`, () => {
      make();
      writeLegacy({ 'data.json': EMPTY_UNIFIED });
      holdStoreLock();
      const r = rvr(['get', '-G'], ENDS);
      expect(fs.existsSync(at('data.json')), `the migration ended while the command waited: ${r.all}`).toBe(false);
      expect(fs.existsSync(at('data.json.backup'))).toBe(true);
      expect(fs.existsSync(at('store.lock')), 'the lock is released').toBe(false);
      expect(r.status, r.all).toBe(0);
      expect(r.all).not.toContain('The global store is not available');
      ok(['set', '-G', 'x', '1']);
      expect(ok(['get', '-G', 'x', '-p']).stdout.trim()).toBe('1');
    }, 60_000);
  }

  /** What a real migration leaves there: the directory holding all of the legacy store, the unified file still beside it. */
  function stoppedBeforeItsLastRename(): void {
    fs.writeFileSync(at('data.json'), unified());
    ok(['get', '-G']);
    expect(aside()).toEqual(['data.json.backup']);
    fs.renameSync(at('data.json.backup'), at('data.json'));
  }

  it('a command that arrives there on a legacy store that holds data is answered from the store', () => {
    projectEntry();
    stoppedBeforeItsLastRename();
    holdStoreLock();
    const r = rvr(['get', '-G', 'a.b'], ENDS);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain('touch');
    expect(fs.existsSync(at('data.json'))).toBe(false);
    const asked = rvr(['run', 'k.v']);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // W3 and W4 of that pass. The command killed there leaves its lock for
  // ten seconds. A command refused meanwhile was told to remove the
  // directory, which a migration still running makes the live store a
  // moment later: followed after writes had landed, they went with it.
  it('killed there: while its lock stands the refusal names nothing to move or remove, and then the one manual step is true', () => {
    projectEntry();
    stoppedBeforeItsLastRename();
    const files = { 'data.json': unified() };
    holdStoreLock();

    for (const args of [['get', '-G'], ['run', 'k.v'], ['set', '-G', 'x', '1']]) {
      const r = rvr(args);
      refusedWith(r, lockRefusal(['data.json']), args.join(' '));
      expect(r.stderr, args.join(' ')).toContain('clears after 10 seconds');
      expect(r.stderr, args.join(' ')).not.toMatch(/\b(re)?mov(e|ing)\b/i);
      expect(r.stderr, args.join(' ')).toEndWith('Nothing was renamed or overwritten.\n');
      expectUntouched(files, args.join(' '));
    }

    // Ten seconds on the dead command's lock is cleared, and the refusal says what to do.
    lockGoesStale();
    const r = rvr(['get', '-G']);
    refusedWith(r, storeRefusal(['data.json']), 'the lock stale');
    expect(r.stderr).not.toContain(`Remove ${store()}`);
    expect(r.stderr).not.toContain('remove');
    expectUntouched(files, 'the lock stale');

    // The one manual step: the file moved out. The store holds all it held.
    fs.renameSync(at('data.json'), path.join(root, 'data.json'));
    expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
    for (const args of [['run', 'k.v'], ['run', '-G', 'a.b'], ['run', 'al']]) {
      expect(rvr(args).stderr, args.join(' ')).toContain('requires confirmation');
    }
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('killed there on a legacy store that holds nothing: no "Remove" while its lock stands; after, the directory removed, the store is migrated', () => {
    seeded();
    const files = { 'data.json': EMPTY_UNIFIED };
    writeLegacy(files);
    holdStoreLock();
    const held = rvr(['get', '-G']);
    refusedWith(held, lockRefusal(['data.json']), 'the lock held');
    expect(held.stderr).not.toMatch(/\b(re)?mov(e|ing)\b/i);
    expectUntouched(files, 'the lock held');

    lockGoesStale();
    refusedWith(rvr(['get', '-G']), emptyRefusal(['data.json']), 'the lock stale');
    expectUntouched(files, 'the lock stale');
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    expect(aside()).toEqual(['data.json.backup']);
    ok(['set', '-G', 'x', '1']);
  }, 60_000);

  // A lock that cannot be made is no lock taken either: nothing is told from
  // the files alone, and nothing to move is named. The store was read, and
  // the entry the legacy list flags ran.
  it.skipIf(process.getuid?.() === 0)('a data directory that takes no write: refused as while the lock is held, and what stopped it is said', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    const files = { 'confirm.json': JSON.stringify({ 'k.v': true }) };
    writeLegacy(files);
    fs.chmodSync(dataDir, 0o555);
    try {
      for (const args of [['get', '-G', 'mine'], ['run', 'k.v'], ['run', 'k.v', '-y']]) {
        const r = rvr(args);
        expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
        expect(r.stderr, args.join(' ')).toContain(`✗ The global store is not available: legacy store files (confirm.json in ${dataDir}) are beside the store directory ${store()}, and the store's lock could not be taken, so it is not known whether a migration is finishing there. What stopped it: EACCES`);
        expect(r.stderr, args.join(' ')).not.toMatch(/\b(re)?mov(e|ing)\b/i);
        expect(fs.existsSync(ran()), args.join(' ')).toBe(false);
      }
    } finally {
      fs.chmodSync(dataDir, 0o755);
    }
    expect(fs.readFileSync(at('confirm.json'), 'utf8')).toBe(files['confirm.json']);
    expect(aside()).toEqual([]);
  }, 60_000);

  // D5 of the pass on the round: with the lock not taken, the refusal is
  // for the legacy files as they are when the wait ends, and a refusal for
  // the files as first seen passed every test. Another command holds the
  // lock for the whole wait, and the unified file is renamed aside
  // meanwhile (a migration whose own lock had gone stale, ending).
  it('the lock held for the whole wait and the legacy file gone by its end: there is nothing to refuse for, and the command is answered from the store', () => {
    projectEntry();
    stoppedBeforeItsLastRename();
    holdStoreLock();
    const r = rvr(['get', '-G', 'a.b'], { file: 'store.lock', at: 'lock-wait', change: 'renamed-aside' });
    expect(fs.existsSync(at('data.json')), `the preload renamed the file aside: ${r.all}`).toBe(false);
    expect(fs.existsSync(at('store.lock')), 'the lock is still held').toBe(true);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain('touch');
    expect(r.all).not.toContain('The global store is not available');
  }, 60_000);

  // The same pass, and the review before it: the refusal is kept for the
  // rest of the call (asking can wait the lock out, a second for each look
  // at the global store), and nothing failed when it was not. Whether it
  // is asked for again is told without a clock: the second look in one
  // call throws the very refusal the first made, and the first look of the
  // next call (rescanStores, as each MCP call begins) makes its own.
  it('within one call the refusal is asked for once and thrown again as it is; the next call asks again', () => {
    projectEntry();
    stoppedBeforeItsLastRename();
    const script = `
      import { loadEntries, rescanStores } from ${JSON.stringify(path.resolve('dist/store.js'))};
      const refused = () => { try { loadEntries('global'); } catch (err) { return err; } };
      const first = refused();
      const again = refused();
      rescanStores();
      const next = refused();
      console.log(JSON.stringify({ first: first?.name, sameAgain: again === first, next: next?.name, nextIsItsOwn: next !== first }));
    `;
    const r = spawnSync('bun', ['-e', script], { cwd: proj, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
    expect(r.status, r.stderr.toString()).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toEqual({ first: 'LegacyMigrationRefusal', sameAgain: true, next: 'LegacyMigrationRefusal', nextIsItsOwn: true });
  }, 60_000);

  // In 1 of 26 texts kept from real runs the legacy file was gone between
  // the check and the message, which listed the files again: it named none
  // ("( in <dir>)") and carried F139's hint to rename `data.json.backup`
  // back. The files are listed once, with the lock held, and looked for
  // once more when the directory has been read: with none left there is
  // nothing to refuse for. "Remove <store>" was said here of the directory
  // the next command reads as the store.
  it('a legacy file gone while the directory is read: the command is answered, and is not told to remove the store', () => {
    seeded();
    writeLegacy({ 'data.json': EMPTY_UNIFIED });
    const r = rvr(['get', '-G'], { file: path.join('store', '_confirm.json'), at: 'store-look', change: 'second-stage-ends' });
    expect(fs.existsSync(at('data.json')), 'the preload renamed the file aside').toBe(false);
    expect(fs.existsSync(at('data.json.backup'))).toBe(true);
    expect(r.status, r.all).toBe(0);
    expect(r.all).not.toContain('The global store is not available');
    expect(r.all).not.toContain('Remove');
    ok(['set', '-G', 'x', '1']);
    expect(ok(['get', '-G', 'x', '-p']).stdout.trim()).toBe('1');
  }, 60_000);

  // The same moment beside a store that holds data: answered from it.
  it('the same beside a store that holds data: the command is answered from the store', () => {
    projectEntry();
    stoppedBeforeItsLastRename();
    // The alias map is the first name in it that shows a store.
    const r = rvr(['get', '-G', 'a.b'], { file: path.join('store', '_aliases.json'), at: 'store-look', change: 'second-stage-ends' });
    expect(fs.existsSync(at('data.json')), `the preload renamed the file aside: ${r.all}`).toBe(false);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain('touch');
  }, 60_000);
});

describe('#305 F141: a store directory that is there only after the command\'s first look', () => {
  // The first stage takes a unified `data.json` and leaves the files from
  // before it where they are. The store the second stage then made was read,
  // without the flags of the `confirm.json` still beside it, and the next
  // command unified those files and renamed them aside unmigrated.
  it('a unified data.json and the three files from before it: the unified file is migrated, and the command is refused for the three left beside the store', () => {
    projectEntry();
    const older = { 'entries.json': JSON.stringify({ old: 'entry' }), 'aliases.json': '{}', 'confirm.json': JSON.stringify({ 'k.v': true }) };
    writeLegacy(older);
    fs.writeFileSync(at('data.json'), JSON.stringify({ entries: { a: { b: `touch ${ran()}` } }, aliases: { al: 'a.b' }, confirm: { 'a.b': true } }));
    const names = ['entries.json', 'aliases.json', 'confirm.json'];

    const first = rvr(['run', 'k.v']);
    refusedWith(first, storeRefusal(names, { after: true }), 'the first command');
    expect(first.stderr, 'it renamed data.json aside, and does not say that nothing was').not.toContain('nothing was renamed');
    expect(fs.existsSync(ran()), 'the entry the older list flags did not run').toBe(false);
    expect(aside()).toEqual(['data.json.backup']);
    for (const [name, bytes] of Object.entries(older)) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(bytes);

    // Every command after it: the same files, and nothing more is renamed.
    for (const args of [['run', 'k.v'], ['run', 'k.v', '-y'], ['get', '-G']]) {
      refusedWith(rvr(args), storeRefusal(names), args.join(' '));
      expect(aside()).toEqual(['data.json.backup']);
      expect(fs.existsSync(ran())).toBe(false);
    }

    // To keep the store: the three moved out. It holds what data.json held.
    for (const name of names) fs.renameSync(at(name), path.join(root, name));
    expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
    expect(rvr(['run', '-G', 'a.b']).stderr).toContain('requires confirmation');
    expect(fs.readFileSync(at('data.json.backup'), 'utf8'), 'the backup of the migrated file is as that migration left it').toContain('"al"');
  }, 60_000);

  // The second stage renamed a unified file aside when it found the
  // directory there ("lingering after a previous migration"), whoever had
  // made it. For the global store it leaves the file, and the look after
  // the stages refuses. The directory is put in place at the first stage's
  // read by a preload: a command whose lock went stale, still migrating.
  it('a directory put in place while the stages run: the unified file is not renamed aside, and the command is refused', () => {
    projectEntry();
    fs.writeFileSync(at('data.json'), unified());
    ok(['get', '-G']);
    fs.renameSync(store(), path.join(root, 'store-made'));
    fs.renameSync(at('data.json.backup'), at('data.json'));
    const files = { 'data.json': unified() };

    const r = rvr(['run', 'k.v'], { file: 'data.json', at: 'migration', change: 'store-in-place' });
    expect(fs.existsSync(store()), `the preload put the directory in place: ${r.all}`).toBe(true);
    refusedWith(r, storeRefusal(['data.json'], { after: true }), 'run k.v');
    expectUntouched(files, 'run k.v');

    refusedWith(rvr(['get', '-G']), storeRefusal(['data.json']), 'the next command');
    expectUntouched(files, 'the next command');
    fs.renameSync(at('data.json'), path.join(root, 'data.json'));
    expect(rvr(['run', 'k.v']).stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  /** A store a migration made, set beside the data directory for the preload to put in place (`store-in-place`). */
  function storeMadeElsewhere(): void {
    fs.writeFileSync(at('data.json'), unified());
    ok(['get', '-G']);
    fs.renameSync(store(), path.join(root, 'store-made'));
    fs.rmSync(at('data.json.backup'));
  }

  // The first stage unified the files and renamed them aside whatever was
  // at the store's path by then. A second command gets a directory there
  // without a stale lock: it migrates a unified `data.json` and is refused
  // for older files beside it, while this one waits for the lock.
  const LAYOUTS: [string, () => Record<string, string>, string][] = [
    ['the three files from before data.json', threeFiles, 'confirm.json'],
    ['a data.json of entries only, with its lists', entriesOnly, 'aliases.json'],
  ];
  for (const [layout, make, list] of LAYOUTS) {
    it(`${layout}, a directory put in place before the first stage writes: nothing is written or renamed aside, and the command is refused`, () => {
      projectEntry();
      storeMadeElsewhere();
      const files = make();
      writeLegacy(files);
      const names = LEGACY.filter(n => n in files);

      const r = rvr(['run', 'k.v'], { file: list, at: 'migration', change: 'store-in-place' });
      expect(fs.existsSync(store()), `the preload put the directory in place: ${r.all}`).toBe(true);
      refusedWith(r, storeRefusal(names, { after: true }), 'run k.v');
      expectUntouched(files, 'run k.v');
      refusedWith(rvr(['get', '-G']), storeRefusal(names), 'the next command');
      expectUntouched(files, 'the next command');
    }, 60_000);
  }

  // D5 of the pass on the round: "is something at the store's path" asked
  // by `existsSync`, or of a directory alone, passed every test, since what
  // those above put in place is a directory. A regular file is something
  // there, and so is a link that leads nowhere.
  const NO_DIRECTORY: [string, string, string][] = [
    ['a regular file', 'store-file-in-place', 'cannot be read (not a directory'],
    ['a link that leads nowhere', 'store-link-in-place', 'cannot be read (it is a symbolic link that leads to no directory)'],
  ];
  for (const [what, change, why] of NO_DIRECTORY) {
    for (const [layout, make, list] of LAYOUTS) {
      it(`${layout}, ${what} put at the store's path before the first stage writes: nothing is written or renamed aside, and the command is refused`, () => {
        projectEntry();
        const files = make();
        writeLegacy(files);

        const r = rvr(['run', 'k.v'], { file: list, at: 'migration', change });
        expect(fs.lstatSync(store(), { throwIfNoEntry: false }) !== undefined, `the preload put it in place: ${r.all}`).toBe(true);
        expect(r.status, r.all).toBe(1);
        expect(r.stderr).toContain('✗ The global store is not available');
        expectUntouched(files, 'run k.v');

        const next = rvr(['get', '-G']);
        expect(next.status, next.all).toBe(1);
        expect(next.stderr).toContain(`✗ The global store is not available: the store directory ${store()} ${why}`);
        expectUntouched(files, 'the next command');
      }, 60_000);
    }
  }
});

describe('#305 F141, the review of #346 (3): a first stage killed after its write is finished by the next command', () => {
  // The first stage writes the unified file and then renames the files it
  // came from aside. Killed in between, it left them beside the unified
  // file: the next command migrated that file and was refused for them, and
  // so was every command after it. The states are a real first stage's: a
  // whole migration, with the files it had not yet renamed put back.
  /** Migrated, then as the first stage had left it with `left` not yet renamed aside. */
  function killedAfterItsWrite(files: Record<string, string>, left: string[]): void {
    writeLegacy(files);
    ok(['get', '-G']);
    fs.rmSync(store(), { recursive: true });
    fs.renameSync(at('data.json.backup'), at('data.json'));
    for (const name of left) fs.renameSync(at(`${name}.backup`), at(name));
    expect(fs.readdirSync(dataDir).filter(n => LEGACY.includes(n)).sort()).toEqual(['data.json', ...left].sort());
  }

  const KILLED: [string, () => Record<string, string>, string[]][] = [
    ['the three files, killed before the first rename', threeFiles, ['entries.json', 'aliases.json', 'confirm.json']],
    ['the three files, killed before the second', threeFiles, ['aliases.json', 'confirm.json']],
    ['the three files, killed before the last', threeFiles, ['confirm.json']],
    ['a data.json of entries only, killed before the first rename', entriesOnly, ['aliases.json', 'confirm.json']],
    ['a data.json of entries only, killed before the last', entriesOnly, ['confirm.json']],
  ];
  for (const [what, make, left] of KILLED) {
    it(`${what}: the next command renames aside what the unified file holds, migrates, and asks`, () => {
      projectEntry();
      killedAfterItsWrite(make(), left);
      const asked = rvr(['run', 'k.v']);
      expect(asked.status, asked.all).toBe(1);
      expect(asked.stderr).toContain('requires confirmation');
      expect(asked.all).not.toContain('The global store is not available');
      expectMigrates(['data.json', ...left]);
    }, 60_000);
  }

  // Only what the unified file holds: with a list that holds anything else
  // none is renamed aside (D4 of the pass on the round: they went one by
  // one, and the list that matched went aside without the one that did
  // not), and the command is refused for both beside the store. The stage
  // that was killed had renamed `entries.json` aside, and the unified file
  // this command migrated holds the same entries: no legacy store is
  // offered to keep, and nothing is said of renaming that file back (D2).
  for (const [what, change] of [
    ['one flag more than the unified file', () => fs.writeFileSync(at('confirm.json'), JSON.stringify({ 'a.b': true, 'k.v': true, 'x.y': true }))],
    ['one flag fewer than the unified file', () => fs.writeFileSync(at('confirm.json'), JSON.stringify({ 'a.b': true }))],
    ['nothing, where the unified file holds two flags', () => fs.writeFileSync(at('confirm.json'), '')],
  ] as [string, () => void][]) {
    it(`a confirm.json that holds ${what}: it stays, and so does the list that holds the same`, () => {
      projectEntry();
      killedAfterItsWrite(threeFiles(), ['aliases.json', 'confirm.json']);
      change();
      const bytes = fs.readFileSync(at('confirm.json'), 'utf8');

      const r = rvr(['run', 'k.v']);
      refusedWith(r, storeRefusal(['aliases.json', 'confirm.json'], { after: true }), 'run k.v');
      expect(r.stderr).not.toContain('rename it back');
      expect(fs.readFileSync(at('confirm.json'), 'utf8'), 'the list that differs is as it was').toBe(bytes);
      expect(fs.readFileSync(at('aliases.json'), 'utf8'), 'the list the unified file holds is not renamed aside without it').toBe(threeFiles()['aliases.json']);
      expect(aside(), 'what the killed stage renamed, and the unified file this command migrated').toEqual(['data.json.backup', 'entries.json.backup']);
      expect(fs.existsSync(ran())).toBe(false);

      // The one way out the message gives: the two lists moved out. The store holds what the unified file held.
      for (const name of ['aliases.json', 'confirm.json']) fs.renameSync(at(name), path.join(root, name));
      for (const args of [['run', 'k.v'], ['run', '-G', 'a.b'], ['run', 'al']]) {
        expect(rvr(args).stderr, args.join(' ')).toContain('requires confirmation');
      }
      expect(fs.existsSync(ran())).toBe(false);
    }, 60_000);
  }

  // Those renames have the first stage's guard too: a list that another
  // program rewrites once it has been read as the same is not renamed aside
  // with what the unified file does not hold.
  it('a list rewritten in place after it was read as the same: none is renamed aside, and the next command is refused for it', () => {
    projectEntry();
    killedAfterItsWrite(threeFiles(), ['aliases.json', 'confirm.json']);
    const rewritten = threeFiles()['aliases.json'].replace('a.b', 'a.c');

    const r = rvr(['run', 'k.v'], { file: 'confirm.json', at: 'migration', change: 'aliases-rewritten' });
    expect(fs.readFileSync(at('aliases.json'), 'utf8'), `the preload rewrote the list: ${r.all}`).toBe(rewritten);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`${at('aliases.json')} changed while the legacy store was being read`);
    expect(aside(), 'only what the killed stage had renamed').toEqual(['entries.json.backup']);
    expect(fs.existsSync(at('confirm.json')), 'the list that was the same is not renamed either').toBe(true);
    expect(fs.existsSync(store()), 'no store was made').toBe(false);

    // The next command: the list that now holds something else stays, the other with it, and both are refused beside the store.
    const next = rvr(['run', 'k.v']);
    expect(next.status, next.all).toBe(1);
    expect(next.stderr).toContain(legacy(['aliases.json', 'confirm.json']));
    expect(fs.readFileSync(at('aliases.json'), 'utf8')).toBe(rewritten);
    expect(aside(), 'neither list is renamed aside').toEqual(['data.json.backup', 'entries.json.backup']);
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('a directory put in place before those renames: none is made, and the command is refused for every file', () => {
    projectEntry();
    killedAfterItsWrite(threeFiles(), ['aliases.json', 'confirm.json']);
    fs.rmSync(at('entries.json.backup'));
    const files = Object.fromEntries(['data.json', 'aliases.json', 'confirm.json'].map(name => [name, fs.readFileSync(at(name), 'utf8')]));
    // A store of the same content, as another command's second stage puts it in place.
    fs.mkdirSync(path.join(root, 'other'));
    fs.cpSync(dataDir, path.join(root, 'other', 'data'), { recursive: true });
    const elsewhere = { ...env(), RVR_DATA_DIR: path.join(root, 'other', 'data') };
    expect(spawnSync('bun', [CLI, 'get', '-G'], { cwd: proj, env: elsewhere, input: '', timeout: KILL_MS, killSignal: 'SIGKILL' }).status).toBe(0);
    fs.renameSync(path.join(root, 'other', 'data', 'store'), path.join(root, 'store-made'));

    const r = rvr(['run', 'k.v'], { file: 'data.json', at: 'migration', change: 'store-in-place' });
    expect(fs.existsSync(store()), `the preload put the directory in place: ${r.all}`).toBe(true);
    refusedWith(r, storeRefusal(['data.json', 'aliases.json', 'confirm.json'], { after: true, then: 'data.json is then migrated, with its flags, and nothing is taken from aliases.json and confirm.json.' }), 'run k.v');
    expectUntouched(files, 'run k.v');
  }, 60_000);

  // D4 of the pass on the round. The renames were made file by file, so an
  // older store one of whose files holds something else was split: the two
  // that matched went aside, the command was refused for the third, and
  // "keep the legacy store instead" then migrated that one alone (with an
  // `aliases.json` left, with no flag, and the entry ran). All three stay,
  // and the legacy store kept instead is all of them, with its flags.
  const ONE_DIFFERS: [string, () => string][] = [
    ['entries.json', () => JSON.stringify({ a: { b: `touch ${ran()}` }, old: 'entry' })],
    ['aliases.json', () => JSON.stringify({ al: 'a.b', al2: 'a.b' })],
    ['confirm.json', () => JSON.stringify({ 'a.b': true, 'k.v': true, 'x.y': true })],
  ];
  for (const [differs, bytes] of ONE_DIFFERS) {
    it(`a unified data.json and the three files from before it, ${differs} alone holding something else: none is renamed aside, and the legacy store kept instead is migrated whole`, () => {
      projectEntry();
      const older: Record<string, string> = { ...threeFiles(), [differs]: bytes() };
      writeLegacy({ 'data.json': unified(), ...older });
      const names = ['entries.json', 'aliases.json', 'confirm.json'];

      refusedWith(rvr(['run', 'k.v']), storeRefusal(names, { after: true }), 'the first command');
      refusedWith(rvr(['run', 'k.v']), storeRefusal(names), 'the next command');
      expect(aside(), 'only the unified file, which was migrated').toEqual(['data.json.backup']);
      for (const name of names) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(older[name]);
      expect(fs.existsSync(ran())).toBe(false);

      // "To keep the legacy store instead, move the directory aside: … then migrated, with its flags."
      moveStoreAside();
      const asked = rvr(['run', 'k.v']);
      expect(asked.status, asked.all).toBe(1);
      expect(asked.stderr, asked.all).toContain('requires confirmation');
      expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual(JSON.parse(older['confirm.json']));
      expect(JSON.parse(fs.readFileSync(inStore('_aliases.json'), 'utf8'))).toEqual(JSON.parse(older['aliases.json']));
      expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
      if (differs === 'entries.json') expect(ok(['get', '-G', 'old', '-p']).stdout.trim()).toBe('entry');
      for (const name of names) {
        expect(fs.existsSync(at(name)), `${name} renamed aside`).toBe(false);
        expect(fs.readFileSync(at(`${name}.backup`), 'utf8'), `${name}.backup`).toBe(older[name]);
      }
      for (const args of [['run', '-G', 'a.b'], ['run', 'al']]) expect(rvr(args).stderr, args.join(' ')).toContain('requires confirmation');
      expect(fs.existsSync(ran())).toBe(false);
    }, 60_000);
  }

  // D1 of that pass. The first stage reads a unified `data.json` through a
  // link, and renamed aside the older files that hold the same; the second
  // stage reads no store file through one, and refused it. "Delete the
  // file", its message says: with the link deleted no legacy file was left,
  // the store was empty, and the entry the older list flags ran. Behind a
  // link nothing is renamed aside, and each way that message gives ends
  // with the store migrated whole.
  const LINK_DEALT_WITH: [string, (target: string) => void, string[]][] = [
    ['the link deleted', () => fs.rmSync(at('data.json')), ['entries.json', 'aliases.json', 'confirm.json']],
    ['a regular file that holds the store in its place', target => { fs.rmSync(at('data.json')); fs.copyFileSync(target, at('data.json')); }, ['data.json', 'entries.json', 'aliases.json', 'confirm.json']],
  ];
  for (const [way, follow, renamed] of LINK_DEALT_WITH) {
    it(`a unified data.json that is a link, the older files holding the same: none is renamed aside, and with ${way} the store is migrated whole`, () => {
      projectEntry();
      const target = path.join(root, 'kept-elsewhere.json');
      fs.writeFileSync(target, unified());
      fs.symlinkSync(target, at('data.json'));
      writeLegacy(threeFiles());
      const files = { 'data.json': unified(), ...threeFiles() };

      for (const args of [['run', 'k.v'], ['run', 'k.v', '-y'], ['get', '-G']]) {
        const r = rvr(args);
        expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
        expect(r.stderr, args.join(' ')).toContain(`✗ The global store is not available: the legacy store in ${dataDir} was not migrated`);
        expect(r.stderr, args.join(' ')).toContain(`Refusing to read symlinked store file: ${at('data.json')}`);
        expect(fs.readlinkSync(at('data.json')), args.join(' ')).toBe(target);
        expectUntouched(files, args.join(' '));
        expect(fs.existsSync(store()), 'no store was made').toBe(false);
      }

      follow(target);
      expectMigrates(renamed);
      expect(fs.readFileSync(target, 'utf8'), 'the link\'s target is as it was').toBe(unified());
    }, 60_000);
  }

  // D5 of that pass: renames that passed over an older file that is a link
  // passed every test. The first stage reads a list through a link and
  // renames the link aside, and so do the renames that finish it.
  it('an older list that is a link to a file that holds the same: the link is renamed aside with the others, and its target is as it was', () => {
    projectEntry();
    killedAfterItsWrite(threeFiles(), ['aliases.json', 'confirm.json']);
    const target = path.join(root, 'confirm-elsewhere.json');
    fs.renameSync(at('confirm.json'), target);
    fs.symlinkSync(target, at('confirm.json'));

    const asked = rvr(['run', 'k.v']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(asked.all).not.toContain('The global store is not available');
    expectMigrates(['data.json', 'aliases.json', 'confirm.json']);
    expect(fs.readlinkSync(at('confirm.json.backup')), 'the link itself was renamed').toBe(target);
    expect(fs.readFileSync(target, 'utf8')).toBe(threeFiles()['confirm.json']);
  }, 60_000);
});

describe('#305 F141, the review of #346 (5): what the refusal promises of the next migration is what each layout gets', () => {
  // "Then migrated, with its flags" was said of every layout. With a
  // `data.json` and an `entries.json` the first stage takes the first and
  // renames the lists aside; the refusal for `entries.json` then promised
  // its flags, and with the directory moved aside it was migrated with
  // none: the entry the list had flagged ran.
  it('a data.json of entries only and an entries.json: the second is named as left out, and then promised no flag', () => {
    projectEntry();
    const ranToo = path.join(root, 'ran-c');
    const files = { 'data.json': threeFiles()['entries.json'], 'entries.json': JSON.stringify({ c: `touch ${ranToo}` }), 'aliases.json': '{}', 'confirm.json': JSON.stringify({ 'a.b': true, c: true }) };
    writeLegacy(files);
    fs.mkdirSync(store());
    const all = ['data.json', 'entries.json', 'aliases.json', 'confirm.json'];
    refusedWith(rvr(['run', '-G', 'c']), emptyRefusal(all, 'the legacy store is then migrated, with its flags, and nothing is taken from entries.json.'), 'beside an empty directory');
    expectUntouched(files, 'beside an empty directory');

    // The directory removed: data.json is migrated with the lists, and the command is refused for entries.json.
    fs.rmSync(store(), { recursive: true });
    const noFlag = 'the legacy store is then migrated, with no flag: there is no confirm.json (confirm.json.backup is there).';
    refusedWith(rvr(['run', '-G', 'c']), storeRefusal(['entries.json'], { after: true, then: noFlag }), 'the first command');
    refusedWith(rvr(['run', '-G', 'c']), storeRefusal(['entries.json'], { then: noFlag }), 'the next command');
    expect(fs.readFileSync(at('entries.json'), 'utf8')).toBe(files['entries.json']);
    expect(fs.existsSync(ranToo), 'nothing ran').toBe(false);

    // To keep the store: the file moved out. The flag the list held for its entry is in the store.
    fs.renameSync(at('entries.json'), path.join(root, 'entries.json'));
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, c: true });
    expect(rvr(['run', '-G', 'a.b']).stderr).toContain('requires confirmation');
  }, 60_000);

  it('a unified data.json and older files that hold something else, beside an empty directory: the older files are named as left out', () => {
    projectEntry();
    const files = { 'data.json': unified(), 'entries.json': JSON.stringify({ old: 'entry' }), 'confirm.json': JSON.stringify({ 'x.y': true }) };
    writeLegacy(files);
    fs.mkdirSync(store());
    refusedWith(rvr(['get', '-G']), emptyRefusal(['data.json', 'entries.json', 'confirm.json'], 'data.json is then migrated, with its flags, and nothing is taken from entries.json and confirm.json.'), 'get -G');
    expectUntouched(files);
  }, 60_000);

  for (const [what, files] of [
    ['an entries.json alone', () => ({ 'entries.json': threeFiles()['entries.json'] })],
    ['a data.json of entries only, alone', () => ({ 'data.json': threeFiles()['entries.json'] })],
    ['an entries.json and its aliases', () => ({ 'entries.json': threeFiles()['entries.json'], 'aliases.json': threeFiles()['aliases.json'] })],
  ] as [string, () => Record<string, string>][]) {
    it(`${what}, beside an empty directory: no flag is promised, and none is migrated`, () => {
      const made = files();
      writeLegacy(made);
      fs.mkdirSync(store());
      refusedWith(rvr(['get', '-G']), emptyRefusal(LEGACY.filter(n => n in made), NO_FLAG), 'get -G');
      fs.rmSync(store(), { recursive: true });
      expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
      expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({});
    }, 60_000);
  }
});

describe('#305 F141, the review of #346 (2): a data.json.backup that holds a unified store is no file of entries to rename back', () => {
  // Beside an empty directory, or one that cannot be listed, the lists
  // alone and the backup a finished migration left. "Rename it back first"
  // led to a migration of that backup alone and to the same words again.
  // The migration the message asks for replaces it, and that is still said.
  for (const [what, make, refusal, clear] of [
    ['an empty directory', () => fs.mkdirSync(store()), () => emptyRefusal(['aliases.json', 'confirm.json'], THEN, backupReplaced()).split(' holds no entry')[1], () => fs.rmSync(store(), { recursive: true })],
    ['a regular file in the directory\'s place', () => fs.writeFileSync(store(), 'not a directory\n'),
      () => `), and ${legacy(['aliases.json', 'confirm.json'])}. Nothing was renamed or overwritten. ${backupReplaced()}Make ${store()} a directory that can be read, or move it aside, and run the command again.${MOVED_ASIDE}\n`,
      () => fs.rmSync(store())],
  ] as [string, () => void, () => string, () => void][]) {
    it(`${what}: the message says the backup is replaced, and not to rename it back; followed, the lists are migrated and the backup moved out is whole`, () => {
      projectEntry();
      const files = { 'aliases.json': threeFiles()['aliases.json'], 'confirm.json': threeFiles()['confirm.json'] };
      writeLegacy(files);
      fs.writeFileSync(at('data.json.backup'), unified());
      make();
      for (const args of [['get', '-G'], ['run', 'k.v']]) {
        const r = rvr(args);
        expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
        expect(r.stderr, args.join(' ')).toContain(`✗ The global store is not available: the store directory ${store()} `);
        expect(r.stderr, args.join(' ')).toContain(refusal());
        expect(r.stderr, args.join(' ')).not.toContain('rename it back');
        expect(fs.readFileSync(at('data.json.backup'), 'utf8'), args.join(' ')).toBe(unified());
      }

      // As the message says: the backup moved out first, then the directory out of the way.
      fs.renameSync(at('data.json.backup'), path.join(root, 'data.json.backup'));
      clear();
      const asked = rvr(['run', 'k.v']);
      expect(asked.stderr, asked.all).toContain('requires confirmation');
      expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
      expect(fs.readFileSync(path.join(root, 'data.json.backup'), 'utf8')).toBe(unified());
      expect(fs.existsSync(ran())).toBe(false);
    }, 60_000);
  }

  // D2 of the pass on the round: nor is the `entries.json.backup` beside
  // it, which every finished migration of the three files leaves. "A
  // migration that did not finish renamed it aside, so rename it back" was
  // said of it: followed beside a stray `confirm.json`, the entries were
  // migrated with that list's flags alone, and an entry the store had
  // flagged ran. It holds what the unified backup's entries hold, and by
  // that a finished migration is told.
  it('entries.json.backup beside it, holding what the unified backup\'s entries hold: neither is named to rename back', () => {
    writeLegacy({ 'confirm.json': threeFiles()['confirm.json'] });
    fs.writeFileSync(at('data.json.backup'), unified());
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    fs.mkdirSync(store());
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['confirm.json'], THEN, backupReplaced()), 'get -G');
    expect(r.stderr).not.toContain('rename it back');
  }, 60_000);

  it('a stray confirm.json beside the store a migration of the three files made: nothing is said of renaming a backup back, and none is replaced', () => {
    projectEntry();
    writeLegacy(threeFiles());
    ok(['get', '-G']);
    const backups = ['aliases.json.backup', 'confirm.json.backup', 'data.json.backup', 'entries.json.backup'];
    expect(aside()).toEqual(backups);
    const was = Object.fromEntries(backups.map(name => [name, fs.readFileSync(at(name), 'utf8')]));
    fs.writeFileSync(at('confirm.json'), JSON.stringify({ 'x.y': true }));

    for (const args of [['get', '-G'], ['run', 'k.v'], ['run', '-G', 'a.b', '-y']]) {
      const r = rvr(args);
      refusedWith(r, storeRefusal(['confirm.json']), args.join(' '));
      expect(r.stderr, args.join(' ')).not.toContain('.backup');
    }

    // The one way out: the file moved out. The store is read as it was, and each backup is as the migration left it.
    fs.renameSync(at('confirm.json'), path.join(root, 'confirm.json'));
    for (const args of [['run', 'k.v'], ['run', '-G', 'a.b'], ['run', 'al']]) {
      expect(rvr(args).stderr, args.join(' ')).toContain('requires confirmation');
    }
    for (const name of backups) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(was[name]);
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // D3 of that pass. An `entries.json.backup` that holds other entries than
  // the unified backup is still the file to rename back, and the migration
  // replaces `data.json.backup` whether it is or not: the second stage
  // renames the unified file it made over it. "And data.json.backup is
  // replaced" was said of the "otherwise" alone; renamed back as told, what
  // only the unified backup held was nowhere. Each branch is followed here.
  const ANOTHER_STORE = JSON.stringify({ entries: { only: { here: 'v' } }, aliases: {}, confirm: {} });
  const eitherWay = (names = 'entries.json.backup is there: if it', whole = '') => `No data.json or entries.json is among them, and ${names} ${renameBack()} Otherwise the store is migrated with no entry. Either way a data.json.backup that is left there is replaced: move it out of ${dataDir} first if it is wanted. ${rule(ITS_LIST, whole)}`;
  /** The lists alone beside an empty directory, an `entries.json.backup` that holds their entries, and a unified `data.json.backup` that holds another store. */
  function refusedWithBothAside(): void {
    projectEntry();
    writeLegacy({ 'aliases.json': threeFiles()['aliases.json'], 'confirm.json': threeFiles()['confirm.json'] });
    fs.writeFileSync(at('data.json.backup'), ANOTHER_STORE);
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    fs.mkdirSync(store());
    for (const args of [['get', '-G'], ['run', 'k.v']]) {
      refusedWith(rvr(args), emptyRefusal(['aliases.json', 'confirm.json'], HINTED, eitherWay()), args.join(' '));
      expect(fs.readFileSync(at('data.json.backup'), 'utf8'), args.join(' ')).toBe(ANOTHER_STORE);
    }
  }

  it('entries.json.backup holding other entries than the unified backup: renamed back, with the unified backup moved out first, the store is migrated whole and that backup is as it was', () => {
    refusedWithBothAside();
    fs.renameSync(at('data.json.backup'), path.join(root, 'data.json.backup'));
    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    fs.rmSync(store(), { recursive: true });
    expectMigrates(['entries.json', 'aliases.json', 'confirm.json']);
    expect(fs.readFileSync(path.join(root, 'data.json.backup'), 'utf8')).toBe(ANOTHER_STORE);
  }, 60_000);

  it('the same, renamed back with the unified backup left there: it is replaced, as the message says of either way', () => {
    refusedWithBothAside();
    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    fs.rmSync(store(), { recursive: true });
    expectMigrates(['entries.json', 'aliases.json', 'confirm.json']);
    expect(fs.readFileSync(at('data.json.backup'), 'utf8')).not.toContain('"only"');
  }, 60_000);

  it('the same, not renamed back: the store is migrated with no entry, the unified backup is replaced, and entries.json.backup is as it was', () => {
    refusedWithBothAside();
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    expect(fs.readdirSync(store()).filter(name => !name.startsWith('_') && !name.startsWith('.')), 'no entry').toEqual([]);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
    expect(fs.readFileSync(at('data.json.backup'), 'utf8')).not.toContain('"only"');
    expect(fs.readFileSync(at('entries.json.backup'), 'utf8')).toBe(threeFiles()['entries.json']);
  }, 60_000);

  it('a data.json.backup of entries only and an entries.json.backup: both are named, and the one left there is replaced', () => {
    writeLegacy({ 'confirm.json': threeFiles()['confirm.json'] });
    fs.writeFileSync(at('data.json.backup'), JSON.stringify({ from_before: 'entries' }));
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    fs.mkdirSync(store());
    refusedWith(rvr(['get', '-G']), emptyRefusal(['confirm.json'], HINTED, eitherWay('data.json.backup and entries.json.backup are there: if one', WHOLE)), 'get -G');

    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    fs.rmSync(store(), { recursive: true });
    expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
    expect(fs.readFileSync(at('data.json.backup'), 'utf8')).not.toContain('from_before');
  }, 60_000);
});

describe('#305 F141: the refusal\'s last words hold for a data.json that is a link', () => {
  // O2 of that pass: "then migrated" was false for a unified `data.json`
  // that is a link, whose target reads or not: the second stage reads no
  // store file through one.
  for (const [what, make, refusal] of [
    ['an empty directory', () => fs.mkdirSync(store()), () => emptyRefusal(['data.json'], linkTail())],
    ['a store that holds an entry', () => { ok(['set', '-G', 'mine', 'v']); }, () => storeRefusal(['data.json'], { then: linkTail() })],
  ] as [string, () => void, () => string][]) {
    it(`a link to a unified file that reads, beside ${what}: the message says the link has to become a file, and that is so`, () => {
      projectEntry();
      make();
      const target = path.join(root, 'kept-elsewhere.json');
      fs.writeFileSync(target, unified());
      fs.symlinkSync(target, at('data.json'));
      for (const args of [['run', 'k.v'], ['get', '-G']]) {
        refusedWith(rvr(args), refusal(), args.join(' '));
        expect(fs.readlinkSync(at('data.json')), args.join(' ')).toBe(target);
        expect(aside()).toEqual([]);
        expect(fs.existsSync(ran())).toBe(false);
      }

      // The directory out of the way and the link still a link: not migrated, by name.
      moveStoreAside();
      const linked = rvr(['run', 'k.v']);
      expect(linked.status, linked.all).toBe(1);
      expect(linked.stderr).toContain(`Refusing to read symlinked store file: ${at('data.json')}`);
      expect(fs.existsSync(store()), 'no store was made beside the link').toBe(false);
      expect(fs.existsSync(ran())).toBe(false);

      // A regular file that holds the store: migrated, with its flags.
      fs.rmSync(at('data.json'));
      fs.copyFileSync(target, at('data.json'));
      expectMigrates(['data.json']);
    }, 60_000);
  }

  it('a link to a data.json of entries only: the first stage writes the unified file in its place, so "then migrated" is said, and is so', () => {
    projectEntry();
    fs.mkdirSync(store());
    const target = path.join(root, 'kept-elsewhere.json');
    fs.writeFileSync(target, threeFiles()['entries.json']);
    fs.symlinkSync(target, at('data.json'));
    writeLegacy({ 'aliases.json': threeFiles()['aliases.json'], 'confirm.json': threeFiles()['confirm.json'] });
    refusedWith(rvr(['run', 'k.v']), emptyRefusal(['data.json', 'aliases.json', 'confirm.json']), 'run k.v');
    expect(fs.readlinkSync(at('data.json'))).toBe(target);

    fs.rmSync(store(), { recursive: true });
    expectMigrates(['data.json', 'aliases.json', 'confirm.json']);
    expect(fs.readFileSync(target, 'utf8'), 'the link\'s target is as it was').toBe(threeFiles()['entries.json']);
  }, 60_000);
});

describe('#305 F141, the review of #346 (8): a data.json link to an empty file', () => {
  // The first stage reads an empty file as an empty object, takes the link
  // for a `data.json` of entries only, and writes the unified file in its
  // place. The refusal took it for a unified file behind a link.
  it('beside an empty directory: "then migrated" is said, not that the link has to become a file, and it is so', () => {
    projectEntry();
    fs.mkdirSync(store());
    const target = path.join(root, 'kept-elsewhere.json');
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, at('data.json'));
    writeLegacy({ 'confirm.json': threeFiles()['confirm.json'] });
    refusedWith(rvr(['run', 'k.v']), emptyRefusal(['data.json', 'confirm.json']), 'run k.v');

    fs.rmSync(store(), { recursive: true });
    const asked = rvr(['run', 'k.v']);
    expect(asked.stderr, asked.all).toContain('requires confirmation');
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
    expect(fs.readFileSync(target, 'utf8'), 'the link\'s target is as it was').toBe('');
  }, 60_000);
});

describe('#305 F141: a store directory that cannot be listed, beside the lists alone and a data.json.backup', () => {
  // O1 of that pass: the refusal said to make the directory readable or to
  // move it aside, with no word of the backup. With the directory moved
  // aside the next command unified the lists and replaced `data.json.backup`,
  // the only copy of the entries.
  const UNLISTED: [string, () => void, string, () => void][] = [
    ['a regular file in its place', () => fs.writeFileSync(store(), 'not a directory\n'), 'not a directory', () => fs.rmSync(store())],
    ['a directory of mode 000', () => { fs.mkdirSync(store()); fs.chmodSync(store(), 0o000); }, 'permission denied', () => { fs.chmodSync(store(), 0o700); fs.rmSync(store(), { recursive: true }); }],
  ];
  for (const [what, make, why, clear] of UNLISTED) {
    it.skipIf(what.includes('000') && process.getuid?.() === 0)(`${what}: the message says to rename data.json.backup back first, and following it migrates the store whole`, () => {
      projectEntry();
      const files = { 'aliases.json': threeFiles()['aliases.json'], 'confirm.json': threeFiles()['confirm.json'] };
      writeLegacy(files);
      const entries = threeFiles()['entries.json'];
      fs.writeFileSync(at('data.json.backup'), entries);
      make();
      try {
        for (const args of [['get', '-G'], ['run', 'k.v']]) {
          const r = rvr(args);
          expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
          expect(r.stderr, args.join(' ')).toContain(`✗ The global store is not available: the store directory ${store()} cannot be read (${why}`);
          expect(r.stderr, args.join(' ')).toContain(`), and ${legacy(['aliases.json', 'confirm.json'])}. Nothing was renamed or overwritten. ${RENAME_BACK}Make ${store()} a directory that can be read, or move it aside, and run the command again.${MOVED_ASIDE}`);
          expect(fs.readFileSync(at('data.json.backup'), 'utf8'), args.join(' ')).toBe(entries);
          expect(aside()).toEqual(['data.json.backup']);
          expect(fs.existsSync(ran())).toBe(false);
        }
      } finally {
        clear();
      }

      // As the message says: the file renamed back first, the directory out of the way.
      fs.renameSync(at('data.json.backup'), at('data.json'));
      expectMigrates(['data.json', 'aliases.json', 'confirm.json']);
    }, 60_000);
  }
});

describe('#305 F140, what its lock left: the first stage writes nothing over a store another command migrated', () => {
  // The store's lock keeps other commands out of the first stage, and goes
  // stale after ten seconds. A stage stalled for longer had its lock broken
  // by a second command, which migrated the files; the first then read the
  // lists as absent and wrote a unified file with no alias and no flag over
  // that command's. The second command is a preload here: it does its first
  // stage before this command's read of the file named, lock or no lock.
  const LAYOUTS: [string, () => Record<string, string>, string[]][] = [
    ['the three files from before data.json', threeFiles, ['aliases.json', 'confirm.json']],
    ['a data.json of entries only, with its lists', entriesOnly, ['aliases.json', 'confirm.json']],
  ];
  for (const [layout, make, lists] of LAYOUTS) {
    for (const list of lists) {
      it(`${layout}: migrated by another command before this stage's read of ${list}, the stage writes nothing and the flags stand`, () => {
        projectEntry();
        writeLegacy(make());
        const r = rvr(['run', 'k.v'], { file: list, at: 'migration', change: 'migrated' });
        expect(r.status, r.all).toBe(1);
        expect(r.stderr).toContain(`✗ The global store is not available: the legacy store in ${dataDir} was not migrated`);
        expect(r.stderr).toContain('changed while the legacy store was being read');
        expect(fs.existsSync(ran()), 'nothing ran').toBe(false);
        expect(fs.existsSync(store()), 'no store was made').toBe(false);
        const left = JSON.parse(fs.readFileSync(at('data.json'), 'utf8')) as { aliases: unknown; confirm: unknown };
        expect(left.confirm, 'the other command\'s unified file is as it wrote it').toEqual({ 'a.b': true, 'k.v': true });
        expect(left.aliases).toEqual({ al: 'a.b' });

        // The next command finds what the other one left, and migrates it whole.
        expectMigrates(['data.json']);
      }, 60_000);
    }
  }

  // The review of #346 (4): a guard that looked at `data.json` alone, at
  // sizes alone or at inodes alone passed every test above, where the other
  // command's first stage always writes `data.json`. Here another program
  // rewrites a list this stage has read, in place and at the same length:
  // only when it was written tells.
  it('a list rewritten in place, at the same length, after this stage read it: the stage writes nothing, and the next command migrates what is there', () => {
    projectEntry();
    const files = threeFiles();
    writeLegacy(files);
    const r = rvr(['run', 'k.v'], { file: 'confirm.json', at: 'migration', change: 'aliases-rewritten' });
    const rewritten = files['aliases.json'].replace('a.b', 'a.c');
    expect(fs.readFileSync(at('aliases.json'), 'utf8'), `the preload rewrote the list: ${r.all}`).toBe(rewritten);
    expect(rewritten.length).toBe(files['aliases.json'].length);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`${at('aliases.json')} changed while the legacy store was being read`);
    expect(fs.existsSync(at('data.json')), 'no unified file was written').toBe(false);
    expect(aside()).toEqual([]);
    expect(fs.existsSync(store())).toBe(false);

    const asked = rvr(['run', 'k.v']);
    expect(asked.stderr, asked.all).toContain('requires confirmation');
    expect(JSON.parse(fs.readFileSync(inStore('_aliases.json'), 'utf8')), 'the list as the other program left it').toEqual({ al: 'a.c' });
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // D5 of the pass on #346's fix round: a guard that left out which file
  // it is (device and inode) passed both tests above. Here the list is
  // replaced by another file of the same length, written at the same time,
  // as a restore that keeps the times does: only which file it is tells.
  it('a list replaced by another file of the same length and time, after this stage read it: the stage writes nothing', () => {
    projectEntry();
    const files = threeFiles();
    writeLegacy(files);
    // A whole second: a time set with a fraction does not come back as it was set.
    const whole = Math.floor(Date.now() / 1000) - 60;
    fs.utimesSync(at('aliases.json'), whole, whole);
    const was = fs.statSync(at('aliases.json'));

    const r = rvr(['run', 'k.v'], { file: 'confirm.json', at: 'migration', change: 'aliases-replaced' });
    expect(fs.existsSync(at('aliases.json')), `the list is where it was: ${r.all}`).toBe(true);
    const now = fs.statSync(at('aliases.json'));
    expect(fs.readFileSync(at('aliases.json'), 'utf8'), `the preload replaced the list: ${r.all}`).toBe(files['aliases.json'].replace('a.b', 'a.c'));
    expect([now.size, now.mtimeMs], 'the same length, written at the same time').toEqual([was.size, was.mtimeMs]);
    expect(now.ino, 'another file').not.toBe(was.ino);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`${at('aliases.json')} changed while the legacy store was being read`);
    expect(fs.existsSync(at('data.json')), 'no unified file was written').toBe(false);
    expect(aside()).toEqual([]);
    expect(fs.existsSync(store())).toBe(false);
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // The case the changelog describes: the second command migrated the store
  // whole (a real command, started by the preload once it has removed this
  // command's lock, as a command that finds it stale does). This stage
  // writes nothing beside the store that command made, and the command is
  // answered from it.
  for (const [layout, make] of [
    ['the three files from before data.json', threeFiles],
    ['a data.json of entries only, with its lists', entriesOnly],
  ] as [string, () => Record<string, string>][]) {
    it(`${layout}: migrated whole by a second command before this stage's read of confirm.json, the stage writes nothing and the command asks`, () => {
      projectEntry();
      writeLegacy(make());
      const r = rvr(['run', 'k.v'], { file: 'confirm.json', at: 'migration', change: 'migrated-whole' });
      expect(r.status, r.all).toBe(1);
      expect(r.stderr, r.all).toContain('requires confirmation');
      expect(r.all).not.toContain('The global store is not available');
      expect(fs.existsSync(at('data.json')), 'no unified file was written beside the store').toBe(false);
      const backup = JSON.parse(fs.readFileSync(at('data.json.backup'), 'utf8')) as { aliases: unknown; confirm: unknown };
      expect(backup.confirm, 'the other command\'s backup is as it left it').toEqual({ 'a.b': true, 'k.v': true });
      expect(backup.aliases).toEqual({ al: 'a.b' });
      expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
      expect(fs.existsSync(ran())).toBe(false);
    }, 60_000);
  }

  it('a healthy migration of each layout is unchanged', () => {
    for (const make of [() => ({ 'data.json': unified() }), entriesOnly, threeFiles]) {
      fs.rmSync(dataDir, { recursive: true });
      fs.rmSync(path.join(proj, '.reverie'), { recursive: true });
      fs.mkdirSync(path.join(proj, '.reverie'));
      fs.mkdirSync(dataDir);
      projectEntry();
      const files = make();
      writeLegacy(files);
      expectMigrates(Object.keys(files));
    }
  }, 60_000);
});

describe('#305 F141 (owner, 2026-12-09): the refusal names each .backup that the migration it asks for replaces', () => {
  // Each stage renames what it migrated to its name with `.backup`, over a
  // file of that name: the first `entries.json`, `aliases.json` and
  // `confirm.json`, the second the unified `data.json`. The refusal spoke of
  // `data.json.backup` alone, and only where the lists stand alone. Found
  // following the message to its end in the state next to D2's: with the
  // backups of a finished migration, the store directory emptied and a
  // stray `confirm.json`, `confirm.json.backup` was replaced without a word.
  const BACKUPS = ['aliases.json.backup', 'confirm.json.backup', 'data.json.backup', 'entries.json.backup'];
  const STRAY = JSON.stringify({ 'x.y': true });
  const EARLIER = JSON.stringify({ 'earlier.flag': true });

  /** The backups a finished migration of the three files leaves, the store directory emptied, a stray `confirm.json`: refused, and what each backup held. */
  function strayListBesideAnEmptiedStore(): Record<string, string> {
    projectEntry();
    writeLegacy(threeFiles());
    ok(['get', '-G']);
    expect(aside()).toEqual(BACKUPS);
    const was = Object.fromEntries(BACKUPS.map(name => [name, fs.readFileSync(at(name), 'utf8')]));
    fs.rmSync(store(), { recursive: true });
    fs.mkdirSync(store());
    fs.writeFileSync(at('confirm.json'), STRAY);
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['confirm.json'], THEN, backupReplaced()), 'get -G');
    expect(r.stderr).toEndWith(`${THEN}${replaces(['confirm.json.backup'])}\n`);
    return was;
  }

  it('a stray confirm.json beside an emptied store directory: confirm.json.backup is named as data.json.backup is, and both moved out first are as they were', () => {
    const was = strayListBesideAnEmptiedStore();
    for (const name of ['data.json.backup', 'confirm.json.backup']) fs.renameSync(at(name), path.join(root, name));
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'x.y': true });
    for (const name of ['data.json.backup', 'confirm.json.backup']) expect(fs.readFileSync(path.join(root, name), 'utf8'), name).toBe(was[name]);
    for (const name of ['entries.json.backup', 'aliases.json.backup']) expect(fs.readFileSync(at(name), 'utf8'), `${name}, which no file there is renamed over`).toBe(was[name]);
  }, 60_000);

  it('the same with neither moved out: both are replaced, as the message says, and the two it does not name are as they were', () => {
    const was = strayListBesideAnEmptiedStore();
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    expect(fs.readFileSync(at('confirm.json.backup'), 'utf8')).toBe(STRAY);
    expect(fs.readFileSync(at('data.json.backup'), 'utf8')).not.toBe(was['data.json.backup']);
    for (const name of ['entries.json.backup', 'aliases.json.backup']) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(was[name]);
  }, 60_000);

  // Where a file of entries is there the refusal had no word of
  // `data.json.backup`, which every migration replaces.
  it('a data.json put back beside the store its migration made: data.json.backup is named where the legacy store is offered, and is replaced when that is followed', () => {
    projectEntry();
    fs.writeFileSync(at('data.json'), unified());
    ok(['get', '-G']);
    expect(aside()).toEqual(['data.json.backup']);
    const putBack = JSON.stringify({ entries: { a: { b: `touch ${ran()}` }, more: 'x' }, aliases: { al: 'a.b' }, confirm: { 'a.b': true, 'k.v': true } });
    fs.writeFileSync(at('data.json'), putBack);

    const r = rvr(['run', 'k.v']);
    refusedWith(r, storeRefusal(['data.json']), 'run k.v');
    expect(r.stderr).toEndWith(`To keep the legacy store instead, move ${store()} aside and run the command again: ${THEN}${cost()}${replaces(['data.json.backup'])}\n`);

    moveStoreAside();
    expect(rvr(['run', 'k.v']).stderr).toContain('requires confirmation');
    expect(ok(['get', '-G', 'more', '-p']).stdout.trim()).toBe('x');
    expect(JSON.parse(fs.readFileSync(at('data.json.backup'), 'utf8')), 'the backup of the first migration is replaced by that of the second').toEqual(JSON.parse(putBack));
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('the three files put back beside the store their migration made: the backup of each is named, and data.json.backup with them', () => {
    projectEntry();
    writeLegacy(threeFiles());
    ok(['get', '-G']);
    expect(aside()).toEqual(BACKUPS);
    writeLegacy(threeFiles());
    const r = rvr(['run', 'k.v']);
    refusedWith(r, storeRefusal(['entries.json', 'aliases.json', 'confirm.json']), 'run k.v');
    expect(r.stderr).toEndWith(`${THEN}${cost()}${replaces(['data.json.backup', 'entries.json.backup', 'aliases.json.backup', 'confirm.json.backup'])}\n`);
  }, 60_000);

  it('the lists alone beside a store, a data.json.backup of entries to rename back and an earlier confirm.json.backup: the second is named after the way out', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    writeLegacy({ 'aliases.json': threeFiles()['aliases.json'], 'confirm.json': threeFiles()['confirm.json'] });
    fs.writeFileSync(at('data.json.backup'), threeFiles()['entries.json']);
    fs.writeFileSync(at('confirm.json.backup'), EARLIER);
    const r = rvr(['get', '-G']);
    refusedWith(r, storeRefusal(['aliases.json', 'confirm.json'], { hint: RENAME_BACK }), 'get -G');
    expect(r.stderr).toEndWith(`Then move ${store()} aside and run the command again: ${HINTED}${cost()}${replaces(['confirm.json.backup'])}\n`);

    // Followed: the earlier backup moved out, the entries renamed back, the directory aside.
    fs.renameSync(at('confirm.json.backup'), path.join(root, 'confirm.json.backup'));
    fs.renameSync(at('data.json.backup'), at('data.json'));
    moveStoreAside();
    expectMigrates(['data.json', 'aliases.json', 'confirm.json']);
    expect(fs.readFileSync(path.join(root, 'confirm.json.backup'), 'utf8')).toBe(EARLIER);
  }, 60_000);

  it('a regular file in the directory\'s place, a confirm.json and an earlier confirm.json.backup: it is named after the way out, and moved out first is as it was', () => {
    writeLegacy({ 'confirm.json': threeFiles()['confirm.json'] });
    fs.writeFileSync(at('confirm.json.backup'), EARLIER);
    fs.writeFileSync(store(), 'not a directory\n');
    const r = rvr(['get', '-G']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toEndWith(`Make ${store()} a directory that can be read, or move it aside, and run the command again.${MOVED_ASIDE}${replaces(['confirm.json.backup'])}\n`);

    fs.renameSync(at('confirm.json.backup'), path.join(root, 'confirm.json.backup'));
    fs.rmSync(store());
    ok(['get', '-G']);
    expect(fs.readFileSync(path.join(root, 'confirm.json.backup'), 'utf8')).toBe(EARLIER);
    expect(JSON.parse(fs.readFileSync(at('confirm.json.backup'), 'utf8')), 'the list just migrated').toEqual(JSON.parse(threeFiles()['confirm.json']));
  }, 60_000);

  it('with no .backup in the data directory, nothing is said of one', () => {
    writeLegacy(threeFiles());
    fs.mkdirSync(store());
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['entries.json', 'aliases.json', 'confirm.json']), 'get -G');
    expect(r.stderr).toEndWith(`${THEN}\n`);
    expect(r.stderr).not.toContain('.backup');
  }, 60_000);

  // The two refusals with no store directory in them lead to a migration
  // too. Beside a `data.json` that is a link the older files stay (D1), and
  // "delete the file" is then followed by a migration of the three, which
  // replaced the backup of each without a word.
  const ALL = ['data.json.backup', 'entries.json.backup', 'aliases.json.backup', 'confirm.json.backup'];
  const STOPPED = 'Each command tries the migration again: it goes through once what stopped it is gone.';
  const earlier = (name: string) => JSON.stringify({ earlier: name });

  /** A unified `data.json` that is a link, the three older files that hold the same, an earlier `.backup` of each of the four: refused, by name. */
  function linkedWithEarlierBackups(): void {
    projectEntry();
    const target = path.join(root, 'kept-elsewhere.json');
    fs.writeFileSync(target, unified());
    fs.symlinkSync(target, at('data.json'));
    writeLegacy(threeFiles());
    for (const name of ALL) fs.writeFileSync(at(name), earlier(name));
    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`Refusing to read symlinked store file: ${at('data.json')}`);
    expect(r.stderr).toEndWith(`${STOPPED}${replaces(ALL)}\n`);
    for (const name of ALL) expect(fs.readFileSync(at(name), 'utf8'), `${name}: the refused command replaces none`).toBe(earlier(name));
  }

  it('a migration that a linked data.json stopped: the .backup of each legacy file is named, and each moved out first is as it was once the link is deleted', () => {
    linkedWithEarlierBackups();
    for (const name of ALL) fs.renameSync(at(name), path.join(root, name));
    fs.rmSync(at('data.json'));
    expectMigrates(['entries.json', 'aliases.json', 'confirm.json']);
    for (const name of ALL) expect(fs.readFileSync(path.join(root, name), 'utf8'), name).toBe(earlier(name));
  }, 60_000);

  it('the same with none moved out: each of the four is replaced, as the message says', () => {
    linkedWithEarlierBackups();
    fs.rmSync(at('data.json'));
    expectMigrates(['entries.json', 'aliases.json', 'confirm.json']);
    for (const name of ALL) expect(fs.readFileSync(at(name), 'utf8'), name).not.toBe(earlier(name));
  }, 60_000);

  it('an entries.json that is not valid JSON and an earlier entries.json.backup: it is named after the way out, and moved out first is as it was once the file is repaired', () => {
    projectEntry();
    writeLegacy({ ...threeFiles(), 'entries.json': '{"a": {' });
    fs.writeFileSync(at('entries.json.backup'), earlier('entries.json.backup'));
    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`the legacy store file ${at('entries.json')} is not valid JSON, so nothing was migrated, renamed or overwritten.`);
    expect(r.stderr).toEndWith(`Repair it, or move it away and the legacy store is migrated without it.${replaces(['entries.json.backup'])}\n`);

    fs.renameSync(at('entries.json.backup'), path.join(root, 'entries.json.backup'));
    fs.writeFileSync(at('entries.json'), threeFiles()['entries.json']);
    expectMigrates(['entries.json', 'aliases.json', 'confirm.json']);
    expect(fs.readFileSync(path.join(root, 'entries.json.backup'), 'utf8')).toBe(earlier('entries.json.backup'));
  }, 60_000);

  it('an aliases.json that is not valid JSON beside a confirm.json, an earlier .backup of each and of data.json: all three are named, though no file of entries is there', () => {
    // No entriesAside speaks in this refusal, and the migration of the
    // lists alone ends as every one does: the unified file renamed over
    // `data.json.backup`.
    const three = ['data.json.backup', 'aliases.json.backup', 'confirm.json.backup'];
    writeLegacy({ 'aliases.json': '{"al": ', 'confirm.json': threeFiles()['confirm.json'] });
    for (const name of ALL) fs.writeFileSync(at(name), earlier(name));
    const r = rvr(['get', '-G']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toEndWith(`Repair it, or move it away and the legacy store is migrated without it.${replaces(three)}\n`);

    // Followed without moving them out: moved away, the list is not migrated; the flags are, and two of the three are replaced.
    fs.renameSync(at('aliases.json'), path.join(root, 'aliases.json'));
    ok(['get', '-G']);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
    for (const name of ['data.json.backup', 'confirm.json.backup']) expect(fs.readFileSync(at(name), 'utf8'), name).not.toBe(earlier(name));
    for (const name of ['entries.json.backup', 'aliases.json.backup']) expect(fs.readFileSync(at(name), 'utf8'), name).toBe(earlier(name));
  }, 60_000);

  it('with no .backup in the data directory, neither of the two says anything of one', () => {
    writeLegacy({ ...threeFiles(), 'entries.json': '{"a": {' });
    const unreadable = rvr(['get', '-G']);
    expect(unreadable.status, unreadable.all).toBe(1);
    expect(unreadable.stderr).toEndWith('Repair it, or move it away and the legacy store is migrated without it.\n');

    writeLegacy(threeFiles());
    const target = path.join(root, 'kept-elsewhere.json');
    fs.writeFileSync(target, unified());
    fs.symlinkSync(target, at('data.json'));
    const stopped = rvr(['get', '-G']);
    expect(stopped.status, stopped.all).toBe(1);
    expect(stopped.stderr).toEndWith(`${STOPPED}\n`);
    expect(aside()).toEqual([]);
  }, 60_000);
});

describe('#305 F141, the pass on the second round (E1), and F145: the rename-back hint says whose flags the entries get', () => {
  // The hint cannot know whose lists are there. It said "a migration that
  // did not finish renamed it aside" as a fact, and "migrated, with its
  // flags" of what follows: beside a `confirm.json` that is not the list of
  // the store the backup came from, the entries renamed back were migrated
  // with that list's flags, and an entry the earlier store had flagged ran.
  // Telling a finished migration by its files (D2) closed one such state and
  // not the next. The hint now says what is so in each: the entries get the
  // flags of the `confirm.json` that is there, or none.
  const STRAY = JSON.stringify({ 'stray.x': true });
  const NEWER = () => JSON.stringify({ entries: { a: { b: `touch ${ran()}` }, more: 'x' }, aliases: { al: 'a.b' }, confirm: { 'a.b': true, 'k.v': true } });
  const oneBack = (flags = ITS_LIST, tail = ' ') => `No data.json or entries.json is among them, and entries.json.backup is there: if it ${renameBack()} Otherwise the store is migrated with no entry.${tail}${rule(flags)}`;
  const EITHER = () => ` Either way a data.json.backup that is left there is replaced: move it out of ${dataDir} first if it is wanted. `;

  /** The entry the earlier store flagged runs: what the hint said of a list that does not flag it. */
  function runsUnasked(args: string[]): void {
    const r = rvr(args);
    expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
    expect(fs.existsSync(ran()), args.join(' ')).toBe(true);
    fs.rmSync(ran());
  }

  /** A migration of the three files, then of a newer unified `data.json` in its place: `entries.json.backup` is the older one, and differs from the unified backup's entries. */
  function anOlderEntriesBackup(): void {
    projectEntry();
    writeLegacy(threeFiles());
    ok(['get', '-G']);
    fs.writeFileSync(at('data.json'), NEWER());
    fs.renameSync(store(), path.join(root, 'the-first-store'));
    ok(['get', '-G']);
    expect(rvr(['run', '-G', 'a.b']).stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }

  it('beside a store, an entries.json.backup that is not the unified backup\'s and a stray confirm.json: the hint says the entries get that list\'s flags and no others, and it is so', () => {
    anOlderEntriesBackup();
    fs.writeFileSync(at('confirm.json'), STRAY);
    const r = rvr(['get', '-G']);
    refusedWith(r, storeRefusal(['confirm.json'], { hint: oneBack(ITS_LIST, EITHER()) }), 'get -G');
    expect(r.stderr).not.toContain('a migration that did not finish renamed it aside');

    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    moveStoreAside();
    ok(['get', '-G']);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'stray.x': true });
    runsUnasked(['run', '-G', 'a.b']);
    runsUnasked(['run', 'k.v']);
  }, 60_000);

  it('the same, and the list of that store put in the stray one\'s place first, as the hint gives reason to: the entries ask', () => {
    anOlderEntriesBackup();
    fs.writeFileSync(at('confirm.json'), STRAY);
    refusedWith(rvr(['get', '-G']), storeRefusal(['confirm.json'], { hint: oneBack(ITS_LIST, EITHER()) }), 'get -G');

    fs.copyFileSync(at('confirm.json.backup'), at('confirm.json'));
    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    moveStoreAside();
    ok(['get', '-G']);
    for (const args of [['run', '-G', 'a.b'], ['run', 'k.v']]) expect(rvr(args).stderr, args.join(' ')).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // F145: the same words beside an empty store directory, which main has.
  it('beside an empty store directory: the same is said, and is so', () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(at('confirm.json'), STRAY);
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    fs.writeFileSync(at('data.json.backup'), NEWER());
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['confirm.json'], HINTED, oneBack(ITS_LIST, EITHER())), 'get -G');

    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'stray.x': true });
    runsUnasked(['run', '-G', 'a.b']);
    runsUnasked(['run', 'k.v']);
  }, 60_000);

  // The state next to D2's: nothing tells this backup from one a migration left unfinished.
  it('a finished migration\'s entries.json.backup with the unified backup gone, a stray confirm.json beside the store: the hint is given, with whose flags, and it is so', () => {
    projectEntry();
    writeLegacy(threeFiles());
    ok(['get', '-G']);
    fs.rmSync(at('data.json.backup'));
    fs.writeFileSync(at('confirm.json'), STRAY);
    refusedWith(rvr(['get', '-G']), storeRefusal(['confirm.json'], { hint: oneBack() }), 'get -G');

    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    moveStoreAside();
    ok(['get', '-G']);
    runsUnasked(['run', '-G', 'a.b']);
  }, 60_000);

  it('with no confirm.json there, an aliases.json alone: the hint says the entries get no flag, and every one runs unasked', () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(at('aliases.json'), threeFiles()['aliases.json']);
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    refusedWith(rvr(['get', '-G']), emptyRefusal(['aliases.json'], HINTED, oneBack(NO_LIST)), 'get -G');

    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    runsUnasked(['run', '-G', 'a.b']);
    runsUnasked(['run', 'al']);
  }, 60_000);

  // The gate reads a project's own list beside the global one, which is why the hint says "unless".
  it('an entry that a project\'s own list flags asks all the same, as the hint says of it', () => {
    projectEntry();
    ok(['set', 'own.e', `touch ${ran()}`, '--confirm']);
    fs.mkdirSync(store(), { recursive: true });
    fs.writeFileSync(at('confirm.json'), STRAY);
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    refusedWith(rvr(['get', '-G']), emptyRefusal(['confirm.json'], HINTED, oneBack()), 'get -G');

    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    runsUnasked(['run', '-G', 'a.b']);
    runsUnasked(['run', 'k.v']);
    const r = rvr(['run', 'own.e']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // The tail after the hint names the flags as the hint did, where a list cannot be read too.
  it('the hint beside a confirm.json that cannot be read: the tail speaks of that confirm.json, and with it repaired the store has its flags', () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(at('confirm.json'), '{"a.b": tr');
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['confirm.json'], `the legacy store is migrated once each of its files can be read (${at('confirm.json')} is not valid JSON).`, oneBack()), 'get -G');
    expect(r.stderr).not.toContain('with its flags');

    fs.writeFileSync(at('confirm.json'), JSON.stringify({ 'a.b': true }));
    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true });
    expect(rvr(['run', '-G', 'a.b']).stderr).toContain('requires confirmation');
    runsUnasked(['run', 'k.v']);
  }, 60_000);

  it('the hint with no confirm.json, beside an aliases.json that cannot be read: the tail says no flag, and it is so', () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(at('aliases.json'), '{"al": ');
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['aliases.json'], `the legacy store is migrated once each of its files can be read (${at('aliases.json')} is not valid JSON).`, oneBack(NO_LIST)), 'get -G');
    expect(r.stderr).not.toContain('with its flags');

    fs.writeFileSync(at('aliases.json'), threeFiles()['aliases.json']);
    fs.renameSync(at('entries.json.backup'), at('entries.json'));
    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    runsUnasked(['run', '-G', 'a.b']);
    runsUnasked(['run', 'k.v']);
  }, 60_000);

  // E3 of that pass: two of the second round's lines passed when mutated.
  it('a confirm.json.backup that is a link to nothing is there too: it is named, and replaced as said', () => {
    writeLegacy({ 'confirm.json': threeFiles()['confirm.json'] });
    fs.symlinkSync(path.join(root, 'no-such-file'), at('confirm.json.backup'));
    fs.mkdirSync(store());
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['confirm.json']), 'get -G');
    expect(r.stderr).toEndWith(`${THEN}${replaces(['confirm.json.backup'])}\n`);

    fs.rmSync(store(), { recursive: true });
    ok(['get', '-G']);
    expect(fs.lstatSync(at('confirm.json.backup')).isSymbolicLink(), 'the list just migrated is in the link\'s place').toBe(false);
    expect(JSON.parse(fs.readFileSync(at('confirm.json.backup'), 'utf8'))).toEqual(JSON.parse(threeFiles()['confirm.json']));
  }, 60_000);

  it('a unified data.json.backup whose entries are null and an entries.json.backup that holds none: a finished migration\'s, and neither is named to rename back', () => {
    ok(['set', '-G', 'mine', 'v']);
    fs.writeFileSync(at('data.json.backup'), JSON.stringify({ entries: null, aliases: {}, confirm: {} }));
    fs.writeFileSync(at('entries.json.backup'), '{}');
    fs.writeFileSync(at('confirm.json'), STRAY);
    const r = rvr(['get', '-G']);
    refusedWith(r, storeRefusal(['confirm.json']), 'get -G');
    expect(r.stderr).not.toContain('rename it back');
  }, 60_000);
});

describe('#305 F144: a data.json that is a symbolic link is not one to delete', () => {
  // The second stage reads no store file through a link, and its message
  // said "Fix the JSON manually or delete the file". A unified file holds
  // the confirmation flags: with the link deleted no legacy file was left,
  // or older ones that lack a flag it held, and an entry it flagged ran.
  const ADVICE = 'Put a regular file that holds the store in its place. If it is deleted instead, any confirmation flags it holds go with it, and an entry that only they flag then runs unasked.';
  const refusedForTheLink = (r: ReturnType<typeof rvr>) => {
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`Refusing to read symlinked store file: ${at('data.json')}. ${ADVICE} Each command tries the migration again: it goes through once what stopped it is gone.`);
    expect(r.stderr).not.toContain('delete the file');
    expect(r.stderr).not.toContain('Fix the JSON manually');
    expect(fs.existsSync(ran())).toBe(false);
  };

  it('the link alone: the refusal says to put a regular file in its place, and with one the store is migrated with its flags', () => {
    projectEntry();
    const target = path.join(root, 'kept-elsewhere.json');
    fs.writeFileSync(target, unified());
    fs.symlinkSync(target, at('data.json'));
    refusedForTheLink(rvr(['run', 'k.v']));

    fs.rmSync(at('data.json'));
    fs.copyFileSync(target, at('data.json'));
    expectMigrates(['data.json']);
  }, 60_000);

  it('with older files beside it whose confirm.json flags less: the same words; with a regular file in the link\'s place the store has that file\'s flags, and nothing runs', () => {
    projectEntry();
    const target = path.join(root, 'kept-elsewhere.json');
    fs.writeFileSync(target, unified());
    fs.symlinkSync(target, at('data.json'));
    const older = { ...threeFiles(), 'confirm.json': JSON.stringify({ 'k.v': true }) };
    writeLegacy(older);
    refusedForTheLink(rvr(['run', '-G', 'a.b']));

    fs.rmSync(at('data.json'));
    fs.copyFileSync(target, at('data.json'));
    // The first command migrates the unified file alone, and it and the next are refused for the older files left beside the new store.
    for (const args of [['run', '-G', 'a.b'], ['run', 'k.v']]) {
      const r = rvr(args);
      expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
      expect(r.stderr, args.join(' ')).toContain(`the store directory ${store()} holds a store, and ${legacy(Object.keys(older))}.`);
      expect(fs.existsSync(ran()), args.join(' ')).toBe(false);
    }
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
    // The older files moved out, as that refusal says to keep the store: both entries ask.
    for (const name of Object.keys(older)) fs.renameSync(at(name), path.join(root, `out-${name}`));
    for (const args of [['run', '-G', 'a.b'], ['run', 'k.v']]) expect(rvr(args).stderr, args.join(' ')).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('deleted instead, as the message says of it: the entry that only the link\'s file flags runs, and the one the older list flags too asks', () => {
    projectEntry();
    const target = path.join(root, 'kept-elsewhere.json');
    fs.writeFileSync(target, unified());
    fs.symlinkSync(target, at('data.json'));
    writeLegacy({ ...threeFiles(), 'confirm.json': JSON.stringify({ 'k.v': true }) });
    refusedForTheLink(rvr(['run', '-G', 'a.b']));

    fs.rmSync(at('data.json'));
    const r = rvr(['run', '-G', 'a.b']);
    expect(r.status, r.all).toBe(0);
    expect(fs.existsSync(ran()), 'a.b, which only the link\'s file flagged').toBe(true);
    fs.rmSync(ran());
    const asks = rvr(['run', 'k.v']);
    expect(asks.status, asks.all).toBe(1);
    expect(asks.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran()), 'k.v, which the older list flags too').toBe(false);
  }, 60_000);

  // A link to nothing, or to a file that does not parse, is refused before this, by the first stage's check.
  it('a link to a store that holds no flag: the same words, which claim none for it, and a regular file in its place is migrated', () => {
    projectEntry();
    const target = path.join(root, 'kept-elsewhere.json');
    fs.writeFileSync(target, JSON.stringify({ entries: { plain: 'v' }, aliases: {}, confirm: {} }));
    fs.symlinkSync(target, at('data.json'));
    refusedForTheLink(rvr(['run', 'k.v']));

    fs.rmSync(at('data.json'));
    fs.copyFileSync(target, at('data.json'));
    expect(ok(['get', '-G', 'plain']).stdout).toContain('v');
    expect(fs.existsSync(at('data.json')), 'renamed aside once migrated').toBe(false);
  }, 60_000);

  it('a store file that is no link and does not parse keeps the second stage\'s words', () => {
    const old = path.join(root, 'old.json');
    fs.writeFileSync(old, '{"entries": ');
    const script = `
      import { migrateFileToDirectory } from ${JSON.stringify(path.resolve('dist/utils/directoryStore.js'))};
      try { migrateFileToDirectory(${JSON.stringify(old)}, ${JSON.stringify(path.join(root, 'new-store'))}); console.log('migrated'); } catch (err) { console.log(err.message); }
    `;
    const r = spawnSync('bun', ['-e', script], { cwd: proj, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
    expect(r.status, r.stderr.toString()).toBe(0);
    expect(r.stdout.toString()).toContain(`Failed to parse old store file ${old}: `);
    expect(r.stdout.toString().trim()).toEndWith('Fix the JSON manually or delete the file before upgrading.');
  }, 60_000);
});

describe('#305 F141, the pass on the third round (G1): the hint gives the rule for the flags, by what the file renamed back holds', () => {
  // The third round's hint said "the store is then migrated with the flags
  // of the confirm.json that is there and no others", also of a
  // `data.json.backup` that did not read when the refusal was written.
  // Renamed back and repaired, such a file can hold a whole store: it is
  // migrated alone, with its own flags, and what the hint had said was
  // false. The hint says it as a rule for each kind of file, and the tail
  // after it says nothing of flags.
  const LIST = JSON.stringify({ 'a.b': true, 'k.v': true });
  const WHOLE_STORE = () => JSON.stringify({ entries: { a: { b: `touch ${ran()}` } }, aliases: {}, confirm: {} });
  const hint = (flags = ITS_LIST) => `No data.json or entries.json is among them, and data.json.backup is there: if it ${renameBack()} Otherwise the store is migrated with no entry, and data.json.backup is replaced. ${rule(flags, WHOLE)}`;

  function runs(args: string[]): void {
    const r = rvr(args);
    expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
    expect(fs.existsSync(ran()), args.join(' ')).toBe(true);
    fs.rmSync(ran());
  }

  it('a data.json.backup that does not parse and holds a whole store with no flag: renamed back and repaired, it is migrated alone with its own flags, as the hint says of such a file', () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(at('confirm.json'), LIST);
    fs.writeFileSync(at('data.json.backup'), WHOLE_STORE().slice(0, -1));
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['confirm.json'], HINTED, hint()), 'get -G');
    expect(r.stderr).not.toContain('the store is then migrated with');
    expect(r.stderr).not.toContain('that confirm.json');
    expect(r.stderr).toEndWith(`Remove ${store()} and run the command again: ${HINTED}\n`);

    fs.renameSync(at('data.json.backup'), at('data.json'));
    fs.rmSync(store(), { recursive: true });
    expect(rvr(['get', '-G']).stderr).toContain(`the legacy store file ${at('data.json')} is not valid JSON, so nothing was migrated, renamed or overwritten. Repair it, or put a data.json that holds the store in its place.`);
    fs.appendFileSync(at('data.json'), '}');
    // Migrated alone, with its own flags, which are none; the list is left beside the new store, and the refusal for it says what moving it out costs.
    const left = rvr(['get', '-G']);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({});
    expect(fs.readFileSync(at('confirm.json'), 'utf8'), 'nothing is taken from the list').toBe(LIST);
    refusedWith(left, storeRefusal(['confirm.json'], { after: true }), 'get -G');
    fs.renameSync(at('confirm.json'), path.join(root, 'confirm-out.json'));
    runs(['run', '-G', 'a.b']);
    runs(['run', 'k.v']);
  }, 60_000);

  it('the same backup holding entries only: renamed back and repaired, it is migrated with the flags of the confirm.json that is there, as the hint says of a file of entries', () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(at('confirm.json'), LIST);
    fs.writeFileSync(at('data.json.backup'), threeFiles()['entries.json'].slice(0, -1));
    refusedWith(rvr(['get', '-G']), emptyRefusal(['confirm.json'], HINTED, hint()), 'get -G');

    fs.renameSync(at('data.json.backup'), at('data.json'));
    fs.rmSync(store(), { recursive: true });
    expect(rvr(['get', '-G']).stderr).toContain('is not valid JSON');
    fs.appendFileSync(at('data.json'), '}');
    ok(['get', '-G']);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
    for (const args of [['run', '-G', 'a.b'], ['run', 'k.v']]) expect(rvr(args).stderr, args.join(' ')).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)('a data.json.backup of mode 000 that holds a whole store: the same hint, and made readable and renamed back it is migrated alone with its own flags', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    fs.writeFileSync(at('confirm.json'), LIST);
    fs.writeFileSync(at('data.json.backup'), WHOLE_STORE());
    fs.chmodSync(at('data.json.backup'), 0o000);
    const r = rvr(['get', '-G']);
    fs.chmodSync(at('data.json.backup'), 0o600);
    refusedWith(r, storeRefusal(['confirm.json'], { hint: hint() }), 'get -G');

    fs.renameSync(at('data.json.backup'), at('data.json'));
    moveStoreAside();
    rvr(['get', '-G']);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({});
    expect(fs.existsSync(inStore('mine.json')), 'what only the store moved aside held is not in the migrated one').toBe(false);
  }, 60_000);

  it('with no confirm.json and an earlier confirm.json.backup: the hint says no flag and names that backup', () => {
    fs.mkdirSync(store());
    fs.writeFileSync(at('aliases.json'), threeFiles()['aliases.json']);
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    fs.writeFileSync(at('confirm.json.backup'), LIST);
    const none = "with no flag, there being no confirm.json (confirm.json.backup is there), and every entry runs unasked unless a project's own list flags it";
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['aliases.json'], HINTED, `No data.json or entries.json is among them, and entries.json.backup is there: if it ${renameBack()} Otherwise the store is migrated with no entry. ${rule(none)}`), 'get -G');
    expect(r.stderr).toEndWith(`${HINTED}\n`);
  }, 60_000);

  // The pass on the fourth round: no test held this. A link to nothing
  // holds no list to point at, and the hint does not point at it.
  it('with no confirm.json and a confirm.json.backup that is a link to nothing: the hint says no flag and does not name that backup', () => {
    fs.mkdirSync(store());
    fs.writeFileSync(at('aliases.json'), threeFiles()['aliases.json']);
    fs.writeFileSync(at('entries.json.backup'), threeFiles()['entries.json']);
    fs.symlinkSync(path.join(root, 'nowhere.json'), at('confirm.json.backup'));
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['aliases.json'], HINTED, `No data.json or entries.json is among them, and entries.json.backup is there: if it ${renameBack()} Otherwise the store is migrated with no entry. ${rule(NO_LIST)}`), 'get -G');
    expect(r.stderr).not.toContain('confirm.json.backup is there');
    expect(r.stderr).toEndWith(`${HINTED}\n`);
  }, 60_000);
});

describe('#305 F147 (owner, 2026-12-09): the migration\'s working directory, and the directories it finds beside the store\'s path', () => {
  // The second stage built the new store in `<store>.tmp` and first deleted
  // whatever was at that path, as a failed attempt's leftover. A store
  // directory moved aside to that name, as a refusal says to move it (none
  // says where), was gone after the next command, with all in it and nothing
  // said. It builds the store in a directory it makes, under a name of its
  // own, and deletes no directory it finds. Of that, the tests below hold the
  // states their titles name.
  const working = (dir = dataDir) => fs.readdirSync(dir).filter(name => name.includes('.migrating-'));

  it('a store that holds data, moved aside to store.tmp as the refusal offers: it is there after the migration, as it was', () => {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    ok(['confirm', 'set', '-G', 'k.v']);
    writeLegacy({ ...threeFiles(), 'confirm.json': JSON.stringify({ 'a.b': true }) });
    const r = rvr(['get', '-G']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`To keep the legacy store instead, move ${store()} aside and run the command again`);
    fs.renameSync(store(), at('store.tmp'));

    expect(ok(['get', '-G']).stdout).toContain('a.b');
    expect(JSON.parse(fs.readFileSync(path.join(at('store.tmp'), 'mine.json'), 'utf8')).value).toBe('v');
    expect(JSON.parse(fs.readFileSync(path.join(at('store.tmp'), '_confirm.json'), 'utf8'))).toEqual({ 'k.v': true });
    expect(fs.existsSync(inStore('mine.json'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true });
    expect(working()).toEqual([]);
  }, 60_000);

  it("a directory that holds a file of the user's own, moved aside to store.tmp: the file is there after the migration", () => {
    fs.mkdirSync(store());
    put('notes-of-mine.txt', 'kept');
    writeLegacy({ 'entries.json': threeFiles()['entries.json'] });
    const r = rvr(['get', '-G']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`Move ${store()} aside, or remove it if nothing in it is wanted, and run the command again`);
    fs.renameSync(store(), at('store.tmp'));

    expect(ok(['get', '-G']).stdout).toContain('a.b');
    expect(fs.readFileSync(path.join(at('store.tmp'), 'notes-of-mine.txt'), 'utf8')).toBe('kept');
    expect(working()).toEqual([]);
  }, 60_000);

  it('with no refusal, in the order the notes give a restore script: store/ moved to store.tmp, then a data.json restored', () => {
    ok(['set', '-G', 'mine', 'v']);
    fs.renameSync(store(), at('store.tmp'));
    fs.writeFileSync(at('data.json'), unified());

    expect(ok(['get', '-G']).stdout).toContain('a.b');
    expect(JSON.parse(fs.readFileSync(path.join(at('store.tmp'), 'mine.json'), 'utf8')).value).toBe('v');
    expect(fs.existsSync(inStore('mine.json'))).toBe(false);
    expect(working()).toEqual([]);
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)('a store.tmp that cannot be read does not stop the migration, and is left as it is', () => {
    ok(['set', '-G', 'mine', 'v']);
    fs.renameSync(store(), at('store.tmp'));
    fs.chmodSync(at('store.tmp'), 0o000);
    fs.writeFileSync(at('data.json'), unified());

    const r = rvr(['get', '-G']);
    fs.chmodSync(at('store.tmp'), 0o700);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain('a.b');
    expect(fs.existsSync(path.join(at('store.tmp'), 'mine.json'))).toBe(true);
  }, 60_000);

  // The leftover is made by hand, under a name of the kind the migration
  // makes. `an hour back`: the access and modification times of the directory
  // and of the file in it are set there (utimes), and their change times stay
  // a moment old. One that is old by its change time too is in the test on
  // the clock, under F148 below.
  for (const [age, back] of [['a moment old', 0], ['its modification times set an hour back', 3_600_000]] as const) {
    it(`what a migration that was killed left behind, ${age}, is left as it is, and the store is migrated whole: the global store and a project's`, () => {
      // As a kill between the working directory's first write and its rename leaves it.
      const other = path.join(root, 'other-project');
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, '.codexcli.json'), JSON.stringify({ entries: { p: { q: 'v' } }, aliases: {}, confirm: {} }));
      fs.writeFileSync(at('data.json'), unified());
      const left = [at('store.migrating-abc123'), path.join(other, '.reverie.migrating-abc123')];
      for (const dir of left) {
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'a.b.json'), '{"value": "tou');
        const then = new Date(Date.now() - back);
        if (back > 0) for (const each of [path.join(dir, 'a.b.json'), dir]) fs.utimesSync(each, then, then);
      }

      expect(ok(['get', '-G', 'a.b', '-p']).stdout).toContain('touch');
      expect(JSON.parse(fs.readFileSync(inStore('_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
      const r = spawnSync('bun', [CLI, 'get'], { cwd: other, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
      expect(r.status, r.stdout.toString() + r.stderr.toString()).toBe(0);
      expect(r.stdout.toString()).toContain('p.q');
      expect(fs.existsSync(path.join(other, '.reverie', 'p.q.json'))).toBe(true);
      expect(working(), 'beside the global store').toEqual(['store.migrating-abc123']);
      expect(working(other), 'beside the project\'s store').toEqual(['.reverie.migrating-abc123']);
      for (const dir of left) expect(fs.readFileSync(path.join(dir, 'a.b.json'), 'utf8'), dir).toBe('{"value": "tou');
    }, 60_000);
  }

  it('the store it puts in place, the global one or a project\'s, is its owner\'s alone (0700) under a umask that would give more', () => {
    // The working directory is made 0700 whatever the umask, and it is that directory that becomes the store.
    const other = path.join(root, 'other-project');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, '.codexcli.json'), JSON.stringify({ entries: { p: { q: 'v' } }, aliases: {}, confirm: {} }));
    fs.writeFileSync(at('data.json'), unified());

    for (const [cwd, args, listed, made] of [[proj, ['get', '-G'], 'a.b', store()], [other, ['get'], 'p.q', path.join(other, '.reverie')]] as const) {
      const r = spawnSync('sh', ['-c', 'umask 022 && exec bun "$0" "$@"', CLI, ...args], { cwd, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
      expect(r.status, r.stdout.toString() + r.stderr.toString()).toBe(0);
      expect(r.stdout.toString()).toContain(listed);
      expect((fs.statSync(made).mode & 0o777).toString(8), made).toBe('700');
    }
  }, 60_000);

  it("in a project: a .reverie.tmp directory beside a legacy .codexcli.json is there after that file's migration", () => {
    const other = path.join(root, 'other-project');
    fs.mkdirSync(path.join(other, '.reverie.tmp'), { recursive: true });
    fs.writeFileSync(path.join(other, '.reverie.tmp', 'notes-of-mine.txt'), 'kept');
    fs.writeFileSync(path.join(other, '.codexcli.json'), JSON.stringify({ entries: { p: { q: 'v' } }, aliases: {}, confirm: {} }));

    const r = spawnSync('bun', [CLI, 'get'], { cwd: other, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
    expect(r.status, r.stdout.toString() + r.stderr.toString()).toBe(0);
    expect(r.stdout.toString()).toContain('p.q');
    expect(fs.existsSync(path.join(other, '.reverie', 'p.q.json'))).toBe(true);
    expect(fs.readFileSync(path.join(other, '.reverie.tmp', 'notes-of-mine.txt'), 'utf8')).toBe('kept');
    expect(working(other)).toEqual([]);
  }, 60_000);
});

describe('#305 F148 (owner, 2026-12-09), and K1 and K2 of the pass on the seventh round: the working directories of two migrations of one legacy store', () => {
  // Older, and closed by F147's fix. The second stage built the new store in
  // one fixed directory, `<store>.tmp`, cleared first. A second command that
  // found the first's lock stale (ten seconds on, the first still running)
  // cleared the first's directory and built its own at the same path; the
  // first, going on, renamed that half-built directory into place as the
  // store: an entry with no `_confirm.json` beside it, and it ran unasked.
  // Each migration builds in a directory of its own. These hold for any one
  // fixed name, not only for the old one, and for a project's store as for
  // the global one: it is one function.
  //
  // K1: they did not hold for a name that is used again once its last user
  // looks stale (directories named by a slot, those more than ten seconds old
  // cleared first, the lowest free slot taken). Only the lock was aged, by
  // hand; where the clock does it, what the first command made is about as
  // old as its lock. In the tests of two commands at once the lock goes stale
  // in two ways:
  //
  // - by hand (utimes): the lock's access and modification times are set
  //   eleven seconds back, and those of the first's directory and of each
  //   file in it an hour back. Their change times stay a moment old, so K1's
  //   rule fails these four where it reads a modification time and passes
  //   them where it reads a change time.
  // - on the clock: no time is set. The second command starts once the first
  //   has been stopped for more than the lock's ten seconds, and the lock,
  //   the first's directory and each file in it are then that old by their
  //   modification, change and birth times (the test looks). K1's rule fails
  //   it whichever of those it reads. A directory from before the first
  //   command, named as a migration's is, is as old, and is left as it is.
  //
  // K2: nor for a directory named by the command's process id, which the next
  // command to get that number shares with what a killed migration left. The
  // last two tests rename such a leftover to the prefix and the next
  // command's process id in decimal, and to no other name made from it. Of
  // the times, they set the killed migration's lock eleven seconds back by
  // hand and no other: what it left is a moment old when the next command
  // starts.
  //
  // Among what no test here holds: a rule that reads a change time and waits
  // longer than the test on the clock does (about ten and a half seconds);
  // a directory named by the process id that is built in once what is there
  // is more than ten seconds old, and left for a name of its own until then
  // (the last two tests' leftover is a moment old; one that the clock had
  // aged with its lock would be about as old as the lock);
  // and how many names a name drawn at random is drawn from. Such a name
  // fails a run only when the two commands of one interleave draw the same.
  const STEP_MS = 15_000;
  const CHILD_MS = 40_000;
  /** How long a lock stays fresh (utils/fileLock.ts). */
  const STALE_MS = 10_000;
  const live: ChildProcess[] = [];
  const other = () => path.join(root, 'other-project');

  /** Where a legacy store is migrated: the directory its file is in, the store's name there, and the command that lists it. */
  interface Place {
    name: string; dir: () => string; store: string; cwd: () => string; list: string[]; key: string;
    /** The data directory of the place's commands. */
    data: () => string;
    /** What names the place's store to `run`. */
    scope: string[];
    seed: () => void;
    /** Writes the legacy file; `withOld`: with a flagged `old.cmd` before its entry. */
    legacy: (withOld?: boolean) => void;
    /** The store whole, with its flags and its alias, and no working directory beside it but those in `left`. */
    whole: (left?: string[]) => void;
  }
  const withOldCmd = (legacy: string): string => {
    const held = JSON.parse(legacy) as { entries: Record<string, unknown>; aliases: Record<string, string>; confirm: Record<string, true> };
    return JSON.stringify({ ...held, entries: { old: { cmd: `touch ${ran()}` }, ...held.entries }, confirm: { 'old.cmd': true, ...held.confirm } });
  };
  const working = (place: Place) => fs.readdirSync(place.dir()).filter(name => name.includes('.migrating-')).sort();
  const GLOBAL: Place = {
    name: 'the global store', dir: () => dataDir, store: 'store', cwd: () => proj, list: ['get', '-G'], key: 'a.b',
    data: () => dataDir, scope: ['-G'],
    seed: () => { projectEntry(); GLOBAL.legacy(); },
    legacy: (withOld = false) => fs.writeFileSync(at('data.json'), withOld ? withOldCmd(unified()) : unified()),
    whole: (left = []) => {
      expectMigrates(['data.json']);
      expect(working(GLOBAL), 'the working directories beside the global store').toEqual([...left].sort());
    },
  };
  const PROJECT: Place = {
    name: 'a project\'s store', dir: other, store: '.reverie', cwd: other, list: ['get'], key: 'p.q',
    // A data directory of its own: with both stores migrated at once, its
    // commands would take part in the global store's migration too.
    data: () => path.join(root, 'data-of-other'), scope: [],
    seed: () => {
      fs.mkdirSync(other());
      fs.mkdirSync(PROJECT.data());
      PROJECT.legacy();
    },
    legacy: (withOld = false) => {
      const held = JSON.stringify({ entries: { p: { q: `touch ${ran()}` } }, aliases: { al: 'p.q' }, confirm: { 'p.q': true } });
      fs.writeFileSync(path.join(other(), '.codexcli.json'), withOld ? withOldCmd(held) : held);
    },
    whole: (left = []) => {
      const made = path.join(other(), '.reverie');
      expect(JSON.parse(fs.readFileSync(path.join(made, '_confirm.json'), 'utf8'))).toEqual({ 'p.q': true });
      expect(JSON.parse(fs.readFileSync(path.join(made, '_aliases.json'), 'utf8'))).toEqual({ al: 'p.q' });
      expect(fs.readdirSync(other()).sort()).toEqual(['.codexcli.json.backup', '.reverie', ...left].sort());
      asks(PROJECT, ['run', 'p.q']);
      asks(PROJECT, ['run', 'al']);
      expect(fs.existsSync(ran())).toBe(false);
    },
  };
  const storeOf = (place: Place) => path.join(place.dir(), place.store);
  const envOf = (place: Place): NodeJS.ProcessEnv => ({ ...env(), RVR_DATA_DIR: place.data() });
  function asks(place: Place, args: string[]) {
    const asked = spawnSync('bun', [CLI, ...args], { cwd: place.cwd(), env: envOf(place), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
    expect(asked.status, `${args.join(' ')}: ${asked.stdout.toString()}${asked.stderr.toString()}`).toBe(1);
    expect(asked.stderr.toString(), args.join(' ')).toContain('requires confirmation');
  }

  afterEach(() => {
    for (const child of live.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  /** The listing command, started and left running: it stops at one step of its second stage (helpers/migrationPause.ts) until `goOn()`. */
  function start(place: Place, name: string, step: string) {
    const mark = path.join(root, `${place.store}.${name}.at`);
    const until = path.join(root, `${place.store}.${name}.go`);
    const child = spawn('bun', ['--preload', PAUSE, CLI, ...place.list], {
      cwd: place.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...envOf(place), MIGRATION_PAUSE_AT: step, MIGRATION_PAUSE_MARK: mark, MIGRATION_PAUSE_UNTIL: until, MIGRATION_PAUSE_STORE: storeOf(place) },
    });
    live.push(child);
    let stdout = '';
    let all = '';
    child.stdout.on('data', (bytes: Buffer) => { stdout += bytes.toString(); all += bytes.toString(); });
    child.stderr.on('data', (bytes: Buffer) => { all += bytes.toString(); });
    const killer = setTimeout(() => child.kill('SIGKILL'), CHILD_MS);
    killer.unref();
    const ended = new Promise<{ status: number | null; stdout: string; all: string }>(resolve => {
      child.on('close', status => { clearTimeout(killer); resolve({ status, stdout, all }); });
    });
    /** The command's working directory, once it has stopped at its step. */
    const stopped = async (): Promise<string> => {
      const end = Date.now() + STEP_MS;
      while (!fs.existsSync(mark)) {
        if (child.exitCode !== null || child.signalCode !== null || Date.now() > end) throw new Error(`the ${name} command (${place.name}) did not reach ${step}: ${all}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return fs.readFileSync(mark, 'utf8');
    };
    return { stopped, goOn: () => fs.writeFileSync(until, ''), ended, kill: () => { child.kill('SIGKILL'); } };
  }

  /**
   * The first command stops with its working directory complete, before the
   * rename to the store's path, and its lock goes stale: `by hand` or `on the
   * clock`, as the comment above has them. The second finds it so, starts
   * its own migration and stops after its first file. The first goes on to
   * its end, then the second.
   *
   * `before`: what is put beside the store before the first command starts.
   * It gives back the paths it made.
   */
  async function twoUnderAStaleLock(place: Place, stale: 'by hand' | 'on the clock' = 'by hand', before: () => string[] = () => []) {
    place.seed();
    const fromBefore = before();
    const lock = `${storeOf(place)}.lock`;
    const first = start(place, 'first', 'before-swap');
    const firstDir = await first.stopped();
    const itsOwn = [firstDir, ...fs.readdirSync(firstDir).map(name => path.join(firstDir, name))];
    if (stale === 'by hand') {
      const elevenSeconds = new Date(Date.now() - 11_000);
      const anHour = new Date(Date.now() - 3_600_000);
      fs.utimesSync(lock, elevenSeconds, elevenSeconds);
      for (const each of itsOwn) fs.utimesSync(each, anHour, anHour);
    } else {
      await new Promise(resolve => setTimeout(resolve, STALE_MS + 500));
      const now = Date.now();
      for (const each of [lock, ...itsOwn, ...fromBefore]) {
        const { mtimeMs, ctimeMs, birthtimeMs } = fs.statSync(each);
        expect(now - Math.max(mtimeMs, ctimeMs, birthtimeMs), `${each} is not yet as old as a stale lock`).toBeGreaterThan(STALE_MS);
      }
    }
    const second = start(place, 'second', 'write:1');
    const secondDir = await second.stopped();
    first.goOn();
    const firstEnd = await first.ended;
    second.goOn();
    const secondEnd = await second.ended;
    return { firstDir, secondDir, firstEnd, secondEnd };
  }

  for (const place of [GLOBAL, PROJECT]) {
    it(`${place.name}, the lock stale by hand: each builds in a directory of its own, beside the store's path, named ${place.store}.migrating- and more; neither is left`, async () => {
      const { firstDir, secondDir } = await twoUnderAStaleLock(place);

      const prefix = `${place.store}.migrating-`;
      for (const dir of [firstDir, secondDir]) {
        expect(path.dirname(dir)).toBe(place.dir());
        expect(path.basename(dir).slice(0, prefix.length)).toBe(prefix);
        expect(path.basename(dir).length, dir).toBeGreaterThan(prefix.length);
      }
      expect(secondDir, 'the second command built in the first\'s directory').not.toBe(firstDir);
      expect(fs.existsSync(firstDir), 'the first\'s directory is the store now').toBe(false);
      expect(fs.existsSync(secondDir), 'the second\'s directory is removed').toBe(false);
    }, 60_000);

    it(`${place.name}, the lock stale by hand: the store is whole, with its flags and its alias; the first command is answered from it, and a flagged entry asks`, async () => {
      const { firstEnd, secondEnd } = await twoUnderAStaleLock(place);

      expect(firstEnd.status, firstEnd.all).toBe(0);
      expect(firstEnd.stdout, `the first command is not answered from the store: ${firstEnd.all}`).toContain(place.key);
      // The second's own migration ends at a store that is in place. For the
      // global store it is then answered from that store. In a project a
      // migration that does not go through says nothing, and that command
      // lists no entry (older, and on #305): what it prints is not held here.
      if (place === GLOBAL) {
        expect(secondEnd.status, secondEnd.all).toBe(0);
        expect(secondEnd.stdout).toContain(place.key);
      }
      expect(fs.existsSync(path.join(storeOf(place), '_confirm.json')), 'the store has its list of flags').toBe(true);
      place.whole();
    }, 60_000);
  }

  it('both stores, the lock stale on the clock: each command builds in a directory of its own, a directory from before them is left as it is, and each store is whole, with its flags and its alias', async () => {
    // Both at once, each in a data directory of its own: one wait for the two.
    const places = [GLOBAL, PROJECT];
    const leftover = (place: Place) => `${storeOf(place)}.migrating-abc123`;
    const runs = await Promise.all(places.map(place => twoUnderAStaleLock(place, 'on the clock', () => {
      // A directory named as a migration's is, with one file in it.
      fs.mkdirSync(leftover(place));
      fs.writeFileSync(path.join(leftover(place), 'a.b.json'), '{"value": "tou');
      return [leftover(place), path.join(leftover(place), 'a.b.json')];
    })));

    for (const [i, place] of places.entries()) {
      const { firstDir, secondDir, firstEnd } = runs[i]!;
      expect(secondDir, `${place.name}: the second command built in the first's directory`).not.toBe(firstDir);
      expect(firstEnd.status, `${place.name}: ${firstEnd.all}`).toBe(0);
      expect(firstEnd.stdout, `${place.name}: the first command is not answered from the store: ${firstEnd.all}`).toContain(place.key);
      expect(working(place), `${place.name}: the directory from before is the one working directory left`).toEqual([path.basename(leftover(place))]);
      expect(fs.readFileSync(path.join(leftover(place), 'a.b.json'), 'utf8'), place.name).toBe('{"value": "tou');
      expect(fs.existsSync(path.join(storeOf(place), '_confirm.json')), `${place.name}: the store has its list of flags`).toBe(true);
      place.whole([path.basename(leftover(place))]);
    }
  }, 90_000);

  for (const place of [GLOBAL, PROJECT]) {
    it(`${place.name}: what a killed migration left, a moment old beside its lock set eleven seconds back, and renamed to ${place.store}.migrating-<the next command's process id>, is as it was after that command; the entry only it holds is not in the store and does not run, and the store is whole`, async () => {
      // A migration of a legacy store that holds `old.cmd`, flagged, killed after its second file.
      place.seed();
      place.legacy(true);
      const killed = start(place, 'killed', 'write:2');
      const left = await killed.stopped();
      killed.kill();
      await killed.ended;
      const held = fs.readdirSync(left).sort();
      expect(held, 'what the killed migration left').toEqual([`${place.key}.json`, 'old.cmd.json'].sort());
      const bytes = held.map(name => fs.readFileSync(path.join(left, name), 'utf8'));

      // Its lock is set eleven seconds back, which is stale, and what it left is not aged. The legacy store is written again without `old.cmd` and its flag.
      const lock = `${storeOf(place)}.lock`;
      expect(fs.existsSync(lock), 'the killed command left its lock').toBe(true);
      const elevenSeconds = new Date(Date.now() - 11_000);
      fs.utimesSync(lock, elevenSeconds, elevenSeconds);
      place.legacy();

      // The next command, under the process id its shell had: the leftover is renamed to that number first.
      const prefix = `${storeOf(place)}.migrating-`;
      const [shellPid, commandPid] = [path.join(root, 'shell.pid'), path.join(root, 'command.pid')];
      const r = spawnSync('sh', ['-c', 'printf %s "$$" > "$0" && mv "$1" "$2$$" && shift 2 && exec bun "$@"', shellPid, left, prefix, '--preload', PID, CLI, ...place.list], {
        cwd: place.cwd(), env: { ...envOf(place), PID_MARK: commandPid }, input: '', timeout: KILL_MS, killSignal: 'SIGKILL',
      });
      const out = r.stdout.toString() + r.stderr.toString();
      const pid = fs.readFileSync(shellPid, 'utf8');
      expect(fs.existsSync(commandPid) ? fs.readFileSync(commandPid, 'utf8') : out, 'the command did not run under the process id its leftover was renamed to').toBe(pid);
      const renamed = `${prefix}${pid}`;

      expect(r.status, out).toBe(0);
      expect(r.stdout.toString()).toContain(place.key);
      expect(fs.existsSync(path.join(storeOf(place), 'old.cmd.json')), 'the store holds the entry that only the killed migration\'s leftover held').toBe(false);
      expect(fs.existsSync(renamed) ? fs.readdirSync(renamed).sort() : 'gone', 'what the killed migration left').toEqual(held);
      expect(held.map(name => fs.readFileSync(path.join(renamed, name), 'utf8')), 'what the killed migration left').toEqual(bytes);
      place.whole([path.basename(renamed)]);
      const run = spawnSync('bun', [CLI, 'run', ...place.scope, 'old.cmd'], { cwd: place.cwd(), env: envOf(place), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
      expect(run.status, run.stdout.toString() + run.stderr.toString()).toBe(1);
      expect(run.stderr.toString()).toContain('not found');
      expect(fs.existsSync(ran()), 'old.cmd ran').toBe(false);
    }, 60_000);
  }
});

describe('#305 F146 (owner, 2026-12-09): a refusal that offers moving the store directory aside says what that costs', () => {
  // Moved aside as offered, the flags that store held were gone, and a
  // project's entry that only its list flagged ran, with nothing said of it.
  // Each sentence that offers the move says that what only the directory
  // holds is not in the migrated store.
  /** A store whose own list flags the project's `k.v`, and no legacy list that does. */
  function storeThatFlags(): void {
    projectEntry();
    ok(['set', '-G', 'mine', 'v']);
    ok(['confirm', 'set', '-G', 'k.v']);
    expect(rvr(['run', 'k.v']).stderr).toContain('requires confirmation');
  }

  function runsAsSaid(): void {
    const r = rvr(['run', 'k.v']);
    expect(r.status, r.all).toBe(0);
    expect(fs.existsSync(ran())).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'store-aside', '_confirm.json'), 'utf8')), 'the store moved aside is as it was').toEqual({ 'k.v': true });
  }

  it('to keep the legacy store instead: the sentence says what only the store holds is not in the migrated one, and it is so', () => {
    storeThatFlags();
    writeLegacy({ ...threeFiles(), 'confirm.json': JSON.stringify({ 'a.b': true }) });
    const r = rvr(['run', 'k.v']);
    refusedWith(r, storeRefusal(['entries.json', 'aliases.json', 'confirm.json']), 'run k.v');
    expect(r.stderr).toEndWith(`To keep the legacy store instead, move ${store()} aside and run the command again: ${THEN}${cost()}\n`);
    expect(fs.existsSync(ran())).toBe(false);

    moveStoreAside();
    runsAsSaid();
    expect(fs.existsSync(inStore('mine.json'))).toBe(false);
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)('a store directory that cannot be listed: the same is said of moving it aside, and it is so', () => {
    storeThatFlags();
    writeLegacy({ 'aliases.json': threeFiles()['aliases.json'] });
    fs.chmodSync(store(), 0o000);
    const r = rvr(['run', 'k.v']);
    fs.chmodSync(store(), 0o700);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toEndWith(`Make ${store()} a directory that can be read, or move it aside, and run the command again.${MOVED_ASIDE}\n`);
    expect(fs.existsSync(ran())).toBe(false);

    moveStoreAside();
    runsAsSaid();
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)('a store directory whose only list cannot be read: moving it aside is offered, and the same is said', () => {
    projectEntry();
    fs.mkdirSync(store());
    fs.writeFileSync(inStore('_confirm.json'), JSON.stringify({ 'k.v': true }));
    fs.chmodSync(inStore('_confirm.json'), 0o000);
    writeLegacy({ 'aliases.json': threeFiles()['aliases.json'] });
    const r = rvr(['run', 'k.v']);
    fs.chmodSync(inStore('_confirm.json'), 0o600);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain(`holds no entry, alias or flag that can be read (it holds "_confirm.json")`);
    expect(r.stderr).toEndWith(`Move ${store()} aside, or remove it if nothing in it is wanted, and run the command again: ${NO_FLAG}${cost()}\n`);
    expect(fs.existsSync(ran())).toBe(false);

    moveStoreAside();
    runsAsSaid();
  }, 60_000);

  // The pass on the fourth round: no test held where the cost stands beside
  // the backups a migration replaces in this form. It follows the tail, as in
  // the other three, and the backup named is replaced as said.
  it('a directory that holds a file of the user\'s own, beside the three files and an earlier entries.json.backup: the cost comes before the backups named, and the one named is replaced', () => {
    fs.mkdirSync(store());
    fs.writeFileSync(inStore('.DS_Store'), 'x');
    writeLegacy(threeFiles());
    fs.writeFileSync(at('entries.json.backup'), '{"sentinel":"entries"}');
    const r = rvr(['get', '-G']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain('holds no entry, alias or flag that can be read (it holds ".DS_Store")');
    expect(r.stderr).toEndWith(`Move ${store()} aside, or remove it if nothing in it is wanted, and run the command again: ${THEN}${cost()}${replaces(['entries.json.backup'])}\n`);
    expect(fs.readFileSync(at('entries.json.backup'), 'utf8')).toBe('{"sentinel":"entries"}');

    moveStoreAside();
    const after = rvr(['get', '-G', 'a.b', '-p']);
    expect(after.status, after.all).toBe(0);
    expect(fs.readFileSync(at('entries.json.backup'), 'utf8')).toBe(threeFiles()['entries.json']);
    expect(fs.existsSync(path.join(root, 'store-aside', '.DS_Store'))).toBe(true);
  }, 60_000);

  it('an empty store directory is removed, not moved aside, and nothing is said of what it holds', () => {
    fs.mkdirSync(store());
    writeLegacy(threeFiles());
    const r = rvr(['get', '-G']);
    refusedWith(r, emptyRefusal(['entries.json', 'aliases.json', 'confirm.json']), 'get -G');
    expect(r.stderr).toEndWith(`Remove ${store()} and run the command again: ${THEN}\n`);
    expect(r.stderr).not.toContain('is not in the migrated store');
  }, 60_000);
});
