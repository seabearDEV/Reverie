// #189 slice 1: the reply store layer (docs/design-189-forum-threads.md).
// Reply files live in <store>/_replies/, one per write, named
// <key>@<stamp>-<type letter>-<who>-<6hex>.json. Nothing in the CLI or MCP
// writes one yet (slice 3); these tests pin the layout and what the later
// slices assume about the store around it.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDirectoryStore, parseEntryWrapper } from '../utils/directoryStore';
import {
  REPLIES_DIR,
  createReplyIndex,
  REPLY_KEY_MAX_BYTES,
  foldReplyKey,
  keyTakesReplies,
  notesRetiredBy,
  parseReplyFile,
  parseReplyFilename,
  readThread,
  readThreads,
  replyFilename,
  scanReplies,
  serializeReplyFile,
  summarizeReplyNames,
  writeReply,
  type ReplyName,
} from '../utils/replies';

const T0 = Date.UTC(2026, 10, 29, 12, 0, 0, 123);   // 20261129T120000123Z
const WHO = 'ada-e814';

let tmp: string;
let store: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-replies-')));
  store = path.join(tmp, '.reverie');
  fs.mkdirSync(store, { mode: 0o700 });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const name = (over: Partial<ReplyName> = {}): string =>
  replyFilename({ key: 'arch.store', created: T0, type: 'note', by: WHO, id: 'a1b2c3', ...over });

/** Put a file in _replies/ by hand, as a clone would bring it. */
function plant(fileName: string, content: string): string {
  fs.mkdirSync(path.join(store, REPLIES_DIR), { recursive: true });
  const p = path.join(store, REPLIES_DIR, fileName);
  fs.writeFileSync(p, content);
  return p;
}

const body = (over: Record<string, unknown> = {}, meta: Record<string, unknown> = {}): string =>
  JSON.stringify({ reply: 'hello', type: 'note', meta: { created: T0, by: WHO, ...meta }, ...over });

describe('reply filenames', () => {
  it('has the documented shape', () => {
    expect(name()).toBe('arch.store@20261129T120000123Z-n-ada-e814-a1b2c3.json');
    expect(name({ type: 'verified' })).toContain('-v-');
    expect(name({ type: 'changed' })).toContain('-c-');
    expect(name({ type: 'question', by: 'unknown' })).toBe('arch.store@20261129T120000123Z-q-unknown-a1b2c3.json');
  });

  it.each([
    'arch.store',
    'mail.kory@example',                                   // an @ in the key
    'a-b.c-d',                                             // hyphens
    'x@20261129T120000123Z-n-ada-e814-a1b2c3.json',        // a whole suffix inside the key
    'Arch.Store',                                          // upper case
    'café',                                     // NFD
    'ünï.cødé',
  ])('round-trips the key %j', key => {
    const parts: ReplyName = { key, created: T0, type: 'changed', by: WHO, id: 'ffffff' };
    expect(parseReplyFilename(replyFilename(parts))).toEqual(parts);
  });

  it.each([
    ['no @', 'arch.store-20261129T120000123Z-n-ada-e814-a1b2c3.json'],
    ['nothing before the @', '@20261129T120000123Z-n-ada-e814-a1b2c3.json'],
    ['a key that cannot be stored', '_aliases@20261129T120000123Z-n-ada-e814-a1b2c3.json'],
    ['a dotted edge', '.x@20261129T120000123Z-n-ada-e814-a1b2c3.json'],
    ['month 13', 'k@20261329T120000123Z-n-ada-e814-a1b2c3.json'],
    ['February 30', 'k@20260230T120000123Z-n-ada-e814-a1b2c3.json'],
    ['an unknown type', 'k@20261129T120000123Z-x-ada-e814-a1b2c3.json'],
    ['a writer with no hash', 'k@20261129T120000123Z-n-ada-a1b2c3.json'],
    ['unknown with a hash-like tail', 'k@20261129T120000123Z-n-unknown-e81-a1b2c3.json'],
    ['upper-case hex', 'k@20261129T120000123Z-n-ada-E814-a1b2c3.json'],
    ['a short id', 'k@20261129T120000123Z-n-ada-e814-a1b2c.json'],
    ['a write\'s temp file', 'k@20261129T120000123Z-n-ada-e814-a1b2c3.json.0123456789abcdef.tmp'],
    ['another extension', 'k@20261129T120000123Z-n-ada-e814-a1b2c3.txt'],
  ])('is not a reply filename: %s', (_why, n) => {
    expect(parseReplyFilename(n)).toBeUndefined();
  });

  it('takes replies on a key up to 178 bytes from any writer: the name and its temp file fit in 255', () => {
    expect(REPLY_KEY_MAX_BYTES).toBe(178);
    const longestWriter = 'abcdefghijklmnop-ffff';
    const longest = name({ key: 'k'.repeat(REPLY_KEY_MAX_BYTES), by: longestWriter });
    expect(Buffer.byteLength(`${longest}.0123456789abcdef.tmp`)).toBe(255);
    // Multi-byte keys are counted in bytes.
    expect(keyTakesReplies('é'.repeat(89))).toBe(true);
    expect(keyTakesReplies('é'.repeat(90))).toBe(false);
    const r = writeReply(store, { key: 'k'.repeat(REPLY_KEY_MAX_BYTES), type: 'note', text: 'x', by: longestWriter });
    expect(readThread(store, r.key).replies).toHaveLength(1);
  });

  it.each([179, 192, 213])('refuses a %i-byte key with its own message, before anything is made', len => {
    const key = 'k'.repeat(len);
    expect(keyTakesReplies(key)).toBe(false);
    expect(() => name({ key })).toThrow(/too long to take replies/);
    // Short writer: the limit is the key's, whoever writes.
    expect(() => writeReply(store, { key, type: 'note', text: 'x', by: 'unknown' })).toThrow(/too long to take replies/);
    expect(fs.existsSync(path.join(store, REPLIES_DIR))).toBe(false);
  });

  it('refuses parts that cannot make a name', () => {
    expect(() => name({ key: 'a/b' })).toThrow(/Invalid store key/);
    expect(() => name({ by: 'Kory' })).toThrow(/Invalid reply writer/);
    expect(() => name({ created: 1.5 })).toThrow(/Invalid reply time/);
  });

  it('folds keys by NFC and case', () => {
    expect(foldReplyKey('Café')).toBe(foldReplyKey('café'));
  });

  it('folds keys as a disk that folds names does (#305 F42)', () => {
    // ſ meets s and µ meets μ on APFS (foldForDisk); a thread compared them
    // by NFC and lower case only, so a twin's replies were misfiled.
    const longS = String.fromCodePoint(0x17f);
    expect(foldReplyKey(`k.${longS}x`)).toBe(foldReplyKey('k.sx'));
    expect(foldReplyKey(String.fromCodePoint(0xb5))).toBe(foldReplyKey(String.fromCodePoint(0x3bc)));
    // Dotless i stays apart, as APFS keeps it.
    expect(foldReplyKey(String.fromCodePoint(0x131))).not.toBe(foldReplyKey('i'));
  });
});

describe('reply files', () => {
  it('parse back from what is written', () => {
    const file = { reply: 'checked', type: 'verified' as const, meta: { created: T0, by: WHO, agent: 'fable', commit: 'abc1234' } };
    expect(parseReplyFile(serializeReplyFile(file))).toEqual(file);
    // #305 F111: `resolve`'s mark on the side it did not keep.
    const aside = { reply: 'the side not kept', type: 'note' as const, meta: { created: T0, by: WHO, keptAside: true as const } };
    expect(parseReplyFile(serializeReplyFile(aside))).toEqual(aside);
  });

  it('are never an entry, and an entry is never a reply', () => {
    expect(parseEntryWrapper(body())).toBeNull();
    expect(parseReplyFile(JSON.stringify({ value: 'x', reply: 'y', type: 'note', meta: { created: 1, by: WHO } }))).toBeNull();
  });

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['no text', body({ reply: 3 })],
    ['an unknown type', body({ type: 'vote' })],
    ['no meta', body({ meta: null })],
    ['no time', body({}, { created: 'today' })],
    ['an agent that is not text', body({}, { agent: 1 })],
    ['a commit on a note', body({}, { commit: 'abc1234' })],
    ['a verified reply without a commit', body({ type: 'verified' })],
    ['a commit that is not hex', body({ type: 'verified' }, { commit: 'HEAD' })],
    ['a keptAside that is not true', body({}, { keptAside: 'yes' })],
  ])('reject %s', (_why, raw) => {
    expect(parseReplyFile(raw)).toBeNull();
  });
});

describe('writeReply and readThread', () => {
  it('writes a reply readThread gives back', () => {
    const r = writeReply(store, { key: 'arch.store', type: 'note', text: 'looks right', by: WHO, agent: 'fable', now: T0 });
    expect(fs.statSync(path.join(store, REPLIES_DIR)).mode & 0o777).toBe(0o700);
    expect(r.name).toMatch(/^arch\.store@20261129T120000123Z-n-ada-e814-[0-9a-f]{6}\.json$/);
    expect(fs.statSync(r.path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(r.path, 'utf8'))).toEqual({ reply: 'looks right', type: 'note', meta: { created: T0, by: WHO, agent: 'fable' } });
    expect(readThread(store, 'arch.store')).toEqual({ replies: [r], unreadable: [] });
  });

  it('a reply written under a spelling the disk folds to the key is in its thread (#305 F42)', () => {
    const r = writeReply(store, { key: `k.${String.fromCodePoint(0x17f)}x`, type: 'note', text: 'to the long s', by: WHO, now: T0 });
    expect(readThread(store, 'k.sx').replies).toEqual([r]);
    expect(readThreads(store, ['k.sx']).replies).toEqual([r]);
  });

  it('lists a thread oldest first by the filename time, whatever the order on disk', () => {
    const b = writeReply(store, { key: 'k', type: 'note', text: 'second', by: WHO, now: T0 + 1000 });
    const a = writeReply(store, { key: 'k', type: 'question', text: 'first', by: 'unknown', now: T0 });
    const c = writeReply(store, { key: 'k', type: 'verified', text: 'third', by: WHO, commit: 'deadbeef', now: T0 + 2000 });
    expect(readThread(store, 'k').replies.map(r => r.text)).toEqual(['first', 'second', 'third']);
    expect(readThread(store, 'k').replies.map(r => r.name)).toEqual([a.name, b.name, c.name]);
  });

  it('matches a key by case and Unicode form, and only that key', () => {
    writeReply(store, { key: 'Café', type: 'note', text: 'nfd', by: WHO, now: T0 });
    writeReply(store, { key: 'cafe', type: 'note', text: 'other key', by: WHO, now: T0 });
    writeReply(store, { key: 'café.sub', type: 'note', text: 'child key', by: WHO, now: T0 });
    expect(readThread(store, 'CAFÉ').replies.map(r => r.text)).toEqual(['nfd']);
  });

  it('gives each write its own file, so the same reply twice is two replies', () => {
    const one = writeReply(store, { key: 'k', type: 'note', text: 'same', by: WHO, now: T0 });
    const two = writeReply(store, { key: 'k', type: 'note', text: 'same', by: WHO, now: T0 });
    expect(one.name).not.toBe(two.name);
    expect(readThread(store, 'k').replies).toHaveLength(2);
  });

  it('refuses what is not a reply before anything is made', () => {
    const bad: [Parameters<typeof writeReply>[1], RegExp][] = [
      [{ key: 'k', type: 'note', text: '  ', by: WHO }, /needs text/],
      [{ key: 'k', type: 'vote' as never, text: 'x', by: WHO }, /Invalid reply type/],
      [{ key: 'k', type: 'verified', text: 'x', by: WHO }, /names the commit/],
      [{ key: 'k', type: 'verified', text: 'x', by: WHO, commit: 'HEAD' }, /names the commit/],
      [{ key: 'k', type: 'note', text: 'x', by: WHO, commit: 'abc1234' }, /Only a verified reply/],
      [{ key: '_aliases', type: 'note', text: 'x', by: WHO }, /Invalid store key/],
      [{ key: 'k', type: 'note', text: 'x', by: 'kory@example.com' }, /Invalid reply writer/],
    ];
    for (const [input, msg] of bad) expect(() => writeReply(store, input)).toThrow(msg);
    expect(fs.existsSync(path.join(store, REPLIES_DIR))).toBe(false);
  });

  it('needs the store directory to be there', () => {
    expect(() => writeReply(path.join(tmp, 'nowhere'), { key: 'k', type: 'note', text: 'x', by: WHO })).toThrow(/No store at/);
    expect(fs.existsSync(path.join(tmp, 'nowhere'))).toBe(false);
  });

  it('reads a missing and an empty replies directory alike', () => {
    expect(readThread(store, 'k')).toEqual({ replies: [], unreadable: [] });
    fs.mkdirSync(path.join(store, REPLIES_DIR));
    expect(readThread(store, 'k')).toEqual({ replies: [], unreadable: [] });
  });

  it('ignores names that are not reply filenames', () => {
    plant('k@20261129T120000123Z-n-ada-e814-a1b2c3.json.0123456789abcdef.tmp', 'partial');
    plant('notes.txt', 'x');
    expect(readThread(store, 'k')).toEqual({ replies: [], unreadable: [] });
  });

  it('refuses to write into a store that is the checkout under test (#274)', () => {
    const checkoutStore = path.join(process.env.RVR_TEST_CHECKOUT!, '.reverie');
    const before = fs.existsSync(path.join(checkoutStore, REPLIES_DIR));
    expect(() => writeReply(checkoutStore, { key: 'k', type: 'note', text: 'x', by: WHO })).toThrow(/#274/);
    expect(fs.existsSync(path.join(checkoutStore, REPLIES_DIR))).toBe(before);
  });
});

describe('a reply file gone since the directory was listed (review of #327, N2)', () => {
  it('is no reply and no unreadable file, for a thread read and for lint\'s scan; a file that is there and broken still is one', () => {
    plant(name(), body());
    const broken = plant(name({ id: 'bbbbbb' }), '{');
    // What a removal, a rename or a fold in another process leaves a reader
    // with: a name the listing gave and no file behind it.
    const gone = name({ id: 'ffffff', created: T0 + 1000 });
    const here = fs.readdirSync(path.join(store, REPLIES_DIR));
    const listing = vi.spyOn(fs, 'readdirSync').mockReturnValue([...here, gone] as never);

    const t = readThread(store, 'arch.store');
    expect(t.replies.map(r => r.text)).toEqual(['hello']);
    expect(t.unreadable).toEqual([{ path: broken, reason: 'parse', key: 'arch.store' }]);

    const scan = scanReplies(store);
    expect(scan.unreadable).toEqual([{ path: broken, reason: 'parse', key: 'arch.store' }]);
    // The scan counts names, so the listed one is still counted.
    expect(scan.threads.get('arch.store')?.count).toBe(3);
    expect(listing).toHaveBeenCalledTimes(2);
  });
});

describe('a replies directory a clone brought (#159, #283)', () => {
  const victimDir = () => {
    const d = path.join(tmp, 'outside');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, name()), body({ reply: 'SECRET' }));
    return d;
  };

  it('is unreadable, not empty, when _replies is a symbolic link; writes are refused', () => {
    fs.symlinkSync(victimDir(), path.join(store, REPLIES_DIR));
    const t = readThread(store, 'arch.store');
    expect(t.replies).toEqual([]);
    expect(t.unreadable).toEqual([{ path: path.join(store, REPLIES_DIR), reason: 'read' }]);
    expect(() => writeReply(store, { key: 'arch.store', type: 'note', text: 'x', by: WHO })).toThrow(/Refusing to write a reply/);
    expect(fs.readdirSync(path.join(tmp, 'outside'))).toHaveLength(1);
    const index = createReplyIndex(() => store);
    expect(index.summaries().size).toBe(0);
    expect(index.unreadableDir()).toEqual({ path: path.join(store, REPLIES_DIR), reason: 'read' });
  });

  it('is unreadable when _replies is a file; writes are refused', () => {
    fs.writeFileSync(path.join(store, REPLIES_DIR), 'x');
    expect(readThread(store, 'k').unreadable).toEqual([{ path: path.join(store, REPLIES_DIR), reason: 'read' }]);
    expect(() => writeReply(store, { key: 'k', type: 'note', text: 'x', by: WHO })).toThrow(/Refusing to write a reply/);
  });

  it('never reads a reply file through a link, and reports it', () => {
    const outside = victimDir();
    fs.mkdirSync(path.join(store, REPLIES_DIR));
    const link = path.join(store, REPLIES_DIR, name());
    fs.symlinkSync(path.join(outside, name()), link);
    expect(readThread(store, 'arch.store')).toEqual({ replies: [], unreadable: [{ path: link, reason: 'read', key: 'arch.store' }] });
  });

  it('reports a directory named like a reply', () => {
    fs.mkdirSync(path.join(store, REPLIES_DIR, name()), { recursive: true });
    expect(readThread(store, 'arch.store').unreadable).toEqual([{ path: path.join(store, REPLIES_DIR, name()), reason: 'read', key: 'arch.store' }]);
  });

  it('reports a reply file with conflict markers as a conflict, and an invalid one as parse', () => {
    const conflict = plant(name({ id: '000001' }), `<<<<<<< ours\n${body()}\n=======\n${body({ reply: 'b' })}\n>>>>>>> theirs\n`);
    const broken = plant(name({ id: '000002' }), '{"reply":');
    expect(readThread(store, 'arch.store').unreadable).toEqual([
      { path: conflict, reason: 'conflict', key: 'arch.store' },
      { path: broken, reason: 'parse', key: 'arch.store' },
    ]);
  });

  it('reports a body that disagrees with its filename, which is the source', () => {
    const wrongType = plant(name({ id: '000001' }), body({ type: 'question' }));
    const wrongTime = plant(name({ id: '000002' }), body({}, { created: T0 + 1 }));
    const wrongWho = plant(name({ id: '000003' }), body({}, { by: 'eve-0000' }));
    const ok = plant(name({ id: '000004' }), body());
    const t = readThread(store, 'arch.store');
    expect(t.replies.map(r => r.path)).toEqual([ok]);
    expect(t.unreadable.map(u => [u.path, u.reason])).toEqual([[wrongType, 'parse'], [wrongTime, 'parse'], [wrongWho, 'parse']]);
  });
});

describe('the reply index', () => {
  it('summarizes threads from filenames alone', () => {
    const n = (key: string, dt: number, type: ReplyName['type'], by = WHO, id = 'aaaaaa') =>
      replyFilename({ key, created: T0 + dt, type, by, id });
    const s = summarizeReplyNames([
      n('Arch.Store', 0, 'note'),
      n('arch.store', 3000, 'question', 'unknown'),
      n('arch.store', 1000, 'changed'),
      n('arch.store', 2000, 'question', WHO, 'bbbbbb'),
      n('other', 0, 'question'),
      'not-a-reply.json',
    ]);
    expect([...s.keys()].sort()).toEqual(['arch.store', 'other']);
    expect(s.get('arch.store')).toEqual({
      key: 'arch.store', count: 4, last: { created: T0 + 3000, by: 'unknown' }, openQuestions: 2, changed: 1,
    });
    expect(s.get('other')).toEqual({ key: 'other', count: 1, last: { created: T0, by: WHO }, openQuestions: 1, changed: 0 });
  });

  it('counts a question answered by a later reply of another type as answered', () => {
    const s = summarizeReplyNames([
      replyFilename({ key: 'k', created: T0, type: 'question', by: WHO, id: 'aaaaaa' }),
      replyFilename({ key: 'k', created: T0 + 1, type: 'note', by: WHO, id: 'aaaaaa' }),
    ]);
    expect(s.get('k')?.openQuestions).toBe(0);
  });

  it('keys summaries in a Map, so a key named like an Object property is just a key', () => {
    const s = summarizeReplyNames([replyFilename({ key: 'toString', created: T0, type: 'note', by: WHO, id: 'aaaaaa' })]);
    expect(s.get('tostring')?.count).toBe(1);
    expect(s.get('constructor')).toBeUndefined();
  });

  it('lists the directory only when its mtime moves, and always after a write of its own', () => {
    const index = createReplyIndex(() => store);
    expect(index.summaries().size).toBe(0);
    writeReply(store, { key: 'k', type: 'note', text: 'x', by: WHO, now: T0 });
    expect(index.summaries().get('k')?.count).toBe(1);

    const readdir = vi.spyOn(fs, 'readdirSync');
    index.summaries();
    index.summaries();
    expect(readdir).not.toHaveBeenCalled();

    expect(index.summaries().get('k')?.count).toBe(1);
    expect(readdir).toHaveBeenCalledTimes(0);
  });

  it("shows this process's own write even when the directory mtime does not move", () => {
    const dir = path.join(store, REPLIES_DIR);
    const fixed = new Date(Date.UTC(2026, 0, 1));
    writeReply(store, { key: 'k', type: 'note', text: 'x', by: WHO, now: T0 });
    fs.utimesSync(dir, fixed, fixed);
    const index = createReplyIndex(() => store);
    expect(index.summaries().get('k')?.count).toBe(1);
    writeReply(store, { key: 'k', type: 'note', text: 'y', by: WHO, now: T0 + 1 });
    fs.utimesSync(dir, fixed, fixed);   // as a write inside the same mtime tick leaves it
    expect(index.summaries().get('k')?.count).toBe(2);
  });

  it('sees a reply another process added once the directory mtime moves', () => {
    const index = createReplyIndex(() => store);
    fs.mkdirSync(path.join(store, REPLIES_DIR));
    expect(index.summaries().size).toBe(0);
    const p = plant(name(), body());
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.dirname(p), later, later);
    expect(index.summaries().get('arch.store')?.count).toBe(1);
  });

  it('drops its picture on invalidate(), which sees what the mtime hid', () => {
    const dir = path.join(store, REPLIES_DIR);
    const fixed = new Date(Date.UTC(2026, 0, 1));
    fs.mkdirSync(dir);
    fs.utimesSync(dir, fixed, fixed);
    const index = createReplyIndex(() => store);
    expect(index.summaries().size).toBe(0);
    plant(name(), body());   // another process, inside the same mtime tick
    fs.utimesSync(dir, fixed, fixed);
    expect(index.summaries().size).toBe(0);
    const readdir = vi.spyOn(fs, 'readdirSync');
    index.invalidate();
    expect(index.summaries().get('arch.store')?.count).toBe(1);
    expect(readdir).toHaveBeenCalledTimes(1);
  });
});

describe('the store around _replies (what slices 3–5 assume)', () => {
  function makeStore(dir: string) {
    return createDirectoryStore(() => dir, () => {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    });
  }

  it('keeps reply files through load, a full save, a single-key write and an update, and never reads one as an entry', () => {
    const s = makeStore(store);
    s.save({ entries: { arch: { store: 'post' } }, aliases: {}, confirm: {} });
    const r1 = writeReply(store, { key: 'arch.store', type: 'note', text: 'one', by: WHO, now: T0 });

    expect(s.load().entries).toEqual({ arch: { store: 'post' } });
    expect(s.storedKeys()).toEqual(['arch.store']);
    expect(s.strayEntryPaths()).toEqual([]);

    s.save({ entries: { arch: { store: 'post v2' }, other: 'x' }, aliases: {}, confirm: {} });
    expect(s.setOne('arch.store', 'post v3', Date.now())).toBe(true);
    s.update(cur => ({ ...cur, entries: { ...cur.entries, more: 'y' } }));
    // A full save that drops every entry, as reset or import replace does.
    s.save({ entries: {}, aliases: {}, confirm: {} });

    expect(fs.existsSync(r1.path)).toBe(true);
    expect(readThread(store, 'arch.store').replies.map(r => r.text)).toEqual(['one']);
    expect(s.load().entries).toEqual({});
    expect(fs.readdirSync(store).filter(f => f.startsWith('_replies'))).toEqual([REPLIES_DIR]);
  });

  it('leaves the store directory mtime alone once _replies exists, so the fast skip stays valid', () => {
    writeReply(store, { key: 'k', type: 'note', text: 'makes the directory', by: WHO, now: T0 });
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(store, past, past);
    const before = fs.statSync(store).mtimeMs;
    writeReply(store, { key: 'k', type: 'note', text: 'second', by: WHO, now: T0 + 1 });
    expect(fs.statSync(store).mtimeMs).toBe(before);
  });
});

// #215 step 2 (forum slice 6, O3): a writer's new handoff note retires their
// older ones. Decided from filenames alone; the caller removes them.
describe('notesRetiredBy', () => {
  const H = 'context.next_session';
  const at = (created: number, over: Partial<ReplyName> = {}): string => {
    const n = replyFilename({ key: H, created, type: 'note', by: WHO, id: 'a1b2c3', ...over });
    plant(n, '{}');   // only the name is read
    return n;
  };
  const written = (created: number, over: Partial<ReplyName> = {}) => {
    const n = at(created, over);
    return { key: over.key ?? H, name: n, created, by: over.by ?? WHO };
  };

  it("the writer's older notes on the thread, and nothing else", () => {
    const older = [at(T0 - 2000, { id: '000001' }), at(T0 - 1000, { id: '000002' })];
    at(T0 - 1500, { by: 'kory-3fa2' });                        // another writer
    at(T0 - 1200, { type: 'question', id: '000003' });          // another type
    at(T0 - 1100, { key: 'arch.store' });                      // another thread
    at(T0 + 1000, { id: '000004' });                           // newer than the new one
    const w = written(T0);
    expect(notesRetiredBy(store, w)).toEqual([...older].sort());
  });

  it('strictly older: at the same millisecond the name decides, so one of two notes written at once stays', () => {
    const a = written(T0, { id: '00000a' });
    const b = written(T0, { id: '00000b' });
    expect(notesRetiredBy(store, b)).toEqual([a.name]);
    expect(notesRetiredBy(store, a)).toEqual([]);
  });

  it('the thread as replies compare keys: any case, either Unicode form', () => {
    const upper = at(T0 - 1000, { key: 'Context.Next_Session', id: '000001' });
    expect(notesRetiredBy(store, written(T0))).toEqual([upper]);
    // Built from code points, so the two spellings stay distinct in the source.
    const nfc = `notes.caf${String.fromCodePoint(0xe9)}`;
    const nfd = `notes.cafe${String.fromCodePoint(0x301)}`;
    const old = at(T0 - 1000, { key: nfd, id: '000005' });
    expect(notesRetiredBy(store, written(T0, { key: nfc, id: '000006' }))).toEqual([old]);
  });

  it('never a note `resolve` kept aside; one that cannot be read, as before (#305 F111)', () => {
    const name = replyFilename({ key: H, created: T0 - 2000, type: 'note', by: WHO, id: '00000c' });
    plant(name, serializeReplyFile({ reply: 'the side not kept', type: 'note', meta: { created: T0 - 2000, by: WHO, keptAside: true } }));
    const plain = replyFilename({ key: H, created: T0 - 1500, type: 'note', by: WHO, id: '00000d' });
    plant(plain, serializeReplyFile({ reply: 'an older note', type: 'note', meta: { created: T0 - 1500, by: WHO } }));
    const unread = at(T0 - 1000, { id: '00000e' });
    expect(notesRetiredBy(store, written(T0))).toEqual([plain, unread].sort());
  });

  it('never for unknown, which is no one in particular', () => {
    at(T0 - 1000, { by: 'unknown' });
    expect(notesRetiredBy(store, written(T0, { by: 'unknown' }))).toEqual([]);
  });

  it('none when _replies/ is missing or cannot be listed', () => {
    expect(notesRetiredBy(store, { key: H, name: 'x', created: T0, by: WHO })).toEqual([]);
    fs.writeFileSync(path.join(store, REPLIES_DIR), 'not a directory');
    expect(notesRetiredBy(store, { key: H, name: 'x', created: T0, by: WHO })).toEqual([]);
  });
});
