/**
 * Reply files: the store layer of forum threads (#189; design
 * docs/design-189-forum-threads.md).
 *
 * A post is an entry and stays the current truth. Replies are append-only
 * files in one flat directory per store:
 *
 *   <store>/_replies/<key>@<YYYYMMDDTHHMMSSmmmZ>-<n|v|c|q>-<who>-<6hex>.json
 *
 * - Entry scans skip names that start with `_`, and no key can start with
 *   one, so `_replies` is never an entry and the post never becomes a parent.
 * - Every write takes a new name, so two clones adding replies never
 *   conflict in git.
 * - The filename is the only source for key, time, type and writer: the
 *   index reads names, never files. A file whose body disagrees with its
 *   name is not a valid reply file.
 * - A key may contain any character but `/` and `\`, `@` included, so a name
 *   is split at its last `@`; the suffix has a fixed shape with no `@` in it.
 *   Key parts compare case-insensitively and by Unicode NFC (HFS+ and exFAT
 *   list names in NFD).
 * - `_replies/` comes in with a clone, so it is read like the rest of the
 *   store (#159, #283): a symbolic link or anything but a directory there is
 *   unreadable, never empty, and a reply file is read only when lstat says
 *   it is a regular file.
 * - Writes go through atomicWriteFileSync, whose temp file sits beside its
 *   target: a reply moves the mtime of `_replies/`, not the store's, so the
 *   store's directory-mtime fast skip and its epoch are untouched.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { NAME_MAX_BYTES, TEMP_SUFFIX_BYTES, atomicWriteFileSync } from './atomicWrite';
import { COMMITTER_HANDLE_RE, UNKNOWN_COMMITTER } from './committer';
import { assertNotTestCheckout, hasControlCharacter, isValidEntryKey } from './directoryStore';
import { classifyUnparseable, displayPath, type UnreadableReason } from './unreadable';
import { getBinaryName } from './binaryName';
import { HANDOFF_FUTURE_SKEW_MS, HANDOFF_KEY } from './handoff';
import { foldForDisk, jsonName } from './keyCollision';

/** The replies directory inside a store. */
export const REPLIES_DIR = '_replies';

export const REPLY_TYPES = ['note', 'verified', 'changed', 'question'] as const;
export type ReplyType = typeof REPLY_TYPES[number];

const TYPE_LETTER: Record<ReplyType, string> = { note: 'n', verified: 'v', changed: 'c', question: 'q' };
const LETTER_TYPE: Record<string, ReplyType> = { n: 'note', v: 'verified', c: 'changed', q: 'question' };

/**
 * A reply filename's bytes after its key, with the longest handle (16 + 5):
 * `@`, the stamp (19), `-n-`, the handle, `-` and the id, `.json`.
 */
const NAME_TAIL_MAX_BYTES = 1 + 19 + 3 + 21 + 7 + 5;

/**
 * The longest key, in UTF-8 bytes, that can take replies. Counted with the
 * longest handle, so whether a key can take replies depends on the key alone,
 * not on who writes, and with the temp file's name, which must fit too.
 */
export const REPLY_KEY_MAX_BYTES = NAME_MAX_BYTES - TEMP_SUFFIX_BYTES - NAME_TAIL_MAX_BYTES;

/** Can `key` take replies: a storable key short enough for a reply's filename. */
export function keyTakesReplies(key: string): boolean {
  return isValidEntryKey(key) && Buffer.byteLength(key, 'utf8') <= REPLY_KEY_MAX_BYTES;
}

/** A commit a `verified` reply names: an abbreviated or full SHA-1 or SHA-256. */
const COMMIT_RE = /^[0-9a-f]{7,64}$/;

/** What follows the last `@` of a reply filename. */
const SUFFIX_RE = new RegExp(
  '^(\\d{8}T\\d{9}Z)-([nvcq])-(' + COMMITTER_HANDLE_RE.source.slice(1, -1) + ')-([0-9a-f]{6})\\.json$'
);

/**
 * A key as replies compare it: as a disk that folds names does
 * (foldForDisk), so the spellings one entry file is opened by share one
 * thread. #305 F42: it was NFC and lower case only, so `ſ`/`s`, `µ`/`μ`
 * and the like (L63's groups) were two threads of one file, and a clone
 * of a tree holding both misfiled one key's replies under the other.
 * foldForDisk splits nothing this joined, so no thread is orphaned.
 */
export function foldReplyKey(key: string): string {
  return foldForDisk(key);
}

export function isReplyType(t: unknown): t is ReplyType {
  return typeof t === 'string' && (REPLY_TYPES as readonly string[]).includes(t);
}

// ── Filenames ──────────────────────────────────────────────────────────

/** `20261129T120000123Z` for a time in milliseconds. */
function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:.]/g, '');
}

/** The time a stamp names, or undefined when it names none. */
function parseStamp(s: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/.exec(s);
  if (!m) return undefined;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
  // Date.UTC rolls 20261340 over into a later month; a real stamp round-trips.
  return Number.isNaN(ms) || stamp(ms) !== s ? undefined : ms;
}

export interface ReplyName {
  /** The key as the filename spells it. */
  key: string;
  created: number;
  type: ReplyType;
  /** The writer's handle. */
  by: string;
  /** The 6 hex that make the name unique. */
  id: string;
}

/** The filename for a reply. Throws when the parts cannot make one. */
export function replyFilename(r: ReplyName): string {
  if (!isValidEntryKey(r.key)) throw new Error(`Invalid store key: ${jsonName(r.key)}`);
  if (!isReplyType(r.type)) throw new Error(`Invalid reply type: ${jsonName(r.type)}`);
  if (!COMMITTER_HANDLE_RE.test(r.by)) throw new Error(`Invalid reply writer: ${JSON.stringify(r.by)}`);
  if (!/^[0-9a-f]{6}$/.test(r.id)) throw new Error(`Invalid reply id: ${JSON.stringify(r.id)}`);
  if (!Number.isInteger(r.created) || parseStamp(stamp(r.created)) !== r.created) {
    throw new Error(`Invalid reply time: ${String(r.created)}`);
  }
  if (!keyTakesReplies(r.key)) {
    throw new Error(`The key is too long to take replies: over ${REPLY_KEY_MAX_BYTES} bytes, `
      + `and a reply's filename must fit in ${NAME_MAX_BYTES} (${jsonName(r.key)})`);
  }
  return `${r.key}@${stamp(r.created)}-${TYPE_LETTER[r.type]}-${r.by}-${r.id}.json`;
}

/** The parts of a reply filename, or undefined when the name is not one. */
export function parseReplyFilename(name: string): ReplyName | undefined {
  const at = name.lastIndexOf('@');
  if (at <= 0) return undefined;
  const key = name.slice(0, at);
  const m = SUFFIX_RE.exec(name.slice(at + 1));
  if (!m || !isValidEntryKey(key)) return undefined;
  const created = parseStamp(m[1]);
  if (created === undefined) return undefined;
  return { key, created, type: LETTER_TYPE[m[2]], by: m[3], id: m[4] };
}

/** Oldest first; the name breaks a tie. */
function byTime(a: { created: number; name: string }, b: { created: number; name: string }): number {
  return a.created - b.created || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

// ── Files ──────────────────────────────────────────────────────────────

/** On-disk reply file. No `value` field, so parseEntryWrapper never reads one as an entry. */
export interface ReplyFile {
  reply: string;
  type: ReplyType;
  meta: {
    created: number;
    by: string;
    agent?: string;
    /** Only on `verified`. */
    commit?: string;
    /** #305 F111: a note `resolve` saved, the side it did not keep. */
    keptAside?: true;
  };
}

/** A reply file's contents, or null when they are not a valid reply. */
export function parseReplyFile(raw: string): ReplyFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  if ('value' in p || typeof p.reply !== 'string' || !isReplyType(p.type)) return null;
  const meta = p.meta;
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const m = meta as Record<string, unknown>;
  if (typeof m.created !== 'number' || typeof m.by !== 'string') return null;
  if (m.agent !== undefined && typeof m.agent !== 'string') return null;
  if (m.commit !== undefined && (typeof m.commit !== 'string' || !COMMIT_RE.test(m.commit))) return null;
  if ((m.commit !== undefined) !== (p.type === 'verified')) return null;
  if (m.keptAside !== undefined && m.keptAside !== true) return null;
  const file: ReplyFile = { reply: p.reply, type: p.type, meta: { created: m.created, by: m.by } };
  if (m.agent !== undefined) file.meta.agent = m.agent;
  if (m.commit !== undefined) file.meta.commit = m.commit;
  if (m.keptAside === true) file.meta.keptAside = true;
  return file;
}

export function serializeReplyFile(file: ReplyFile): string {
  return JSON.stringify(file, null, 2);
}

// ── Reading ────────────────────────────────────────────────────────────

export interface Reply {
  /** The key as the reply's filename spells it. */
  key: string;
  /** Filename inside `_replies/`. */
  name: string;
  path: string;
  type: ReplyType;
  text: string;
  created: number;
  by: string;
  agent?: string;
  commit?: string;
  /** #305 F111: see ReplyFile. */
  keptAside?: true;
}

/**
 * A reply file that exists but cannot be used, or `_replies/` itself when it
 * is not a directory the store can read. Becomes a kind of UnreadableFile
 * when `lint` (commands/lint.ts) and `get` (threadView.ts) report it.
 */
export interface UnreadableReply {
  path: string;
  reason: UnreadableReason;
  /** The key its filename names; absent for the directory. */
  key?: string;
}

export interface Thread {
  replies: Reply[];
  unreadable: UnreadableReply[];
}

/**
 * What is at `<dir>/_replies`: nothing, a directory to read, or something
 * else, which is unreadable. lstat, so a link is reported as one.
 */
function repliesDirState(dir: string): { state: 'missing' } | { state: 'dir'; mtimeMs: number } | { state: 'unreadable'; path: string } {
  const p = path.join(dir, REPLIES_DIR);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable', path: p };
  }
  return st.isDirectory() ? { state: 'dir', mtimeMs: st.mtimeMs } : { state: 'unreadable', path: p };
}

/** The names in `_replies/`, or the reason they cannot be listed. */
function listNames(dir: string): { names: string[] } | { unreadable: UnreadableReply } {
  const state = repliesDirState(dir);
  if (state.state === 'missing') return { names: [] };
  const p = path.join(dir, REPLIES_DIR);
  if (state.state === 'unreadable') return { unreadable: { path: p, reason: 'read' } };
  try {
    return { names: fs.readdirSync(p) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { names: [] };
    return { unreadable: { path: p, reason: 'read' } };
  }
}

/**
 * #305 F84: the files in `dir`'s `_replies/` named as replies to a key that
 * holds a control character. parseReplyFilename takes no such key (#305
 * F70), so no thread, cascade or reset reaches them: lint names them, for
 * removal by hand.
 */
export function controlCharacterReplyFiles(dir: string): { path: string; key: string }[] {
  const listed = listNames(dir);
  if ('unreadable' in listed) return [];
  const found: { path: string; key: string }[] = [];
  for (const name of [...listed.names].sort()) {
    const at = name.lastIndexOf('@');
    const key = name.slice(0, Math.max(at, 0));
    if (at > 0 && hasControlCharacter(key) && SUFFIX_RE.test(name.slice(at + 1))) found.push({ path: path.join(dir, REPLIES_DIR, name), key });
  }
  return found;
}

/**
 * Read one reply file whose name parsed: the reply, or why it is unreadable.
 * Undefined when the file is gone since the directory was listed — another
 * process removed its entry, moved it, or folded the thread: no reply is
 * there, and nothing is broken.
 */
function readReply(filePath: string, name: string, parts: ReplyName): Reply | UnreadableReply | undefined {
  const unreadable = (reason: UnreadableReason): UnreadableReply => ({ path: filePath, reason, key: parts.key });
  let raw: string;
  try {
    // Never through a link (#159), never a directory (#283).
    if (!fs.lstatSync(filePath).isFile()) return unreadable('read');
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return unreadable('read');
  }
  const file = parseReplyFile(raw);
  if (!file) return unreadable(classifyUnparseable(raw));
  // The name is the source; a body that says otherwise is not a valid reply.
  if (file.type !== parts.type || file.meta.created !== parts.created || file.meta.by !== parts.by) {
    return unreadable('parse');
  }
  const reply: Reply = {
    key: parts.key, name, path: filePath,
    type: parts.type, text: file.reply, created: parts.created, by: parts.by,
  };
  if (file.meta.agent !== undefined) reply.agent = file.meta.agent;
  if (file.meta.commit !== undefined) reply.commit = file.meta.commit;
  if (file.meta.keptAside === true) reply.keptAside = true;
  return reply;
}

/**
 * The replies to `key` in the store at `dir`, oldest first, and the files
 * among them that cannot be read. A name that is not a reply filename (a
 * write's temp file, anything else) is not part of any thread.
 */
export function readThread(dir: string, key: string): Thread {
  const listed = listNames(dir);
  if ('unreadable' in listed) return { replies: [], unreadable: [listed.unreadable] };
  const folded = foldReplyKey(key);
  const replies: Reply[] = [];
  const unreadable: UnreadableReply[] = [];
  for (const name of listed.names) {
    const parts = parseReplyFilename(name);
    if (!parts || foldReplyKey(parts.key) !== folded) continue;
    const r = readReply(path.join(dir, REPLIES_DIR, name), name, parts);
    if (r === undefined) continue;
    if ('text' in r) replies.push(r);
    else unreadable.push(r);
  }
  replies.sort(byTime);
  unreadable.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { replies, unreadable };
}

/**
 * The replies to every key in `keys` (folded, as threads compare them) in the
 * store at `dir`, in one listing: an export reads every thread it carries.
 * Oldest first, as readThread orders one thread.
 */
export function readThreads(dir: string, keys: Iterable<string>): Thread {
  const wanted = foldedSet(keys);
  if (wanted.size === 0) return { replies: [], unreadable: [] };
  const listed = listNames(dir);
  if ('unreadable' in listed) return { replies: [], unreadable: [listed.unreadable] };
  const replies: Reply[] = [];
  const unreadable: UnreadableReply[] = [];
  for (const name of listed.names) {
    const parts = parseReplyFilename(name);
    if (!parts || !wanted.has(foldReplyKey(parts.key))) continue;
    const r = readReply(path.join(dir, REPLIES_DIR, name), name, parts);
    if (r === undefined) continue;
    if ('text' in r) replies.push(r);
    else unreadable.push(r);
  }
  replies.sort(byTime);
  unreadable.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { replies, unreadable };
}

/** A reply as its file holds it. */
export function replyFileOf(r: Pick<Reply, 'type' | 'text' | 'created' | 'by' | 'agent' | 'commit' | 'keptAside'>): ReplyFile {
  const file: ReplyFile = { reply: r.text, type: r.type, meta: { created: r.created, by: r.by } };
  if (r.agent !== undefined) file.meta.agent = r.agent;
  if (r.commit !== undefined) file.meta.commit = r.commit;
  if (r.keptAside === true) file.meta.keptAside = true;
  return file;
}

/**
 * A reply file another store held, from an export (#186 slice 10): its name
 * and its contents. Undefined unless the store would read it as a reply —
 * a name it writes (replyFilename gives it back, so its key can take
 * replies) and a body parseReplyFile accepts that agrees with the name, as
 * readReply requires. An import writes the file under that name, so the
 * name is checked before it is ever a path.
 */
export function parseExportedReply(name: string, body: unknown): { parts: ReplyName; file: ReplyFile } | undefined {
  const parts = parseReplyFilename(name);
  if (!parts) return undefined;
  try {
    if (replyFilename(parts) !== name) return undefined;
  } catch {
    return undefined;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const file = parseReplyFile(JSON.stringify(body));
  if (!file) return undefined;
  if (file.type !== parts.type || file.meta.created !== parts.created || file.meta.by !== parts.by) return undefined;
  return { parts, file };
}

// ── Writing ────────────────────────────────────────────────────────────

export interface NewReply {
  key: string;
  type: ReplyType;
  text: string;
  /** The writer's handle (committer.ts). */
  by: string;
  agent?: string | undefined;
  /** Required on `verified`, refused on any other type. */
  commit?: string | undefined;
  /** #305 F111: `resolve`'s note of the side it did not keep. */
  keptAside?: true | undefined;
  /** Milliseconds; defaults to now. */
  now?: number;
}

/** Bumped by every reply this process writes, so an index never serves its own stale picture. */
let writeGeneration = 0;

/** `<dir>/_replies`, made if missing. Refuses anything there that is not a directory. */
function ensureRepliesDir(dir: string): string {
  const p = path.join(dir, REPLIES_DIR);
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = repliesDirState(dir);
    if (state.state === 'dir') return p;
    if (state.state === 'unreadable') {
      throw new Error(`Refusing to write a reply: ${p} is not a directory the store can use (a symbolic link, a file, or unreadable)`);
    }
    try {
      // Not recursive: the store directory must already be there.
      fs.mkdirSync(p, { mode: 0o700 });
      return p;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new Error(`No store at ${dir} to write a reply to`, { cause: err });
      if (code !== 'EEXIST') throw err;
      // Made by someone else between the lstat and the mkdir: look again.
    }
  }
  throw new Error(`Refusing to write a reply: ${p} changed while it was being made`);
}

/**
 * Write a reply to `key` in the store at `dir`. Takes no store lock and does
 * not bump the epoch: the name is new, and a reply changes no entry. Whether
 * `key` is an existing post, and which store holds it, is the caller's to
 * decide (the reply verb, slice 3).
 */
export function writeReply(dir: string, input: NewReply): Reply {
  if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('A reply needs text');
  if (!isReplyType(input.type)) throw new Error(`Invalid reply type: ${jsonName(input.type)}`);
  if (input.type === 'verified') {
    if (input.commit === undefined || !COMMIT_RE.test(input.commit)) {
      throw new Error('A verified reply names the commit it checked: 7 to 64 lower-case hex digits');
    }
  } else if (input.commit !== undefined) {
    throw new Error('Only a verified reply names a commit');
  }
  const created = input.now ?? Date.now();
  // Validates key, writer and time, and the name's length, before anything is made.
  replyFilename({ key: input.key, created, type: input.type, by: input.by, id: '000000' });
  assertNotTestCheckout(dir);
  const repliesDir = ensureRepliesDir(dir);

  const file: ReplyFile = { reply: input.text, type: input.type, meta: { created, by: input.by } };
  if (input.agent) file.meta.agent = input.agent;
  if (input.commit !== undefined) file.meta.commit = input.commit;
  if (input.keptAside === true) file.meta.keptAside = true;

  for (let attempt = 0; attempt < 3; attempt++) {
    const id = crypto.randomBytes(3).toString('hex');
    const name = replyFilename({ key: input.key, created, type: input.type, by: input.by, id });
    const filePath = path.join(repliesDir, name);
    // Free now; the rename below would replace a file made since, which takes
    // the same writer, key and millisecond and the same 24-bit id. (No hard
    // link to refuse it: exFAT and FAT have none.)
    try {
      fs.lstatSync(filePath);
      continue;   // taken: another id
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    atomicWriteFileSync(filePath, serializeReplyFile(file));
    writeGeneration++;
    const reply: Reply = {
      key: input.key, name, path: filePath,
      type: input.type, text: input.text, created, by: input.by,
    };
    if (file.meta.agent !== undefined) reply.agent = file.meta.agent;
    if (file.meta.commit !== undefined) reply.commit = file.meta.commit;
    if (file.meta.keptAside === true) reply.keptAside = true;
    return reply;
  }
  throw new Error('Could not find a free reply filename');
}

/** What an import's reply files came to. */
export interface ReplyAddOutcome {
  /** Files written. */
  added: number;
  /** Names the store already had: the same reply, imported before. */
  present: number;
  /** Files not written, each with why. */
  left: { path: string; reason: string }[];
}

/**
 * Write reply files under the names they had (#186 slice 10: an import),
 * each one the store lacks; a name already there is that reply, and stays as
 * it is. Names come from parseExportedReply. Takes no store lock and does not
 * bump the epoch, as writeReply.
 */
export function addReplyFiles(dir: string, files: readonly { name: string; file: ReplyFile }[]): ReplyAddOutcome {
  const outcome: ReplyAddOutcome = { added: 0, present: 0, left: [] };
  if (files.length === 0) return outcome;
  assertNotTestCheckout(dir);
  let repliesDir: string;
  try {
    repliesDir = ensureRepliesDir(dir);
  } catch (err) {
    for (const { name } of files) outcome.left.push({ path: path.join(dir, REPLIES_DIR, name), reason: errnoReason(err) });
    return outcome;
  }
  for (const { name, file } of files) {
    const filePath = path.join(repliesDir, name);
    try {
      fs.lstatSync(filePath);
      outcome.present++;
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        outcome.left.push({ path: filePath, reason: errnoReason(err) });
        continue;
      }
    }
    try {
      atomicWriteFileSync(filePath, serializeReplyFile(file));
      outcome.added++;
    } catch (err) {
      outcome.left.push({ path: filePath, reason: errnoReason(err) });
    }
  }
  if (outcome.added > 0) writeGeneration++;
  return outcome;
}

// ── Cascades ───────────────────────────────────────────────────────────
// A thread follows its post (slice 3): `rm` takes it, `rename` moves it,
// `data reset` empties `_replies/`. What goes is decided from filenames
// alone, under the store's lock, by the write that changes the post; the
// files are touched after that write commits. A failure there leaves reply
// files behind, which `lint` reports as an orphaned thread, and never loses
// a reply the post still has.

/** The reply filenames in `_replies/`; none when it is missing or cannot be listed (lint reports that). */
function replyNamesIn(dir: string): { name: string; parts: ReplyName }[] {
  const listed = listNames(dir);
  if ('unreadable' in listed) return [];
  const out: { name: string; parts: ReplyName }[] = [];
  for (const name of listed.names) {
    const parts = parseReplyFilename(name);
    if (parts) out.push({ name, parts });
  }
  return out;
}

/** The folded keys of `keys`: the threads they hold. */
function foldedSet(keys: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const k of keys) out.add(foldReplyKey(k));
  return out;
}

/**
 * The reply files that go with a removal: each one whose key, folded, is one
 * of `removed` or (unless `exact`) under one — `removed.` and anything after
 * it — except a thread a key in `remaining` still folds to. Two stored keys
 * that differ only by Unicode normalization share a thread, and it stays
 * while either is there. Names only; no file is read.
 */
export function repliesGoingWith(dir: string, removed: readonly string[], remaining: Iterable<string>, exact = false): string[] {
  if (removed.length === 0) return [];
  const gone = removed.map(foldReplyKey);
  const kept = foldedSet(remaining);
  return replyNamesIn(dir)
    .filter(({ parts }) => {
      const k = foldReplyKey(parts.key);
      if (kept.has(k)) return false;
      return gone.some(g => k === g || (!exact && k.startsWith(`${g}.`)));
    })
    .map(({ name }) => name)
    .sort();
}

/**
 * The `verified` replies a new one retires (#227, design: superseded replies
 * retire mechanically): the older `verified` replies to the same thread
 * (folded key), by any writer, strictly older than `written`, in the order
 * replies sort. A verification says the post held at a commit; the newest one
 * is what a reader needs, whoever checked. Strictly older, as with notes, so
 * two written at once never take each other. Names only; no file is read.
 */
export function verifiedRetiredBy(dir: string, written: Pick<Reply, 'key' | 'name' | 'created'>): string[] {
  const k = foldReplyKey(written.key);
  return replyNamesIn(dir)
    .filter(({ name, parts }) => parts.type === 'verified' && foldReplyKey(parts.key) === k
      && byTime({ created: parts.created, name }, written) < 0)
    .map(({ name }) => name)
    .sort();
}

/**
 * The handoff notes a new one retires (#215 step 2, O3): the `note` replies
 * to the same thread (folded key) by the same writer that are strictly older
 * than `written`, in the order replies sort (time, then name). Strictly
 * older, so two notes written at once never take each other: the newer of
 * them stays. None for `unknown`, which is no one in particular. Chosen by
 * name; then each one chosen is read, and a note `resolve` kept aside is
 * never retired (#305 F111): it holds the side the user chose against,
 * which no later note of its writer settles. One that cannot be read is
 * retired, as before.
 */
export function notesRetiredBy(dir: string, written: Pick<Reply, 'key' | 'name' | 'created' | 'by'>): string[] {
  if (written.by === UNKNOWN_COMMITTER) return [];
  const k = foldReplyKey(written.key);
  return replyNamesIn(dir)
    .filter(({ name, parts }) => parts.type === 'note' && parts.by === written.by && foldReplyKey(parts.key) === k
      && byTime({ created: parts.created, name }, written) < 0
      && !storedKeptAside(dir, name, parts))
    .map(({ name }) => name)
    .sort();
}

/** #305 F111: is the stored reply `name` a note `resolve` kept aside? False when it cannot be read or is gone. */
function storedKeptAside(dir: string, name: string, parts: ReplyName): boolean {
  if (parts.type !== 'note') return false;
  const r = readReply(path.join(dir, REPLIES_DIR, name), name, parts);
  return r !== undefined && 'text' in r && r.keptAside === true;
}

/**
 * The replies among `incoming` (an import's, #305 F59) that a newer one
 * would retire, as a write retires them: a `verified` reply whose thread
 * holds a newer `verified` one (verifiedRetiredBy), and a handoff note whose
 * writer has a newer note on the handoff thread (notesRetiredBy, which
 * `reply` asks only there; never for `unknown`). Newer in the store at
 * `dir` or among `incoming`, in the order replies sort. Names only; no file
 * is read. A reply dated more than HANDOFF_FUTURE_SKEW_MS after `now`
 * supersedes nothing, and nothing supersedes it (#305 F59, F48): a clone can
 * ship one, and a write, dated now, would never retire it. Nor does a note
 * `resolve` kept aside (`keptAside` among `incoming`; a stored handoff note
 * is read to tell, #305 F111): it is never retired, and retires none, as
 * `resolve` wrote it.
 */
export function supersededOnArrival(
  dir: string | undefined,
  incoming: readonly { name: string; parts: ReplyName; keptAside?: boolean }[],
  now: number = Date.now(),
): string[] {
  const handoff = foldReplyKey(HANDOFF_KEY);
  const groupOf = (p: ReplyName): string | undefined => {
    if (p.created - now > HANDOFF_FUTURE_SKEW_MS) return undefined;
    const k = foldReplyKey(p.key);
    if (p.type === 'verified') return `v\0${k}`;
    return p.type === 'note' && k === handoff && p.by !== UNKNOWN_COMMITTER ? `n\0${k}\0${p.by}` : undefined;
  };
  const stored = (dir === undefined ? [] : replyNamesIn(dir))
    .filter(({ name, parts }) => !(groupOf(parts)?.startsWith('n\0') === true && storedKeptAside(dir!, name, parts)));
  const newest = new Map<string, { name: string; created: number }>();
  for (const { name, parts } of [...stored, ...incoming.filter(r => r.keptAside !== true)]) {
    const g = groupOf(parts);
    if (g === undefined) continue;
    const at = { name, created: parts.created };
    const held = newest.get(g);
    if (held === undefined || byTime(held, at) < 0) newest.set(g, at);
  }
  return incoming
    .filter(({ name, parts, keptAside }) => {
      const g = keptAside === true ? undefined : groupOf(parts);
      return g !== undefined && newest.get(g)?.name !== name;
    })
    .map(({ name }) => name)
    .sort();
}

/** One reply file a rename moves: its name now, and its name in the new thread. */
export interface ReplyMove {
  name: string;
  to: string;
}

export interface ReplyMovePlan {
  moves: ReplyMove[];
  /** Threads that cannot move: the new key is too long to take replies. */
  tooLong: { from: string; to: string; count: number }[];
}

/**
 * The reply files a rename moves: for each `[from, to]`, the replies to
 * `from` become replies to `to`, under the same name past its last `@` — the
 * name is not rebuilt, so a clone's reply whose key is longer than this
 * version writes (parseReplyFilename takes it) still moves. A thread a key in
 * `remaining` (the store's keys once the rename is done) still folds to
 * stays. A destination too long to take replies is reported in `tooLong`,
 * for the caller to refuse before anything is written.
 */
export function repliesMovingWith(dir: string, moved: readonly (readonly [string, string])[], remaining: Iterable<string>): ReplyMovePlan {
  const plan: ReplyMovePlan = { moves: [], tooLong: [] };
  if (moved.length === 0) return plan;
  const kept = foldedSet(remaining);
  const target = new Map<string, readonly [string, string]>();
  for (const pair of moved) {
    const k = foldReplyKey(pair[0]);
    if (!kept.has(k)) target.set(k, pair);
  }
  if (target.size === 0) return plan;
  const counts = new Map<string, number>();
  for (const { name, parts } of replyNamesIn(dir)) {
    const pair = target.get(foldReplyKey(parts.key));
    if (!pair) continue;
    const [from, to] = pair;
    if (!keyTakesReplies(to)) {
      counts.set(from, (counts.get(from) ?? 0) + 1);
      continue;
    }
    plan.moves.push({ name, to: `${to}${name.slice(name.lastIndexOf('@'))}` });
  }
  for (const [from, count] of counts) plan.tooLong.push({ from, to: target.get(foldReplyKey(from))![1], count });
  plan.moves.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return plan;
}

/** Every file in `_replies/` named like a reply: what `data reset` removes. */
export function allReplyNames(dir: string): string[] {
  return replyNamesIn(dir).map(({ name }) => name).sort();
}

/** What a cascade did. */
export interface CascadeOutcome {
  /** Reply files removed or moved. */
  done: number;
  /** Files left where they were, each with why: a directory named like a reply, a taken name, a refusal from the filesystem. */
  left: { path: string; reason: string }[];
}

function errnoReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code ?? (err instanceof Error ? err.message : String(err));
}

/**
 * The cascade's file operations: `_replies/` must still be a directory, and
 * is never made. Each name is lstat'd first, so a directory named like a
 * reply stays (and is named) and a symbolic link is acted on as a link,
 * never through it.
 */
function eachReplyFile(dir: string, names: readonly string[], act: (filePath: string, name: string) => string | undefined): CascadeOutcome {
  const outcome: CascadeOutcome = { done: 0, left: [] };
  if (names.length === 0) return outcome;
  assertNotTestCheckout(dir);
  const repliesDir = path.join(dir, REPLIES_DIR);
  if (repliesDirState(dir).state !== 'dir') {
    for (const name of names) outcome.left.push({ path: path.join(repliesDir, name), reason: `${REPLIES_DIR} is not a directory the store can use` });
    return outcome;
  }
  for (const name of names) {
    const filePath = path.join(repliesDir, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;   // gone already
      outcome.left.push({ path: filePath, reason: errnoReason(err) });
      continue;
    }
    if (st.isDirectory()) {
      outcome.left.push({ path: filePath, reason: 'a directory, which the store does not remove' });
      continue;
    }
    try {
      const refused = act(filePath, name);
      if (refused !== undefined) outcome.left.push({ path: filePath, reason: refused });
      else outcome.done++;
    } catch (err) {
      outcome.left.push({ path: filePath, reason: errnoReason(err) });
    }
  }
  if (outcome.done > 0) writeGeneration++;
  return outcome;
}

/** A cascade that could not start (the test-checkout guard, say): every file left, by its path. */
export function cascadeNotRun(dir: string, names: readonly string[], err: unknown): CascadeOutcome {
  return { done: 0, left: names.map(name => ({ path: path.join(dir, REPLIES_DIR, name), reason: errnoReason(err) })) };
}

/** Remove the named reply files (repliesGoingWith, allReplyNames). */
export function removeReplyFiles(dir: string, names: readonly string[]): CascadeOutcome {
  return eachReplyFile(dir, names, filePath => {
    fs.unlinkSync(filePath);
    return undefined;
  });
}

/** Move reply files to their new names (repliesMovingWith). A name already taken is left alone. */
export function moveReplyFiles(dir: string, moves: readonly ReplyMove[]): CascadeOutcome {
  const to = new Map(moves.map(m => [m.name, m.to]));
  return eachReplyFile(dir, moves.map(m => m.name), (filePath, name) => {
    const dest = path.join(path.dirname(filePath), to.get(name)!);
    try {
      fs.lstatSync(dest);
      return `${path.basename(dest)} is taken`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    fs.renameSync(filePath, dest);
    return undefined;
  });
}

/**
 * `data reset` of the entries: when `_replies` is a symbolic link or a file,
 * it goes, as a link (#305 L16: a link in a store file's place goes, never
 * its target). Returns whether it removed one.
 */
export function removeStrayRepliesPath(dir: string): boolean {
  const p = path.join(dir, REPLIES_DIR);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return false;
  }
  if (st.isDirectory()) return false;
  assertNotTestCheckout(dir);
  fs.unlinkSync(p);
  writeGeneration++;
  return true;
}

/** `1 reply`, `3 replies`. */
export function repliesPhrase(n: number): string {
  return `${n} repl${n === 1 ? 'y' : 'ies'}`;
}

/** What a command says about a reply file a cascade left where it was. */
export function replyLeftNote(left: { path: string; reason: string }): string {
  return `${displayPath(left.path)} was left: ${left.reason}. \`${getBinaryName()} lint\` reports replies whose entry is gone.`;
}

// ── Lint ───────────────────────────────────────────────────────────────

export interface ReplyScan {
  /** Every thread named in `_replies/`, readable or not, by foldReplyKey. */
  threads: Map<string, { key: string; count: number }>;
  /** Reply files that cannot be used, and `_replies/` itself when it cannot be read. */
  unreadable: UnreadableReply[];
}

/** Read every reply file in the store at `dir`, for `lint`. */
export function scanReplies(dir: string): ReplyScan {
  const scan: ReplyScan = { threads: new Map(), unreadable: [] };
  const listed = listNames(dir);
  if ('unreadable' in listed) {
    scan.unreadable.push(listed.unreadable);
    return scan;
  }
  for (const name of [...listed.names].sort()) {
    const parts = parseReplyFilename(name);
    if (!parts) continue;
    const k = foldReplyKey(parts.key);
    const thread = scan.threads.get(k);
    if (thread) thread.count++;
    else scan.threads.set(k, { key: parts.key, count: 1 });
    const r = readReply(path.join(dir, REPLIES_DIR, name), name, parts);
    if (r !== undefined && !('text' in r)) scan.unreadable.push(r);
  }
  return scan;
}

// ── Index ──────────────────────────────────────────────────────────────

/** One thread as the front page sees it, from filenames alone. */
export interface ThreadSummary {
  /** The key as the newest reply's filename spells it. */
  key: string;
  count: number;
  last: { created: number; by: string };
  /** `question` replies newer than the thread's newest reply of any other type. */
  openQuestions: number;
  /** `changed` replies. Folding deletes the ones it takes in, so all of these are unfolded. */
  changed: number;
}

export interface ReplyIndex {
  /** Thread summaries keyed by foldReplyKey. */
  summaries(): ReadonlyMap<string, ThreadSummary>;
  /** `_replies/` itself, when it is there and cannot be read. */
  unreadableDir(): UnreadableReply | undefined;
  /** Drop the cached picture: the next call lists the directory. */
  invalidate(): void;
}

/** A thread with this many replies is due for a fold (#227). */
export const FOLD_DUE_REPLIES = 5;

/**
 * Whether `key`'s thread is due for a fold (#227), from committed state
 * alone: at FOLD_DUE_REPLIES replies, or at any `changed` reply on a pinned
 * post (a key under one of `pinnedPrefixes`, as the front page partitions
 * them), whose value loads in full at bootstrap while the change sits in the
 * thread (O4). Never the handoff thread (owner decision 2026-12-02): each
 * writer's new note already retires their older ones. Pure.
 */
export function isFoldDue(key: string, t: Pick<ThreadSummary, 'count' | 'changed'>, pinnedPrefixes: readonly string[]): boolean {
  if (foldReplyKey(key) === foldReplyKey(HANDOFF_KEY)) return false;
  return t.count >= FOLD_DUE_REPLIES || (t.changed > 0 && pinnedPrefixes.some(p => key.startsWith(p)));
}

/** A thread as the front page shows it: due (#227) when a fold is. */
export type FrontPageThread = ThreadSummary & { due?: true };

/**
 * A thread's tag on the front page (#189 slice 5), after the age tag:
 * ` (3 replies, last 2026-08-28 by ada-e814)`. The date is the newest
 * reply's, in UTC. The writer is the full handle: its 4 hex keep two people
 * with one short name apart (O1). A thread due for a fold (#227) ends
 * `, fold due`.
 */
export function formatReplyTag(t: Pick<ThreadSummary, 'count' | 'last'> & { due?: true | undefined }): string {
  return ` (${repliesPhrase(t.count)}, last ${new Date(t.last.created).toISOString().slice(0, 10)} by ${t.last.by}${t.due ? ', fold due' : ''})`;
}

/** Build summaries from reply filenames. Pure. */
export function summarizeReplyNames(names: readonly string[]): Map<string, ThreadSummary> {
  const byKey = new Map<string, (ReplyName & { name: string })[]>();
  for (const name of names) {
    const parts = parseReplyFilename(name);
    if (!parts) continue;
    const k = foldReplyKey(parts.key);
    const list = byKey.get(k);
    if (list) list.push({ ...parts, name });
    else byKey.set(k, [{ ...parts, name }]);
  }
  const out = new Map<string, ThreadSummary>();
  for (const [k, list] of byKey) {
    list.sort(byTime);
    const newest = list[list.length - 1];
    let openQuestions = 0;
    for (let i = list.length - 1; i >= 0 && list[i].type === 'question'; i--) openQuestions++;
    out.set(k, {
      key: newest.key,
      count: list.length,
      last: { created: newest.created, by: newest.by },
      openQuestions,
      changed: list.filter(r => r.type === 'changed').length,
    });
  }
  return out;
}

/**
 * The reply index of the store `getDir()` names, behind its own mtime token
 * on `_replies/`: one lstat when nothing changed, one readdir when something
 * did. Its limit is the store's directory-mtime fast skip's: another
 * process's write inside the same mtime tick can go unseen until the next
 * one. A reply this process writes always shows (writeGeneration).
 */
export function createReplyIndex(getDir: () => string): ReplyIndex {
  let token: string | undefined;
  let cached = new Map<string, ThreadSummary>();
  let cachedUnreadable: UnreadableReply | undefined;

  function refresh(): void {
    const dir = getDir();
    const state = repliesDirState(dir);
    const next = `${dir}\0${writeGeneration}\0${state.state === 'dir' ? state.mtimeMs : state.state}`;
    if (next === token) return;
    const listed = listNames(dir);
    if ('unreadable' in listed) {
      cached = new Map();
      cachedUnreadable = listed.unreadable;
    } else {
      cached = summarizeReplyNames(listed.names);
      cachedUnreadable = undefined;
    }
    token = next;
  }

  return {
    summaries() {
      refresh();
      return cached;
    },
    unreadableDir() {
      refresh();
      return cachedUnreadable;
    },
    invalidate() {
      token = undefined;
    },
  };
}
