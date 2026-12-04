/**
 * #305 F64, F3, F65, F66: an entry file that is there and cannot be read — no
 * read permission, a directory at `<key>.json`, a symbolic link — is
 * unreadable (STORE_UNREADABLE, reason 'read'), as a file that does not parse
 * is (#215). It read as absent: `get` said "not found", and `set` over a file
 * without read permission replaced it, its value lost (F64; so did `set -a`
 * and `data import entries --merge --force`); `alias set` onto its name and
 * `set <key>.<child>` beside it were accepted (F3, F65, F66), and `rm` said
 * "not found". A write over a symbolic link still replaces the link, never
 * its target (#159, #283; owner decision 2026-12-04).
 *
 * The store through createDirectoryStore; the commands through the built CLI
 * and a running MCP server (assumes `bun run build` has run).
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDirectoryStore } from '../utils/directoryStore';
import { StoreUnreadableError } from '../utils/unreadable';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
/** Root reads a file without read permission: those rows have nothing to show. */
const isRoot = process.getuid?.() === 0;
const OLD = JSON.stringify({ value: 'old', meta: { created: 1, updated: 1 } });

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-unreadable-entry-'))); });
afterEach(() => {
  // A file without read permission in a directory rmSync can still remove; restore it anyway.
  for (const p of chmodded) { try { fs.chmodSync(p, 0o600); } catch { /* gone */ } }
  chmodded.length = 0;
  fs.rmSync(root, { recursive: true, force: true });
});

const chmodded: string[] = [];

type Kind = 'no read permission' | 'a directory' | 'a symbolic link';

/** Put `kind` at `file`. A link points at a file of its own, outside the store, that must never change. */
function plant(kind: Kind, file: string): void {
  if (kind === 'no read permission') {
    fs.writeFileSync(file, OLD);
    fs.chmodSync(file, 0o000);
    chmodded.push(file);
  } else if (kind === 'a directory') {
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'placeholder'), '');
  } else {
    fs.writeFileSync(path.join(root, 'outside.json'), OLD);
    fs.symlinkSync(path.join(root, 'outside.json'), file);
  }
}

/** The file is as it was planted: the bytes of one without read permission, still a directory, the link's target. */
function expectUntouched(kind: Kind, file: string): void {
  if (kind === 'no read permission') {
    fs.chmodSync(file, 0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe(OLD);
    fs.chmodSync(file, 0o000);
  } else if (kind === 'a directory') {
    expect(fs.lstatSync(file).isDirectory()).toBe(true);
  } else {
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  }
  if (kind === 'a symbolic link') expect(fs.readFileSync(path.join(root, 'outside.json'), 'utf8')).toBe(OLD);
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected a throw');
}

const KINDS: Kind[] = isRoot ? ['a directory', 'a symbolic link'] : ['no read permission', 'a directory', 'a symbolic link'];
/** The kinds a write refuses; it replaces a link (#159, #283). */
const REFUSED: Kind[] = KINDS.filter(k => k !== 'a symbolic link');

describe('the store (#305 F64, F3, F66)', () => {
  const makeStore = (dir: string) => createDirectoryStore(() => dir, () => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); });

  it.each(KINDS)('%s: a read is refused as unreadable, and the scan reports it', (kind) => {
    const dir = path.join(root, 'store');
    makeStore(dir).save({ entries: { keep: '1' }, aliases: {}, confirm: {} });
    const file = path.join(dir, 'a.b.json');
    plant(kind, file);
    const store = makeStore(dir);

    const err = caught(() => store.getOne('a.b'));
    expect(err).toBeInstanceOf(StoreUnreadableError);
    expect((err as StoreUnreadableError).attempted).toBe('read');
    expect((err as StoreUnreadableError).files).toEqual([{ kind: 'entry', path: file, key: 'a.b', reason: 'read' }]);

    expect(store.load().entries).toEqual({ keep: '1' });
    expect(store.unreadable()).toEqual([{ kind: 'entry', path: file, key: 'a.b', reason: 'read' }]);
  });

  it('a dangling symbolic link is reported too', () => {
    const dir = path.join(root, 'store');
    const store = makeStore(dir);
    store.save({ entries: { keep: '1' }, aliases: {}, confirm: {} });
    fs.symlinkSync(path.join(root, 'nowhere.json'), path.join(dir, 'a.b.json'));
    store.clear();
    store.load();
    expect(store.unreadable().map(f => [f.key, f.reason])).toEqual([['a.b', 'read']]);
  });

  it.each(REFUSED)('%s: setOne and update refuse to write over it, and it is as it was', (kind) => {
    const dir = path.join(root, 'store');
    const store = makeStore(dir);
    store.save({ entries: { keep: '1' }, aliases: {}, confirm: {} });
    const file = path.join(dir, 'a.b.json');
    plant(kind, file);

    const one = caught(() => store.setOne('a.b', 'new', Date.now()));
    expect(one).toBeInstanceOf(StoreUnreadableError);
    expect((one as StoreUnreadableError).attempted).toBe('write');
    expect((one as Error).message).toContain('Nothing was written.');
    expectUntouched(kind, file);

    store.clear();
    const all = caught(() => store.update(current => ({ ...current, entries: { ...current.entries, a: { b: 'new' } }, aliases: { ab: 'a.b' } })));
    expect(all).toBeInstanceOf(StoreUnreadableError);
    expectUntouched(kind, file);
    expect(fs.existsSync(path.join(dir, '_aliases.json')) ? JSON.parse(fs.readFileSync(path.join(dir, '_aliases.json'), 'utf8')) : {}).toEqual({});

    // Nor an entry under it (F65).
    expect(caught(() => store.update(current => ({ ...current, entries: { ...current.entries, a: { b: { c: 'v' } } } })))).toBeInstanceOf(StoreUnreadableError);
    expect(fs.existsSync(path.join(dir, 'a.b.c.json'))).toBe(false);
  });

  it('a symbolic link: setOne and update replace the link, never its target (#159, #283)', () => {
    const dir = path.join(root, 'store');
    const store = makeStore(dir);
    store.save({ entries: { keep: '1' }, aliases: {}, confirm: {} });
    plant('a symbolic link', path.join(dir, 'a.b.json'));
    plant('a symbolic link', path.join(dir, 'c.json'));

    expect(store.setOne('a.b', 'new', Date.now())).toBe(true);
    store.update(current => ({ ...current, entries: { ...current.entries, c: 'new' } }));

    for (const name of ['a.b.json', 'c.json']) {
      expect(fs.lstatSync(path.join(dir, name)).isFile()).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).value).toBe('new');
    }
    expect(fs.readFileSync(path.join(root, 'outside.json'), 'utf8')).toBe(OLD);
  });

  it.skipIf(isRoot)('a file without read permission is read again once chmod repairs it: its mtime did not move', () => {
    const dir = path.join(root, 'store');
    makeStore(dir).save({ entries: { keep: '1', a: { b: 'old' } }, aliases: {}, confirm: {} });
    const file = path.join(dir, 'a.b.json');
    fs.chmodSync(file, 0o000);
    chmodded.push(file);
    const store = makeStore(dir);
    expect(store.load().entries).toEqual({ keep: '1' });
    expect(store.unreadable().map(f => f.key)).toEqual(['a.b']);
    const { mtimeMs } = fs.statSync(file);
    const dirMtime = fs.statSync(dir).mtimeMs;

    fs.chmodSync(file, 0o600);

    expect(fs.statSync(file).mtimeMs).toBe(mtimeMs);
    expect(fs.statSync(dir).mtimeMs).toBe(dirMtime);
    expect(store.load().entries).toEqual({ keep: '1', a: { b: 'old' } });
    expect(store.unreadable()).toEqual([]);
  });
});

describe('the commands (#305 F64, F3, F65, F66)', () => {
  let home: string;
  let dataDir: string;
  let proj: string;
  let session: McpSession | undefined;

  function env(): NodeJS.ProcessEnv {
    const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir };
    for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT']) delete e[name];
    return e as NodeJS.ProcessEnv;
  }
  function rvr(args: string[]) {
    const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '' });
    return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
  }
  function json(args: string[]): { ok: boolean; error?: { code: string; message: string }; status: number | null } {
    const r = rvr([...args, '--json']);
    return { ...(JSON.parse(r.stdout) as { ok: boolean; error?: { code: string; message: string } }), status: r.status };
  }
  const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');
  const file = () => path.join(proj, '.reverie', 'a.b.json');

  beforeAll(() => { assertDistHonorsDataDir(); });
  beforeEach(() => {
    home = path.join(root, 'home');
    dataDir = path.join(root, 'data');
    proj = path.join(root, 'proj');
    for (const d of [home, dataDir, path.join(proj, '.reverie')]) fs.mkdirSync(d, { recursive: true });
    expect(rvr(['set', 'keep', 'echo keep']).status).toBe(0);
  });
  afterEach(() => {
    session?.close();
    session = undefined;
  });

  it.each(KINDS)('%s: every command that reads it answers STORE_UNREADABLE, and none removes it', (kind) => {
    plant(kind, file());
    for (const args of [['get', 'a.b'], ['run', 'a.b', '--yes'], ['copy', 'a.b', 'z.copy', '--force'], ['rename', 'a.b', 'z.moved'], ['rm', 'a.b', '--force']]) {
      const r = json(args);
      expect(r.error?.code, args.join(' ')).toBe('STORE_UNREADABLE');
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.error?.message, args.join(' ')).toContain('a.b.json is not a regular file the store can read');
    }
    // rm says how out: by hand.
    expect(json(['rm', 'a.b', '--force']).error?.message).toContain('delete it by hand');
    expectUntouched(kind, file());
    expect(fs.existsSync(path.join(proj, '.reverie', 'z.copy.json'))).toBe(false);
    expect(fs.existsSync(path.join(proj, '.reverie', 'z.moved.json'))).toBe(false);
  }, SLOW_TEST_MS);

  it.each(KINDS)('%s: no alias under its name (F3, F66), no entry under it (F65)', (kind) => {
    plant(kind, file());
    const alias = json(['alias', 'set', 'a.b', 'keep']);
    expect(alias.error?.code).toBe('INVALID_INPUT');
    expect(alias.error?.message).toContain("Refusing to add the alias 'a.b'");
    const child = json(['set', 'a.b.c', 'v']);
    expect(child.error?.code).toBe('STORE_UNREADABLE');
    expect(child.error?.message).toContain("Refusing to write 'a.b.c' under entry 'a.b', which cannot be read");
    expect(fs.existsSync(path.join(proj, '.reverie', '_aliases.json')) ? JSON.parse(fs.readFileSync(path.join(proj, '.reverie', '_aliases.json'), 'utf8')) : {}).toEqual({});
    expect(fs.existsSync(path.join(proj, '.reverie', 'a.b.c.json'))).toBe(false);
    expectUntouched(kind, file());
  }, SLOW_TEST_MS);

  it.each(REFUSED)('%s: set, set -a and a merge import refuse to write over it (F64)', (kind) => {
    plant(kind, file());
    const imp = path.join(root, 'imp.json');
    fs.writeFileSync(imp, JSON.stringify({ 'a.b': 'new' }));
    for (const args of [['set', 'a.b', 'new'], ['set', 'a.b', 'new', '-a', 'ab'], ['data', 'import', 'entries', imp, '--merge', '--force']]) {
      const r = json(args);
      expect(r.error?.code, args.join(' ')).toBe('STORE_UNREADABLE');
      expect(r.error?.message, args.join(' ')).toMatch(/^Refusing to write entry 'a\.b': .*Nothing was written\./);
      expectUntouched(kind, file());
    }
  }, SLOW_TEST_MS);

  it('a symbolic link: set replaces the link, not its target (#159, #283)', () => {
    plant('a symbolic link', file());
    const r = rvr(['set', 'a.b', 'new']);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.lstatSync(file()).isFile()).toBe(true);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).value).toBe('new');
    expect(fs.readFileSync(path.join(root, 'outside.json'), 'utf8')).toBe(OLD);
  }, SLOW_TEST_MS);

  it.each(KINDS)('%s: over MCP — reverie_get, reverie_run, reverie_alias_set, reverie_set', async (kind) => {
    plant(kind, file());
    session = await openMcpSession({ cwd: proj, env: env() });
    for (const [tool, args] of [['reverie_get', { key: 'a.b' }], ['reverie_run', { key: 'a.b', dry: true }]] as const) {
      const r = await session.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(text(r), tool).toContain('a.b.json is not a regular file the store can read');
      expect(text(r), tool).toContain('"code": "STORE_UNREADABLE"');
    }
    const alias = await session.call('reverie_alias_set', { alias: 'a.b', key: 'keep' });
    expect(alias.isError).toBe(true);
    expect(text(alias)).toContain("Refusing to add the alias 'a.b'");
    const set = await session.call('reverie_set', { key: 'a.b', value: 'new' });
    if (kind === 'a symbolic link') {
      expect(set.isError).toBeFalsy();
      expect(fs.lstatSync(file()).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(root, 'outside.json'), 'utf8')).toBe(OLD);
    } else {
      expect(set.isError).toBe(true);
      expect(text(set)).toContain('"code": "STORE_UNREADABLE"');
      expectUntouched(kind, file());
    }
  }, SLOW_TEST_MS);
});
