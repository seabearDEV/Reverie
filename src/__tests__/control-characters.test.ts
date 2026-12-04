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
// #305 F106: nor a C1 control character (U+0080 to U+009F): U+009B is CSI,
// which begins a terminal escape on its own. The same refusal, skip, drop
// and lint line as for C0, and a refusal quotes the name with C1 escaped.
//
// The store through createDirectoryStore; the commands through the built CLI
// and MCP server (assumes `bun run build` has run).

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDirectoryStore, hasControlCharacter, isValidEntryKey } from '../utils/directoryStore';
import { replyFilename, writeReply, type ReplyType } from '../utils/replies';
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
const BACKSLASH = ch(92);
/** #305 F106: C1. CSI begins a terminal escape on its own; NEL ends a line. */
const CSI = ch(0x9b);
const C1KEY = `x.d${CSI}2J`;
const C1ALIAS = `e${ch(0x85)}`;
/** The C1 controls in `s`. */
function rawC1(s: string): string[] {
  return [...s].filter(c => c.charCodeAt(0) >= 0x80 && c.charCodeAt(0) <= 0x9f);
}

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

  it('and each C1 control character (#305 F106), and not the letters after them', () => {
    for (let c = 0x80; c <= 0x9f; c++) expect(isValidEntryKey(`a${ch(c)}b`), `U+${c.toString(16)}`).toBe(false);
    expect(isValidEntryKey(`a${ch(0xa0)}b`)).toBe(true);
    expect(isValidEntryKey(`caf${ch(0xe9)}`)).toBe(true);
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

  // #305 F106: the C1 controls (U+0080 to U+009F) as F70 takes C0: refused
  // by every write, skipped or dropped at load, named by lint. A refusal
  // quotes the name with them escaped, as JSON escapes C0.
  it('C1: set, alias set (name and target), copy and rename refuse, quoting the name escaped (#305 F106)', () => {
    const before = entryFiles();
    for (const args of [['set', C1KEY, 'v'], ['alias', 'set', C1ALIAS, 'src'], ['alias', 'set', 'al', C1KEY], ['copy', 'src', C1KEY, '--force'], ['rename', 'src', C1KEY]]) {
      const text = rvr(args);
      expect(text.status, args.join(' ')).toBe(1);
      expect(rawC1(text.stdout + text.stderr), args.join(' ')).toEqual([]);
      expect(json(args).error?.code, args.join(' ')).toBe('INVALID_INPUT');
    }
    expect(rvr(['set', C1KEY, 'v']).stderr).toContain(`Invalid store key: "x.d${BACKSLASH}u009b2J"`);
    expect(entryFiles()).toEqual(before);
    expect(json(['alias', 'list']).result).toEqual({ aliases: {} });
  }, SLOW_TEST_MS);

  it('C1: a cloned store: the entry file skipped, the alias name and the flag dropped, each named by lint (#305 F106)', () => {
    const write = (file: string, data: unknown) => fs.writeFileSync(path.join(storeDir(), file), JSON.stringify(data));
    write(`${C1KEY}.json`, { value: 'clone' });
    write('_aliases.json', { [C1ALIAS]: 'src', far: C1KEY });
    write('_confirm.json', { [C1ALIAS]: true });
    fs.mkdirSync(path.join(storeDir(), '_replies'));
    const reply = `${C1KEY}@20261204T120000000Z-n-alice-1a2b-abc123.json`;
    fs.writeFileSync(path.join(storeDir(), '_replies', reply), JSON.stringify({ reply: 'clone', type: 'note', meta: { created: 1, by: 'alice-1a2b' } }));

    expect(json(['get']).result).toEqual({ src: 'v' });
    expect(json(['alias', 'list']).result).toEqual({ aliases: { far: C1KEY } });
    expect(json(['confirm', 'list']).result).toEqual({ confirmKeys: [] });
    for (const args of [['get'], ['alias', 'list'], ['confirm', 'list'], ['context']]) {
      const r = rvr(args);
      expect(rawC1(r.stdout + r.stderr), args.join(' ')).toEqual([]);
    }
    // F83 spells the target it keeps.
    expect(rvr(['alias', 'list']).stdout).toBe("far -> $'x.d\\xc2\\x9b2J'\n");

    const text = rvr(['lint']);
    expect(text.status).toBe(1);
    expect(rawC1(text.stdout + text.stderr)).toEqual([]);
    expect(text.stdout).toContain('5 names hold a control character:');
    expect(text.stdout).toContain("$'.reverie/x.d\\xc2\\x9b2J.json' (an entry file, not read)");
    expect(text.stdout).toContain(".reverie/_aliases.json: the alias $'e\\xc2\\x85', ignored");
    expect(text.stdout).toContain(".reverie/_aliases.json: the alias far -> $'x.d\\xc2\\x9b2J', which reaches no entry");
    expect(text.stdout).toContain(".reverie/_confirm.json: the flag $'e\\xc2\\x85', ignored");
    expect(text.stdout).toContain("$'.reverie/_replies/x.d\\xc2\\x9b2J@20261204T120000000Z-n-alice-1a2b-abc123.json' (a reply file, not read)");
    expect(text.stdout).toContain('(U+0000 to U+001F, U+007F, U+0080 to U+009F)');
    const r = json(['lint']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.result?.controlCharacters).toEqual([
      { kind: 'entry', name: C1KEY, file: `.reverie/${C1KEY}.json` },
      { kind: 'aliases', name: C1ALIAS, file: '.reverie/_aliases.json' },
      { kind: 'aliases', name: 'far', target: C1KEY, file: '.reverie/_aliases.json' },
      { kind: 'confirm', name: C1ALIAS, file: '.reverie/_confirm.json' },
      { kind: 'reply', name: C1KEY, file: `.reverie/_replies/${reply}` },
    ]);
  }, SLOW_TEST_MS);

  it('C1 over MCP: reverie_set and reverie_alias_set refuse, quoting the name escaped (#305 F106)', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    for (const [tool, args] of [['reverie_set', { key: C1KEY, value: 'v' }], ['reverie_alias_set', { alias: C1ALIAS, key: 'src' }]] as const) {
      const r = await session.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(rawC1(r.content.map(c => c.text).join(NL)), tool).toEqual([]);
    }
    expect(entryFiles()).toEqual(['src.json']);
  }, SLOW_TEST_MS);

  // #305 F106: the other messages that quote a name or a value with
  // JSON.stringify quote it with jsonName, C1 escaped too. Content a clone
  // or a file ships: the pinned-namespaces entry, an import's envelope.
  it("C1 in a cloned store's pinned list: context's warning quotes it escaped; CLI, --json and MCP (#305 F106)", async () => {
    fs.writeFileSync(path.join(storeDir(), 'system.bootstrap.pinned.json'), JSON.stringify({ value: `arch,x${CSI}2J` }));
    const quoted = `("arch,x${BACKSLASH}u009b2J")`;
    const text = rvr(['context']);
    const line = text.stderr.split(NL).find(l => l.includes('system.bootstrap.pinned')) ?? '';
    expect(line).toContain(`system.bootstrap.pinned is not a comma-separated namespace list ${quoted}`);
    expect(rawC1(line)).toEqual([]);
    const warnings = (JSON.parse(rvr(['context', '--json']).stdout) as { warnings: { code: string; message: string }[] }).warnings.filter(w => w.code === 'CONFIG');
    expect(warnings.map(w => rawC1(w.message))).toEqual([[]]);
    expect(warnings[0]?.message).toContain(quoted);
    session = await openMcpSession({ cwd: proj, env: env() });
    const page = (await session.call('reverie_context', {})).content.map(c => c.text).join(NL);
    const notice = page.split(NL).find(l => l.includes('system.bootstrap.pinned is not')) ?? '';
    expect(notice).toContain(quoted);
    expect(rawC1(notice)).toEqual([]);
  }, SLOW_TEST_MS);

  it("C1 in an import file's envelope: data import and reverie_import refuse, quoting it escaped (#305 F106)", async () => {
    const files = [
      [path.join(root, 'type.json'), { $reverie: { type: `e${CSI}`, version: '1', scope: 'project' }, entries: {} }, `type must be entries/aliases/confirm/all (got "e${BACKSLASH}u009b")`],
      [path.join(root, 'scope.json'), { $reverie: { type: 'entries', version: '1', scope: `p${CSI}` }, entries: {} }, `scope must be project or global (got "p${BACKSLASH}u009b")`],
    ] as const;
    session = await openMcpSession({ cwd: proj, env: env() });
    for (const [file, body, says] of files) {
      fs.writeFileSync(file, JSON.stringify(body));
      const text = rvr(['data', 'import', 'entries', file, '--force']);
      expect(text.status, file).toBe(1);
      expect(text.stderr, file).toContain(says);
      expect(rawC1(text.stdout + text.stderr), file).toEqual([]);
      const r = await session.call('reverie_import', { data: JSON.stringify(body) });
      const out = r.content.map(c => c.text).join(NL);
      expect(out, file).toContain(says);
      expect(rawC1(out), file).toEqual([]);
    }
  }, SLOW_TEST_MS);

  // The user's own argument or environment, echoed in the refusal.
  it('C1 in a reply type, a --keep side or RVR_DATA_DIR: the refusal quotes it escaped (#305 F106)', () => {
    for (const [args, says] of [
      [['reply', 'src', 'hi', '--type', `t${CSI}`], `Invalid reply type: "t${BACKSLASH}u009b"`],
      [['resolve', 'src', '--keep', `o${CSI}`], `--keep takes ours or theirs, not "o${BACKSLASH}u009b"`],
    ] as const) {
      const text = rvr([...args]);
      expect(text.status, args[0]).toBe(1);
      expect(text.stderr, args[0]).toContain(says);
      expect(rawC1(text.stdout + text.stderr), args[0]).toEqual([]);
    }
    const r = spawnSync('bun', [CLI, 'get'], { cwd: proj, env: { ...env(), RVR_DATA_DIR: `rel${CSI}dir` }, input: '' });
    const out = r.stdout.toString() + r.stderr.toString();
    expect(out).toContain(`RVR_DATA_DIR must be an absolute path. Got: "rel${BACKSLASH}u009bdir".`);
    expect(rawC1(out)).toEqual([]);
  }, SLOW_TEST_MS);

  it('replyFilename and writeReply quote a C1 reply type escaped (#305 F106)', () => {
    const type = `t${CSI}` as unknown as ReplyType;
    const says = `Invalid reply type: "t${BACKSLASH}u009b"`;
    expect(() => replyFilename({ key: 'src', created: 1, type, by: 'alice-1a2b', id: 'abc123' })).toThrow(says);
    expect(() => writeReply(storeDir(), { key: 'src', type, text: 'hi', by: 'alice-1a2b' })).toThrow(says);
  });
});

