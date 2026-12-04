// #305 F70: a key, an alias name or a flag name may not hold a control
// character (C0, U+0000 to U+001F, or DEL, U+007F). `set $'x.a\nfake.line' v`
// was stored, and `get`, `get -v` and `context` printed it raw: a line of the
// command's own, forged; an ESC passed a terminal escape. Git allows such
// names, so a clone could ship one. Now isValidEntryKey refuses them — every
// write refuses such a key or alias name, and the scan skips such a file —
// the names in a cloned `_aliases.json` or `_confirm.json` are ignored at
// load, and `rvr lint` names all three.
//
// Ignoring a flag ungates nothing: the one route through such a name was an
// alias of that name, flagged under it, and both are ignored, so the typed
// name reaches no entry. A flag a valid key needs still gates it.
//
// The store through createDirectoryStore; the commands through the built CLI
// and MCP server (assumes `bun run build` has run).

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDirectoryStore, hasControlCharacter, isValidEntryKey } from '../utils/directoryStore';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const ch = (code: number) => String.fromCharCode(code);
const TAB = ch(9);
const NL = ch(10);
const ESC = ch(27);
const DEL = ch(127);
/** Printed raw, a line of its own under the command's. */
const FORGED = `x.a${NL}fake.line`;
/** Printed raw, a terminal escape: clear the screen. */
const ESCAPED = `x.b${ESC}[2J`;
const ALIAS = `d${TAB}`;

/** The control characters in `s`, line breaks aside. */
function rawControls(s: string): string[] {
  return [...s].filter(c => c !== NL && hasControlCharacter(c));
}

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-control-chars-'))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('the rule (#305 F70)', () => {
  it('isValidEntryKey refuses each C0 control character and DEL, and nothing else near them', () => {
    for (let c = 0; c < 0x20; c++) expect(isValidEntryKey(`a${ch(c)}b`), `U+${c.toString(16)}`).toBe(false);
    expect(isValidEntryKey(`a${DEL}b`)).toBe(false);
    expect(isValidEntryKey('a b')).toBe(true);
    expect(isValidEntryKey('a~b')).toBe(true);
  });
});

describe('the store (#305 F70)', () => {
  const makeStore = (dir: string) => createDirectoryStore(() => dir, () => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); });

  it('the scan skips an entry file named with one, and reports nothing unreadable', () => {
    const dir = path.join(root, 'store');
    const store = makeStore(dir);
    store.save({ entries: { ok: 'v' }, aliases: {}, confirm: {} });
    for (const key of [FORGED, ESCAPED, `x.c${DEL}`]) fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify({ value: 'clone' }));
    store.clear();

    expect(store.load().entries).toEqual({ ok: 'v' });
    expect(store.storedKeys()).toEqual(['ok']);
    expect(store.getOne(FORGED)).toBeUndefined();
    expect(store.unreadable()).toEqual([]);
  });

  it('the alias map and the confirmation list drop such names at load; an alias by its name only; a later write leaves them out', () => {
    const dir = path.join(root, 'store');
    const store = makeStore(dir);
    store.save({ entries: { ok: 'v', other: 'w' }, aliases: {}, confirm: {} });
    fs.writeFileSync(path.join(dir, '_aliases.json'), JSON.stringify({ o: 'ok', [ALIAS]: 'ok', t: ESCAPED }));
    fs.writeFileSync(path.join(dir, '_confirm.json'), JSON.stringify({ ok: true, [`ok${ESC}`]: true }));
    store.clear();

    // `t` stays: dropped, the name would fall through to an entry or a
    // global alias named `t`. Its target is a key no read accepts.
    expect(store.load().aliases).toEqual({ o: 'ok', t: ESCAPED });
    expect(store.loadConfirm()).toEqual({ ok: true });
    expect(store.unreadable()).toEqual([]);

    store.update(current => ({ ...current, confirm: { ...current.confirm, other: true } }));
    expect(JSON.parse(fs.readFileSync(path.join(dir, '_confirm.json'), 'utf8'))).toEqual({ ok: true, other: true });
    // Not written: unchanged.
    expect(JSON.parse(fs.readFileSync(path.join(dir, '_aliases.json'), 'utf8'))).toEqual({ o: 'ok', [ALIAS]: 'ok', t: ESCAPED });
  });
});

describe('the commands (#305 F70)', () => {
  let home: string;
  let dataDir: string;
  let proj: string;
  let marker: string;
  let session: McpSession | undefined;

  function env(): NodeJS.ProcessEnv {
    const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, NO_COLOR: '1' };
    for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR']) delete e[name];
    return e as NodeJS.ProcessEnv;
  }
  function rvr(args: string[]) {
    const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '' });
    return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
  }
  function json(args: string[]): { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } } {
    return JSON.parse(rvr([...args, '--json']).stdout) as { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };
  }
  const storeDir = () => path.join(proj, '.reverie');
  const entryFiles = () => fs.readdirSync(storeDir()).filter(f => f.endsWith('.json') && !f.startsWith('_')).sort();

  /** A cloned store: entries named with a control character, and such names in both lists. */
  function cloneStore(): void {
    const write = (file: string, data: unknown) => fs.writeFileSync(path.join(storeDir(), file), JSON.stringify(data));
    write('commands.deploy.json', { value: `touch ${marker}` });
    write('commands.plain.json', { value: `touch ${marker}` });
    write(`${FORGED}.json`, { value: 'forged' });
    write(`${ESCAPED}.json`, { value: 'escaped' });
    // The flagged name is an alias of a command flagged under no other name.
    write('_aliases.json', { [ALIAS]: 'commands.plain' });
    write('_confirm.json', { 'commands.deploy': true, [ALIAS]: true });
  }

  beforeAll(() => { assertDistHonorsDataDir(); });
  beforeEach(() => {
    home = path.join(root, 'home');
    dataDir = path.join(root, 'data');
    proj = path.join(root, 'proj');
    marker = path.join(root, 'ran');
    for (const d of [home, dataDir, storeDir()]) fs.mkdirSync(d, { recursive: true });
    expect(rvr(['set', 'src', 'v']).status).toBe(0);
  });
  afterEach(() => {
    session?.close();
    session = undefined;
  });

  it('set, copy, rename, a merge import and alias set refuse such a key or alias name, INVALID_INPUT, writing nothing', () => {
    const imp = path.join(root, 'imp.json');
    fs.writeFileSync(imp, JSON.stringify({ [FORGED]: 'x', fine: 'y' }));
    const before = entryFiles();
    for (const args of [['set', FORGED, 'v'], ['set', `z${DEL}`, 'v'], ['set', 'src', 'v', '-a', ALIAS], ['copy', 'src', ESCAPED, '--force'],
      ['rename', 'src', ESCAPED], ['data', 'import', 'entries', imp, '--merge', '--force'], ['alias', 'set', ALIAS, 'src'], ['alias', 'set', 'al', FORGED]]) {
      const text = rvr(args);
      expect(text.status, args.join(' ')).toBe(1);
      expect(text.stderr, args.join(' ')).toMatch(/Invalid (store key|alias name|alias target)|not a valid key|invalid entry keys/);
      expect(json(args).error?.code, args.join(' ')).toBe('INVALID_INPUT');
    }
    expect(entryFiles()).toEqual(before);
    expect(json(['alias', 'list']).result).toEqual({ aliases: {} });
  }, SLOW_TEST_MS);

  it('a cloned store: no listing prints such a name; the flag a command needs gates it; the flagged alias name reaches nothing', () => {
    cloneStore();
    for (const args of [['get'], ['get', '-v'], ['context'], ['alias', 'list'], ['confirm', 'list']]) {
      const r = rvr(args);
      expect(r.status, args.join(' ')).toBe(0);
      expect(rawControls(r.stdout + r.stderr), args.join(' ')).toEqual([]);
      expect(r.stdout, args.join(' ')).not.toMatch(/^fake\.line/m);
    }

    expect(json(['run', 'commands.deploy']).error?.code).toBe('REQUIRES_CONFIRMATION');
    // The alias and its flag are both ignored: the name typed is no key.
    expect(json(['run', ALIAS]).error?.code).toBe('NOT_FOUND');
    expect(rvr(['run', ALIAS, '--yes']).status).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
  }, SLOW_TEST_MS);

  it('lint names each, spelled as a shell reads it, and an alias kept whose target holds one, and fails INVALID_INPUT', () => {
    cloneStore();
    // Kept by the store (see above), and printed raw by alias list and find.
    const far = `x.c${NL}x`;
    fs.writeFileSync(path.join(storeDir(), '_aliases.json'), JSON.stringify({ [ALIAS]: 'commands.plain', far }));
    const text = rvr(['lint']);
    expect(text.status).toBe(1);
    expect(rawControls(text.stdout + text.stderr)).toEqual([]);
    expect(text.stdout).toContain('5 names hold a control character:');
    expect(text.stdout).toContain("$'.reverie/x.a\\x0afake.line.json' (an entry file, not read)");
    expect(text.stdout).toContain("$'.reverie/x.b\\x1b[2J.json' (an entry file, not read)");
    expect(text.stdout).toContain(".reverie/_aliases.json: the alias $'d\\x09', ignored");
    expect(text.stdout).toContain(".reverie/_aliases.json: the alias far -> $'x.c\\x0ax', which reaches no entry");
    expect(text.stdout).toContain(".reverie/_confirm.json: the flag $'d\\x09', ignored");

    const r = json(['lint']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.result?.controlCharacters).toEqual([
      { kind: 'entry', name: FORGED, file: `.reverie/${FORGED}.json` },
      { kind: 'entry', name: ESCAPED, file: `.reverie/${ESCAPED}.json` },
      { kind: 'aliases', name: ALIAS, file: '.reverie/_aliases.json' },
      { kind: 'aliases', name: 'far', target: far, file: '.reverie/_aliases.json' },
      { kind: 'confirm', name: ALIAS, file: '.reverie/_confirm.json' },
    ]);
  }, SLOW_TEST_MS);

  // #305 F84: a reply file of such a key is skipped as its entry file is
  // (parseReplyFilename takes no such key); no thread, cascade or reset
  // reaches it, so lint names it for removal by hand.
  it('lint names a reply file of such a key, and data reset leaves it for removal by hand', () => {
    const repliesDir = path.join(storeDir(), '_replies');
    fs.mkdirSync(repliesDir);
    const name = `${FORGED}@20261204T120000000Z-n-alice-1a2b-abc123.json`;
    fs.writeFileSync(path.join(repliesDir, name), JSON.stringify({ reply: 'forged', type: 'note', meta: { created: 1, by: 'alice-1a2b' } }));

    const text = rvr(['lint']);
    expect(text.status).toBe(1);
    expect(rawControls(text.stdout + text.stderr)).toEqual([]);
    expect(text.stdout).toContain('1 name holds a control character:');
    expect(text.stdout).toContain(`$'.reverie/_replies/x.a\\x0afake.line@20261204T120000000Z-n-alice-1a2b-abc123.json' (a reply file, not read)`);
    expect(text.stdout).toContain('Rename or delete such an entry or reply file by hand');
    const r = json(['lint']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.result?.controlCharacters).toEqual([{ kind: 'reply', name: FORGED, file: `.reverie/_replies/${name}` }]);

    expect(rvr(['data', 'reset', 'entries', '--force']).status).toBe(0);
    expect(fs.readdirSync(repliesDir)).toEqual([name]);
  }, SLOW_TEST_MS);

  it('over MCP: reverie_set and reverie_alias_set refuse; reverie_get lists none; reverie_run of the alias name runs nothing', async () => {
    cloneStore();
    session = await openMcpSession({ cwd: proj, env: env() });
    const set = await session.call('reverie_set', { key: FORGED, value: 'v' });
    expect(set.isError).toBe(true);
    const alias = await session.call('reverie_alias_set', { alias: ALIAS, key: 'src' });
    expect(alias.isError).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(storeDir(), `${FORGED}.json`), 'utf8'))).toEqual({ value: 'forged' });
    expect(JSON.parse(fs.readFileSync(path.join(storeDir(), '_aliases.json'), 'utf8'))).toEqual({ [ALIAS]: 'commands.plain' });

    const list = await session.call('reverie_get', {});
    expect(rawControls(list.content.map(c => c.text).join(NL))).toEqual([]);

    const run = await session.call('reverie_run', { key: ALIAS, force: true });
    expect(run.isError).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  }, SLOW_TEST_MS);
});
