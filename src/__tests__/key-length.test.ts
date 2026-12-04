// #305 F12: a key whose file name would not fit is refused before anything is
// written. `<key>.json` is written through a temp file 21 bytes longer, and
// both must fit in 255 bytes: a key of 230 bytes or more failed at the write,
// as IO ("Cannot write …: the file name is too long"), and APFS, which counts
// characters, stored a longer key in multi-byte characters that a Linux
// checkout could not hold. The cap is 229 UTF-8 bytes on every filesystem,
// a KeyCollisionError (INVALID_INPUT) from the store's write path. Not a rule
// of isValidEntryKey: a longer key already stored stays readable, removable
// and renameable.
//
// The store through createDirectoryStore; the commands through the built CLI
// and MCP server (assumes `bun run build` has run).

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDirectoryStore } from '../utils/directoryStore';
import { ENTRY_KEY_MAX_BYTES, KeyCollisionError } from '../utils/keyCollision';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const MAX = 'k'.repeat(229);
const OVER = 'k'.repeat(230);
/** 77 characters of three UTF-8 bytes each: 231 bytes, which APFS stored (it counts characters). */
const OVER_MULTIBYTE = String.fromCodePoint(0x6f22).repeat(77);
/** Already stored, by hand or by an older version: `<key>.json` fits, its temp file does not. */
const STORED_LONG = `long.${'q'.repeat(235)}`;

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-key-length-'))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected a throw');
}

const entryFiles = (dir: string) => fs.readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('_')).sort();

describe('the store (#305 F12)', () => {
  const makeStore = (dir: string) => createDirectoryStore(() => dir, () => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); });

  it('the cap is 229 bytes: 255, less `.json` and the temp file\'s suffix', () => {
    expect(ENTRY_KEY_MAX_BYTES).toBe(229);
  });

  it.each([['230 ASCII bytes', OVER], ['231 bytes in 77 characters', OVER_MULTIBYTE]])('setOne and update refuse a key of %s, writing nothing', (_what, key) => {
    const dir = path.join(root, 'store');
    const store = makeStore(dir);
    store.save({ entries: { keep: '1' }, aliases: {}, confirm: {} });

    const one = caught(() => store.setOne(key, 'v', Date.now()));
    expect(one).toBeInstanceOf(KeyCollisionError);
    expect((one as KeyCollisionError).code).toBe('INVALID_INPUT');
    expect((one as KeyCollisionError).collision.kind).toBe('tooLong');
    expect((one as Error).message).toBe(`Refusing to write '${key}': it is ${Buffer.byteLength(key, 'utf8')} bytes in UTF-8, and a key may be at most 229, `
      + 'so that its file name fits in 255 bytes on every filesystem. Pick a shorter key.');

    const all = caught(() => store.update(current => ({ ...current, entries: { ...current.entries, a: 'first', [key]: 'v' } })));
    expect(all).toBeInstanceOf(KeyCollisionError);
    expect(entryFiles(dir)).toEqual(['keep.json']);
    expect((JSON.parse(fs.readFileSync(path.join(dir, '_epoch.json'), 'utf8')) as { epoch: number }).epoch % 2).toBe(0);
  });

  it('a key of 229 bytes is written', () => {
    const dir = path.join(root, 'store');
    const store = makeStore(dir);
    expect(store.setOne(MAX, 'v', Date.now())).toBe(true);
    store.update(current => ({ ...current, entries: { ...current.entries, [`${'m'.repeat(228)}`]: 'w' } }));
    expect(entryFiles(dir)).toEqual([`${'k'.repeat(229)}.json`, `${'m'.repeat(228)}.json`]);
  });

  it('a longer key already stored is read, survives other writes, renames to a shorter key and is removed', () => {
    const dir = path.join(root, 'store');
    const store = makeStore(dir);
    store.save({ entries: { keep: '1' }, aliases: {}, confirm: {} });
    fs.writeFileSync(path.join(dir, `${STORED_LONG}.json`), JSON.stringify({ value: 'hand' }));
    store.clear();

    expect(store.getOne(STORED_LONG)).toBe('hand');
    store.update(current => ({ ...current, entries: { ...current.entries, other: 'x' }, aliases: { lg: STORED_LONG } }));
    expect(store.load().entries).toMatchObject({ long: { [STORED_LONG.slice('long.'.length)]: 'hand' }, other: 'x' });

    store.update(current => ({ ...current, entries: { keep: '1', other: 'x', short: 'hand' } }));
    expect(entryFiles(dir)).toEqual(['keep.json', 'other.json', 'short.json']);
  });
});

describe('the commands (#305 F12)', () => {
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
  const storeDir = () => path.join(proj, '.reverie');

  beforeAll(() => { assertDistHonorsDataDir(); });
  beforeEach(() => {
    home = path.join(root, 'home');
    dataDir = path.join(root, 'data');
    proj = path.join(root, 'proj');
    for (const d of [home, dataDir, storeDir()]) fs.mkdirSync(d, { recursive: true });
    expect(rvr(['set', 'src', 'v']).status).toBe(0);
  });
  afterEach(() => {
    session?.close();
    session = undefined;
  });

  it('set, copy, rename and a merge import refuse it in one line, INVALID_INPUT, writing nothing', () => {
    const imp = path.join(root, 'imp.json');
    fs.writeFileSync(imp, JSON.stringify({ [OVER]: 'x', fine: 'y' }));
    const before = entryFiles(storeDir());
    for (const args of [['set', OVER, 'v'], ['set', OVER_MULTIBYTE, 'v'], ['copy', 'src', OVER, '--force'], ['rename', 'src', OVER], ['data', 'import', 'entries', imp, '--merge', '--force']]) {
      const text = rvr(args);
      expect(text.status, args[0]).toBe(1);
      expect(text.stderr.trim().split('\n'), args[0]).toHaveLength(1);
      expect(text.stderr, args[0]).toMatch(/Refusing to write '.*': it is 23\d bytes in UTF-8, and a key may be at most 229/);
      expect(json(args).error?.code, args[0]).toBe('INVALID_INPUT');
    }
    expect(entryFiles(storeDir())).toEqual(before);
    expect(rvr(['set', MAX, 'v']).status).toBe(0);
  }, SLOW_TEST_MS);

  it('a longer key already stored: get, rename and rm work', () => {
    fs.writeFileSync(path.join(storeDir(), `${STORED_LONG}.json`), JSON.stringify({ value: 'hand' }));
    expect(rvr(['get', STORED_LONG]).stdout).toContain('hand');
    expect(rvr(['rename', STORED_LONG, 'short.one']).status).toBe(0);
    expect(rvr(['get', 'short.one']).stdout).toContain('hand');
    fs.writeFileSync(path.join(storeDir(), `${STORED_LONG}.json`), JSON.stringify({ value: 'hand' }));
    expect(rvr(['rm', STORED_LONG, '--force']).status).toBe(0);
    expect(fs.existsSync(path.join(storeDir(), `${STORED_LONG}.json`))).toBe(false);
  }, SLOW_TEST_MS);

  it('reverie_set over MCP: INVALID_INPUT, the same line', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    const r = await session.call('reverie_set', { key: OVER, value: 'v' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe(`Refusing to write '${OVER}': it is 230 bytes in UTF-8, and a key may be at most 229, `
      + 'so that its file name fits in 255 bytes on every filesystem. Pick a shorter key.');
    expect(fs.existsSync(path.join(storeDir(), `${OVER}.json`))).toBe(false);
  }, SLOW_TEST_MS);
});
