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
const linkTail = () => `the legacy store is migrated, with its flags, once ${at('data.json')} is a regular file that holds the store (it is a symbolic link, and a unified store file is not read through one).`;
const STOPPED = ' A migration that was stopped before its last step leaves data.json there, and the directory then holds everything that file holds.';
/** F139's hint, where the lists stand alone and `data.json.backup` is there. */
const RENAME_BACK = 'No data.json or entries.json is among them, and data.json.backup is there: if it holds the entries, a migration that did not finish renamed it aside, so rename it back (to its name without .backup) first. Otherwise the store is migrated with no entry, and data.json.backup is replaced. ';

/**
 * The refusal beside a directory that holds a store. `stopped`: the legacy
 * file is the unified `data.json` alone. `after`: asked after the command's
 * own migration stages, which may have renamed a file aside.
 */
function storeRefusal(files: string[], opts: { stopped?: boolean; hint?: string; then?: string; after?: boolean } = {}): string {
  const other = opts.hint ? `: ${opts.hint}Then move ${store()} aside` : `, move ${store()} aside`;
  const untouched = opts.after ? 'no legacy file is renamed aside beside one' : 'nothing was renamed or overwritten';
  return `The global store is not available: the store directory ${store()} holds a store, and ${legacy(files)}. Nothing is migrated into a store directory that exists, and ${untouched}. To keep the store that is in ${store()}, move ${series(files)} out of ${dataDir} and run the command again.${opts.stopped ? STOPPED : ''} To keep the legacy store instead${other} and run the command again: ${opts.then ?? THEN}`;
}

/** The refusal beside a directory that holds no entry, alias, flag or reply (F138's, unchanged). */
function emptyRefusal(files: string[], then = THEN): string {
  return `The global store is not available: the store directory ${store()} holds no entry, alias or flag, and ${legacy(files)}. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. Remove ${store()} and run the command again: ${then}`;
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
      const message = storeRefusal(['data.json'], { stopped: true });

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

  it('the same file, the directory moved aside instead: its flag is migrated, and the entry asks', () => {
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
    const message = storeRefusal(['data.json'], { stopped: true });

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
      const message = storeRefusal(['data.json'], { stopped: true });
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
    const message = `The global store is not available: the store directory ${store()} cannot be read (it is a symbolic link that leads to no directory), and ${legacy(['data.json'])}. Nothing was renamed or overwritten. Make ${store()} a directory that can be read, or move it aside, and run the command again.`;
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
    refusedWith(r, storeRefusal(['data.json'], { stopped: true }), 'the lock stale');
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

  // In 1 of 26 texts kept from real runs the legacy file was gone between
  // the check and the message, which listed the files again: it named none
  // ("( in <dir>)") and carried F139's hint to rename `data.json.backup`
  // back. The files are listed once, with the lock held.
  it('a legacy file gone while the directory is read: the refusal names the file it found, and gives no hint for a file it did not list', () => {
    seeded();
    writeLegacy({ 'data.json': EMPTY_UNIFIED });
    const r = rvr(['get', '-G'], { file: path.join('store', '_confirm.json'), at: 'store-look', change: 'second-stage-ends' });
    expect(fs.existsSync(at('data.json')), 'the preload renamed the file aside').toBe(false);
    expect(fs.existsSync(at('data.json.backup'))).toBe(true);
    refusedWith(r, emptyRefusal(['data.json']), 'get -G');
    expect(r.stderr).not.toContain('( in ');
    expect(r.stderr).not.toContain('rename it back');
    // The next command finds no legacy file, and answers.
    ok(['get', '-G']);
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
    refusedWith(r, storeRefusal(['data.json'], { stopped: true, after: true }), 'run k.v');
    expectUntouched(files, 'run k.v');

    refusedWith(rvr(['get', '-G']), storeRefusal(['data.json'], { stopped: true }), 'the next command');
    expectUntouched(files, 'the next command');
    fs.renameSync(at('data.json'), path.join(root, 'data.json'));
    expect(rvr(['run', 'k.v']).stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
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
          expect(r.stderr, args.join(' ')).toContain(`), and ${legacy(['aliases.json', 'confirm.json'])}. Nothing was renamed or overwritten. ${RENAME_BACK}Make ${store()} a directory that can be read, or move it aside, and run the command again.`);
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
