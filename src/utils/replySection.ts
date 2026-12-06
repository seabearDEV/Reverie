/**
 * The `replies` section of an export and an import (#186 slice 10; design
 * docs/design-189-forum-threads.md, Lifecycle). One module for both
 * surfaces: `data export|import` and reverie_export|reverie_import.
 *
 * - Replies ride with the entries: `entries` and `all` carry them, as a reset
 *   of the entries takes them. The section is `{ <reply filename>: <file> }`,
 *   each file as the store holds it, and is there only when some exported
 *   key has a thread, so a store without `_replies/` exports what it did.
 * - A key's thread is the one of the store that holds its entry, as a read
 *   finds it; the handoff key's is the one store its notes go to in that
 *   scope (handoffStoreOf), notes with no post included.
 * - An import writes each reply the store lacks under the name it had, so
 *   the writer, time and type stay, and importing a file twice adds nothing.
 *   It never deletes a reply its post keeps (owner decision 2026-12-02),
 *   with one exception: a superseded reply (owner decision 2026-12-04, #305
 *   F59). An import never brings back a reply a newer one supersedes (an
 *   older `verified` reply on the thread, a writer's older handoff note),
 *   and the replies it writes retire the stored ones they supersede, as a
 *   write does (reply.ts retireOlder). A replace takes the threads of the
 *   posts it removes, as `rm` does.
 * - Refused before anything is written (INVALID_INPUT): a reply the store
 *   would not read, the `[encrypted]` placeholder, and a reply on a key that
 *   will hold no entry once the import is done, the handoff key aside (owner
 *   decision 2026-12-02).
 */
import path from 'path';
import { isEncrypted } from './crypto';
import { HANDOFF_FUTURE_SKEW_MS, HANDOFF_KEY } from './handoff';
import { flattenObject } from './objectPath';
import {
  addReplyFiles, allReplyNames, cascadeNotRun, foldReplyKey, notesRetiredBy, parseExportedReply, parseReplyFilename, readThreads,
  removeReplyFiles, repliesGoingWith, repliesPhrase, replyFileOf, supersededOnArrival, verifiedRetiredBy,
  type CascadeOutcome, type ReplyAddOutcome, type ReplyFile, type UnreadableReply,
} from './replies';
import { displayPath, type UnreadableFile } from './unreadable';
import type { CodexData } from '../types';

/** What an export without --include-encrypted writes for ciphertext, as maskEncryptedValues does for a value. */
const MASKED = '[encrypted]';

type StoreId = 'project' | 'global';

/** A reply section that cannot be imported. Nothing was written. */
export class ReplyImportRefusal extends Error {
  readonly code = 'INVALID_INPUT' as const;

  constructor(message: string) {
    super(message);
    this.name = 'ReplyImportRefusal';
  }
}

// ── Export ─────────────────────────────────────────────────────────────

export interface ExportedReplies {
  /** By filename, in name order; absent when no exported key has a reply. */
  section?: Record<string, ReplyFile>;
  /** Reply files of exported threads that cannot be read: left out. */
  unreadable: UnreadableReply[];
}

/**
 * The replies of the exported `keys`. `storeOf` names the store each key's
 * entry is in (storage.ts entryStoreOf); `handoffStore` is where the handoff
 * notes of this scope are (reply.ts handoffStoreOf); `dirOf` gives a store's
 * directory, or undefined when it has none. Ciphertext in a reply (a `resolve`
 * note from an encrypted side) is masked unless `includeEncrypted`.
 */
export function exportReplies(
  keys: readonly string[],
  storeOf: (key: string) => StoreId,
  handoffStore: StoreId,
  dirOf: (id: StoreId) => string | undefined,
  includeEncrypted: boolean,
): ExportedReplies {
  const handoff = foldReplyKey(HANDOFF_KEY);
  const byStore = new Map<StoreId, string[]>([[handoffStore, [HANDOFF_KEY]]]);
  for (const key of keys) {
    if (foldReplyKey(key) === handoff) continue;
    const id = storeOf(key);
    const list = byStore.get(id);
    if (list) list.push(key);
    else byStore.set(id, [key]);
  }
  const files: [string, ReplyFile][] = [];
  const unreadable: UnreadableReply[] = [];
  for (const [id, wanted] of byStore) {
    const dir = dirOf(id);
    if (dir === undefined) continue;
    const thread = readThreads(dir, wanted);
    for (const r of thread.replies) {
      const file = replyFileOf(r);
      if (!includeEncrypted && isEncrypted(file.reply)) file.reply = MASKED;
      files.push([r.name, file]);
    }
    unreadable.push(...thread.unreadable);
  }
  if (files.length === 0) return { unreadable };
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { section: Object.fromEntries(files), unreadable };
}

/** What an export says of the reply files it left out. */
export function unexportedRepliesNote(unreadable: readonly UnreadableReply[]): string {
  const n = unreadable.length;
  return `${n === 1 ? 'A reply file cannot' : `${n} reply files cannot`} be read and ${n === 1 ? 'is' : 'are'} not in the export: `
    + `${unreadable.map(u => displayPath(u.path)).join(', ')}. \`lint\` names what is wrong with ${n === 1 ? 'it' : 'each'}.`;
}

// ── Import ─────────────────────────────────────────────────────────────

/** A reply an import brings: its filename, the key that name spells, and the file. */
export interface ImportedReply {
  name: string;
  key: string;
  file: ReplyFile;
}

/** Up to five names, then how many more. */
function someOf(names: readonly string[]): string {
  const shown = names.slice(0, 5).map(n => JSON.stringify(n)).join(', ');
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

/**
 * The replies of an import's `replies` section, each checked as the store
 * would read it (parseExportedReply). Throws ReplyImportRefusal naming every
 * one that is not a reply, or that holds the `[encrypted]` placeholder an
 * export writes in place of ciphertext, unless the file's envelope says it
 * carries the ciphertext (`includesEncrypted`, #305 F60): a reply that says
 * `[encrypted]` then says just that.
 */
export function parseRepliesSection(section: Record<string, unknown>, includesEncrypted = false): ImportedReply[] {
  const out: ImportedReply[] = [];
  const invalid: string[] = [];
  const masked: string[] = [];
  for (const name of Object.keys(section)) {
    // The own property, never an inherited accessor (`__proto__`).
    const body: unknown = Object.getOwnPropertyDescriptor(section, name)?.value;
    const parsed = parseExportedReply(name, body);
    if (!parsed) {
      invalid.push(name);
      continue;
    }
    if (parsed.file.reply === MASKED && !includesEncrypted) {
      masked.push(name);
      continue;
    }
    out.push({ name, key: parsed.parts.key, file: parsed.file });
  }
  if (invalid.length > 0) {
    throw new ReplyImportRefusal(`Import section 'replies' holds ${invalid.length === 1 ? 'an entry that is not a reply file' : `${invalid.length} entries that are not reply files`} `
      + `(a reply's filename, with a body that agrees with it): ${someOf(invalid)}.`);
  }
  if (masked.length > 0) {
    throw new ReplyImportRefusal(`Import section 'replies' holds the [encrypted] placeholder in ${masked.length === 1 ? 'a reply' : `${masked.length} replies`}: ${someOf(masked)}. `
      + 'Re-export with --include-encrypted (MCP: includeEncrypted) to carry the ciphertext.');
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/**
 * Refuse replies on keys no entry will own once the import is done.
 * `owners` are the keys the store will hold — its entries after the import,
 * entry files it cannot read (a read-failed post still owns its thread) —
 * and the handoff key always owns its notes. Folded, as threads compare.
 */
export function assertRepliesOwned(replies: readonly ImportedReply[], owners: Iterable<string>): void {
  if (replies.length === 0) return;
  const owned = new Set<string>([foldReplyKey(HANDOFF_KEY)]);
  for (const k of owners) owned.add(foldReplyKey(k));
  const orphans = [...new Set(replies.filter(r => !owned.has(foldReplyKey(r.key))).map(r => r.key))].sort();
  if (orphans.length === 0) return;
  throw new ReplyImportRefusal(`Import section 'replies' holds replies to ${orphans.length === 1 ? 'a key' : `${orphans.length} keys`} `
    + `that will hold no entry: ${someOf(orphans)}. A reply belongs to an entry: import the entry too, or leave its replies out.`);
}

/**
 * The reply files a replace removes with the entries it removes (#320 left
 * this to slice 10): the threads of `before` keys that are not among
 * `after`, unless a key that stays owns the thread — one of `after`, an entry
 * file the store cannot read (`unreadable`, which the replace leaves), or the
 * handoff key, whose notes have no post by design. Names only.
 */
export function repliesGoingWithReplace(
  dir: string,
  before: readonly string[],
  after: readonly string[],
  unreadable: readonly string[],
): string[] {
  const kept = new Set(after);
  const removed = before.filter(k => !kept.has(k));
  if (removed.length === 0) return [];
  return repliesGoingWith(dir, removed, [...after, ...unreadable, HANDOFF_KEY], true);
}

/** The keys of the entry files among `unreadable`: posts that still own their threads. */
function unreadableEntryKeys(unreadable: readonly UnreadableFile[] | undefined): string[] {
  return (unreadable ?? []).flatMap(f => (f.kind === 'entry' && f.key !== undefined ? [f.key] : []));
}

/** The store an import writes, as its write sees it: the entries, the hidden ones, the files it cannot read. */
export interface ImportedStore {
  entries: CodexData;
  hidden?: readonly string[] | undefined;
  unreadable?: readonly UnreadableFile[] | undefined;
}

/**
 * What an import does to the replies, decided from the store it writes:
 * under its lock for the write, as it stands for a preview. Refuses
 * (ReplyImportRefusal) a reply on a key no entry will own. `next` is the
 * entries the import leaves, when it writes them; `replace` says the import
 * replaces them. Returns the reply files the replace removes with its
 * entries (none for a merge, or with no `dir`).
 */
export function planReplyImport(
  dir: string | undefined,
  replies: readonly ImportedReply[],
  replace: boolean,
  current: ImportedStore,
  next: CodexData | undefined,
): string[] {
  const after = Object.keys(flattenObject(next ?? current.entries));
  const unreadable = unreadableEntryKeys(current.unreadable);
  // A merge leaves the entries stored under another entry; a replace removes them.
  const hidden = replace ? [] : [...(current.hidden ?? [])];
  assertRepliesOwned(replies, [...after, ...hidden, ...unreadable]);
  if (!replace || next === undefined || dir === undefined) return [];
  const before = [...Object.keys(flattenObject(current.entries)), ...(current.hidden ?? [])];
  return repliesGoingWithReplace(dir, before, after, unreadable);
}

/** The names among `replies` that the store at `dir` does not have yet: what an import adds. */
export function repliesToAdd(dir: string | undefined, replies: readonly ImportedReply[]): string[] {
  if (replies.length === 0) return [];
  const present = new Set(dir === undefined ? [] : allReplyNames(dir));
  return replies.filter(r => !present.has(r.name)).map(r => r.name);
}

/**
 * The replies an import writes (#305 F59): every one but those the store
 * lacks that a newer reply, stored or imported, supersedes (`superseded`,
 * names, not written). A reply the store has stays `present`, as before.
 */
export function repliesArriving(dir: string | undefined, replies: readonly ImportedReply[]): { write: ImportedReply[]; superseded: string[] } {
  if (replies.length === 0) return { write: [], superseded: [] };
  const fresh = new Set(repliesToAdd(dir, replies));
  const superseded = supersededOnArrival(dir, replies.map(r => ({
    name: r.name, parts: parseReplyFilename(r.name)!, keptAside: keptAsideNote(r),
  })))
    .filter(n => fresh.has(n));
  const skip = new Set(superseded);
  return { write: replies.filter(r => !skip.has(r.name)), superseded };
}

/**
 * The stored replies that the replies an import writes (`written`, none the
 * store had) retire, as a write's retire them (reply.ts retireOlder, #305
 * F59): a `verified` reply every older `verified` one on its thread, a
 * handoff note its writer's older notes, in order. One dated more than
 * HANDOFF_FUTURE_SKEW_MS after `now` retires nothing (#305 F59, F48), nor
 * does a note `resolve` kept aside, as `resolve` wrote it; and none is
 * retired (notesRetiredBy, #305 F111).
 */
export function retiredByImport(dir: string, written: readonly ImportedReply[], now: number = Date.now()): string[] {
  const handoff = foldReplyKey(HANDOFF_KEY);
  const out = new Set<string>();
  for (const r of written) {
    if (r.file.meta.created - now > HANDOFF_FUTURE_SKEW_MS || keptAsideNote(r)) continue;
    const w = { key: r.key, name: r.name, created: r.file.meta.created, by: r.file.meta.by };
    if (r.file.type === 'verified') for (const n of verifiedRetiredBy(dir, w)) out.add(n);
    else if (r.file.type === 'note' && foldReplyKey(r.key) === handoff) for (const n of notesRetiredBy(dir, w)) out.add(n);
  }
  return [...out].sort();
}

/** #305 F111: a note `resolve` kept aside. The mark on another type of reply is not honored. */
function keptAsideNote(r: ImportedReply): boolean {
  return r.file.type === 'note' && r.file.meta.keptAside === true;
}

/** What an import did to the replies once its store write committed. */
export interface ReplyImportOutcome {
  removed: CascadeOutcome;
  added: ReplyAddOutcome;
  /** Replies the store lacked that a newer one supersedes: not written (#305 F59). */
  superseded: number;
  /** Stored replies the written ones supersede, removed as a write removes them (#305 F59). */
  retired: CascadeOutcome;
}

/**
 * After the store write: remove what a replace took (planReplyImport), then
 * write the replies the store lacks but those a newer one supersedes, then
 * retire the stored replies the written ones supersede, after them, as a
 * write does: a failure leaves an extra reply, never none. Never throws:
 * what it could not do is in the outcome, for the caller to name.
 */
export function applyReplyImport(dir: string | undefined, remove: readonly string[], replies: readonly ImportedReply[]): ReplyImportOutcome {
  const outcome: ReplyImportOutcome = {
    removed: { done: 0, left: [] }, added: { added: 0, present: 0, left: [] }, superseded: 0, retired: { done: 0, left: [] },
  };
  if (dir === undefined) {
    outcome.added.left = replies.map(r => ({ path: r.name, reason: 'no store to write replies to' }));
    return outcome;
  }
  if (remove.length > 0) {
    try {
      outcome.removed = removeReplyFiles(dir, remove);
    } catch (err) {
      outcome.removed = cascadeNotRun(dir, remove, err);
    }
  }
  if (replies.length > 0) {
    const arriving = repliesArriving(dir, replies);
    outcome.superseded = arriving.superseded.length;
    const fresh = new Set(repliesToAdd(dir, arriving.write));
    try {
      outcome.added = addReplyFiles(dir, arriving.write);
    } catch (err) {
      outcome.added = { added: 0, present: 0, left: cascadeNotRun(dir, arriving.write.map(r => r.name), err).left };
    }
    // Only a reply written retires: one left out, or one the store had, does not.
    const left = new Set(outcome.added.left.map(l => path.basename(l.path)));
    const taken = new Set(remove);
    const retire = retiredByImport(dir, arriving.write.filter(r => fresh.has(r.name) && !left.has(r.name))).filter(n => !taken.has(n));
    if (retire.length > 0) {
      try {
        outcome.retired = removeReplyFiles(dir, retire);
      } catch (err) {
        outcome.retired = cascadeNotRun(dir, retire, err);
      }
    }
  }
  return outcome;
}

/** `<key>@…` filenames grouped by the key each spells, counted, in key order. */
function countByKey(names: readonly string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const n of names) {
    const key = n.slice(0, n.lastIndexOf('@'));
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * A preview's lines for the replies: what the import adds (names the store
 * lacks) and what a replace removes with its entries. Uncolored; the CLI
 * colors them as it colors the entry lines. Empty when neither has any.
 */
export function previewReplyLines(adding: readonly string[], removing: readonly string[], retiring: readonly string[] = []): {
  add: string[]; remove: string[]; retire: string[];
} {
  return {
    remove: countByKey(removing).map(([key, n]) => `  [remove] ${key}: ${repliesPhrase(n)} (the entry goes)`),
    // #305 F59: the stored replies the imported ones supersede.
    retire: countByKey(retiring).map(([key, n]) => `  [retire] ${key}: ${repliesPhrase(n)} (an imported one supersedes ${n === 1 ? 'it' : 'them'})`),
    add: countByKey(adding).map(([key, n]) => `  [add]    ${key}: ${repliesPhrase(n)}`),
  };
}

/** The replies of a preview as `--json` carries them (#305 F27): the lines' keys and counts. */
export interface ReplyPreviewCounts {
  add: { key: string; count: number }[];
  remove: { key: string; count: number }[];
  retire: { key: string; count: number }[];
}

/** What previewReplyLines says, as counts by key. */
export function previewReplyCounts(adding: readonly string[], removing: readonly string[], retiring: readonly string[] = []): ReplyPreviewCounts {
  const counted = (names: readonly string[]) => countByKey(names).map(([key, count]) => ({ key, count }));
  return { add: counted(adding), remove: counted(removing), retire: counted(retiring) };
}

/** What an import says of the replies it wrote, and of those it did not bring back (#305 F59). */
export function addedRepliesLine(added: number, present: number, superseded = 0): string {
  return `Replies imported: ${repliesPhrase(added)} added${present > 0 ? `, ${present} already there` : ''}`
    + `${superseded > 0 ? `, ${superseded} superseded by newer ones` : ''}`;
}

/** What an import says of the stored replies the imported ones superseded (#305 F59). */
export function retiredRepliesLine(retired: number): string {
  return `Removed ${retired} older repl${retired === 1 ? 'y' : 'ies'} that imported ones supersede`;
}

/** What an import says of a superseded reply it could not remove. */
export function retiredLeftImportNote(left: { path: string; reason: string }): string {
  return `${displayPath(left.path)} was left: ${left.reason}. An imported reply supersedes it; the newer one is there.`;
}

/** What an import says of the replies a replace took with the entries it removed. */
export function removedRepliesLine(removed: number): string {
  return `${repliesPhrase(removed)} went with the entries the replace removed`;
}

/**
 * What an import says of the replies it could not write: one line each, or
 * one line for all when they share a reason (`_replies` a symbolic link,
 * say), which would otherwise repeat it once per reply (review nit).
 */
export function notAddedNotes(left: readonly { path: string; reason: string }[]): string[] {
  const again = 'Importing the file again adds the replies the store lacks.';
  if (left.length > 1 && left.every(l => l.reason === left[0].reason)) {
    return [`${left.length} replies were not written to ${displayPath(path.dirname(left[0].path))}: ${left[0].reason}. ${again}`];
  }
  return left.map(l => `${displayPath(l.path)} was not written: ${l.reason}. ${again}`);
}
