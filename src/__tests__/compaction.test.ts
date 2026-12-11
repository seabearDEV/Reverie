// #227 forum slice 9 (docs/design-189-forum-threads.md, #227 — compaction),
// in-process:
//
// - A thread is due for a fold at five replies, or at any `changed` reply on
//   a pinned post; never the handoff thread (owner decision 2026-12-02).
// - The front page ends a due thread's tag with `, fold due`, sized by the
//   budget, and JSON marks it `due: true`. A thread that is not due renders
//   as before.
// - A new `verified` reply retires every older `verified` one on its thread,
//   by any writer.
// - `set --fold` (setValueWithMeta) takes the key's thread in the store it
//   writes, decided under the lock, after the write.
// - `stale` lists the threads due, most read on this machine first.
import fs from 'fs';
import path from 'path';
import {
  composeContext, contextJsonResult, contextLines, MCP_HINTS, type ComposeOptions, type ContextPayload,
} from '../commands/context';
import {
  dueFoldHint, dueStoreMark, dueSummary, dueThreads, foldDueNote, foldRefusal, foldedLine, localReadCounts, threadFoldDue, type DueThread,
} from '../compaction';
import { retiredLeftNote } from '../reply';
import { setValueWithMeta } from '../storage';
import { clearStoreCaches } from '../store';
import { clearAuditLogCache } from '../utils/audit';
import {
  FOLD_DUE_REPLIES, REPLIES_DIR, formatReplyTag, isFoldDue, verifiedRetiredBy, writeReply, type ThreadSummary,
} from '../utils/replies';
import { useTempGlobalStore, onDisk, seed } from './helpers/interleave';

const AUG_28 = Date.UTC(2026, 7, 28, 12);
const thread = (count: number, changed = 0): ThreadSummary => ({
  key: '', count, last: { created: AUG_28, by: 'ada-e814' }, openQuestions: 0, changed,
});
const PINNED = ['project.', 'commands.', 'conventions.'];

describe('isFoldDue', () => {
  it('is due at five replies, on any post', () => {
    expect(FOLD_DUE_REPLIES).toBe(5);
    expect(isFoldDue('arch.x', thread(4), PINNED)).toBe(false);
    expect(isFoldDue('arch.x', thread(5), PINNED)).toBe(true);
    expect(isFoldDue('project.x', thread(9), PINNED)).toBe(true);
  });

  it('is due at one changed reply on a pinned post, and not on another', () => {
    expect(isFoldDue('project.inFlight', thread(1, 1), PINNED)).toBe(true);
    expect(isFoldDue('arch.x', thread(4, 4), PINNED)).toBe(false);
    // Pinned is the namespace prefix, as the front page partitions it.
    expect(isFoldDue('projects.x', thread(1, 1), PINNED)).toBe(false);
    expect(isFoldDue('arch.x', thread(1, 1), ['arch.'])).toBe(true);
  });

  it('never the handoff thread, in any spelling', () => {
    expect(isFoldDue('context.next_session', thread(20, 3), [...PINNED, 'context.'])).toBe(false);
    expect(isFoldDue('Context.Next_Session', thread(20), PINNED)).toBe(false);
  });
});

describe('the front page marks a thread due for a fold', () => {
  const opts = (over: Partial<ComposeOptions> = {}): ComposeOptions => ({
    tier: 'standard', meta: {}, aliases: {}, budgetBytes: 1_000_000, gistChars: 160, hints: MCP_HINTS, ...over,
  });
  const rendered = (p: ContextPayload): string[] =>
    contextLines(p, {}).map(l => `${l.key}: ${l.text}${l.ageTag}${l.replyTag}`);

  it('ends the tag with `, fold due`; a thread not due is tagged as before', () => {
    expect(formatReplyTag({ ...thread(5), due: true })).toBe(' (5 replies, last 2026-08-28 by ada-e814, fold due)');
    expect(formatReplyTag(thread(5))).toBe(' (5 replies, last 2026-08-28 by ada-e814)');
    const flat = { 'project.a': 'alpha', 'project.b': 'beta', 'arch.c': 'gamma', 'arch.d': 'delta' };
    const threads = (k: string) => ({ 'project.a': thread(1, 1), 'project.b': thread(1), 'arch.c': thread(5), 'arch.d': thread(4, 4) } as Record<string, ThreadSummary>)[k];
    const p = composeContext(flat, opts({ threads }));
    expect(rendered(p)).toEqual([
      'project.a: alpha [untracked] (1 reply, last 2026-08-28 by ada-e814, fold due)',
      'project.b: beta [untracked] (1 reply, last 2026-08-28 by ada-e814)',
      'arch.c: gamma [untracked] (5 replies, last 2026-08-28 by ada-e814, fold due)',
      'arch.d: delta [untracked] (4 replies, last 2026-08-28 by ada-e814)',
    ]);
    const json = contextJsonResult(p) as { replies: Record<string, Record<string, unknown>> };
    expect(json.replies['project.a']).toEqual({ count: 1, last: new Date(AUG_28).toISOString(), by: 'ada-e814', due: true });
    expect(json.replies['project.b']).toEqual({ count: 1, last: new Date(AUG_28).toISOString(), by: 'ada-e814' });
    expect(json.replies['arch.c'].due).toBe(true);
    expect(json.replies['arch.d']).not.toHaveProperty('due');
  });

  it('a pinned post demoted to an index line by the budget is still due: pinned is the namespace', () => {
    const flat = { 'project.a': 'x'.repeat(4000), 'arch.b': 'beta' };
    const threads = (k: string) => (k === 'project.a' ? thread(1, 1) : undefined);
    const p = composeContext(flat, opts({ threads, budgetBytes: 3000 }));
    expect(p.index).toHaveProperty(['project.a']);
    expect(rendered(p)[0]).toEndWith('(1 reply, last 2026-08-28 by ada-e814, fold due)');
  });

  it('the budget sizes the marker: a page that fits only without it sheds a line', () => {
    const flat = { 'arch.a': 'alpha', 'arch.b': 'beta' };
    // The smallest budget the page fits with a 4-reply thread; one more reply makes it due, and longer.
    let budget = 1;
    while (composeContext(flat, opts({ budgetBytes: budget, threads: k => (k === 'arch.a' ? thread(4) : undefined) })).degraded) budget++;
    const due = composeContext(flat, opts({ budgetBytes: budget, threads: k => (k === 'arch.a' ? thread(5) : undefined) }));
    expect(due.degraded).toBe(true);
  });

  it('a thread that is not due leaves the payload as a lookup with the same summary had it', () => {
    const flat = { 'project.a': 'alpha', 'arch.b': 'beta' };
    const t = thread(2);
    const p = composeContext(flat, opts({ threads: k => (k === 'arch.b' ? t : undefined) }));
    expect(p.replies['arch.b']).toBe(t);
  });
});

describe('a store on disk', () => {
  const tmp = useTempGlobalStore();
  const repliesDir = () => path.join(tmp.storeDir, REPLIES_DIR);
  const names = (): string[] => (fs.existsSync(repliesDir()) ? fs.readdirSync(repliesDir()).sort() : []);
  let clock = AUG_28;
  const put = (key: string, type: 'note' | 'verified' | 'changed' | 'question', by = 'ada-e814') => writeReply(tmp.storeDir, {
    key, type, by, text: `${type} on ${key}`, now: clock++, ...(type === 'verified' ? { commit: 'abc1234' } : {}),
  });

  afterEach(() => {
    process.exitCode = 0;
  });

  describe('verifiedRetiredBy', () => {
    it('takes every older verified reply on the thread, by any writer, and nothing else', () => {
      seed({ entries: { a: { b: 'x' }, other: 'o' } });
      const old1 = put('a.b', 'verified', 'kory-3fa2');
      const old2 = put('A.B', 'verified');
      put('a.b', 'note');
      put('a.b', 'changed');
      put('other', 'verified');
      const now = put('a.b', 'verified', 'kory-3fa2');
      const later = put('a.b', 'verified');
      expect(verifiedRetiredBy(tmp.storeDir, now)).toEqual([old1.name, old2.name].sort());
      // Strictly older: the newer one is not taken by the older.
      expect(verifiedRetiredBy(tmp.storeDir, now)).not.toContain(later.name);
      expect(verifiedRetiredBy(tmp.storeDir, old1)).toEqual([]);
    });

    it('two in the same millisecond: the name breaks the tie, and only the earlier name goes', () => {
      seed({ entries: { k: 'v' } });
      const one = writeReply(tmp.storeDir, { key: 'k', type: 'verified', commit: 'abc1234', by: 'ada-e814', text: 'x', now: AUG_28 });
      const two = writeReply(tmp.storeDir, { key: 'k', type: 'verified', commit: 'abc1234', by: 'kory-3fa2', text: 'y', now: AUG_28 });
      const [first, second] = [one, two].sort((x, y) => (x.name < y.name ? -1 : 1));
      expect(verifiedRetiredBy(tmp.storeDir, second)).toEqual([first.name]);
      expect(verifiedRetiredBy(tmp.storeDir, first)).toEqual([]);
    });
  });

  describe('setValueWithMeta with fold', () => {
    it('writes the post, then takes its thread (any spelling) and no other', () => {
      seed({ entries: { a: { b: 'old', c: 'other' } } });
      put('a.b', 'note');
      put('A.B', 'changed');
      put('a.b.deeper', 'note');   // not a thread of a.b: a fold is exact
      const keep = put('a.c', 'note');
      const r = setValueWithMeta('a.b', 'new, with what the replies said', 'global', { fold: true });
      expect(r.folded).toEqual({ done: 2, left: [] });
      expect(r.flagRemoved).toBe(false);
      expect(onDisk().entries).toEqual({ a: { b: 'new, with what the replies said', c: 'other' } });
      expect(names().map(n => n.slice(0, n.lastIndexOf('@')))).toEqual(['a.b.deeper', 'a.c']);
      expect(names()).toContain(keep.name);
    });

    it('with no thread, or no `_replies/`, folds nothing and still writes', () => {
      seed({ entries: { k: 'v' } });
      expect(setValueWithMeta('k', 'v2', 'global', { fold: true }).folded).toEqual({ done: 0, left: [] });
      expect(fs.existsSync(repliesDir())).toBe(false);
      expect(onDisk().entries).toEqual({ k: 'v2' });
    });

    it('a new entry folds a thread left at its key (an orphan it now owns)', () => {
      seed({ entries: { other: 'o' } });
      put('gone', 'note');
      expect(setValueWithMeta('gone', 'back', 'global', { fold: true }).folded?.done).toBe(1);
      expect(names()).toEqual([]);
    });

    it('without fold, or without a value, no thread is touched and nothing is reported', () => {
      seed({ entries: { k: 'v' } });
      put('k', 'note');
      expect(setValueWithMeta('k', 'v2', 'global', {})).toEqual({ flagRemoved: false });
      expect(setValueWithMeta('k', undefined, 'global', { fold: true, confirm: true })).toEqual({ flagRemoved: false });
      expect(names()).toHaveLength(1);
    });

    it('a refused write folds nothing', () => {
      seed({ entries: { k: { sub: 'v' } } });
      put('k', 'note');
      // `k` is a namespace: a leaf there would take the entry under it (#224).
      expect(() => setValueWithMeta('k', 'leaf', 'global', { fold: true })).toThrow();
      expect(names()).toHaveLength(1);
    });

    it('a reply file that cannot be removed is left and reported; the write stands', () => {
      seed({ entries: { k: 'v' } });
      put('k', 'note');
      const stuck = path.join(repliesDir(), 'k@20260828T120000999Z-n-ada-e814-aaaaaa.json');
      fs.mkdirSync(stuck);   // a directory named like a reply is never removed
      const r = setValueWithMeta('k', 'v2', 'global', { fold: true });
      expect(r.folded?.done).toBe(1);
      expect(r.folded?.left.map(l => l.path)).toEqual([stuck]);
      expect(onDisk().entries).toEqual({ k: 'v2' });
      expect(foldedLine('k', r.folded!)).toBe("Folded 1 of 2 replies into 'k'.");
    });

    it('a key typed in another form than it is stored folds its thread, on a disk that opens the same file (review of #331, R1)', () => {
      const nfc = 'arch.caf\u00e9';
      const nfd = 'arch.cafe\u0301';
      seed({ entries: { [nfd]: 'v1' } });
      if (!fs.existsSync(path.join(tmp.storeDir, `${nfc}.json`))) return;   // ext4: two entries; the twin test covers that disk
      put(nfd, 'note');
      expect(foldRefusal(nfc, 'global')).toBeUndefined();
      expect(setValueWithMeta(nfc, 'v2', 'global', { fold: true }).folded).toEqual({ done: 1, left: [] });
      expect(names()).toEqual([]);
    });

    it('a twin key the store keeps spares the thread (on a disk that keeps both Unicode forms)', () => {
      const nfc = 'café';
      const nfd = 'café';
      seed({ entries: { [nfc]: 'one' } });
      if (fs.existsSync(path.join(tmp.storeDir, `${nfd}.json`))) return;   // APFS, HFS+: one file; no twin can be stored
      fs.writeFileSync(path.join(tmp.storeDir, `${nfd}.json`), JSON.stringify({ value: 'two' }));
      clearStoreCaches();   // written in the seed's mtime tick: the scan's fast skip must not miss it
      put(nfc, 'note');
      expect(foldRefusal(nfc, 'global')?.message).toContain('would share one thread');
      // Under the lock too, should the twin land after the check.
      expect(setValueWithMeta(nfc, 'one again', 'global', { fold: true }).folded).toEqual({ done: 0, left: [] });
      expect(names()).toHaveLength(1);
    });
  });

  describe('what get says under a thread due for a fold', () => {
    const r = (type: 'note' | 'changed' | 'verified', n = 1) => Array.from({ length: n }, () => ({ type }));

    it('counts the replies get read; asks the pinned set only when it decides', () => {
      seed({ entries: { k: 'v' } });
      expect(threadFoldDue('arch.x', r('note', 4), 'global')).toBe(false);
      expect(threadFoldDue('arch.x', r('note', 5), 'global')).toBe(true);
      expect(threadFoldDue('arch.x', r('changed', 2), 'global')).toBe(false);
      expect(threadFoldDue('project.inFlight', r('changed'), 'global')).toBe(true);
      expect(threadFoldDue('context.next_session', r('note', 9), 'global')).toBe(false);
      expect(threadFoldDue('arch.x', [], 'global')).toBe(false);
    });

    it('follows the store\'s pinned set (system.bootstrap.pinned), as the front page does', () => {
      seed({ entries: { system: { bootstrap: { pinned: 'arch' } } } });
      expect(threadFoldDue('arch.x', r('changed'), 'global')).toBe(true);
      expect(threadFoldDue('project.inFlight', r('changed'), 'global')).toBe(false);
    });

    it('names the command; a key that is not a plain word is quoted for the shell', () => {
      expect(foldDueNote('arch.api', 'project', 'cli'))
        .toMatch(/^Due for a fold: rewrite the entry to take in what these replies settled, then `\S+ set --exact arch\.api <value> --fold`\.$/);
      expect(foldDueNote("it's a key", 'project', 'cli')).toContain(` set --exact 'it'\\''s a key' <value> --fold\``);
      // #305 F149: the call names the key and `exact`, as the command does.
      expect(foldDueNote('arch.api', 'project', 'mcp')).toBe('Due for a fold: rewrite the entry to take in what these replies settled, then reverie_set \'arch.api\' with fold: true and exact: true.');
    });

    // #305 F23: a key starting with `-` would be read as an option, so it is
    // named after `--`, the options before it; one starting with `=` is zsh's
    // `=command` expansion, so it is quoted. As the other hints name a key.
    // One holding `=` is named with --single, or `set` reads a pair (F116).
    it('a key starting with - is named after --, one starting with = is quoted, one holding = has --single', () => {
      expect(foldDueNote('-x.y', 'project', 'cli')).toMatch(/ set --exact --fold -- -x\.y <value>`\.$/);
      expect(foldDueNote('-x.y', 'global', 'cli')).toMatch(/ set -G --exact --fold -- -x\.y <value>`\.$/);
      expect(foldDueNote('=k.y', 'project', 'cli')).toMatch(/ set --single --exact '=k\.y' <value> --fold`\.$/);
      expect(foldDueNote('a=b', 'project', 'cli')).toMatch(/ set --single --exact a=b <value> --fold`\.$/);
    });

    it('a post in the global store always names the global scope (review of #331, R2)', () => {
      // Outside a project a default-scope write is refused (#99); inside one it goes to the project's store.
      expect(foldDueNote('arch.api', 'global', 'cli')).toMatch(/ set -G --exact arch\.api <value> --fold`\.$/);
      expect(foldDueNote('arch.api', 'global', 'mcp')).toBe('Due for a fold: rewrite the entry to take in what these replies settled, then reverie_set \'arch.api\' with fold: true, exact: true and scope "global".');
    });
  });

  describe('the hint under the threads stale lists', () => {
    const d = (key: string, store: 'project' | 'global'): DueThread => ({ key, store, replies: 5, changed: 0, last: { created: AUG_28, by: 'ada-e814' } });

    it('names the global scope when every thread is global, marks global ones when the list is mixed', () => {
      const proj = [d('a', 'project')];
      const glob = [d('a', 'global'), d('b', 'global')];
      const mixed = [d('a', 'project'), d('b', 'global')];
      expect(dueFoldHint(proj, 'cli')).toMatch(/get --exact <key>`.* set --exact <key> <value> --fold`\.$/);
      expect(dueFoldHint(glob, 'cli')).toMatch(/get -G --exact <key>`.* set -G --exact <key> <value> --fold`\.$/);
      expect(dueFoldHint(mixed, 'cli')).toMatch(/ set --exact <key> <value> --fold`\. For one marked \[global\], add -G to both\.$/);
      // #305 F149: exact on both calls, as on both commands.
      expect(dueFoldHint(proj, 'mcp')).toBe('To fold one: reverie_get it with exact: true, rewrite the entry to take in what its replies settled, then reverie_set it with fold: true and exact: true.');
      expect(dueFoldHint(glob, 'mcp')).toBe('To fold one: reverie_get it with exact: true and scope "global", rewrite the entry to take in what its replies settled, then reverie_set it with fold: true, exact: true and scope "global".');
      // #305 F150: on both calls, as the command's hint says "to both".
      expect(dueFoldHint(mixed, 'mcp')).toBe(`${dueFoldHint(proj, 'mcp')} For one marked [global], use scope "global" on both calls.`);
      expect(glob.map(x => dueStoreMark(x, glob))).toEqual(['', '']);
      expect(mixed.map(x => dueStoreMark(x, mixed))).toEqual(['', ' [global]']);
    });
  });

  describe('retiredLeftNote', () => {
    it('words an older verified reply and an older handoff note apart', () => {
      const left = { path: path.join(tmp.storeDir, REPLIES_DIR, 'k@x.json'), reason: 'EACCES' };
      expect(retiredLeftNote(left, 'verified')).toMatch(/was left: EACCES\. It is an older verified reply on this thread; the new one is the latest\.$/);
      expect(retiredLeftNote(left, 'note')).toMatch(/It is one of your older handoff notes; the banner still leads with your newest\.$/);
    });
  });

  describe('foldRefusal', () => {
    it('refuses the handoff key in any spelling, and passes an ordinary key', () => {
      seed({ entries: { k: 'v' } });
      for (const key of ['context.next_session', 'CONTEXT.Next_Session']) {
        const r = foldRefusal(key, 'global');
        expect(r?.code).toBe('INVALID_INPUT');
        expect(r?.message).toContain('takes no fold');
      }
      expect(foldRefusal('k', 'global')).toBeUndefined();
      expect(foldRefusal('not.there', 'global')).toBeUndefined();
    });
  });

  describe('dueThreads', () => {
    it('lists the threads due among the entries in view, most read first, then longest, then by key', () => {
      seed({ entries: { project: { status: 'p' }, arch: { a: 'a', b: 'b', c: 'c', d: 'd' } } });
      put('project.status', 'changed');
      for (let i = 0; i < 5; i++) put('arch.a', 'note');
      for (let i = 0; i < 6; i++) put('arch.b', 'note');
      for (let i = 0; i < 5; i++) put('arch.c', 'note');
      for (let i = 0; i < 4; i++) put('arch.d', 'changed');   // not pinned: not due
      put('gone', 'note');                                      // no entry: lint's, not stale's
      const flat = { 'project.status': 'p', 'arch.a': 'a', 'arch.b': 'b', 'arch.c': 'c', 'arch.d': 'd' };
      const asked: string[][] = [];
      const reads = (keys: readonly string[]) => {
        asked.push([...keys]);
        return new Map([['arch.c', 3], ['project.status', 1]]);
      };
      const due = dueThreads('global', flat, reads);
      expect(due.map(d => d.key)).toEqual(['arch.c', 'project.status', 'arch.b', 'arch.a']);
      expect(asked).toHaveLength(1);
      expect(due.find(d => d.key === 'project.status')).toMatchObject({ store: 'global', replies: 1, changed: 1, last: { by: 'ada-e814' } });
      expect(dueSummary(due[1])).toBe('1 reply, 1 changed');
      expect(dueSummary(due[2])).toBe('6 replies');
    });

    it('asks no read counts for fewer than two, and lists nothing without threads', () => {
      seed({ entries: { arch: { a: 'a' } } });
      const reads = vi.fn(() => new Map<string, number>());
      expect(dueThreads('global', { 'arch.a': 'a' }, reads)).toEqual([]);
      for (let i = 0; i < 5; i++) put('arch.a', 'note');
      expect(dueThreads('global', { 'arch.a': 'a' }, reads).map(d => d.key)).toEqual(['arch.a']);
      expect(reads).not.toHaveBeenCalled();
    });

    it('localReadCounts: successful reads of the keys, in the last 30 days, outside a project', () => {
      const now = Date.now();
      const row = (over: Record<string, unknown>) => JSON.stringify({ ts: now, session: 's', src: 'cli', tool: 'reverie_get', op: 'read', success: true, ...over });
      fs.writeFileSync(path.join(tmp.root, 'audit.jsonl'), [
        row({ key: 'arch.a' }),
        row({ key: 'ARCH.A' }),
        row({ key: 'arch.b' }),
        row({ key: 'arch.b', success: false }),
        row({ key: 'arch.b', project: '/some/project' }),
        row({ key: 'arch.b', ts: now - 31 * 86400000 }),
        row({ key: 'arch.b', tool: 'reverie_set', op: 'write' }),
        row({ key: 'other' }),
      ].join('\n') + '\n');
      clearAuditLogCache();
      expect(Object.fromEntries(localReadCounts(['arch.a', 'arch.b']))).toEqual({ 'arch.a': 2, 'arch.b': 1 });
      clearAuditLogCache();
    });
  });
});
