// #215 step 3 (`rvr resolve`): the one write allowed past #222's refusal to
// replace an unreadable file, called in-process so the state at the store
// lock can be set up exactly.
//
// - Only the conflicted file the sides were rebuilt from: the store checks
//   its bytes under the lock, and a file changed since refuses the write.
// - The kept side is written with its own `created` and `updated`.
// - The side not kept is a note, dated at its own `updated` (owner decision
//   2026-12-02), written first and taken back when the post cannot be.
// - A sidecar is replaced with its merge, under the same byte check.
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { keepEntrySide, keptAsideText, mergeSidecar, readConflict, ResolveRefusal, type EntryConflict, type SidecarConflict } from '../resolve';
import { resolveConflict } from '../commands/resolve';
import { getBinaryName } from '../utils/binaryName';
import { updateStore } from '../store';
import { serializeEntryWrapper } from '../utils/directoryStore';
import { KeyCollisionError } from '../utils/keyCollision';
import { REPLIES_DIR, parseReplyFilename, writeReply } from '../utils/replies';
import { committerHandle } from '../utils/committer';
import { StoreFileChangedError, StoreUnreadableError } from '../utils/unreadable';
import { onDisk, seed, useTempGlobalStore } from './helpers/interleave';

const tmp = useTempGlobalStore();
const ADA = 'ada@example.com';
const WHO = committerHandle(ADA);
/** 2026-08-28 23:30:07.123 UTC. */
const T0 = Date.UTC(2026, 7, 28, 23, 30, 7, 123);

const savedCommitter = process.env.RVR_COMMITTER;
beforeEach(() => {
  process.env.RVR_COMMITTER = ADA;
  fs.mkdirSync(tmp.storeDir, { recursive: true });
});
afterEach(() => {
  if (savedCommitter === undefined) delete process.env.RVR_COMMITTER; else process.env.RVR_COMMITTER = savedCommitter;
  process.exitCode = 0;
});

const file = (name: string) => path.join(tmp.storeDir, name);

/** What git leaves when two branches set `key` to `ours` and `theirs`, from one base. */
function conflictText(ours: string, theirs: string, times = { created: T0, ours: T0 + 2000, theirs: T0 + 1000 }): string {
  return [
    '{',
    '<<<<<<< HEAD',
    `  "value": ${JSON.stringify(ours)},`,
    '  "meta": {',
    `    "created": ${times.created},`,
    `    "updated": ${times.ours}`,
    '=======',
    `  "value": ${JSON.stringify(theirs)},`,
    '  "meta": {',
    `    "created": ${times.created},`,
    `    "updated": ${times.theirs}`,
    '>>>>>>> feat',
    '  }',
    '}',
  ].join('\n');
}

function conflicted(key: string, ours: string, theirs: string): EntryConflict {
  fs.writeFileSync(file(`${key}.json`), conflictText(ours, theirs));
  const c = readConflict(key, 'global');
  if (c.kind !== 'entry') throw new Error(`expected an entry conflict, got ${c.kind}`);
  return c;
}

/**
 * `key` conflicted by a real merge in a repository at the store, ours and
 * theirs dated as conflictText dates them: the sides come from git's index.
 * The CLI keeps no side read from the markers alone (#305 F53).
 */
function gitConflict(key: string, ours: string, theirs: string): void {
  const env: Record<string, string | undefined> = { ...process.env, HOME: tmp.root, GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete env[name];
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.email=git@example.com', '-c', 'user.name=Git', '-c', 'commit.gpgsign=false', ...args], { cwd: tmp.storeDir, env: env as NodeJS.ProcessEnv });
    if (r.status !== 0 && args[0] !== 'merge') throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  };
  const put = (value: string, updated: number) => fs.writeFileSync(file(`${key}.json`), serializeEntryWrapper({ value, meta: { created: T0, updated } }));
  git('init', '-q', '-b', 'main');
  // A store as its first write makes it: with its list and its map (#305
  // F159: in a work tree, no write makes one for a store that lacks it).
  for (const name of ['_confirm.json', '_aliases.json']) if (!fs.existsSync(file(name))) fs.writeFileSync(file(name), '{}');
  put('base side', T0);
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat');
  put(theirs, T0 + 1000);
  git('commit', '-qam', 'feat');
  git('checkout', '-q', 'main');
  put(ours, T0 + 2000);
  git('commit', '-qam', 'main');
  git('merge', 'feat');
}

/** The error a full disk gives a rename. */
function enospc(from: fs.PathLike, to: fs.PathLike): Error {
  return Object.assign(new Error(`ENOSPC: no space left on device, rename '${String(from)}' -> '${String(to)}'`),
    { code: 'ENOSPC', errno: -28, syscall: 'rename', path: String(from), dest: String(to) });
}

/** The reply files of the store, as `<key>@<created>:<text>`. */
function replies(): string[] {
  const dir = path.join(tmp.storeDir, REPLIES_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().map(n => {
    const p = parseReplyFilename(n)!;
    return `${p.key}@${p.created}:${p.by}:${(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as { reply: string }).reply}`;
  });
}

describe('keeping one side of a conflicted entry', () => {
  it('writes the kept side with its own timestamps; the other side is a note dated at its own updated', () => {
    seed({ entries: { other: 'o' } });
    const c = conflicted('arch.store', 'main value', 'feature value');
    expect(c).toMatchObject({ key: 'arch.store', from: 'markers', labels: { ours: 'HEAD', theirs: 'feat' } });
    const r = keepEntrySide(c, 'theirs', 'rvr');
    expect(r).toEqual({ key: 'arch.store', store: 'global', kept: 'theirs', note: { file: expect.any(String), by: WHO, created: T0 + 2000 } });
    expect(fs.readFileSync(file('arch.store.json'), 'utf8'))
      .toBe(serializeEntryWrapper({ value: 'feature value', meta: { created: T0, updated: T0 + 1000 } }));
    expect(replies()).toEqual([`arch.store@${T0 + 2000}:${WHO}:main value\n[the side \`rvr resolve\` did not keep: ours (HEAD)]`]);
    expect(onDisk().entries).toEqual({ arch: { store: 'feature value' }, other: 'o' });
  });

  it('writes no note when both sides hold the same value', () => {
    const c = conflicted('k', 'same', 'same');
    const r = keepEntrySide(c, 'ours', 'rvr');
    expect(r).toEqual({ key: 'k', store: 'global', kept: 'ours' });
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(serializeEntryWrapper({ value: 'same', meta: { created: T0, updated: T0 + 2000 } }));
    expect(replies()).toEqual([]);
  });

  it('a side not kept dated in the future gives a note dated now, never later (#305 F48)', () => {
    const future = Date.UTC(2030, 0, 1);
    fs.writeFileSync(file('k.json'), conflictText('main value', 'feature value', { created: T0, ours: T0 + 2000, theirs: future }));
    const c = readConflict('k', 'global') as EntryConflict;
    const before = Date.now();
    const r = keepEntrySide(c, 'ours', 'rvr');
    const after = Date.now();
    expect(r.note!.created).toBeGreaterThanOrEqual(before);
    expect(r.note!.created).toBeLessThanOrEqual(after);
    expect(parseReplyFilename(r.note!.file)!.created).toBe(r.note!.created);
    // The kept side keeps its own timestamps.
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(serializeEntryWrapper({ value: 'main value', meta: { created: T0, updated: T0 + 2000 } }));
  });

  it('a side with no timestamp gives a note dated now, and the kept side stays untracked', () => {
    fs.writeFileSync(file('u.json'), '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> feat\n');
    const c = readConflict('u', 'global') as EntryConflict;
    const before = Date.now();
    const r = keepEntrySide(c, 'ours', 'rvr');
    expect(fs.readFileSync(file('u.json'), 'utf8')).toBe(serializeEntryWrapper({ value: 'a' }));
    expect(r.note!.created).toBeGreaterThanOrEqual(before);
  });
});

describe('the handoff key', () => {
  it('the note of the side not kept retires none of the writer\'s earlier notes, as a handoff note would', () => {
    writeReply(tmp.storeDir, { key: 'context.next_session', type: 'note', text: 'an earlier handoff', by: WHO, now: T0 - 5000 });
    const c = conflicted('context.next_session', 'main handoff', 'feat handoff');
    keepEntrySide(c, 'theirs', 'rvr');
    expect(replies()).toEqual([
      `context.next_session@${T0 - 5000}:${WHO}:an earlier handoff`,
      `context.next_session@${T0 + 2000}:${WHO}:main handoff\n[the side \`rvr resolve\` did not keep: ours (HEAD)]`,
    ]);
  });
});

describe('sides that cannot be rebuilt', () => {
  /** The refusal readConflict gives for `name`. */
  function refusal(name: string): ResolveRefusal {
    try {
      readConflict(name, 'global');
    } catch (e) {
      if (e instanceof ResolveRefusal) return e;
      throw e;
    }
    throw new Error('not refused');
  }

  // #305 F72: outside git there is no `git checkout` to run (and `rm` of a
  // conflicted entry refuses): the way out is by hand, by kind.
  it('markers that do not give two valid entries, outside git: refused, the file left, and the way out by hand named', () => {
    const raw = conflictText('a', 'b').replace('"value": "a",', '"value": ');
    fs.writeFileSync(file('k.json'), raw);
    const err = refusal('k');
    expect(err.code).toBe('STORE_UNREADABLE');
    expect(err.message).toBe(`Cannot rebuild both sides of ${file('k.json')}: its conflict markers do not give two valid store files, and there is no git work tree to ask. `
      + `Which side to keep is the user's call: copy the value to keep from the file, delete the file by hand, then \`${getBinaryName()} set -G --exact k <value>\`.`);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(raw);
  });

  it('an alias map and a confirmation list, the same: each its own way out, never a git command (#305 F72)', () => {
    const aliases = '{\n<<<<<<< HEAD\n  "a": "x",\n=======\n  "b": "y"\n>>>>>>> feat\n}';
    const confirm = '{\n<<<<<<< HEAD\n  "x": true,\n=======\n  "y": true\n>>>>>>> feat\n}';
    fs.writeFileSync(file('_aliases.json'), aliases);
    fs.writeFileSync(file('_confirm.json'), confirm);
    const lead = (name: string) => `Cannot rebuild both sides of ${file(`${name}.json`)}: its conflict markers do not give two valid store files, and there is no git work tree to ask. `;
    expect(refusal('_aliases').message).toBe(`${lead('_aliases')}Which aliases to keep is the user's call: delete the file by hand, then re-add each alias to keep: `
      + `\`${getBinaryName()} alias set -G <name> <key>\`.`);
    expect(refusal('_confirm').message).toBe(`${lead('_confirm')}No flag either side has may be dropped: edit the file by hand, keeping every \`"<key>": true\` line in it `
      + '(never delete it: every entry it flags would then run unasked).');
    expect(fs.readFileSync(file('_aliases.json'), 'utf8')).toBe(aliases);
    expect(fs.readFileSync(file('_confirm.json'), 'utf8')).toBe(confirm);
  });

  it('outside git, a confirmation list merged from its markers names no git add, and says to mark it resolved (#305 F72, R4)', () => {
    seed({ entries: { a: 'x', c: 'z' } });
    fs.writeFileSync(file('_confirm.json'), '{\n<<<<<<< HEAD\n  "a": true\n=======\n  "c": true\n>>>>>>> feat\n}');
    const said: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { said.push(a.map(String).join(' ')); });
    resolveConflict('_confirm', { global: true });
    vi.restoreAllMocks();
    // #305 R4: the version control that tracks the store, if any, still has to be told.
    expect(said.join('\n')).toContain(`Merged both sides of ${file('_confirm.json')}: 2 flags, every one either side had. `
      + 'Mark it resolved with the version control that tracks the store, if any (its `add`).');
    expect(said.join('\n')).not.toContain('git');
    expect(onDisk().confirm).toEqual({ a: true, c: true });
  });
});

describe('only the conflict that was read is replaced', () => {
  it('a conflict merged again since the sides were read: refused, the note taken back', () => {
    const c = conflicted('k', 'a', 'b');
    fs.writeFileSync(file('k.json'), conflictText('a2', 'b2'));
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow(StoreFileChangedError);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(conflictText('a2', 'b2'));
    expect(replies()).toEqual([]);
  });

  it('a conflict resolved through git since: refused, and the entry git kept stays', () => {
    const c = conflicted('k', 'a', 'b');
    const kept = serializeEntryWrapper({ value: 'b', meta: { created: T0, updated: T0 + 1000 } });
    fs.writeFileSync(file('k.json'), kept);
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow(StoreFileChangedError);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(kept);
    expect(replies()).toEqual([]);
  });

  it('decided under the lock: a file changed as the store takes its lock is refused', () => {
    const c = conflicted('k', 'a', 'b');
    const lockPath = `${tmp.storeDir}.lock`;
    const realOpen = fs.openSync.bind(fs);
    let changed = false;
    vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (!changed && String(p) === lockPath) {
        changed = true;
        fs.writeFileSync(file('k.json'), conflictText('a', 'b', { created: T0, ours: T0 + 5, theirs: T0 + 6 }));
      }
      return (realOpen as (...args: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);
    expect(() => keepEntrySide(c, 'theirs', 'rvr')).toThrow(StoreFileChangedError);
    vi.restoreAllMocks();
    expect(changed).toBe(true);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toContain('<<<<<<< HEAD');
    expect(replies()).toEqual([]);
  });

  /** Resolve k.json to `value` (git checkout --ours, or a second resolve) as the store takes its lock. */
  function resolvedAtTheLock(value: string, updated: number): { text: string; changed: () => boolean } {
    const text = serializeEntryWrapper({ value, meta: { created: T0, updated } });
    const lockPath = `${tmp.storeDir}.lock`;
    const realOpen = fs.openSync.bind(fs);
    let changed = false;
    vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (!changed && String(p) === lockPath) {
        changed = true;
        fs.writeFileSync(file('k.json'), text);
      }
      return (realOpen as (...args: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);
    return { text, changed: () => changed };
  }

  it('a file resolved to the same side at the lock: refused, not said written, the note taken back (#329 C1)', () => {
    const c = conflicted('k', 'main side', 'feat side');
    const at = resolvedAtTheLock('main side', T0 + 2000);
    const written: (string | undefined)[] = [];
    expect(() => keepEntrySide(c, 'ours', 'rvr', { written: n => written.push(n) })).toThrow(StoreFileChangedError);
    vi.restoreAllMocks();
    expect(at.changed()).toBe(true);
    expect(written).toEqual([]);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(at.text);
    expect(replies()).toEqual([]);
  });

  it('two resolves keeping one side leave one note: the second takes back only its own (#329 C1)', () => {
    const c = conflicted('k', 'main side', 'feat side');
    // The first resolve's note, the same key, time, writer and text as the second's.
    const first = writeReply(tmp.storeDir, { key: 'k', type: 'note', text: keptAsideText(c, 'theirs', 'rvr'), by: WHO, now: T0 + 1000 });
    const at = resolvedAtTheLock('main side', T0 + 2000);
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow(StoreFileChangedError);
    vi.restoreAllMocks();
    expect(at.changed()).toBe(true);
    expect(fs.readdirSync(path.join(tmp.storeDir, REPLIES_DIR))).toEqual([first.name]);
    expect(replies()).toEqual([`k@${T0 + 1000}:${WHO}:feat side\n[the side \`rvr resolve\` did not keep: theirs (feat)]`]);
  });

  it('the CLI gives only the refusal: no "written before the error" warning (#329 C1)', () => {
    gitConflict('k', 'main side', 'feat side');
    const at = resolvedAtTheLock('main side', T0 + 2000);
    const said: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { said.push(a.map(String).join(' ')); });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    resolveConflict('k', { keep: 'ours', global: true });
    vi.restoreAllMocks();
    expect(at.changed()).toBe(true);
    expect(said.join('\n')).not.toContain('written before the error');
    expect(said.join('\n')).toContain('changed while the command ran');
    expect(said.join('\n')).toContain('nothing was written. Run it again.');
    expect(process.exitCode).toBe(1);
    expect(replies()).toEqual([]);
  });

  it('an error after the kept side was written keeps the note: the side not kept is never lost (review R1)', () => {
    const c = conflicted('k', 'main side', 'feat side');
    // The commit lands; the even epoch after it does not.
    const realRename = fs.renameSync.bind(fs);
    let epochs = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith('_epoch.json') && ++epochs === 2) throw enospc(from, to);
      realRename(from, to);
    }) as typeof fs.renameSync);
    const written: (string | undefined)[] = [];
    expect(() => keepEntrySide(c, 'ours', 'rvr', { written: n => written.push(n) })).toThrow();
    vi.restoreAllMocks();
    expect(epochs).toBe(2);
    expect(JSON.parse(fs.readFileSync(file('k.json'), 'utf8')).value).toBe('main side');
    expect(replies()).toEqual([`k@${T0 + 1000}:${WHO}:feat side\n[the side \`rvr resolve\` did not keep: theirs (feat)]`]);
    expect(written).toEqual([expect.stringMatching(/^k@/)]);
  });

  it('the CLI says so, beside the error', () => {
    gitConflict('k', 'main side', 'feat side');
    const realRename = fs.renameSync.bind(fs);
    let epochs = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith('_epoch.json') && ++epochs === 2) throw enospc(from, to);
      realRename(from, to);
    }) as typeof fs.renameSync);
    const said: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { said.push(a.map(String).join(' ')); });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    resolveConflict('k', { keep: 'ours', global: true });
    vi.restoreAllMocks();
    // The store is a repository of its own, the cwd outside it: `git -C` (#305 F51).
    const p = file('k.json');
    expect(said[0]).toBe(`warning: ours (HEAD) of 'k' was written before the error below, and the other side, theirs (feat), stays a note in its thread: `
      + `\`${getBinaryName()} get -G --exact k\` shows it. Once the error is dealt with, mark the file resolved: \`git -C ${path.dirname(p)} add ./k.json ./_replies\`.`);
    expect(said.slice(1).join('\n')).toMatch(/_epoch\.json.*ENOSPC/);
    expect(process.exitCode).toBe(1);
  });

  it('an entry under the key refuses the write as `set` does, and the note is taken back', () => {
    seed({ entries: { k: { sub: 'child' } } });
    const c = conflicted('k', 'a', 'b');
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow(KeyCollisionError);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(conflictText('a', 'b'));
    expect(onDisk().entries).toEqual({ k: { sub: 'child' } });
    expect(replies()).toEqual([]);
  });

  it('a note that cannot be written refuses the whole command: the conflict stays', () => {
    const c = conflicted('k', 'a', 'b');
    fs.writeFileSync(path.join(tmp.storeDir, REPLIES_DIR), 'not a directory');
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow(/Refusing to write a reply/);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(conflictText('a', 'b'));
  });

  it('a key too long to take replies is refused before anything is written', () => {
    const key = `k.${'x'.repeat(200)}`;
    const c = conflicted(key, 'a', 'b');
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow(ResolveRefusal);
    expect(fs.readFileSync(file(`${key}.json`), 'utf8')).toBe(conflictText('a', 'b'));
    expect(replies()).toEqual([]);
  });
});

describe('the store gate', () => {
  it('without the resolve field a conflicted file is still refused, as before', () => {
    fs.writeFileSync(file('k.json'), conflictText('a', 'b'));
    expect(() => updateStore(cur => ({ ...cur, entries: { ...cur.entries, k: 'x' } }), 'global')).toThrow(StoreUnreadableError);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(conflictText('a', 'b'));
  });

  it('lets past only a file with conflict markers: an invalid file is not a conflict', () => {
    fs.writeFileSync(file('k.json'), '{"value": ');
    expect(() => updateStore(cur => ({ ...cur, entries: { ...cur.entries, k: 'x' }, resolveConflict: { key: 'k', raw: '{"value": ' } }), 'global'))
      .toThrow(StoreFileChangedError);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe('{"value": ');
  });

  it('lets past only the key it names: another conflicted file in the same write is refused', () => {
    fs.writeFileSync(file('k.json'), conflictText('a', 'b'));
    fs.writeFileSync(file('j.json'), conflictText('c', 'd'));
    expect(() => updateStore(cur => ({
      ...cur, entries: { ...cur.entries, k: 'x', j: 'y' }, resolveConflict: { key: 'k', raw: conflictText('a', 'b') },
    }), 'global')).toThrow(StoreUnreadableError);
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(conflictText('a', 'b'));
    expect(fs.readFileSync(file('j.json'), 'utf8')).toBe(conflictText('c', 'd'));
  });

  it('refuses a resolve field whose key the write does not write', () => {
    fs.writeFileSync(file('k.json'), conflictText('a', 'b'));
    expect(() => updateStore(cur => ({ ...cur, resolveConflict: { key: 'k', raw: conflictText('a', 'b') } }), 'global'))
      .toThrow(StoreFileChangedError);
  });
});

describe('the sidecar gate', () => {
  const aliases = '{\n<<<<<<< HEAD\n  "a": "x"\n=======\n  "b": "y"\n>>>>>>> feat\n}';
  const confirm = '{\n<<<<<<< HEAD\n  "x": true\n=======\n  "y": true\n>>>>>>> feat\n}';

  it('opens only for the sidecar it names: the other one, conflicted too, is still refused', () => {
    fs.writeFileSync(file('_aliases.json'), aliases);
    fs.writeFileSync(file('_confirm.json'), confirm);
    expect(() => updateStore(cur => ({ ...cur, aliases: { a: 'x' }, confirm: { x: true }, resolveSidecar: { kind: 'aliases', raw: aliases } }), 'global'))
      .toThrow(StoreUnreadableError);
    expect(() => updateStore(cur => ({ ...cur, aliases: { a: 'x' }, confirm: { x: true }, resolveSidecar: { kind: 'confirm', raw: confirm } }), 'global'))
      .toThrow(StoreUnreadableError);
    expect(fs.readFileSync(file('_aliases.json'), 'utf8')).toBe(aliases);
    expect(fs.readFileSync(file('_confirm.json'), 'utf8')).toBe(confirm);
  });
});

describe('merging a conflicted sidecar', () => {
  const aliasConflict = '{\n<<<<<<< HEAD\n  "ma": "arch.store"\n=======\n  "fa": "k2",\n  "st": "arch.store"\n>>>>>>> feat\n}';

  it('an alias map with a clash needs a side; with one, each clash goes to it and the rest of both is kept', () => {
    seed({ entries: { arch: { store: 's' }, k2: 'v' } });
    fs.writeFileSync(file('_aliases.json'), aliasConflict);
    const c = readConflict('_aliases', 'global') as SidecarConflict;
    expect(c.clashes).toEqual([{ kind: 'target', target: 'arch.store', ours: ['ma'], theirs: ['st'] }]);
    expect(() => mergeSidecar(c, undefined)).toThrow(ResolveRefusal);
    expect(fs.readFileSync(file('_aliases.json'), 'utf8')).toBe(aliasConflict);
    expect(mergeSidecar(c, 'ours')).toEqual({ kind: 'aliases', store: 'global', kept: 'ours', merged: { fa: 'k2', ma: 'arch.store' }, dropped: ['st'], removed: { ours: [], theirs: [] } });
    expect(onDisk().aliases).toEqual({ fa: 'k2', ma: 'arch.store' });
  });

  it('outside git, the base comes from zdiff3 markers: an alias one side removed stays removed', () => {
    fs.writeFileSync(file('_aliases.json'), '{\n<<<<<<< HEAD\n  "y": "j"\n||||||| 53cc926\n  "x": "k",\n  "y": "j"\n=======\n  "x": "k",\n  "y": "j",\n  "z": "m"\n>>>>>>> feat\n}\n');
    const c = readConflict('_aliases', 'global') as SidecarConflict;
    expect(c.base).toEqual({ x: 'k', y: 'j' });
    expect(mergeSidecar(c, undefined)).toEqual({ kind: 'aliases', store: 'global', merged: { y: 'j', z: 'm' }, dropped: [], removed: { ours: ['x'], theirs: [] } });
    expect(JSON.parse(fs.readFileSync(file('_aliases.json'), 'utf8'))).toEqual({ y: 'j', z: 'm' });
  });

  it('only what the side not kept changed is said to be left out of it (review R2)', () => {
    // Ours changed a, theirs b; both changed c, differently: one clash.
    fs.writeFileSync(file('_aliases.json'), '{\n<<<<<<< HEAD\n  "a": "k3",\n  "b": "k2",\n  "c": "k6"\n||||||| base\n'
      + '  "a": "k1",\n  "b": "k2",\n  "c": "k5"\n=======\n  "a": "k1",\n  "b": "k4",\n  "c": "k7"\n>>>>>>> feat\n}\n');
    const c = readConflict('_aliases', 'global') as SidecarConflict;
    expect(c.clashes).toEqual([{ kind: 'name', name: 'c', ours: 'k6', theirs: 'k7' }]);
    expect(mergeSidecar(c, 'ours')).toMatchObject({ merged: { a: 'k3', b: 'k4', c: 'k6' }, dropped: ['c'] });
  });

  it('the same merge, the other side kept', () => {
    fs.writeFileSync(file('_aliases.json'), '{\n<<<<<<< HEAD\n  "a": "k3",\n  "b": "k2",\n  "c": "k6"\n||||||| base\n'
      + '  "a": "k1",\n  "b": "k2",\n  "c": "k5"\n=======\n  "a": "k1",\n  "b": "k4",\n  "c": "k7"\n>>>>>>> feat\n}\n');
    const c = readConflict('_aliases', 'global') as SidecarConflict;
    expect(mergeSidecar(c, 'theirs')).toMatchObject({ merged: { a: 'k3', b: 'k4', c: 'k7' }, dropped: ['c'] });
  });

  it('a confirmation list is the union: no flag either side has is dropped', () => {
    seed({ entries: { a: 'x', b: 'y', c: 'z' } });
    fs.writeFileSync(file('_confirm.json'), '{\n<<<<<<< HEAD\n  "a": true,\n  "b": true\n=======\n  "c": true\n>>>>>>> feat\n}');
    const c = readConflict('_confirm', 'global') as SidecarConflict;
    expect(mergeSidecar(c, undefined)).toMatchObject({ kind: 'confirm', merged: { a: 'true', b: 'true', c: 'true' } });
    expect(onDisk().confirm).toEqual({ a: true, b: true, c: true });
  });

  it('outside git, from the markers: a flag line anywhere in the file stays flagged (#305 L65)', () => {
    // A flag line in neither side (here a diff3 base section, which a merged
    // side's own lines can imitate): the sides alone would drop `deploy`.
    seed({ entries: { a: 'x', b: 'y', deploy: 'z' } });
    fs.writeFileSync(file('_confirm.json'),
      '{\n<<<<<<< HEAD\n  "a": true\n||||||| base\n  "a": true,\n  "deploy": true\n=======\n  "b":  true\n>>>>>>> feat\n}\n');
    const c = readConflict('_confirm', 'global') as SidecarConflict;
    expect(c.from).toBe('markers');
    expect(Object.keys({ ...c.ours, ...c.theirs }).sort()).toEqual(['a', 'b']);
    expect(Object.keys(mergeSidecar(c, undefined).merged)).toEqual(expect.arrayContaining(['a', 'b', 'deploy']));
    expect(onDisk().confirm).toEqual({ a: true, b: true, deploy: true });
  });

  it('a side that holds anything but true is no list, and nothing is merged (#305 F128)', () => {
    // L65's shape: marker-shaped lines put the flags under a nested object on
    // both sides. It was merged from its flag lines, with a flag `__x`; a
    // `data export confirm` file as a side has no such lines, and its flags
    // were dropped. Neither is a list now: the file stays, and every run asks.
    seed({ entries: { a: 'x', b: 'y', deploy: 'z' } });
    const nested = '{\n  "__x": {\n<<<<<<< HEAD\n  "a": true,\n  "b": true,\n  "deploy": true\n=======\n  "a": true,\n  "b":  true\n>>>>>>> feat\n  }\n}\n';
    const exported = `<<<<<<< HEAD\n{"a": true}\n=======\n${JSON.stringify({ $reverie: { type: 'confirm' }, confirm: { a: true, deploy: true } })}\n>>>>>>> feat\n`;
    for (const raw of [nested, exported, '<<<<<<< HEAD\n{"a": true}\n=======\n{"a": true, "deploy": false}\n>>>>>>> feat\n']) {
      fs.writeFileSync(file('_confirm.json'), raw);
      expect(() => readConflict('_confirm', 'global')).toThrow('its conflict markers do not give two valid store files');
      expect(fs.readFileSync(file('_confirm.json'), 'utf8')).toBe(raw);
    }
  });

  it('a sidecar merged again since it was read: refused', () => {
    fs.writeFileSync(file('_aliases.json'), aliasConflict);
    const c = readConflict('_aliases', 'global') as SidecarConflict;
    fs.writeFileSync(file('_aliases.json'), aliasConflict.replace('"ma"', '"mb"'));
    expect(() => mergeSidecar(c, 'theirs')).toThrow(StoreFileChangedError);
    expect(fs.readFileSync(file('_aliases.json'), 'utf8')).toBe(aliasConflict.replace('"ma"', '"mb"'));
  });
});

describe('#305 L63 (#336 confirmation): a conflicted key stored beside its twin', () => {
  const LONG_S = String.fromCodePoint(0x17f);
  const FI = String.fromCodePoint(0xfb01);
  const NFC = `caf${String.fromCodePoint(0xe9)}`;
  const NFD = NFC.normalize('NFD');

  /** Can this disk hold both names as two files? (Linux ext4 can; APFS folds them.) */
  function keepsBoth(a: string, b: string): boolean {
    const dir = fs.mkdtempSync(path.join(tmp.root, 'pair-'));
    fs.writeFileSync(path.join(dir, a), '');
    return !fs.existsSync(path.join(dir, b));
  }

  // Only a disk that keeps both spellings can hold the pair. Since #305 F42
  // the two keys share one reply thread, as two Unicode forms do (below), so
  // the side not kept could not be saved as a note on one key alone: refused
  // as for two forms, before the store. (#336 resolved them.)
  it.each([
    ['a long s', 'k.sx', `k.${LONG_S}x`],
    ['the fi ligature', 'k.file', `k.${FI}le`],
  ])('beside its twin by %s, written by an older build: refused (one thread for two keys, F42)', (_name, key, twin) => {
    if (!keepsBoth(`${key}.json`, `${twin}.json`)) return;
    seed({ entries: { k: { [key.slice(2)]: 'one', [twin.slice(2)]: 'twin' } } });
    const c = conflicted(key, 'main value', 'feature value');
    const before = fs.readFileSync(file(`${key}.json`), 'utf8');
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow('would share one thread');
    expect(fs.readFileSync(file(`${key}.json`), 'utf8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(file(`${twin}.json`), 'utf8')).value).toBe('twin');
  });

  // #305 F39, F40: refused whatever the two sides hold. With one value on
  // both sides no note is written, so no thread was checked: the post went
  // ahead beside a long-s or ligature twin, and a case twin met #216's
  // refusal, whose advice wrote over the twin. Each row needs a disk that
  // keeps both spellings: case and letters on a case-sensitive disk, the
  // Unicode form on one that does not normalize names (ext4).
  const TWINS: [string, string, string][] = [
    ['case', 'k.sx', 'k.Sx'],
    ['a long s', 'k.sx', `k.${LONG_S}x`],
    ['the fi ligature', 'k.file', `k.${FI}le`],
    ['Unicode form', `k.${NFC}`, `k.${NFD}`],
  ];
  const leaf = (key: string) => key.slice(2);

  it.each(TWINS)('beside its twin by %s, both sides one value: refused all the same, nothing written (#305 F39)', (_name, key, twin) => {
    if (!keepsBoth(`${key}.json`, `${twin}.json`)) return;
    seed({ entries: { k: { [leaf(key)]: 'one', [leaf(twin)]: 'twin' } } });
    const c = conflicted(key, 'same value', 'same value');
    const before = fs.readFileSync(file(`${key}.json`), 'utf8');
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow(`'${key}' and '${twin}' are stored as separate entries whose keys differ only by case, Unicode form `
      + `or letters such as a long s, which a Mac stores as one file. Both sides of '${key}' hold the same value, so no note would be written, `
      + 'but `resolve` keeps no side of a key stored beside such a twin. Rename or remove one of them first. Nothing was written.');
    expect(fs.readFileSync(file(`${key}.json`), 'utf8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(file(`${twin}.json`), 'utf8')).value).toBe('twin');
    expect(replies()).toEqual([]);
  });

  it.each(TWINS)('beside its twin by %s, the twin conflicted too: refused, either value (#305 F40)', (_name, key, twin) => {
    if (!keepsBoth(`${key}.json`, `${twin}.json`)) return;
    fs.writeFileSync(file(`${twin}.json`), conflictText('twin ours', 'twin theirs'));
    for (const [ours, theirs, said] of [['a', 'b', 'would share one thread'], ['same', 'same', 'so no note would be written']]) {
      const c = conflicted(key, ours, theirs);
      expect(() => keepEntrySide(c, 'theirs', 'rvr')).toThrow(said);
      expect(fs.readFileSync(file(`${key}.json`), 'utf8')).toBe(conflictText(ours, theirs));
    }
    expect(fs.readFileSync(file(`${twin}.json`), 'utf8')).toBe(conflictText('twin ours', 'twin theirs'));
    expect(replies()).toEqual([]);
  });

  it.each([
    ['a long s', `k.${LONG_S}x`, 'k.sx'],
    ['the fi ligature', `k.${FI}le`, 'k.file'],
  ])('the member spelled with %s, beside the plain spelling: refused, either value (#305 F40)', (_name, key, twin) => {
    if (!keepsBoth(`${key}.json`, `${twin}.json`)) return;
    seed({ entries: { k: { [leaf(key)]: 'one', [leaf(twin)]: 'twin' } } });
    for (const [ours, theirs, said] of [['a', 'b', 'would share one thread'], ['same', 'same', 'so no note would be written']]) {
      const c = conflicted(key, ours, theirs);
      expect(c.key).toBe(key);
      expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow(said);
      expect(fs.readFileSync(file(`${key}.json`), 'utf8')).toBe(conflictText(ours, theirs));
    }
    expect(JSON.parse(fs.readFileSync(file(`${twin}.json`), 'utf8')).value).toBe('twin');
    expect(replies()).toEqual([]);
  });

  it('beside its twin in another Unicode form: refused before the store, as since #215 (one thread for two keys)', () => {
    if (!keepsBoth(`k.${NFC}.json`, `k.${NFD}.json`)) return;
    seed({ entries: { k: { [NFC]: 'one', [NFD]: 'twin' } } });
    const c = conflicted(`k.${NFC}`, 'main value', 'feature value');
    const before = fs.readFileSync(file(`k.${NFC}.json`), 'utf8');
    expect(() => keepEntrySide(c, 'ours', 'rvr')).toThrow('would share one thread');
    expect(fs.readFileSync(file(`k.${NFC}.json`), 'utf8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(file(`k.${NFD}.json`), 'utf8')).value).toBe('twin');
  });
});
