// #186 slice 10: the `replies` section of an export and an import, the pure
// half (utils/replySection.ts, utils/envelope.ts, and the store-layer helpers
// in utils/replies.ts they use). The commands on both surfaces are covered
// end to end in forum-export-import.test.ts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { computePayloadHash, tryUnwrapImport, wrapExport } from '../utils/envelope';
import { validateImportEntries } from '../storage';
import {
  REPLIES_DIR,
  addReplyFiles,
  parseExportedReply,
  readThreads,
  replyFilename,
  type ReplyFile,
  type ReplyName,
} from '../utils/replies';
import {
  ReplyImportRefusal,
  applyReplyImport,
  assertRepliesOwned,
  exportReplies,
  parseRepliesSection,
  planReplyImport,
  previewReplyLines,
  repliesGoingWithReplace,
  notAddedNotes,
  repliesToAdd,
  repliesArriving,
  retiredByImport,
} from '../utils/replySection';

const T0 = Date.UTC(2026, 11, 2, 12, 0, 0, 123);   // 20261202T120000123Z
const WHO = 'ada-e814';
const CIPHER = 'encrypted::v1:abc';   // crypto.ts PREFIX

let tmp: string;
let store: string;
let other: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-reply-section-')));
  store = path.join(tmp, 'a');
  other = path.join(tmp, 'b');
  for (const d of [store, other]) fs.mkdirSync(d, { mode: 0o700 });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

let ids = 0;
const nameFor = (key: string, over: Partial<ReplyName> = {}): string =>
  replyFilename({ key, created: T0, type: 'note', by: WHO, id: (ids++).toString(16).padStart(6, '0'), ...over });

const fileFor = (over: Partial<ReplyFile> = {}, meta: Partial<ReplyFile['meta']> = {}): ReplyFile =>
  ({ reply: 'hello', type: 'note', ...over, meta: { created: T0, by: WHO, ...meta } });

/** Put reply files in `dir`'s _replies/, as a store holds them. Returns their names. */
function plant(dir: string, ...entries: [key: string, text?: string][]): string[] {
  fs.mkdirSync(path.join(dir, REPLIES_DIR), { recursive: true });
  return entries.map(([k, text]) => {
    const n = nameFor(k);
    fs.writeFileSync(path.join(dir, REPLIES_DIR, n), JSON.stringify(fileFor({ reply: text ?? 'hello' })));
    return n;
  });
}

const listed = (dir: string): string[] =>
  (fs.existsSync(path.join(dir, REPLIES_DIR)) ? fs.readdirSync(path.join(dir, REPLIES_DIR)).sort() : []);

describe('the envelope: replies hashed apart', () => {
  const payload = { entries: { arch: { api: 'x' } } };
  const replies = { [nameFor('arch.api')]: fileFor() };

  it('keeps sha256 over the sections 1.3.0 knows, and hashes the replies on their own', () => {
    const w = wrapExport({ type: 'entries', scope: 'project', includesEncrypted: false, payload, replies, version: '1.4.0' });
    const meta = w.$reverie as Record<string, unknown>;
    // What 1.3.0 recomputes: the entries alone. It matches, so 1.3.0 imports the file.
    expect(meta.sha256).toBe(computePayloadHash(payload));
    expect(meta.repliesSha256).toBe(computePayloadHash({ replies }));
    expect(w.replies).toEqual(replies);
    const u = tryUnwrapImport(JSON.parse(JSON.stringify(w)) as Record<string, unknown>, '1.4.0');
    expect(u.payload.replies).toEqual(replies);
    expect(u.envelope?.repliesSha256).toBe(meta.repliesSha256);
  });

  it('writes no replies field and no repliesSha256 when there are none', () => {
    const w = wrapExport({ type: 'entries', scope: 'project', includesEncrypted: false, payload, version: '1.4.0' });
    expect(Object.keys(w).sort()).toEqual(['$reverie', 'entries']);
    expect(Object.keys(w.$reverie as object)).not.toContain('repliesSha256');
  });

  it('refuses replies changed since the export', () => {
    const w = JSON.parse(JSON.stringify(wrapExport({ type: 'all', scope: 'project', includesEncrypted: false, payload, replies, version: '1.4.0' }))) as Record<string, Record<string, ReplyFile>>;
    w.replies[Object.keys(replies)[0]].reply = 'changed';
    expect(() => tryUnwrapImport(w, '1.4.0')).toThrow(/repliesSha256 mismatch/);
  });

  it('refuses a file whose replies were taken out while their hash stayed (review R1)', () => {
    const w = JSON.parse(JSON.stringify(wrapExport({ type: 'entries', scope: 'project', includesEncrypted: false, payload, replies, version: '1.4.0' }))) as Record<string, unknown>;
    delete w.replies;
    expect(() => tryUnwrapImport(w, '1.4.0')).toThrow(/no 'replies' section — the replies have been removed/);
    // The other sections' hash is untouched: 1.3.0 never sees a difference.
    expect((w.$reverie as Record<string, unknown>).sha256).toBe(computePayloadHash(payload));
  });

  it('refuses a replies section that is not an object, and ignores one on a type that carries no entries', () => {
    const w = wrapExport({ type: 'entries', scope: 'project', includesEncrypted: false, payload, version: '1.4.0' });
    expect(() => tryUnwrapImport({ ...w, replies: [] }, '1.4.0')).toThrow(/'replies' must be an object/);
    const a = wrapExport({ type: 'aliases', scope: 'project', includesEncrypted: false, payload: { aliases: {} }, version: '1.4.0' });
    expect(tryUnwrapImport({ ...a, replies: { x: 1 } }, '1.4.0').payload.replies).toBeUndefined();
  });
});

describe('parseExportedReply / parseRepliesSection', () => {
  it('takes a reply as the store would read it', () => {
    const n = nameFor('arch.api', { type: 'verified' });
    const f = fileFor({ type: 'verified' }, { commit: 'abc1234', agent: 'fable' });
    expect(parseExportedReply(n, f)).toEqual({ parts: expect.objectContaining({ key: 'arch.api', type: 'verified' }) as unknown, file: f });
    expect(parseRepliesSection({ [n]: f })).toEqual([{ name: n, key: 'arch.api', file: f }]);
  });

  it('refuses a name the store would not write, or a body that disagrees with its name', () => {
    const n = nameFor('arch.api');
    const bad: Record<string, unknown> = {
      'arch.api.json': fileFor(),                                   // not a reply filename
      '../etc@20261202T120000123Z-n-ada-e814-000001.json': fileFor(), // a path in the key
      [`${'k'.repeat(200)}@20261202T120000123Z-n-ada-e814-000002.json`]: fileFor(),   // too long to take replies
      [nameFor('arch.db', { type: 'question' })]: fileFor(),        // body says note
      [nameFor('arch.x')]: fileFor({}, { by: 'bob-0000' }),          // writer disagrees
      [nameFor('arch.y')]: { ...fileFor(), value: 'x' },             // an entry body
      [nameFor('arch.z')]: 'hello',                                  // not an object
    };
    for (const [name, body] of Object.entries(bad)) {
      expect(parseExportedReply(name, body), name).toBeUndefined();
    }
    expect(() => parseRepliesSection({ ...bad, [n]: fileFor() })).toThrow(ReplyImportRefusal);
    expect(() => parseRepliesSection(bad)).toThrow(/holds 7 entries that are not reply files/);
  });

  it('refuses an own __proto__ property instead of passing over it', () => {
    const section = JSON.parse(`{"__proto__": ${JSON.stringify(fileFor())}}`) as Record<string, unknown>;
    expect(() => parseRepliesSection(section)).toThrow(/"__proto__"/);
  });

  it('refuses the [encrypted] placeholder, naming the flag that carries the ciphertext', () => {
    const n = nameFor('arch.api');
    expect(() => parseRepliesSection({ [n]: fileFor({ reply: '[encrypted]' }) })).toThrow(/--include-encrypted/);
  });

  it('takes a reply that says [encrypted] from a file whose envelope says it carries the ciphertext (#305 F60)', () => {
    const n = nameFor('arch.api');
    expect(parseRepliesSection({ [n]: fileFor({ reply: '[encrypted]' }) }, true).map(r => r.file.reply)).toEqual(['[encrypted]']);
    expect(() => validateImportEntries({ arch: { api: '[encrypted]' } })).toThrow(/masked encrypted placeholders/);
    expect(() => validateImportEntries({ arch: { api: '[encrypted]' } }, true)).not.toThrow();
  });
});

describe('assertRepliesOwned', () => {
  const r = (key: string) => ({ name: nameFor(key), key, file: fileFor() });

  it('passes replies on keys an owner holds, in any case or Unicode form, and handoff notes with no post', () => {
    expect(() => assertRepliesOwned([r('Arch.API'), r('context.next_session')], ['arch.api'])).not.toThrow();
  });

  it('refuses a reply on a key no entry will own, naming it', () => {
    expect(() => assertRepliesOwned([r('arch.api'), r('arch.gone'), r('arch.gone')], ['arch.api']))
      .toThrow(/to a key that will hold no entry: "arch.gone"/);
  });
});

describe('repliesGoingWithReplace', () => {
  it('takes the threads of the keys the replace removes, and only those', () => {
    const [gone, kept, orphan, handoff] = plant(store, ['old.k'], ['arch.api'], ['never.was'], ['context.next_session']);
    expect(repliesGoingWithReplace(store, ['old.k', 'arch.api', 'context.next_session'], ['arch.api'], [])).toEqual([gone]);
    // An orphan the store already had is lint's, not the import's; handoff notes have no post by design.
    expect(listed(store)).toEqual([gone, kept, orphan, handoff].sort());
  });

  it('spares a thread an unreadable entry file or a case twin still owns', () => {
    plant(store, ['bad.k'], ['Arch.Api']);
    expect(repliesGoingWithReplace(store, ['bad.k', 'Arch.Api'], ['arch.api'], ['bad.k'])).toEqual([]);
  });
});

describe('planReplyImport', () => {
  const r = (key: string) => ({ name: nameFor(key), key, file: fileFor() });
  const current = { entries: { arch: { api: 'a' }, old: { k: 'o' } }, hidden: ['old.k.sub'] };

  it('merge: owners are the store and the file; nothing goes', () => {
    plant(store, ['old.k']);
    expect(planReplyImport(store, [r('old.k'), r('old.k.sub')], false, current, { arch: { api: 'a', db: 'd' }, old: { k: 'o' } })).toEqual([]);
  });

  it('replace: owners are the file, plus unreadable posts; the dropped posts\' threads go', () => {
    const [gone, hiddenGone] = plant(store, ['old.k'], ['old.k.sub']);
    expect(() => planReplyImport(store, [r('old.k')], true, current, { arch: { api: 'a' } })).toThrow(/"old.k"/);
    expect(planReplyImport(store, [r('arch.api')], true, current, { arch: { api: 'a' } })).toEqual([gone, hiddenGone].sort());
    // A replace removes the entries stored under another entry: they own nothing after it.
    expect(() => planReplyImport(store, [r('old.k.sub')], true, current, { arch: { api: 'a' }, old: { k: 'o' } })).toThrow(/"old.k.sub"/);
    const unreadable = [{ kind: 'entry' as const, key: 'old.k', path: '/x', reason: 'parse' as const }];
    expect(planReplyImport(store, [r('old.k')], true, { ...current, unreadable }, { arch: { api: 'a' } })).toEqual([hiddenGone]);
  });
});

describe('exportReplies', () => {
  it('reads each key\'s thread from its store, the handoff notes from theirs, and masks ciphertext', () => {
    const [p1] = plant(store, ['arch.api', 'p']);
    plant(store, ['arch.db']);                    // the global post's key: not the project's thread
    const [g1] = plant(other, ['arch.db', 'g']);
    const [h1] = plant(store, ['context.next_session', CIPHER]);
    plant(store, ['unexported.k']);
    const storeOf = (k: string) => (k === 'arch.db' ? 'global' as const : 'project' as const);
    const dirOf = (id: 'project' | 'global') => (id === 'project' ? store : other);
    const out = exportReplies(['arch.api', 'arch.db'], storeOf, 'project', dirOf, false);
    expect(Object.keys(out.section ?? {})).toEqual([p1, g1, h1].sort());
    expect(out.section?.[h1].reply).toBe('[encrypted]');
    expect(exportReplies(['arch.api'], storeOf, 'project', dirOf, true).section?.[h1].reply).toBe(CIPHER);
    expect(out.unreadable).toEqual([]);
  });

  it('has no section when no exported key has a reply, and names a reply file it cannot read', () => {
    expect(exportReplies(['arch.api'], () => 'project', 'project', () => store, false)).toEqual({ unreadable: [] });
    const [n] = plant(store, ['arch.api']);
    fs.writeFileSync(path.join(store, REPLIES_DIR, n), '<<<<<<< ours\n');
    const out = exportReplies(['arch.api'], () => 'project', 'project', () => store, false);
    expect(out.section).toBeUndefined();
    expect(out.unreadable.map(u => path.basename(u.path))).toEqual([n]);
  });
});

describe('writing what an import brings', () => {
  it('adds each reply the store lacks under its own name, and leaves one it has as it is', () => {
    const [had] = plant(store, ['arch.api', 'mine']);
    const n = nameFor('arch.api');
    const replies = [{ name: had, key: 'arch.api', file: fileFor({ reply: 'theirs' }) }, { name: n, key: 'arch.api', file: fileFor() }];
    expect(repliesToAdd(store, replies)).toEqual([n]);
    const out = applyReplyImport(store, [], replies);
    expect(out.added).toEqual({ added: 1, present: 1, left: [] });
    expect(readThreads(store, ['arch.api']).replies.map(r => r.text).sort()).toEqual(['hello', 'mine']);
  });

  it('makes _replies/ in a store without one, and refuses one that is a symbolic link', () => {
    const n = nameFor('arch.api');
    expect(addReplyFiles(store, [{ name: n, file: fileFor() }]).added).toBe(1);
    expect(listed(store)).toEqual([n]);
    fs.symlinkSync(path.join(store, REPLIES_DIR), path.join(other, REPLIES_DIR));
    const out = addReplyFiles(other, [{ name: nameFor('arch.db'), file: fileFor() }]);
    expect(out.added).toBe(0);
    expect(out.left).toHaveLength(1);
    expect(listed(store)).toEqual([n]);
  });

  it('removes what a replace took before it adds', () => {
    const [gone] = plant(store, ['old.k']);
    const n = nameFor('arch.api');
    const out = applyReplyImport(store, [gone], [{ name: n, key: 'arch.api', file: fileFor() }]);
    expect(out.removed.done).toBe(1);
    expect(listed(store)).toEqual([n]);
  });
});

describe('notAddedNotes', () => {
  it('says once what every reply shares, and names each one otherwise', () => {
    const dir = path.join(store, REPLIES_DIR);
    const shared = [{ path: path.join(dir, 'a'), reason: 'not a directory' }, { path: path.join(dir, 'b'), reason: 'not a directory' }];
    expect(notAddedNotes(shared)).toHaveLength(1);
    expect(notAddedNotes(shared)[0]).toMatch(/^2 replies were not written to .*_replies: not a directory\./);
    expect(notAddedNotes([shared[0], { ...shared[1], reason: 'EACCES' }])).toHaveLength(2);
  });
});

describe('previewReplyLines', () => {
  it('counts by key, removals first', () => {
    const add = [nameFor('arch.api'), nameFor('arch.api'), nameFor('arch.db')];
    expect(previewReplyLines(add, [nameFor('old.k')])).toEqual({
      remove: ['  [remove] old.k: 1 reply (the entry goes)'],
      retire: [],
      add: ['  [add]    arch.api: 2 replies', '  [add]    arch.db: 1 reply'],
    });
  });

  it('says what an import retires (#305 F59)', () => {
    expect(previewReplyLines([], [], [nameFor('arch.api'), nameFor('arch.api'), nameFor('context.next_session')]).retire).toEqual([
      '  [retire] arch.api: 2 replies (an imported one supersedes them)',
      '  [retire] context.next_session: 1 reply (an imported one supersedes it)',
    ]);
  });
});

// #305 F59: an import never brings back a reply a newer one supersedes, and
// the replies it writes retire what they supersede, as a write does.
describe('superseded replies on import (#305 F59)', () => {
  const HK = 'context.next_session';
  const HOUR = 3_600_000;
  /** A reply file in `dir`'s _replies/ at T0 + `hours`; returns its name. */
  const at = (dir: string, key: string, hours: number, type: ReplyFile['type'], by = WHO): string => {
    fs.mkdirSync(path.join(dir, REPLIES_DIR), { recursive: true });
    const n = nameFor(key, { created: T0 + hours * HOUR, type, by });
    fs.writeFileSync(path.join(dir, REPLIES_DIR, n), JSON.stringify(fileFor({ type }, { created: T0 + hours * HOUR, by })));
    return n;
  };
  /** The same reply, as an import brings it. */
  const brought = (key: string, hours: number, type: ReplyFile['type'], by = WHO) => {
    const name = nameFor(key, { created: T0 + hours * HOUR, type, by });
    return { name, key, file: fileFor({ type }, { created: T0 + hours * HOUR, by }) };
  };

  it('an incoming reply a newer one supersedes, stored or brought, is not written', () => {
    at(store, 'arch.api', 2, 'verified', 'kory-3fa2');
    at(store, HK, 2, 'note');
    const old = [
      brought('arch.api', 1, 'verified'),        // a newer verified is stored, by anyone
      brought(HK, 1, 'note'),                     // the writer's newer handoff note is stored
      brought('arch.db', 1, 'verified'),          // a newer one is brought with it
    ];
    const kept = [
      brought('arch.db', 2, 'verified'),
      brought(HK, 1, 'note', 'kory-3fa2'),        // another writer's note
      brought(HK, 0, 'note', 'unknown'),          // unknown supersedes nothing and is superseded by nothing
      brought(HK, -1, 'note', 'unknown'),
      brought('arch.api', 0, 'note'),             // a note on another key never retires
      brought('arch.api', 0, 'question'),
    ];
    const arriving = repliesArriving(store, [...old, ...kept]);
    expect(arriving.superseded).toEqual(old.map(r => r.name).sort());
    expect(arriving.write.map(r => r.name).sort()).toEqual(kept.map(r => r.name).sort());
    // With no store, the replies brought are all there is.
    expect(repliesArriving(undefined, [old[2], kept[0]]).superseded).toEqual([old[2].name]);
  });

  it('a reply it writes retires the stored ones it supersedes: verified by anyone, the writer\'s handoff notes only', () => {
    const v = at(store, 'arch.api', 1, 'verified', 'kory-3fa2');
    const n = at(store, HK, 1, 'note');
    const keep = [at(store, HK, 1, 'note', 'kory-3fa2'), at(store, 'arch.db', 1, 'note'), at(store, HK, 1, 'note', 'unknown')];
    const incoming = [brought('arch.api', 2, 'verified'), brought(HK, 2, 'note'), brought('arch.db', 2, 'note'), brought(HK, 2, 'note', 'unknown')];
    expect(retiredByImport(store, incoming)).toEqual([v, n].sort());
    const out = applyReplyImport(store, [], incoming);
    expect(out.added).toEqual({ added: 4, present: 0, left: [] });
    expect(out.retired).toEqual({ done: 2, left: [] });
    expect(out.superseded).toBe(0);
    expect(listed(store)).toEqual([...keep, ...incoming.map(r => r.name)].sort());
  });

  it('one dated more than 5 minutes ahead supersedes nothing, and nothing supersedes it (#305 F59, F48)', () => {
    const AHEAD = 40_000;   // hours: 2031
    const v = at(store, 'arch.api', 1, 'verified', 'kory-3fa2');
    const n = at(store, HK, 1, 'note');
    const ahead = [brought('arch.api', AHEAD, 'verified'), brought(HK, AHEAD, 'note'), brought(HK, AHEAD + 1, 'note')];
    expect(repliesArriving(store, ahead)).toEqual({ write: ahead, superseded: [] });
    expect(retiredByImport(store, ahead)).toEqual([]);
    // One stored ahead does not keep a real one out either.
    const real = [brought('arch.api', 2, 'verified'), brought(HK, 2, 'note')];
    at(store, 'arch.api', AHEAD, 'verified');
    expect(repliesArriving(store, real)).toEqual({ write: real, superseded: [] });
    expect(retiredByImport(store, real)).toEqual([v, n].sort());
    // Within 5 minutes of now it is clock skew, and supersedes as any reply does.
    const skew = { ...brought('arch.db', 0, 'verified'), file: fileFor({ type: 'verified' }, { created: T0 + 4 * HOUR, by: WHO }) };
    const older = at(store, 'arch.db', 1, 'verified', 'kory-3fa2');
    expect(retiredByImport(store, [skew], T0 + 4 * HOUR - 5 * 60_000)).toEqual([older]);
    expect(retiredByImport(store, [skew], T0 + 4 * HOUR - 5 * 60_000 - 1)).toEqual([]);
  });

  // #305 F111: what `resolve` kept aside is a note; the mark on another reply is not honored.
  it('a verified reply marked keptAside supersedes and retires as any verified reply does (#305 F111)', () => {
    const marked = (key: string, hours: number) => {
      const r = brought(key, hours, 'verified');
      return { ...r, file: { ...r.file, meta: { ...r.file.meta, keptAside: true as const } } };
    };
    const v = at(store, 'arch.api', 1, 'verified', 'kory-3fa2');
    expect(retiredByImport(store, [marked('arch.api', 2)])).toEqual([v]);
    at(store, 'arch.db', 2, 'verified', 'kory-3fa2');
    const older = marked('arch.db', 1);
    expect(repliesArriving(store, [older]).superseded).toEqual([older.name]);
  });

  it('only a reply written retires: one the store has, or one it could not write, does not', () => {
    const older = at(store, 'arch.api', 1, 'verified', 'kory-3fa2');
    const had = at(store, 'arch.api', 2, 'verified');   // a leftover pair: the import does not tidy it
    const out = applyReplyImport(store, [], [{ name: had, key: 'arch.api', file: fileFor({ type: 'verified' }, { created: T0 + 2 * HOUR }) }]);
    expect(out.added).toEqual({ added: 0, present: 1, left: [] });
    expect(out.retired.done).toBe(0);
    expect(listed(store)).toEqual([older, had].sort());
    // A replies directory that is a link takes nothing: the write is left, so nothing retires.
    fs.symlinkSync(path.join(store, REPLIES_DIR), path.join(other, REPLIES_DIR));
    const failed = applyReplyImport(other, [], [brought('arch.api', 3, 'verified')]);
    expect(failed.added.left).toHaveLength(1);
    expect(failed.retired.done).toBe(0);
    expect(listed(store)).toEqual([older, had].sort());
  });
});
