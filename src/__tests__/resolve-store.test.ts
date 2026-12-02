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
import fs from 'fs';
import path from 'path';
import { keepEntrySide, mergeSidecar, readConflict, ResolveRefusal, type EntryConflict, type SidecarConflict } from '../resolve';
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
  it('markers that do not give two valid entries, outside git: refused, the file left, and git checkout named', () => {
    const raw = conflictText('a', 'b').replace('"value": "a",', '"value": ');
    fs.writeFileSync(file('k.json'), raw);
    let err: unknown;
    try {
      readConflict('k', 'global');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ResolveRefusal);
    expect((err as ResolveRefusal).code).toBe('STORE_UNREADABLE');
    expect((err as Error).message).toMatch(new RegExp('^Cannot rebuild both sides of (\\S+k\\.json): its conflict markers do not give two valid store files, '
      + 'and git\'s index has no two sides of it\\. Which side to keep is the user\'s call: `git checkout --ours -- \\1` \\(or `--theirs`\\), then `git add \\1`\\.$'));
    expect(fs.readFileSync(file('k.json'), 'utf8')).toBe(raw);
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

  it('a confirmation list is the union: no flag either side has is dropped', () => {
    seed({ entries: { a: 'x', b: 'y', c: 'z' } });
    fs.writeFileSync(file('_confirm.json'), '{\n<<<<<<< HEAD\n  "a": true,\n  "b": true\n=======\n  "c": true\n>>>>>>> feat\n}');
    const c = readConflict('_confirm', 'global') as SidecarConflict;
    expect(mergeSidecar(c, undefined)).toMatchObject({ kind: 'confirm', merged: { a: 'true', b: 'true', c: 'true' } });
    expect(onDisk().confirm).toEqual({ a: true, b: true, c: true });
  });

  it('a sidecar merged again since it was read: refused', () => {
    fs.writeFileSync(file('_aliases.json'), aliasConflict);
    const c = readConflict('_aliases', 'global') as SidecarConflict;
    fs.writeFileSync(file('_aliases.json'), aliasConflict.replace('"ma"', '"mb"'));
    expect(() => mergeSidecar(c, 'theirs')).toThrow(StoreFileChangedError);
    expect(fs.readFileSync(file('_aliases.json'), 'utf8')).toBe(aliasConflict.replace('"ma"', '"mb"'));
  });
});
