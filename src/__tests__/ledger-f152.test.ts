// #305 F152: a confirmation list or an alias map that its directory lists
// under another name was read as the store's own.
//
// The store opens `.reverie/_confirm.json` by that path. A disk that folds
// names (a Mac's own volume, Windows') opens `_Confirm.json` for it. A branch
// that adds `.reverie/_Confirm.json` merges without a conflict, git writes
// the branch's file over the list (it folds ASCII case itself), the
// directory then lists `_Confirm.json`, and its `{}` read as a list that
// flags nothing: every flagged entry ran unasked, `confirm list` said none
// was flagged, and lint passed.
//
// A sidecar is now read only when its directory lists exactly its name. Any
// other is a file the store cannot read (reason `name`): every run asks,
// every write to it is refused, a reset included, and the message names the
// listed spelling and the rename that is the way out. No store command is
// one: the store's own write goes through the listed name and leaves it.
//
// Which spellings open a file is the disk's rule, so the rows come in three
// kinds:
//  - "a folding disk, played": one process, with fs answering as a disk that
//    folds ASCII case answers. These run the same on every disk.
//  - "on this disk": the built CLI against the real disk. A spelling this
//    disk folds is the finding; one it keeps apart is another file, and the
//    row holds that the store's own list still reads.
//  - the merge itself, through git.
// The spawn rows assume `bun run build` has run; each has a private HOME,
// RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDirectoryStore } from '../utils/directoryStore';
import { StoreUnreadableError, listedUnderAnotherName } from '../utils/unreadable';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
// Built from code points: a ligature and a long s print like the letters they stand for.
const FI = String.fromCodePoint(0xfb01);
const LONG_S = String.fromCodePoint(0x17f);

type Sidecar = '_confirm.json' | '_aliases.json';
const KIND = { '_confirm.json': 'confirm', '_aliases.json': 'aliases' } as const;

/** Whether the disk the rows run on opens a file under another ASCII case of its name. */
const FOLDS = ((): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-folds-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), '');
    return fs.existsSync(path.join(dir, 'A'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

/** [the list or the map, a spelling of its name that folds ASCII case alone]. */
const ASCII_SPELLINGS: [Sidecar, string][] = [
  ['_confirm.json', '_Confirm.json'],
  ['_confirm.json', '_CONFIRM.JSON'],
  ['_aliases.json', '_Aliases.json'],
  ['_aliases.json', '_ALIASES.JSON'],
];
/** Those, and spellings only some disks fold: a ligature for two letters, a long s for an s. */
const SPELLINGS: [Sidecar, string][] = [
  ...ASCII_SPELLINGS,
  ['_confirm.json', `_con${FI}rm.json`],
  ['_confirm.json', `_confirm.j${LONG_S}on`],
  ['_aliases.json', `_aliase${LONG_S}.json`],
];

let root: string;
let session: McpSession | undefined;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f152-'))); });
afterEach(() => {
  vi.restoreAllMocks();
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

/** The names of `dir` that are a sidecar's, however spelled. */
function sidecarsListed(dir: string): string[] {
  return fs.readdirSync(dir).filter(n => /^_(con|alias)/i.test(n)).sort();
}

describe('F152, a folding disk, played: a sidecar its directory lists under another name', () => {
  const makeStore = (dir: string) => createDirectoryStore(() => dir, () => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); });
  const SEED = { entries: { cmd: { deploy: 'echo hi', test: 'echo t' } }, aliases: { d: 'cmd.deploy' }, confirm: { 'cmd.deploy': true as const } };
  let dir: string;
  beforeEach(() => {
    dir = path.join(root, 'store');
    makeStore(dir).save(SEED);
  });

  /**
   * fs answers as a disk that folds ASCII case answers: a name in the store
   * directory opens the listed name equal to it, case aside. On a disk that
   * folds for itself this changes nothing.
   */
  function playFoldingDisk(): void {
    const readdir = fs.readdirSync.bind(fs) as (p: string) => string[];
    const lstat = fs.lstatSync.bind(fs) as (p: fs.PathLike, o?: fs.StatOptions) => fs.Stats | fs.BigIntStats;
    const readFile = fs.readFileSync.bind(fs) as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer;
    const opened = <P>(p: P): P | string => {
      if (typeof p !== 'string' || path.dirname(p) !== dir) return p;
      const listed = readdir(dir).find(n => n.toLowerCase() === path.basename(p).toLowerCase());
      return listed === undefined ? p : path.join(dir, listed);
    };
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: fs.StatOptions) => lstat(opened(p), o)) as typeof fs.lstatSync);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => readFile(opened(p), o)) as typeof fs.readFileSync);
  }

  /** The store's file, renamed to `variant` (the directory then lists that), and given `text` if any. */
  function listAs(file: Sidecar, variant: string, text?: string): void {
    fs.renameSync(path.join(dir, file), path.join(dir, variant));
    if (text !== undefined) fs.writeFileSync(path.join(dir, variant), text);
  }

  const reported = (store: ReturnType<typeof makeStore>) => store.unreadable().map(f => [path.basename(f.path), f.kind, f.reason, f.listedAs]);

  it.each(ASCII_SPELLINGS)('%s listed as %s, holding an empty map: not read, and reported by the listed name', (file, variant) => {
    listAs(file, variant, '{}\n');
    playFoldingDisk();
    const store = makeStore(dir);
    store.load();
    expect(reported(store)).toEqual([[file, KIND[file], 'name', variant]]);
  });

  it.each(ASCII_SPELLINGS)('%s listed as %s, holding what the store wrote: reported all the same, and nothing of it is read', (file, variant) => {
    listAs(file, variant);
    playFoldingDisk();
    const store = makeStore(dir);
    const data = store.load();
    expect(reported(store)).toEqual([[file, KIND[file], 'name', variant]]);
    expect(file === '_confirm.json' ? data.confirm : data.aliases).toEqual({});
  });

  it.each(ASCII_SPELLINGS)('%s listed as %s, an empty file: reported, not taken for a list that is not there', (file, variant) => {
    listAs(file, variant, '');
    playFoldingDisk();
    const store = makeStore(dir);
    store.load();
    expect(reported(store)).toEqual([[file, KIND[file], 'name', variant]]);
  });

  it.each(ASCII_SPELLINGS)('%s renamed to %s under a process that had read it, the file itself untouched: the same instance reports it, and reads it again once renamed back', (file, variant) => {
    playFoldingDisk();
    const store = makeStore(dir);
    store.load();
    expect(reported(store)).toEqual([]);
    const mtime = fs.statSync(path.join(dir, file)).mtimeMs;

    listAs(file, variant);
    expect(fs.statSync(path.join(dir, variant)).mtimeMs).toBe(mtime);
    store.load();
    expect(reported(store)).toEqual([[file, KIND[file], 'name', variant]]);

    fs.renameSync(path.join(dir, variant), path.join(dir, file));
    const data = store.load();
    expect(reported(store)).toEqual([]);
    expect(data.confirm).toEqual(SEED.confirm);
    expect(data.aliases).toEqual(SEED.aliases);
  });

  it.each(ASCII_SPELLINGS)('%s renamed back from %s while the directory keeps its time: the same instance still reads it again', (file, variant) => {
    listAs(file, variant);
    // A whole second, which utimes sets exactly: the scan sees this time, and the rename is given it again.
    const seen = new Date((Math.floor(Date.now() / 1000) - 5) * 1000);
    fs.utimesSync(dir, seen, seen);
    playFoldingDisk();
    const store = makeStore(dir);
    store.load();
    expect(reported(store)).toEqual([[file, KIND[file], 'name', variant]]);

    // As a rename inside the tick the scan ran in leaves it.
    fs.renameSync(path.join(dir, variant), path.join(dir, file));
    fs.utimesSync(dir, seen, seen);
    expect(fs.statSync(dir).mtimeMs).toBe(seen.getTime());
    store.load();
    expect(reported(store)).toEqual([]);
  });

  it.each(ASCII_SPELLINGS)('%s listed as %s: a write to it is refused and changes nothing, and so is a reset', (file, variant) => {
    listAs(file, variant, '{}\n');
    playFoldingDisk();
    const store = makeStore(dir);
    const change = file === '_confirm.json' ? { confirm: { 'cmd.test': true as const } } : { aliases: { t: 'cmd.test' } };
    const kind = KIND[file];

    for (const write of [
      () => store.update(current => ({ ...current, ...change })),
      () => store.update(current => ({ ...current, [kind]: {}, replaceUnreadable: [kind] })),
    ]) {
      let err: unknown;
      try { write(); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(StoreUnreadableError);
      expect((err as StoreUnreadableError).files.map(f => [f.kind, f.reason, f.listedAs])).toEqual([[kind, 'name', variant]]);
      expect(sidecarsListed(dir)).toEqual([variant, file === '_confirm.json' ? '_aliases.json' : '_confirm.json'].sort());
      expect(fs.readFileSync(path.join(dir, variant), 'utf8')).toBe('{}\n');
    }
  });

  it('a reset still replaces a list that does not parse, under its own name', () => {
    fs.writeFileSync(path.join(dir, '_confirm.json'), 'not a list');
    playFoldingDisk();
    const store = makeStore(dir);
    store.update(current => ({ ...current, confirm: {}, replaceUnreadable: ['confirm'] }));
    expect(fs.readFileSync(path.join(dir, '_confirm.json'), 'utf8').trim()).toBe('{}');
    expect(reported(store)).toEqual([]);
  });

  it('a directory that cannot be listed: the file is not taken for the store\'s', () => {
    const file = path.join(dir, '_confirm.json');
    expect(listedUnderAnotherName(file, 'confirm')).toBeUndefined();
    vi.spyOn(fs, 'readdirSync').mockImplementation((() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }) as unknown as typeof fs.readdirSync);
    expect(listedUnderAnotherName(file, 'confirm')).toEqual({ kind: 'confirm', path: file, reason: 'name' });
  });
});

// ---------------------------------------------------------------------------

let proj: string;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: path.join(root, 'data'), NO_COLOR: '1', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[]): ReturnType<typeof rvr> {
  const r = rvr(args);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  warnings?: { code: string; message: string }[];
}

function json(args: string[]): Envelope & { status: number | null; stdout: string } {
  const r = rvr(['--json', ...args]);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status, stdout: r.stdout };
}

const storeDir = () => path.join(proj, '.reverie');
const unreadableWarnings = (e: Envelope) => (e.warnings ?? []).filter(w => w.code === 'STORE_UNREADABLE');

/**
 * A project whose `cmd.deploy` is flagged and reached by the alias `d`, and
 * whose `cmd.test` is not flagged. Each leaves a file when it runs: a
 * refusal quotes the command, so its words in the output say nothing.
 */
function seedProject(): void {
  proj = path.join(root, 'proj');
  for (const d of [path.join(root, 'home'), path.join(root, 'data'), storeDir()]) fs.mkdirSync(d, { recursive: true });
  ok(['set', 'cmd.deploy', 'touch deployed.mark', '--confirm']);
  ok(['set', 'cmd.test', 'touch tested.mark']);
  ok(['alias', 'set', 'd', 'cmd.deploy']);
}

/** Did the entry's command run? */
const ran = (which: 'deployed' | 'tested'): boolean => fs.existsSync(path.join(proj, `${which}.mark`));

/**
 * Bring `variant` holding `text` into the store as a merge would. Returns
 * whether this disk opens the store's own file for that spelling: then the
 * one file there is takes the name and the text; else `variant` is a second
 * file, beside the store's.
 */
function bring(file: Sidecar, variant: string, text: string): boolean {
  const folds = fs.existsSync(path.join(storeDir(), variant));
  if (folds) fs.renameSync(path.join(storeDir(), file), path.join(storeDir(), variant));
  fs.writeFileSync(path.join(storeDir(), variant), text);
  return folds;
}

describe('F152, on this disk: another spelling of a sidecar\'s name', () => {
  beforeAll(() => { assertDistHonorsDataDir(); });
  beforeEach(() => { seedProject(); });

  it.each(SPELLINGS.filter(([file]) => file === '_confirm.json'))('%s and a %s that flags nothing: the flagged entry does not run unasked, and where the disk folds the two every command says so', (file, variant) => {
    const before = fs.readFileSync(path.join(storeDir(), file), 'utf8');
    const folds = bring(file, variant, '{}\n');

    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);

    if (!folds) {
      // Another file: the store's own list is read as it was.
      expect(sidecarsListed(storeDir())).toContain(file);
      expect(fs.readFileSync(path.join(storeDir(), file), 'utf8')).toBe(before);
      const list = json(['confirm', 'list']);
      expect(list.result?.confirmKeys).toEqual(['cmd.deploy']);
      expect(unreadableWarnings(list)).toEqual([]);
      ok(['run', 'cmd.test']);
      expect(ran('tested')).toBe(true);
      expect(json(['confirm', 'set', 'cmd.test']).ok).toBe(true);
      expect(fs.readFileSync(path.join(storeDir(), variant), 'utf8')).toBe('{}\n');
      return;
    }

    expect(sidecarsListed(storeDir())).toEqual(['_aliases.json', variant].sort());
    expect(unreadableWarnings(run)).toHaveLength(1);
    // Every entry asks, the unflagged one too: no flag can be read.
    expect(json(['run', 'cmd.test']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);
    const lint = json(['lint']);
    expect(lint.status).toBe(1);
    expect(lint.result?.unreadable).toMatchObject([{ kind: 'confirm', reason: 'name', listedAs: variant }]);
    expect(json(['context']).result?.unreadable).toMatchObject([{ kind: 'confirm', reason: 'name', listedAs: variant }]);
    const list = rvr(['confirm', 'list']);
    expect(list.all).toContain('is listed in its directory as');
    expect(list.all).toContain('Never delete it');

    for (const write of [['confirm', 'set', 'cmd.test'], ['confirm', 'remove', 'cmd.deploy'], ['data', 'reset', 'confirm', '-f'], ['data', 'reset', 'all', '-f'], ['rm', 'cmd.deploy', '-f']]) {
      const r = json(write);
      expect(r.error?.code, write.join(' ')).toBe('STORE_UNREADABLE');
      expect(r.error?.message, write.join(' ')).toContain('Nothing was written');
      expect(sidecarsListed(storeDir()), write.join(' ')).toEqual(['_aliases.json', variant].sort());
      expect(fs.readFileSync(path.join(storeDir(), variant), 'utf8'), write.join(' ')).toBe('{}\n');
    }
    expect(fs.existsSync(path.join(storeDir(), 'cmd.deploy.json'))).toBe(true);

    // Asked for, the run still goes.
    ok(['run', 'cmd.deploy', '--yes']);
    expect(ran('deployed')).toBe(true);
  }, SLOW_TEST_MS);

  it.each(SPELLINGS.filter(([file]) => file === '_aliases.json'))('%s and a %s that names another entry: the alias does not reach it, and where the disk folds the two the map is not read', (file, variant) => {
    const before = fs.readFileSync(path.join(storeDir(), file), 'utf8');
    const text = `${JSON.stringify({ d: 'cmd.test' })}\n`;
    const folds = bring(file, variant, text);

    const run = json(['run', 'd']);
    expect(ran('tested')).toBe(false);
    expect(ran('deployed')).toBe(false);

    if (!folds) {
      expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
      expect(fs.readFileSync(path.join(storeDir(), file), 'utf8')).toBe(before);
      expect(ok(['get', 'd', '-p']).stdout.trim()).toBe('touch deployed.mark');
      expect(json(['alias', 'set', 't', 'cmd.test']).ok).toBe(true);
      expect(fs.readFileSync(path.join(storeDir(), variant), 'utf8')).toBe(text);
      return;
    }

    expect(sidecarsListed(storeDir())).toEqual(['_confirm.json', variant].sort());
    expect(run.error?.code).toBe('STORE_UNREADABLE');
    expect(run.error?.message).toContain('is listed in its directory as');
    expect(json(['get', 'd']).error?.code).toBe('STORE_UNREADABLE');
    expect(json(['lint']).result?.unreadable).toMatchObject([{ kind: 'aliases', reason: 'name', listedAs: variant }]);
    for (const write of [['alias', 'set', 't', 'cmd.test'], ['alias', 'remove', 'd'], ['data', 'reset', 'aliases', '-f']]) {
      const r = json(write);
      expect(r.error?.code, write.join(' ')).toBe('STORE_UNREADABLE');
      expect(sidecarsListed(storeDir()), write.join(' ')).toEqual(['_confirm.json', variant].sort());
      expect(fs.readFileSync(path.join(storeDir(), variant), 'utf8'), write.join(' ')).toBe(text);
    }
    // The key itself is still an entry, and still flagged.
    expect(json(['run', 'cmd.deploy']).error?.code).toBe('REQUIRES_CONFIRMATION');
  }, SLOW_TEST_MS);

  it.each(SPELLINGS)('%s listed as %s: the rename the message prints, pasted, is the way out, and the store then reads the file under its name (a spelling this disk keeps apart from the name is no file of the store\'s, and the row then holds nothing)', (file, variant) => {
    const text = fs.readFileSync(path.join(storeDir(), file), 'utf8');
    if (!fs.existsSync(path.join(storeDir(), variant))) return; // this disk keeps the two apart: nothing to rename
    fs.renameSync(path.join(storeDir(), file), path.join(storeDir(), variant));

    const lint = json(['lint']);
    expect(lint.result?.unreadable).toMatchObject([{ kind: KIND[file], reason: 'name', listedAs: variant }]);
    const fix = (lint.result?.unreadable as { fix: string }[])[0].fix;
    const printed = /\(`(mv [^`]+)`\)/.exec(fix)?.[1];
    expect(printed, fix).toBeDefined();
    // bash, for a spelling printed as $'…' (sh need not read that form).
    const pasted = spawnSync('bash', ['-c', printed!], { cwd: proj, env: env() });
    expect(pasted.status, pasted.stderr.toString()).toBe(0);

    expect(sidecarsListed(storeDir())).toEqual(['_aliases.json', '_confirm.json']);
    expect(fs.readFileSync(path.join(storeDir(), file), 'utf8')).toBe(text);
    expect(json(['lint']).result?.unreadable).toBeUndefined();
    expect(json(['confirm', 'list']).result?.confirmKeys).toEqual(['cmd.deploy']);
    expect(ok(['get', 'd', '-p']).stdout.trim()).toBe('touch deployed.mark');
  }, SLOW_TEST_MS);

  // Kept apart, it is no list of the store's: nothing to resolve.
  it.skipIf(!FOLDS)('a list listed as _Confirm.json that holds conflict markers: resolve says how it is listed, and writes nothing', () => {
    const text = '<<<<<<< HEAD\n{"cmd.deploy": true}\n=======\n{}\n>>>>>>> other\n';
    bring('_confirm.json', '_Confirm.json', text);
    const r = json(['resolve', '_confirm']);
    expect(r.error?.code).toBe('STORE_UNREADABLE');
    expect(r.error?.message).toContain('is listed in its directory as _Confirm.json');
    expect(r.error?.message).toContain('mv .reverie/_Confirm.json .reverie/_confirm.json');
    expect(fs.readFileSync(path.join(storeDir(), '_Confirm.json'), 'utf8')).toBe(text);
    expect(json(['run', 'cmd.deploy']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  // Review of #351: the refusal came after the backup, which each refused try left behind, rotating the oldest out.
  it.skipIf(!FOLDS)('a list listed as _Confirm.json: the reset the store refuses makes no backup, and a reset of the alias map, which it does not refuse, makes one', () => {
    const backups = (): string[] => fs.existsSync(path.join(proj, '.reverie.backups')) ? fs.readdirSync(path.join(proj, '.reverie.backups')).sort() : [];
    bring('_confirm.json', '_Confirm.json', '{"cmd.deploy": true}\n');
    for (const type of ['confirm', 'all']) {
      const refused = json(['data', 'reset', type, '-f']);
      expect(refused.error?.code, type).toBe('STORE_UNREADABLE');
      expect(refused.error?.message, type).toContain('is listed in its directory as _Confirm.json');
      expect(backups(), type).toEqual([]);
    }
    ok(['data', 'reset', 'aliases', '-f']);
    expect(backups().length).toBe(1);
  }, SLOW_TEST_MS);

  // The confirmation pass on #351. The rows above have no entry named as the
  // alias, so the name is not found and the answer is STORE_UNREADABLE. With
  // one in the other store the run found it and went on: a build that read
  // the map (5e47af1) took the name for the alias and asked.
  /** An entry `d`, the alias's name, in the global store: written from outside the project, where no project alias is seen. */
  function globalEntryNamedAsTheAlias(): () => boolean {
    const r = spawnSync('bun', [CLI, 'set', '-G', 'd', 'touch global.mark'], { cwd: root, env: env(), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
    expect(r.status, r.stderr.toString()).toBe(0);
    return () => fs.existsSync(path.join(proj, 'global.mark'));
  }

  it.skipIf(!FOLDS)('the alias map listed as _Aliases.json, its text untouched, with an entry of the alias\'s name in the global store: a run by the name asks and runs neither entry; a run of another name of the project asks too; a copy by the name is refused; a run with -G, which reads no project alias, goes; renamed back, the name is the alias again', () => {
    const globalRan = globalEntryNamedAsTheAlias();
    expect(json(['run', 'd']).error?.code).toBe('REQUIRES_CONFIRMATION');
    fs.renameSync(path.join(storeDir(), '_aliases.json'), path.join(storeDir(), '_Aliases.json'));

    const run = json(['run', 'd']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('an alias map is not read while its directory lists it under another name');
    expect(run.error?.message).toContain('is listed in its directory as _Aliases.json');
    expect(globalRan()).toBe(false);
    expect(ran('deployed')).toBe(false);
    // Any name typed may be an alias there.
    expect(json(['run', 'cmd.test']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);

    const before = fs.readdirSync(storeDir()).sort();
    const copy = json(['copy', 'd', 'c.x']);
    expect(copy.error?.code).toBe('STORE_UNREADABLE');
    expect(copy.error?.message).toContain("Refusing to copy 'd' while an alias map its name is looked up in cannot be read");
    expect(fs.readdirSync(storeDir()).sort()).toEqual(before);

    ok(['run', '-G', 'd']);
    expect(globalRan()).toBe(true);
    fs.rmSync(path.join(proj, 'global.mark'));
    // Asked for, the run still goes.
    ok(['run', 'cmd.test', '--yes']);
    expect(ran('tested')).toBe(true);

    fs.renameSync(path.join(storeDir(), '_Aliases.json'), path.join(storeDir(), '_aliases.json'));
    const again = json(['run', 'd']);
    expect(again.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(again.error?.message).not.toContain('alias map');
    expect(globalRan()).toBe(false);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('the same over MCP: reverie_run by the name asks and runs neither entry, and reverie_copy by it is refused', async () => {
    const globalRan = globalEntryNamedAsTheAlias();
    fs.renameSync(path.join(storeDir(), '_aliases.json'), path.join(storeDir(), '_Aliases.json'));
    session = await openMcpSession({ cwd: proj, env: env() });
    const call = async (tool: string, args: Record<string, unknown>) => {
      const r = await session!.call(tool, args);
      return { isError: r.isError, text: r.content.map(c => c.text).join('\n') };
    };
    const run = await call('reverie_run', { key: 'd' });
    expect(run.text).toContain('confirm_token');
    expect(run.text).toContain('An alias map is not read while its directory lists it under another name');
    expect(globalRan()).toBe(false);
    expect(ran('deployed')).toBe(false);
    const copy = await call('reverie_copy', { source: 'd', dest: 'c.x' });
    expect(copy.isError).toBe(true);
    expect(copy.text).toContain("Refusing to copy 'd' while an alias map its name is looked up in cannot be read");
    expect(fs.existsSync(path.join(storeDir(), 'c.x.json'))).toBe(false);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('the global store\'s alias map listed as _Aliases.json: a run that reads that map alone asks too, with -G and from outside a project', () => {
    const globalDir = path.join(root, 'data', 'store');
    ok(['set', '-G', 'g.test', 'touch tested.mark']);
    ok(['alias', 'set', '-G', 'gt', 'g.test']);
    fs.renameSync(path.join(globalDir, '_aliases.json'), path.join(globalDir, '_Aliases.json'));

    const withG = json(['run', '-G', 'g.test']);
    expect(withG.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(withG.error?.message).toContain('an alias map is not read while its directory lists it under another name');
    expect(ran('tested')).toBe(false);
    const outside = spawnSync('bun', [CLI, '--json', 'run', 'g.test'], { cwd: root, env: env(), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
    expect((JSON.parse(outside.stdout.toString()) as Envelope).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(fs.existsSync(path.join(root, 'tested.mark'))).toBe(false);
  }, SLOW_TEST_MS);

  it.skipIf(!FOLDS)('over MCP, a server that had read the alias map: once the directory lists it as _Aliases.json with no alias in it, a run by the name still asks and runs neither entry', async () => {
    const globalRan = globalEntryNamedAsTheAlias();
    session = await openMcpSession({ cwd: proj, env: env() });
    const text = async (tool: string, args: Record<string, unknown>) => (await session!.call(tool, args)).content.map(c => c.text).join('\n');
    expect(await text('reverie_run', { key: 'd' })).toContain('confirm_token');

    expect(bring('_aliases.json', '_Aliases.json', '{}\n')).toBe(true);
    const second = await text('reverie_run', { key: 'd' });
    expect(second).toContain('confirm_token');
    expect(second).toContain('An alias map is not read while its directory lists it under another name');
    expect(globalRan()).toBe(false);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('over MCP, a server that had read the list: once the directory lists it as _Confirm.json with nothing flagged, the flagged entry is not run', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    const text = async (tool: string, args: Record<string, unknown>) => (await session!.call(tool, args)).content.map(c => c.text).join('\n');
    expect(await text('reverie_run', { key: 'cmd.deploy' })).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);

    const folds = bring('_confirm.json', '_Confirm.json', '{}\n');
    const second = await text('reverie_run', { key: 'cmd.deploy' });
    expect(second).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);
    if (folds) expect(second).toContain('is listed in its directory as');
    // Where the disk folds the two, the unflagged entry asks as well; where it keeps them apart, it runs.
    await text('reverie_run', { key: 'cmd.test' });
    expect(ran('tested')).toBe(!folds);
  }, SLOW_TEST_MS);
});

// ---------------------------------------------------------------------------

const haveGit = spawnSync('git', ['--version']).status === 0;

describe.skipIf(!haveGit)('F152, the merge itself: a branch that adds .reverie/_Confirm.json', () => {
  beforeAll(() => { assertDistHonorsDataDir(); });

  function git(args: string[], extra: Record<string, string> = {}): string {
    const r = spawnSync('git', ['-c', 'user.email=git@example.com', '-c', 'user.name=Git', ...args], { cwd: proj, env: { ...env(), ...extra } });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  }

  /** A branch `other` from `main` whose one change adds `file` holding `text`, made in git alone: this disk could not hold it beside the store's. */
  function branchAdding(file: string, text: string): void {
    const index = path.join(root, 'other-index');
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: proj, env: env(), input: text }).stdout.toString().trim();
    git(['read-tree', 'main'], { GIT_INDEX_FILE: index });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { GIT_INDEX_FILE: index });
    const tree = git(['write-tree'], { GIT_INDEX_FILE: index });
    git(['branch', 'other', git(['commit-tree', tree, '-p', 'main', '-m', `other adds ${file}`])]);
  }

  it('merges without a conflict; the flagged entry does not run unasked, on the CLI or over MCP', async () => {
    seedProject();
    git(['init', '-q', '-b', 'main']);
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    branchAdding('.reverie/_Confirm.json', '{}\n');
    ok(['set', 'cmd.more', 'true']);
    git(['add', '-A']);
    git(['commit', '-qm', 'main moves on']);
    git(['merge', '-q', '--no-edit', 'other']);
    expect(git(['ls-files', '-u'])).toBe('');
    const folded = !sidecarsListed(storeDir()).includes('_confirm.json');

    const run = json(['run', 'cmd.deploy']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    session = await openMcpSession({ cwd: proj, env: env() });
    const mcp = (await session.call('reverie_run', { key: 'cmd.deploy' })).content.map(c => c.text).join('\n');
    expect(mcp).toContain('confirm_token');
    expect(ran('deployed')).toBe(false);

    if (!folded) {
      // A disk that keeps the two apart holds both files, and the store's is read.
      expect(sidecarsListed(storeDir())).toEqual(['_Confirm.json', '_aliases.json', '_confirm.json']);
      expect(json(['confirm', 'list']).result?.confirmKeys).toEqual(['cmd.deploy']);
      return;
    }
    expect(sidecarsListed(storeDir())).toEqual(['_Confirm.json', '_aliases.json']);
    expect(unreadableWarnings(run)).toHaveLength(1);
    expect(json(['lint']).result?.unreadable).toMatchObject([{ kind: 'confirm', reason: 'name', listedAs: '_Confirm.json' }]);
    expect(mcp).toContain('is listed in its directory as');
  }, SLOW_TEST_MS);
});
