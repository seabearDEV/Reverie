// #189 slice 3: the cascade primitives in utils/replies.ts. A thread follows
// its post — `rm` takes it, `rename` moves it, `data reset` empties
// `_replies/` — decided from filenames alone; these pin what each decides and
// what each does to the files, `lint`'s scan included. The commands that call
// them are covered end to end in forum-replies.test.ts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  REPLIES_DIR,
  REPLY_KEY_MAX_BYTES,
  allReplyNames,
  moveReplyFiles,
  removeReplyFiles,
  removeStrayRepliesPath,
  repliesGoingWith,
  repliesMovingWith,
  replyFilename,
  scanReplies,
  type ReplyName,
} from '../utils/replies';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0, 123);   // 20261130T120000123Z
const WHO = 'ada-e814';

let tmp: string;
let store: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-cascades-')));
  store = path.join(tmp, '.reverie');
  fs.mkdirSync(store, { mode: 0o700 });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

let ids = 0;
/** A reply filename for `key`, unique per call. */
const nameFor = (key: string, over: Partial<ReplyName> = {}): string =>
  replyFilename({ key, created: T0, type: 'note', by: WHO, id: (ids++).toString(16).padStart(6, '0'), ...over });

const body = (type = 'note'): string => JSON.stringify({ reply: 'hello', type, meta: { created: T0, by: WHO } });

/** Put reply files in _replies/ by hand, as a clone would bring them. Returns their names. */
function plant(...keys: string[]): string[] {
  fs.mkdirSync(path.join(store, REPLIES_DIR), { recursive: true });
  return keys.map(k => {
    const n = nameFor(k);
    fs.writeFileSync(path.join(store, REPLIES_DIR, n), body());
    return n;
  });
}

const listed = (): string[] => fs.readdirSync(path.join(store, REPLIES_DIR)).sort();

// Two spellings of one name, built from code points so the source shows which is which.
const NFC = 'caf' + String.fromCodePoint(0xe9);           // é as one code point
const NFD = 'caf' + 'e' + String.fromCodePoint(0x301);    // e + combining acute

describe('repliesGoingWith: what a removal takes', () => {
  it('the key and every key under it, case and Unicode form aside', () => {
    const [a, ab, sib, other, upper] = plant('ns.a', 'ns.a.b', 'ns.ab', 'other', 'NS.A');
    expect(repliesGoingWith(store, ['ns.a'], [])).toEqual([a, ab, upper].sort());
    // `ns.ab` is not under `ns.a`.
    expect(repliesGoingWith(store, ['ns.a'], [])).not.toContain(sib);
    expect(repliesGoingWith(store, ['ns.a'], [])).not.toContain(other);
  });

  it('exact: the key alone (rm of an invalid file, #305 L17)', () => {
    const [a] = plant('bad', 'bad.sub');
    expect(repliesGoingWith(store, ['bad'], [], true)).toEqual([a]);
  });

  it('a thread a remaining key still folds to stays: two posts in two Unicode forms share it', () => {
    plant(`ns.${NFC}`);
    expect(repliesGoingWith(store, [`ns.${NFC}`], [`ns.${NFD}`])).toEqual([]);
    expect(repliesGoingWith(store, ['ns'], [`ns.${NFD}`])).toEqual([]);
    expect(repliesGoingWith(store, [`ns.${NFC}`], [])).toHaveLength(1);
  });

  it('no `_replies/`, or one that is a symbolic link: nothing to take, and nothing made', () => {
    expect(repliesGoingWith(store, ['a'], [])).toEqual([]);
    expect(fs.existsSync(path.join(store, REPLIES_DIR))).toBe(false);
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, nameFor('a')), body());
    fs.symlinkSync(elsewhere, path.join(store, REPLIES_DIR));
    expect(repliesGoingWith(store, ['a'], [])).toEqual([]);
  });

  it('a name that is not a reply filename (a temp file) is never taken', () => {
    plant('a');
    fs.writeFileSync(path.join(store, REPLIES_DIR, `${nameFor('a')}.0123456789abcdef.tmp`), body());
    expect(repliesGoingWith(store, ['a'], [])).toHaveLength(1);
  });
});

describe('repliesMovingWith: what a rename moves', () => {
  it('each moved key takes its own thread, under the same name past its last @', () => {
    const [x, y] = plant('ns.x', 'ns.y');
    const plan = repliesMovingWith(store, [['ns.x', 'web.x'], ['ns.y', 'web.y']], ['web.x', 'web.y']);
    expect(plan.tooLong).toEqual([]);
    expect(plan.moves).toEqual([
      { name: x, to: `web.x${x.slice(x.lastIndexOf('@'))}` },
      { name: y, to: `web.y${y.slice(y.lastIndexOf('@'))}` },
    ]);
  });

  it('a key in another case or Unicode form is the same thread', () => {
    const [n] = plant(`NS.${NFD}`);
    const plan = repliesMovingWith(store, [[`ns.${NFC}`, 'web.x']], ['web.x']);
    expect(plan.moves.map(m => m.name)).toEqual([n]);
  });

  it('a new key too long to take replies is reported, not moved', () => {
    plant('a', 'a');
    const long = 'k'.repeat(REPLY_KEY_MAX_BYTES + 1);
    const plan = repliesMovingWith(store, [['a', long]], [long]);
    expect(plan.moves).toEqual([]);
    expect(plan.tooLong).toEqual([{ from: 'a', to: long, count: 2 }]);
  });

  it("a clone's reply whose key is longer than this version writes still moves (the name is not rebuilt)", () => {
    const longKey = 'k'.repeat(REPLY_KEY_MAX_BYTES + 5);
    fs.mkdirSync(path.join(store, REPLIES_DIR));
    const n = `${longKey}@20261130T120000123Z-n-${WHO}-abcdef.json`;
    fs.writeFileSync(path.join(store, REPLIES_DIR, n), body());
    const plan = repliesMovingWith(store, [[longKey, 'short']], ['short']);
    expect(plan.moves).toEqual([{ name: n, to: `short@20261130T120000123Z-n-${WHO}-abcdef.json` }]);
  });

  it('a thread a key that stays still folds to does not move', () => {
    plant(`ns.${NFC}`);
    expect(repliesMovingWith(store, [[`ns.${NFC}`, 'web.x']], [`ns.${NFD}`, 'web.x']).moves).toEqual([]);
  });
});

describe('removeReplyFiles and moveReplyFiles', () => {
  it('remove: the files go; a directory named like a reply stays and is named', () => {
    const [a] = plant('a');
    const dirLike = nameFor('a');
    fs.mkdirSync(path.join(store, REPLIES_DIR, dirLike));
    const outcome = removeReplyFiles(store, [a, dirLike]);
    expect(outcome.done).toBe(1);
    expect(outcome.left).toEqual([{ path: path.join(store, REPLIES_DIR, dirLike), reason: 'a directory, which the store does not remove' }]);
    expect(listed()).toEqual([dirLike]);
  });

  it('remove: a symbolic link goes as a link; its target stays', () => {
    fs.mkdirSync(path.join(store, REPLIES_DIR));
    const target = path.join(tmp, 'target.json');
    fs.writeFileSync(target, body());
    const link = nameFor('a');
    fs.symlinkSync(target, path.join(store, REPLIES_DIR, link));
    expect(removeReplyFiles(store, [link]).done).toBe(1);
    expect(listed()).toEqual([]);
    expect(fs.readFileSync(target, 'utf8')).toBe(body());
  });

  it('remove: a file gone already is no failure', () => {
    const [a] = plant('a');
    fs.unlinkSync(path.join(store, REPLIES_DIR, a));
    expect(removeReplyFiles(store, [a])).toEqual({ done: 0, left: [] });
  });

  it('remove: a refusal from the filesystem leaves the file and says why', () => {
    const [a] = plant('a');
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
    const outcome = removeReplyFiles(store, [a]);
    expect(outcome).toEqual({ done: 0, left: [{ path: path.join(store, REPLIES_DIR, a), reason: 'EACCES' }] });
    vi.restoreAllMocks();
    expect(listed()).toEqual([a]);
  });

  it('move: renamed in place, bytes kept; a name already taken is left alone', () => {
    const [x, y] = plant('x', 'y');
    const takenTo = `z${y.slice(y.lastIndexOf('@'))}`;
    fs.writeFileSync(path.join(store, REPLIES_DIR, takenTo), body('question'));
    const outcome = moveReplyFiles(store, [
      { name: x, to: `z${x.slice(x.lastIndexOf('@'))}` },
      { name: y, to: takenTo },
    ]);
    expect(outcome.done).toBe(1);
    expect(outcome.left).toEqual([{ path: path.join(store, REPLIES_DIR, y), reason: `${takenTo} is taken` }]);
    expect(listed()).toEqual([y, `z${x.slice(x.lastIndexOf('@'))}`, takenTo].sort());
    expect(fs.readFileSync(path.join(store, REPLIES_DIR, takenTo), 'utf8')).toBe(body('question'));
  });

  it('a `_replies` that is no longer a directory: every file is left, and nothing is made', () => {
    const [a] = plant('a');
    fs.rmSync(path.join(store, REPLIES_DIR), { recursive: true });
    fs.writeFileSync(path.join(store, REPLIES_DIR), 'not a directory');
    const outcome = removeReplyFiles(store, [a]);
    expect(outcome.done).toBe(0);
    expect(outcome.left).toHaveLength(1);
    expect(fs.readFileSync(path.join(store, REPLIES_DIR), 'utf8')).toBe('not a directory');
  });
});

describe('data reset: allReplyNames and removeStrayRepliesPath', () => {
  it('every name that parses as a reply, readable or not; nothing else', () => {
    const names = plant('a', 'b.c');
    fs.writeFileSync(path.join(store, REPLIES_DIR, nameFor('broken')), '{');
    fs.writeFileSync(path.join(store, REPLIES_DIR, 'notes.txt'), 'x');
    expect(allReplyNames(store)).toHaveLength(3);
    expect(allReplyNames(store)).toEqual(expect.arrayContaining(names));
  });

  it('a `_replies` link or file goes as such; a directory stays', () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'keep'), 'x');
    fs.symlinkSync(elsewhere, path.join(store, REPLIES_DIR));
    expect(removeStrayRepliesPath(store)).toBe(true);
    expect(fs.existsSync(path.join(store, REPLIES_DIR))).toBe(false);
    expect(fs.readdirSync(elsewhere)).toEqual(['keep']);
    fs.mkdirSync(path.join(store, REPLIES_DIR));
    expect(removeStrayRepliesPath(store)).toBe(false);
    expect(fs.statSync(path.join(store, REPLIES_DIR)).isDirectory()).toBe(true);
  });
});

describe('scanReplies: what lint reads', () => {
  it('threads by folded key, counting unreadable files too; unreadable files named with their key', () => {
    plant('a', 'A', 'b');
    const broken = nameFor('b');
    fs.writeFileSync(path.join(store, REPLIES_DIR, broken), '{');
    const scan = scanReplies(store);
    expect(scan.threads.get('a')?.count).toBe(2);
    expect(scan.threads.get('b')?.count).toBe(2);
    expect(scan.unreadable).toEqual([{ path: path.join(store, REPLIES_DIR, broken), reason: 'parse', key: 'b' }]);
  });

  it('a `_replies` that is not a directory is one unreadable path, with no key', () => {
    fs.writeFileSync(path.join(store, REPLIES_DIR), 'x');
    const scan = scanReplies(store);
    expect(scan.threads.size).toBe(0);
    expect(scan.unreadable).toEqual([{ path: path.join(store, REPLIES_DIR), reason: 'read' }]);
  });
});
