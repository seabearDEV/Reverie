/**
 * File-per-entry directory store (v1.10.0 layout).
 *
 * Each entry lives in `<dir>/<dotted-key>.json` as a wrapper of the form
 * `{ value, meta?: { created?, updated? } }`. Store-level state lives in
 * sidecar files `_aliases.json` and `_confirm.json`. The lock file lives
 * *outside* the directory at `<dir>.lock` so bulk-op atomicity swaps can
 * rename the directory itself without clobbering the lock.
 *
 * This module implements the `ScopedStore` interface defined in `../store`,
 * so it is a drop-in replacement for `createScopedStore` — consumers above
 * the store layer see the same `UnifiedData` shape on load/save.
 *
 * Design and decisions: see GitHub issue #54 and the `arch.storeLayout`
 * Reverie entry.
 */

import fs from 'fs';
import path from 'path';
import { CodexData, CodexValue } from '../types';
import type { ScopedStore, UnifiedData } from '../store';
import { atomicWriteFileSync } from './atomicWrite';
import { STORE_LOCK_WAIT_MS, withFileLock } from './fileLock';

/** A store write's lock: it may wait for other writers' transactions (#254). */
function withStoreLock<T>(dir: string, fn: () => T): T {
  // The lock file is a write too, beside the store (#274).
  assertNotTestCheckout(dir);
  return withFileLock(getStoreLockKey(dir), fn, STORE_LOCK_WAIT_MS);
}
import { flattenObject, expandFlatKeys } from './objectPath';
import { debug } from './debug';
import { StoreFileChangedError, StoreUnreadableError, UnreadableFile, classifyUnparseable, displayPath, keysCollide, listedUnderAnotherName, nameCollisionError } from './unreadable';
import { sidecarRefusal } from './trackedList';
import { KeyCollisionError, collidesWithAny, entriesUnderEntries, foldForDisk, hasControlCharacter, jsonName, keyTooLong, spelledName } from './keyCollision';
import { toStoreWriteError } from './storeWriteError';

// ── Test guard (#274) ──────────────────────────────────────────────────

/**
 * The checkout the test suite runs from, set by the test preload
 * (src/__tests__/_setup.ts) and inherited by every child a suite spawns.
 */
export const TEST_CHECKOUT_ENV = 'RVR_TEST_CHECKOUT';

/** `p` with symlinks resolved as far as the path exists; the rest appended as given. */
function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Not there yet, or `fs` is a test's mock: resolve the parent instead.
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(canonicalPath(parent), path.basename(resolved));
  }
}

function isInside(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * #274: why a store write to `dir` is refused, or undefined. Under the test
 * suite (RVR_TEST=1, with the checkout recorded by the preload), a store
 * inside the checkout is the repository's own `.reverie/` — its entries are
 * committed — reached because in-process tests run from the checkout and a
 * store mock missing an export fell through to the real module. Refused for
 * every write: entry, sidecar, epoch and lock. A test that needs a project
 * store makes one in a temp directory.
 */
export function testCheckoutRefusal(dir: string): string | undefined {
  if (process.env.RVR_TEST !== '1') return undefined;
  const root = process.env[TEST_CHECKOUT_ENV];
  if (!root) return undefined;
  if (!isInside(path.resolve(dir), path.resolve(root)) && !isInside(canonicalPath(dir), canonicalPath(root))) return undefined;
  return `Refusing to write ${dir}: it is inside the checkout under test (${root}), and RVR_TEST is set. `
    + 'A test that needs a project store makes one in a temp directory (#274).';
}

/**
 * Throw testCheckoutRefusal's refusal, if any. Also for the writes beside the
 * store that are not the store's own: `init` creating or removing
 * `.reverie/`, and the backups an import or a reset makes first.
 */
export function assertNotTestCheckout(dir: string): void {
  const refusal = testCheckoutRefusal(dir);
  if (refusal !== undefined) throw new Error(refusal);
}

// ── Types ──────────────────────────────────────────────────────────────

/** Optional metadata block inside a per-entry wrapper file. */
export interface EntryMeta {
  /** Timestamp of the entry's first write. Preserved across updates. */
  created?: number;
  /** Timestamp of the entry's most recent write. Bumped on every write. */
  updated?: number;
}

/** On-disk per-entry file format. */
export interface EntryWrapper {
  value: CodexValue;
  meta?: EntryMeta;
}

/** Cached state of one entry file. */
interface CachedEntry {
  wrapper: EntryWrapper;
  mtimeMs: number;
}

/**
 * Cached state of one sidecar file (_aliases.json, _confirm.json).
 * `mtimeMs` of `-1` means "observed as missing" — used so that a later
 * fs.stat of a real mtime compares unequal and triggers a re-read.
 */
interface CachedSidecar<T> {
  data: T;
  mtimeMs: number;
  /** Set when the file exists but does not parse (#215). `data` is then `{}`. */
  unreadable?: UnreadableFile;
}

/** An entry file that exists but does not parse, as of `mtimeMs` (#215). */
interface UnreadableEntry {
  file: UnreadableFile;
  mtimeMs: number;
}

// ── File layout helpers ────────────────────────────────────────────────

const ALIASES_FILE = '_aliases.json';
const CONFIRM_FILE = '_confirm.json';
const EPOCH_FILE = '_epoch.json';
const README_FILE = '_README.md';
const GITIGNORE_FILE = '.gitignore';
const ENTRY_FILE_SUFFIX = '.json';

/**
 * Hand-edit warning written to `<store>/_README.md` on store creation. The
 * `_` prefix means isEntryFilename ignores it; it exists purely as an
 * in-context nudge for developers browsing the directory who might
 * otherwise be tempted to open an entry file and tweak it. See the
 * `conventions.editSurface` Reverie entry for the rationale.
 */
const README_CONTENT = `# Reverie store — do not hand-edit

This directory is managed by Reverie. Each \`*.json\` file is a single
store entry written through the CLI or MCP tools.

**Internal sidecar files** (prefix \`_\`, safe to ignore):

- \`_README.md\` — this file
- \`_aliases.json\` — short-name aliases for entries
- \`_confirm.json\` — entries that require confirmation before running
- \`_epoch.json\` — internal commit counter for crash safety; the integer
  climbs by 2 with every save and is used by readers to detect a writer
  mid-commit. Per-clone state: the \`.gitignore\` in this directory keeps it
  out of commits (a fresh clone starts at 0). You should never need to touch it.
- \`.gitignore\` — ignores \`_epoch.json\` so only entries and shared sidecars
  are committed. Safe to extend.

**Edit via one of:**

- \`rvr set <key> <value>\` (and the rest of the CLI)
- The Reverie MCP tools (\`reverie_set\`, \`reverie_get\`, etc.)
- A future UI

Direct edits to these files desync per-entry metadata (created/updated
timestamps, future verified/agent fields) and silently break staleness
signals. The wrapper format \`{ value, meta }\` assumes only the official
tools touch it.

If you need to bulk-import or restructure, do it through the CLI.

**If git leaves conflict markers in a file here** (two branches wrote the
same entry), Reverie will not read that file and refuses to write over it.
In a git work tree, \`rvr resolve <key>\` shows both sides; \`rvr resolve
<key> --keep ours\` (or \`theirs\`) keeps one and saves the other as a note
in the entry's thread. \`rvr resolve _aliases\` or \`_confirm\` merges both
sides of a sidecar. Then \`git add <file>\`. Which side to keep is the
user's call. Outside a git work tree (a store tracked by yadm, vcsh or git
with \`--git-dir\`, or by nothing), \`rvr resolve <key>\` shows both sides
but keeps neither, and \`rvr resolve _aliases\` refuses: keep a side with
that version control's \`checkout --ours\` (or \`--theirs\`) and \`add\`, or
by hand (copy the side to keep, delete the file, then set it again with
\`rvr set --exact\` or \`rvr alias set\`). \`rvr resolve _confirm\` still
merges, keeping every flag. \`rvr lint\` lists every file in this state.

A file that is not a conflict but simply invalid (truncated, emptied) is
refused the same way. Restore it from version control or a backup, or
remove it through the CLI: \`rvr rm --exact <key>\` for an entry,
\`rvr data reset aliases\` for \`_aliases.json\` (which empties it). With
\`--exact\` the name is the key itself, whatever alias has that name. Never
remove or empty \`_confirm.json\`: every entry it flags would then run
unasked. Restore it, or edit it by hand, keeping every \`"<key>": true\`
line in it.
`;

/**
 * Maximum number of retries for the seqlock loop in load(). In practice,
 * writes are short (sub-millisecond for small saves), so a handful of retries
 * is more than enough to ride out even pathologically overlapping writes.
 * After exhausting retries we return a best-effort snapshot and log via debug.
 */
const MAX_LOAD_RETRIES = 3;

/**
 * Small shared buffer for Atomics.wait()-based sleeps during the load()
 * retry loop. Reused across all store instances to avoid per-call allocation.
 */
const _loadRetrySleep = new Int32Array(new SharedArrayBuffer(4));

/** True if a filename in the store directory represents an entry (not a sidecar). */
export function isEntryFilename(name: string): boolean {
  return name.endsWith(ENTRY_FILE_SUFFIX) && !name.startsWith('_');
}

/** Converts an entry filename (`arch.storage.json`) to its dotted key (`arch.storage`). */
export function keyFromFilename(name: string): string {
  return name.slice(0, -ENTRY_FILE_SUFFIX.length);
}

// #305 F70: defined beside shellSpelling (#305 F83), which prints such a name.
export { hasControlCharacter };

/**
 * Returns true if the key is safe to use as a flat entry filename.
 * A valid key:
 *   - Is a non-empty string
 *   - Does not start with `_` (reserved for sidecars like `_aliases`, `_confirm`)
 *   - Does not start or end with `.` (would create empty segments and a hidden file)
 *   - Contains no path separators (`/`, `\`) — keys are flat filenames, not paths
 *   - Contains no control character (#305 F70, hasControlCharacter; C1 too,
 *     #305 F106): NUL,
 *     which no filename can hold, nor any other, which printed a key as
 *     lines and terminal escapes of its own. The scan skips such a file, and
 *     `rvr lint` names it.
 *   - Has no empty segment, `..` segment, or prototype-polluting name (`__proto__`,
 *     `constructor`, `prototype`) when split on `.`
 *
 * The `typeof key !== 'string'` guard is defensive: a caller that bypasses
 * Zod validation (or that lets a prototype-chain object slip in via an
 * unsafe alias-map lookup) should fail closed here instead of crashing
 * deeper in the pipeline with `path.split is not a function`.
 */
export function isValidEntryKey(key: string): boolean {
  if (typeof key !== 'string') return false;
  if (!key || key.startsWith('_')) return false;
  if (key.startsWith('.') || key.endsWith('.')) return false;
  if (key.includes('/') || key.includes('\\')) return false;
  if (hasControlCharacter(key)) return false;
  const parts = key.split('.');
  for (const part of parts) {
    if (!part || part === '..' ||
        part === '__proto__' || part === 'constructor' || part === 'prototype') return false;
  }
  return true;
}

/**
 * Converts a dotted key to its entry file path within the store directory.
 * Throws if the key is invalid (would escape the store directory or collide
 * with a reserved sidecar name).
 */
/**
 * #246: the stored key, other than `key`, whose entry file `key`'s path opens.
 *
 * A key maps to its filename, and a filesystem that folds names opens an
 * existing file for a spelling no name comparison predicts: APFS folds `ſ`
 * to `s` and `ﬁ` to `fi` (case is caught earlier, by name). Asked of the
 * filesystem as #234 does — are these the same file — with lstat, so a
 * symlink is never followed. A stored key that differs only by Unicode
 * normalization is the same key, not a twin: HFS+ and exFAT list names in
 * NFD, so an NFC key would otherwise find its own entry. Costs a stat per
 * stored key, and runs only when `key`'s path exists under no listed name.
 */
function foldTwin(dir: string, key: string, storedKeys: Iterable<string>): string | undefined {
  const idOf = (k: string): string | undefined => {
    try {
      const st = fs.lstatSync(entryFilePath(dir, k), { bigint: true });
      return `${st.dev}:${st.ino}`;
    } catch {
      return undefined;
    }
  };
  const id = idOf(key);
  if (id === undefined) return undefined;
  const nfc = key.normalize('NFC');
  for (const other of storedKeys) {
    if (other === key) continue;
    if (idOf(other) !== id) continue;
    return other.normalize('NFC') === nfc ? undefined : other;
  }
  return undefined;
}

/** The stored keys by foldForDisk, for formTwin: built once per write, not once per key (#336 review F2). */
function foldIndex(storedKeys: Iterable<string>): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const key of storedKeys) {
    const folded = foldForDisk(key);
    const same = index.get(folded);
    if (same) same.push(key);
    else index.set(folded, [key]);
  }
  return index;
}

/**
 * #305 L61, L63: the stored key, other than `key`, that a disk that folds
 * names (APFS) reads as `key` — another Unicode form, `ſ` for `s`, `ﬁ` for
 * `fi` (foldForDisk) — and that a write of `key` would not open here. A
 * disk that keeps both (Linux ext4) would hold the two as separate entries,
 * and a checkout on APFS keeps one of the two files. Where the filesystem
 * opens the stored key's file for `key`, foldTwin has answered already (the
 * same entry for another form, a refusal for anything else). A twin by case
 * alone is the name check's (#216). `index` is foldIndex of the stored keys,
 * those whose files cannot be read included.
 */
function formTwin(dir: string, key: string, index: Map<string, string[]>): string | undefined {
  const candidates = index.get(foldForDisk(key));
  if (candidates === undefined) return undefined;
  const lower = key.toLowerCase();
  const idOf = (k: string): string | undefined => {
    try {
      const st = fs.lstatSync(entryFilePath(dir, k), { bigint: true });
      return `${st.dev}:${st.ino}`;
    } catch {
      return undefined;
    }
  };
  let id: string | undefined;
  for (const other of candidates) {
    if (other === key || other.toLowerCase() === lower) continue;
    id ??= idOf(key);
    if (id === undefined || idOf(other) !== id) return other;
  }
  return undefined;
}

export function entryFilePath(dir: string, key: string): string {
  if (!isValidEntryKey(key)) {
    throw new Error(`Invalid store key: ${jsonName(key)}`);
  }
  const filePath = path.join(dir, key + ENTRY_FILE_SUFFIX);
  // Defense in depth: ensure the resolved path stays inside the store directory.
  const resolvedDir = path.resolve(dir);
  const resolvedFile = path.resolve(filePath);
  const relative = path.relative(resolvedDir, resolvedFile);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Key resolves outside store directory: ${jsonName(key)}`);
  }
  return filePath;
}

/**
 * Returns the path passed to `withFileLock` for this store. The file-lock
 * primitive appends `.lock` internally, so callers pass the store directory
 * itself and the actual lock file ends up as a sibling at `<dir>.lock`.
 */
export function getStoreLockKey(dir: string): string {
  return dir;
}

// ── Wrapper I/O ────────────────────────────────────────────────────────

/** Parses an entry file's contents into an EntryWrapper. Returns null on parse failure. */
export function parseEntryWrapper(raw: string): EntryWrapper | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!('value' in parsed)) return null;
    const wrapper: EntryWrapper = { value: parsed.value as CodexValue };
    if (parsed.meta && typeof parsed.meta === 'object') {
      // EntryMeta has only optional fields, so `object` satisfies it structurally.
      wrapper.meta = parsed.meta;
    }
    return wrapper;
  } catch {
    return null;
  }
}

/** Serializes an EntryWrapper to the pretty JSON format used on disk. */
export function serializeEntryWrapper(wrapper: EntryWrapper): string {
  return JSON.stringify(wrapper, null, 2);
}

/** Serializes a sidecar object (aliases or confirm) with sorted keys. */
function serializeSidecar<T extends Record<string, unknown>>(data: T): string {
  const sorted = Object.fromEntries(
    Object.entries(data).sort(([a], [b]) => a.localeCompare(b))
  );
  return JSON.stringify(sorted, null, 2);
}

/**
 * Read a store-controlled file, refusing to follow a symlink (#159). Store
 * contents ship inside cloned repos; a hostile `.reverie/<key>.json` (or
 * sidecar) shipped as a symlink to a victim file would otherwise be read and
 * surfaced as the entry value. lstat sees the link itself and we reject. A
 * missing file throws ENOENT as before, so existing callers' ENOENT handling
 * is unchanged. (Static-clone threat model — the lstat/read window is not a
 * live-race concern here.)
 */
function readStoreFile(filePath: string): string {
  const st = fs.lstatSync(filePath); // throws ENOENT if absent — callers handle
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to read symlinked store file: ${filePath}`);
  }
  // #305 F124: a FIFO's read waits for a writer, so every command hung on one at a sidecar's path.
  if (!st.isFile()) throw new Error(`Refusing to read a store file that is not a regular file: ${filePath}`);
  return fs.readFileSync(filePath, 'utf8');
}

/**
 * Reads a sidecar file. A missing file is an empty map. A file that
 * does not parse to an object is ALSO returned as an empty map, but flagged
 * `unreadable` (#215): callers must not mistake it for "no aliases" / "no
 * confirmation flags", and save() must not rewrite it. So is a path that
 * exists and cannot be read (#283): a symlink, a directory, no permission.
 * That used to read as an empty map, and a cloned repository shipping
 * `_aliases.json` as a directory made a commit fail at its last write.
 * An alias map with a target that is not a string is not a valid store file
 * either (#303): every reader of a target takes it for a key, and `get` and
 * `run` crashed on one.
 * Nor is a confirmation list holding anything but `true` (#305 F128, owner
 * decision 2026-12-06): the store writes no other value, so the file is not
 * one of its lists. A `data export confirm` file copied into its place (its
 * values are the export's header and payload) read as a list that flags
 * nothing, and every entry the real list flagged ran unasked, without a
 * warning. Unreadable, it makes every run ask until it is repaired. This
 * replaces #241's reading of such a value as "no flag" for the whole file:
 * a `false` written by hand to switch a flag off is refused as well.
 * Nor is a file the directory lists under another name (#305 F152): on a
 * disk that folds names the fixed path opens `_Confirm.json` too, a file
 * a merged branch can bring, and its empty list read as the store's own,
 * so every flagged entry ran unasked. Asked of the directory's listing
 * before anything in the file counts, an empty file included.
 * Nor is a file of no bytes, or of white space only (#305 F163, owner
 * decision 2026-12-14). It was read as a map that holds nothing: a list cut
 * to no bytes (a write by another program cut short, a full disk) let every
 * entry it had flagged run unasked, and an alias map cut so let a name it
 * held run the other store's entry (F160). The store writes no such file:
 * a map with nothing in it is `{}`, written by a rename over the old one.
 * So this is not one of its files either, and it cannot tell "none" from
 * "lost". `empty` tells the messages there is nothing in it to keep.
 */
function readSidecar<T>(filePath: string, kind: 'aliases' | 'confirm'): { data: T; unreadable?: UnreadableFile } {
  let raw: string;
  try {
    raw = readStoreFile(filePath);
  } catch (err) {
    if (isENOENT(err)) return { data: {} as T };
    debug(`Failed to read sidecar ${filePath}: ${String(err)}`);
    return { data: {} as T, unreadable: { kind, path: filePath, reason: 'read' } };
  }
  const misnamed = listedUnderAnotherName(filePath, kind);
  if (misnamed) {
    debug(`Sidecar ${filePath} is listed as ${String(misnamed.listedAs)}`);
    return { data: {} as T, unreadable: misnamed };
  }
  if (!raw.trim()) return { data: {} as T, unreadable: { kind, path: filePath, reason: 'parse', empty: true } };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      && (kind !== 'aliases' || Object.values(parsed).every(target => typeof target === 'string'))
      && (kind !== 'confirm' || Object.values(parsed).every(flag => flag === true))) {
      dropControlCharacterNames(parsed as Record<string, unknown>);
      return { data: parsed as T };
    }
  } catch { /* classified below */ }
  debug(`Unparseable sidecar: ${filePath}`);
  return { data: {} as T, unreadable: { kind, path: filePath, reason: classifyUnparseable(raw) } };
}

/**
 * #305 F70: a sidecar's names that hold a control character are ignored, as
 * an entry file named so is; `rvr lint` names them. An alias by its name
 * only: one whose target holds one resolves to a key no read accepts, and
 * dropping it would send its name on to the entry or global alias of that
 * name. Ignoring such a name changes nothing for a valid key: a flag gates
 * the key named like it, case aside (case mapping keeps the control
 * character), and a key whose file the flag's name opens, which
 * entryIdentity.ts asks only of valid names; an alias is looked up by its
 * exact name. Typed, such a name now resolves to itself, which no read
 * accepts, so nothing runs under it. A later write of the list leaves it out.
 */
function dropControlCharacterNames(map: Record<string, unknown>): void {
  for (const name of Object.keys(map)) if (hasControlCharacter(name)) delete map[name];
}

/** #305 F70: what the store ignores in `dir` for a control character in its name, for lint. */
export interface ControlCharacterName {
  kind: 'entry' | 'aliases' | 'confirm' | 'reply';
  path: string;
  name: string;
  /** An alias kept, whose target holds one: it reaches no entry, and prints raw. */
  target?: string;
}

/**
 * #305 F70: the entry files in the store directory `dir` whose key holds a
 * control character (the scan skips them), and the alias names and flags
 * such a name that readSidecar drops, and the aliases it keeps whose target
 * holds one. Read from disk. A file that cannot be read is reported
 * elsewhere, as unreadable.
 */
export function controlCharacterNames(dir: string): ControlCharacterName[] {
  const found: ControlCharacterName[] = [];
  let files: string[];
  try {
    files = fs.readdirSync(dir).sort();
  } catch {
    return found;
  }
  for (const file of files) {
    if (isEntryFilename(file) && hasControlCharacter(keyFromFilename(file))) {
      found.push({ kind: 'entry', path: path.join(dir, file), name: keyFromFilename(file) });
    }
  }
  for (const [kind, file] of [['aliases', ALIASES_FILE], ['confirm', CONFIRM_FILE]] as const) {
    const filePath = path.join(dir, file);
    try {
      const parsed: unknown = JSON.parse(readStoreFile(filePath));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      for (const [name, target] of Object.entries(parsed)) {
        if (hasControlCharacter(name)) found.push({ kind, path: filePath, name });
        else if (kind === 'aliases' && typeof target === 'string' && hasControlCharacter(target)) found.push({ kind, path: filePath, name, target });
      }
    } catch { /* missing, or unreadable: reported as such */ }
  }
  return found;
}

/**
 * #305 F64, F3, F66: the entry file at `filePath` when it is there and
 * reading it failed (`err`) — a symbolic link (never followed, #159), a
 * directory, a file without read permission — or undefined when no file is
 * there. Reported as a file that does not parse is: unreadable, never absent.
 */
function unreadableEntryAt(filePath: string, key: string, err: unknown): UnreadableFile | undefined {
  if (isENOENT(err)) return undefined;
  try {
    fs.lstatSync(filePath);
  } catch {
    return undefined;
  }
  return { kind: 'entry', path: filePath, key, reason: 'read' };
}

/** Is the path a symbolic link? A write replaces the link, never its target (#159, #283). */
function isSymlink(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Fresh read of one entry file, for the write guards (#215): returns the
 * unreadable descriptor when the file exists and does not parse, or exists
 * and cannot be read (#305 F64: a write replaced a file without read
 * permission, and its value was lost); undefined when it parses or is
 * absent. A symbolic link is not refused: the write replaces the link,
 * never its target (#159, #283).
 */
function probeEntryFile(filePath: string, key: string): UnreadableFile | undefined {
  let raw: string;
  try {
    raw = readStoreFile(filePath);
  } catch (err) {
    return isSymlink(filePath) ? undefined : unreadableEntryAt(filePath, key, err);
  }
  return parseEntryWrapper(raw)
    ? undefined
    : { kind: 'entry', path: filePath, key, reason: classifyUnparseable(raw) };
}

/**
 * #305 F113: the files a write of `keys` would refuse to replace, and the
 * alias map and the confirmation list when it rewrites them (step 3b of the
 * commit), from a fresh read of each, listed as the write lists them. Read
 * without the lock, for a caller that must refuse before work of its own
 * (an import's backup); the write decides again under the lock.
 */
export function unreadableWriteTargets(dir: string, keys: readonly string[], sidecars: { aliases: boolean; confirm: boolean }): UnreadableFile[] {
  const refused: UnreadableFile[] = [];
  for (const key of keys) {
    const broken = probeEntryFile(entryFilePath(dir, key), key);
    if (broken) refused.push(broken);
  }
  if (sidecars.aliases) {
    const broken = readSidecar(path.join(dir, ALIASES_FILE), 'aliases').unreadable;
    if (broken) refused.push(broken);
  }
  if (sidecars.confirm) {
    const broken = readSidecar(path.join(dir, CONFIRM_FILE), 'confirm').unreadable;
    if (broken) refused.push(broken);
  }
  return refused;
}

/**
 * #215 step 3: does `filePath` hold exactly `raw`, a file with git conflict
 * markers that `unparsed` confirms is no valid store file? Read fresh,
 * never through a symlink.
 */
function holdsConflict(filePath: string, raw: string, unparsed: (raw: string) => boolean): boolean {
  let now: string;
  try {
    now = readStoreFile(filePath);
  } catch {
    return false;
  }
  return now === raw && unparsed(raw) && classifyUnparseable(raw) === 'conflict';
}

/** The refusal when a file `resolve` read is no longer that conflict. */
function resolveChangedMessage(filePath: string): string {
  return `${displayPath(filePath)} changed while the command ran, so the sides it read may not be the file's now: nothing was written. Run it again.`;
}

/**
 * What a commit's write replaced, to put back if a later write fails: the
 * file's bytes, or — for a symlink, which the store never reads (#283) — the
 * link's own target path.
 */
type PriorFile = { path: string; content: string } | { path: string; link: string };

/** Put a symlink back at `filePath`, in one rename over what is there now. */
function restoreSymlink(filePath: string, target: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.link`;
  fs.symlinkSync(target, tmp);
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
    throw err;
  }
}

/** Device and inode of the file at `filePath` itself (a symlink is not followed), or undefined. */
function fileIdentity(filePath: string): string | undefined {
  try {
    const st = fs.lstatSync(filePath, { bigint: true });
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
}

function isENOENT(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code: string }).code === 'ENOENT'
  );
}

/** May this process create and remove files in `dir`? */
function isWritableDir(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** A filesystem refusal to create a file here: no permission, or a read-only volume. */
function isUnwritableError(err: unknown): boolean {
  const code = !!err && typeof err === 'object' && 'code' in err ? err.code : undefined;
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS';
}

// ── Epoch (seqlock for torn-read detection) ───────────────────────────
//
// The store uses a seqlock pattern to let readers (load()) detect that
// they overlapped a writer (save()) without taking the writer lock.
//
// Convention:
//   - Even epoch  = stable state, no writer in progress.
//   - Odd epoch   = writer mid-commit. Readers must not trust the on-disk
//                   state while they observe an odd epoch.
//
// save() bumps epoch to odd before touching any files, then to the next
// even value after all writes complete — both bumps happen under the
// directory lock. Readers snapshot the epoch before and after scanning;
// a match on an even value guarantees no writer committed during the scan.
//
// The epoch file is `_epoch.json` at the store directory root. The `_`
// prefix means `isEntryFilename` already excludes it from entry scans.

/**
 * Read the commit epoch from `_epoch.json`. Returns 0 when the file is
 * missing, unparseable, or shaped wrong — these are all treated as "no
 * writer has ever run," which is the correct initial state (the first
 * save will bump through 1 → 2 and establish the invariant).
 */
function readEpoch(dir: string): number {
  try {
    const raw = readStoreFile(path.join(dir, EPOCH_FILE));
    const parsed = JSON.parse(raw) as { epoch?: unknown };
    if (typeof parsed.epoch === 'number'
      && Number.isSafeInteger(parsed.epoch)
      && parsed.epoch >= 0) {
      return parsed.epoch;
    }
    return 0;
  } catch {
    return 0;
  }
}

/** Atomically write the commit epoch to `_epoch.json`. */
function writeEpoch(dir: string, epoch: number): void {
  atomicWriteFileSync(path.join(dir, EPOCH_FILE), JSON.stringify({ epoch }) + '\n');
}

/**
 * Run a commit's steps with the epoch odd, and write it even again on every
 * way out of them (#262): a refusal, a failed write, a failed delete or list
 * write after the entries are in, an error from the caller's change. Writing
 * the even value back at each `throw` missed every exit added after it, and
 * a store left odd sends every reader through its retries to a snapshot it
 * cannot trust, until the next write. Under the store lock. When the commit
 * failed, a failure to write the even value is logged and the commit's own
 * error is the one thrown. `committed` runs after the even value is written,
 * only when the commit succeeded.
 *
 * #305 L25: `untouched` says the commit wrote no file — refused, or nothing
 * to write. On a store that had no `_epoch.json` (a clone of a repository
 * whose `.reverie/` was committed without one), the file this bump created
 * is removed again instead, so a refused command leaves the working tree
 * as it was. A missing file reads as 0, an even value.
 */
function underOddEpoch(dir: string, commit: () => void, committed?: () => void, untouched?: () => boolean): void {
  const epochPath = path.join(dir, EPOCH_FILE);
  let hadEpochFile = true;
  try {
    fs.lstatSync(epochPath);
  } catch (err) {
    hadEpochFile = !isENOENT(err);
  }
  const startEpoch = readEpoch(dir);
  const inProgressEpoch = startEpoch + (startEpoch % 2 === 0 ? 1 : 2);
  writeEpoch(dir, inProgressEpoch);
  let failure: { err: unknown } | undefined;
  try {
    commit();
  } catch (err) {
    failure = { err };
  }
  try {
    if (hadEpochFile || !untouched?.() || !removeQuietly(epochPath)) writeEpoch(dir, inProgressEpoch + 1);
  } catch (err) {
    if (!failure) throw err;
    debug(`Could not write epoch ${inProgressEpoch + 1} to ${dir} after a failed commit: ${String(err)}`);
  }
  if (failure) throw failure.err;
  committed?.();
}

/** Delete `p`; whether it went. */
function removeQuietly(p: string): boolean {
  try {
    fs.unlinkSync(p);
    return true;
  } catch (err) {
    debug(`Could not remove ${p}: ${String(err)}`);
    return false;
  }
}

/**
 * Git-ignore rules for per-clone store state, seeded to `<store>/.gitignore`
 * (#187). `.reverie/` is designed to be committed, but `_epoch.json` is a
 * local seqlock counter bumped on every write — committing it made every
 * merge between two writers conflict on the counter before any entry did.
 * readEpoch() treats a missing file as 0, so a fresh clone without it is in
 * the correct initial state. The `.` prefix keeps the file out of entry
 * scans (isEntryFilename requires the .json suffix).
 */
const GITIGNORE_CONTENT = `# Per-clone store state, managed by Reverie — not shared via git.
_epoch.json
`;

/**
 * Seed a documentation/config file into the store directory if it doesn't
 * already exist. Idempotent and best-effort: a failure to write (read-only
 * filesystem, permissions) is logged via debug and swallowed so the store
 * itself keeps working.
 *
 * Uses an atomic no-clobber create so a file that appears concurrently
 * (for example, a user-customized one) is preserved rather than replaced.
 */
function ensureSeedFile(dir: string, name: string, content: string): void {
  try {
    fs.writeFileSync(path.join(dir, name), content, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return;
    debug(`Failed to write ${name} in ${dir}: ${String(err)}`);
  }
}

/** Seed the hand-edit warning README and the per-clone .gitignore (#187). */
function ensureStoreSeeds(dir: string): void {
  ensureSeedFile(dir, README_FILE, README_CONTENT);
  ensureSeedFile(dir, GITIGNORE_FILE, GITIGNORE_CONTENT);
}

// ── Equality helpers ───────────────────────────────────────────────────

/**
 * Stable deep-equal for CodexValue shapes (string or nested object of strings).
 * Uses a sorted-key stringify so object key order doesn't affect equality.
 */
function stableStringify(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort();
    const parts = keys.map(
      k => JSON.stringify(k) + ':' + stableStringify((v as Record<string, unknown>)[k])
    );
    return '{' + parts.join(',') + '}';
  }
  return JSON.stringify(v);
}

function valueEquals(a: CodexValue, b: CodexValue): boolean {
  if (a === b) return true;
  return stableStringify(a) === stableStringify(b);
}

function shallowEquals<T extends Record<string, unknown>>(a: T, b: T): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

// ── The factory ────────────────────────────────────────────────────────

/** How far a failed commit got (#271): whether `fn` threw, and whether a file may have changed. */
interface CommitProgress {
  changed: boolean;
  fnFailure?: { err: unknown };
}

/**
 * Create a file-per-entry directory-backed ScopedStore.
 *
 * @param getDirPath  Function returning the absolute path to the store directory.
 * @param ensureDir   Function that ensures the store directory exists on disk
 *                    (called before any write). Mirrors createScopedStore's contract.
 *                    Returns true when this call made the directory.
 */
export function createDirectoryStore(
  getDirPath: () => string,
  ensureDir: () => boolean | void
): ScopedStore {
  /**
   * ensureDir, and what a store's first write makes with its directory:
   * an empty confirmation list and an empty alias map (#305 F159). A store
   * in a git work tree that lacks one makes every run ask, since a checkout
   * takes away a file git ignores and nothing then says there was one; so a
   * store is made with both, as `init` and a migration make theirs. Only
   * by the call that made the directory: one that is there without them is
   * left so, or the next write would hide what a checkout took. And not
   * where git tracks one or gives no answer (sidecarRefusal): the write
   * goes on without, as it did.
   */
  function ensureStoreDir(dir: string): void {
    if (ensureDir() !== true) return;
    if (sidecarRefusal(dir, [CONFIRM_FILE, ALIASES_FILE], [], true) !== undefined) return;
    for (const file of [ALIASES_FILE, CONFIRM_FILE]) {
      try {
        fs.writeFileSync(path.join(dir, file), serializeSidecar({}), { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') debug(`Failed to write ${file} in ${dir}: ${String(err)}`);
      }
    }
  }

  // Per-entry cache, keyed by dotted key. Each entry records its file mtime
  // so we can detect external writes between load() calls.
  const entryCache = new Map<string, CachedEntry>();
  // Entry files that exist but do not parse (#215), keyed like entryCache and
  // mtime-tracked the same way so an unchanged broken file is not re-read on
  // every scan. A key is in at most one of the two maps.
  const unreadableEntries = new Map<string, UnreadableEntry>();
  // Sidecar caches — mtime-tracked so scanAndSync() can skip the re-read when
  // nothing changed. A cached sentinel mtime of `-1` means "observed as
  // missing"; any real fs.stat mtime compares unequal, so we'll pick up a
  // sidecar that appears later without a stale-read hazard. A write in place
  // can hide behind both mtimes, so the confirmation list's readers go
  // through loadConfirm(), which reads it from disk every time (#304).
  let aliasesCache: CachedSidecar<Record<string, string>> | null = null;
  let confirmCache: CachedSidecar<Record<string, true>> | null = null;
  // Directory mtime at the time of the last successful scanAndSync. The
  // directory's own mtime is bumped by every atomic-write inside it (since
  // atomicWriteFileSync uses create-tmp + rename, which adds and removes a
  // dir entry). If the dir mtime hasn't changed, no entry, sidecar, or
  // epoch file has been touched — so we can skip the per-file scan
  // entirely. Sentinel `-1` means "no scan has run yet".
  let dirMtimeMs = -1;

  function clear(): void {
    entryCache.clear();
    unreadableEntries.clear();
    aliasesCache = null;
    confirmCache = null;
    dirMtimeMs = -1;
  }

  /**
   * Stat a sidecar file and return either its current data (cached or
   * re-read) or an empty-object fallback if it's missing. Updates the
   * passed-in cache slot in place by returning the new CachedSidecar;
   * callers assign the result back.
   */
  function refreshSidecar<T extends Record<string, unknown>>(
    filePath: string,
    kind: 'aliases' | 'confirm',
    cached: CachedSidecar<T> | null,
    listed: boolean
  ): CachedSidecar<T> {
    let stat: fs.Stats;
    try {
      // lstat: a symlinked sidecar is reported as one (#283), dangling or not.
      stat = fs.lstatSync(filePath);
    } catch (err) {
      if (isENOENT(err)) {
        // File missing. If we already had a "missing" sentinel, keep it;
        // otherwise install one so future scans can detect a new sidecar.
        return cached?.mtimeMs === -1 ? cached : { data: {} as T, mtimeMs: -1 };
      }
      throw err;
    }
    // #305 F86: one recorded as a file the store cannot read is read again:
    // `chmod` repairs it without moving its mtime.
    // #305 F152: so is one the directory lists, or listed, under another
    // name: a rename moves no mtime of the file either.
    if (cached?.mtimeMs === stat.mtimeMs && cached.unreadable?.reason !== 'read' && cached.unreadable?.reason !== 'name' && listed) {
      return cached;
    }
    const { data, unreadable } = readSidecar<T>(filePath, kind);
    return unreadable ? { data, mtimeMs: stat.mtimeMs, unreadable } : { data, mtimeMs: stat.mtimeMs };
  }

  /**
   * A sidecar as it is on disk right now, for update() under the lock
   * (#254). Not through refreshSidecar: that keeps its copy while the mtime
   * matches, and two writes inside one mtime tick leave it stale. Missing is
   * the `-1` sentinel, as there, so save() still creates the file.
   */
  function rereadSidecar<T extends Record<string, unknown>>(
    filePath: string,
    kind: 'aliases' | 'confirm'
  ): CachedSidecar<T> {
    let mtimeMs: number;
    try {
      mtimeMs = fs.lstatSync(filePath).mtimeMs;
    } catch (err) {
      if (isENOENT(err)) return { data: {} as T, mtimeMs: -1 };
      throw err;
    }
    const { data, unreadable } = readSidecar<T>(filePath, kind);
    return unreadable ? { data, mtimeMs, unreadable } : { data, mtimeMs };
  }

  /**
   * Has a file recorded as unreadable changed, or gone, since the scan that
   * recorded it (#215)? The directory-mtime fast skip below assumes every
   * writer adds or removes a directory entry. The store's own atomic writes
   * do, and so does git; a person repairing a broken file with an editor save
   * or `cp backup <file>` rewrites it in place and leaves the directory
   * untouched. Without this check a long-lived process keeps reporting the
   * file, keeps the entry out of load(), and — the next time it saves — acts
   * on that stale picture: the repaired entry is absent from the data being
   * saved, so it is deleted; a repaired alias map is rewritten from empty.
   * Costs one stat per unreadable file, and nothing on a healthy store.
   */
  function unreadableFileChanged(): boolean {
    const recorded: [string, number][] = [];
    for (const u of unreadableEntries.values()) {
      // #305 F64: `chmod` makes a file readable without moving its mtime.
      if (u.file.reason === 'read') return true;
      recorded.push([u.file.path, u.mtimeMs]);
    }
    for (const cache of [aliasesCache, confirmCache]) {
      if (!cache?.unreadable) continue;
      // #305 F86: so does a sidecar's. F152: and a rename moves none.
      if (cache.unreadable.reason === 'read' || cache.unreadable.reason === 'name') return true;
      recorded.push([cache.unreadable.path, cache.mtimeMs]);
    }
    for (const [filePath, mtimeMs] of recorded) {
      try {
        if (fs.lstatSync(filePath).mtimeMs !== mtimeMs) return true;
      } catch {
        return true; // gone, or not statable: let the full scan decide
      }
    }
    return false;
  }

  /**
   * Scan the directory and refresh caches: re-read any entry whose mtime has
   * changed, drop cache entries for files that no longer exist, and reload
   * the sidecars. Must be called with or without the lock depending on caller
   * context — save() calls it under the lock for authoritative current state.
   */
  function scanAndSync(): void {
    const dir = getDirPath();

    // Fast skip: stat the directory itself first. If its mtime hasn't
    // changed since the last scan, no atomic-write has touched any file
    // inside it (atomicWriteFileSync's create-tmp + rename bumps the dir
    // mtime as a side effect of adding and removing the tmp dirent), so
    // the entry cache, sidecar caches, and seqlock epoch file are all
    // still authoritative. Skip the readdir + per-entry stat loop — unless a
    // file recorded as unreadable has since been repaired in place, which
    // the directory mtime cannot show.
    // Recorded as the fast skip's mark only once the scan below completes. A
    // scan that throws part-way (a directory that cannot be listed) must not
    // let the next one skip over caches it never filled: the store would read
    // as empty, its aliases and entries gone without a word (#305 PR 3).
    let scannedMtimeMs: number;
    try {
      const dirStat = fs.statSync(dir);
      if (dirMtimeMs !== -1 && dirStat.mtimeMs === dirMtimeMs && !unreadableFileChanged()) {
        return;
      }
      scannedMtimeMs = dirStat.mtimeMs;
      // #305 F4: and the mark of the scan before this one goes now. The
      // scan below prunes the caches as it goes, and if it throws part-way
      // the next read must not take the fast skip over what it pruned.
      dirMtimeMs = -1;
    } catch (err) {
      if (isENOENT(err)) {
        entryCache.clear();
        unreadableEntries.clear();
        aliasesCache = { data: {}, mtimeMs: -1 };
        confirmCache = { data: {}, mtimeMs: -1 };
        dirMtimeMs = -1;
        return;
      }
      throw err;
    }

    let files: string[];
    try {
      files = fs.readdirSync(dir);
    } catch (err) {
      if (isENOENT(err)) {
        entryCache.clear();
        unreadableEntries.clear();
        aliasesCache = { data: {}, mtimeMs: -1 };
        confirmCache = { data: {}, mtimeMs: -1 };
        dirMtimeMs = -1;
        return;
      }
      throw err;
    }

    const seen = new Set<string>();
    for (const file of files) {
      if (!isEntryFilename(file)) continue;
      const filePath = path.join(dir, file);
      let st: fs.Stats;
      try {
        // lstat (#305 F66): a symbolic link is reported as one, never followed.
        st = fs.lstatSync(filePath);
      } catch {
        continue;
      }
      const mtimeMs = st.mtimeMs;
      const key = keyFromFilename(file);
      if (!isValidEntryKey(key)) {
        debug(`Skipping entry file with unsafe key: ${file}`);
        continue;
      }
      seen.add(key);
      const cached = entryCache.get(key);
      if (cached?.mtimeMs === mtimeMs) {
        // A key is in at most one of the two maps. A current cache entry
        // means the file parsed (or we wrote it) after it was recorded.
        unreadableEntries.delete(key);
        continue;
      }
      // #305 F64: a file recorded as one the store cannot read is tried
      // again on every scan: `chmod` repairs it without moving its mtime.
      const recorded = unreadableEntries.get(key);
      if (recorded?.mtimeMs === mtimeMs && recorded.file.reason !== 'read') continue;
      // #305 F3, F66: a symbolic link or a directory in an entry's place is
      // there, and not read: reported, as a file that does not parse is.
      if (!st.isFile()) {
        entryCache.delete(key);
        unreadableEntries.set(key, { file: { kind: 'entry', path: filePath, key, reason: 'read' }, mtimeMs });
        continue;
      }
      try {
        const raw = readStoreFile(filePath);
        const wrapper = parseEntryWrapper(raw);
        if (wrapper) {
          entryCache.set(key, { wrapper, mtimeMs });
          unreadableEntries.delete(key);
        } else {
          // #215: the file exists and does not parse. Record it instead of
          // skipping it — and drop any copy parsed before it broke, which a
          // long-lived process would otherwise keep serving as current.
          debug(`Unparseable entry file: ${filePath}`);
          entryCache.delete(key);
          unreadableEntries.set(key, {
            file: { kind: 'entry', path: filePath, key, reason: classifyUnparseable(raw) },
            mtimeMs,
          });
        }
      } catch (err) {
        debug(`Failed to read entry file ${filePath}: ${String(err)}`);
        // #305 F64: a file without read permission is there, not absent.
        const broken = unreadableEntryAt(filePath, key, err);
        if (broken) {
          entryCache.delete(key);
          unreadableEntries.set(key, { file: broken, mtimeMs });
        }
      }
    }

    // Drop cache entries for files that no longer exist.
    for (const key of [...entryCache.keys()]) {
      if (!seen.has(key)) entryCache.delete(key);
    }
    for (const key of [...unreadableEntries.keys()]) {
      if (!seen.has(key)) unreadableEntries.delete(key);
    }

    // Refresh sidecar caches. refreshSidecar stats first and re-parses only
    // if the mtime changed, so an unchanged sidecar costs a single stat()
    // instead of a stat + read + JSON.parse.
    aliasesCache = refreshSidecar<Record<string, string>>(
      path.join(dir, ALIASES_FILE),
      'aliases',
      aliasesCache,
      files.includes(ALIASES_FILE)
    );
    confirmCache = refreshSidecar<Record<string, true>>(
      path.join(dir, CONFIRM_FILE),
      'confirm',
      confirmCache,
      files.includes(CONFIRM_FILE)
    );
    dirMtimeMs = scannedMtimeMs;
  }

  /**
   * Store files that exist but did not parse, as of the last scan this
   * instance ran (#215). Does no I/O: a command that never scanned reports
   * nothing, and a single-key read finds out about its own file in getOne().
   */
  function unreadable(): UnreadableFile[] {
    const files = [...unreadableEntries.values()].map(e => e.file);
    if (aliasesCache?.unreadable) files.push(aliasesCache.unreadable);
    if (confirmCache?.unreadable) files.push(confirmCache.unreadable);
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  function load(): UnifiedData {
    scanUnderSeqlock(false);
    return snapshot();
  }

  /**
   * The confirmation list as it is on disk right now, in a fresh object
   * (#304). The run gate reads the list through this. load() keeps the list
   * it has while the store directory's mtime is unchanged, and the list's
   * own mtime after that; a write in place (an editor save, `echo … >`)
   * moves neither the directory, nor, when two writes share a tick, the
   * file. A long-lived process (the MCP server) then ran a newly flagged
   * command unasked until it restarted. So this reads the file on every
   * call, compares no timestamp, and costs one small read on top of the
   * scan. The read goes into the cache slot, `unreadable` included, which
   * is what keeps the gate failing closed: confirmListUnreadable() reads it
   * through unreadable().
   */
  function loadConfirm(): Record<string, true> {
    scanUnderSeqlock(true);
    return { ...(confirmCache?.data ?? {}) };
  }

  /**
   * load()'s scan. With `confirmFromDisk`, each attempt also reads the
   * confirmation list from disk (loadConfirm), inside the same epoch check.
   */
  function scanUnderSeqlock(confirmFromDisk: boolean): void {
    const dir = getDirPath();

    // Seqlock retry: snapshot the epoch before scanning, scan, then re-read
    // the epoch. If a writer committed during the scan (or is mid-commit
    // when we start), the epochs will differ or the "before" read will be
    // odd — retry in either case. Bounded to MAX_LOAD_RETRIES so we never
    // spin indefinitely under heavy write contention.
    for (let attempt = 0; attempt <= MAX_LOAD_RETRIES; attempt++) {
      const before = readEpoch(dir);
      if (before % 2 !== 0) {
        // Writer is mid-commit. Back off briefly and retry. Backoffs only
        // fire on attempts 0..MAX_LOAD_RETRIES-1 (1ms, 2ms, 4ms with the
        // current MAX_LOAD_RETRIES=3); on the final attempt we log and
        // proceed with a best-effort scan rather than waiting again.
        if (attempt < MAX_LOAD_RETRIES) {
          Atomics.wait(_loadRetrySleep, 0, 0, 1 << attempt);
          continue;
        }
        debug(
          `Store epoch ${before} is odd after ${MAX_LOAD_RETRIES + 1} attempts — ` +
          `returning possibly-torn snapshot from ${dir}`
        );
      }
      scanAndSync();
      if (confirmFromDisk) {
        confirmCache = rereadSidecar<Record<string, true>>(path.join(dir, CONFIRM_FILE), 'confirm');
      }
      const after = readEpoch(dir);
      if (before === after) break;
      if (attempt === MAX_LOAD_RETRIES) {
        debug(
          `Store epoch changed ${before} -> ${after} across load scan after ` +
          `${MAX_LOAD_RETRIES + 1} attempts — returning possibly-torn snapshot from ${dir}`
        );
        break;
      }
      // Otherwise: loop and retry with a fresh scan. No backoff here —
      // unlike the odd-epoch case, an epoch *mismatch* means the writer
      // already committed (we read the post-commit even value as `after`).
      // Writes are sub-millisecond, so by the time we re-scan the writer
      // is almost certainly done; backing off would only add latency in
      // the common case without preventing further mismatches.
    }
  }

  /** The cached state as UnifiedData, in fresh objects a caller may mutate. */
  function snapshot(): UnifiedData {
    // Assemble the nested `entries` tree from the flat per-key cache.
    // #267: an entry and entries under it, both on disk, cannot both be in
    // the tree. The entry is, always: which one won used to be whichever the
    // cache listed last, so it depended on directory order and could flip
    // after a write. The rest are listed as `hidden`, and update() keeps
    // their files.
    const hidden = entriesUnderEntries(entryCache.keys());
    const flat: Record<string, CodexValue> = {};
    const meta: Record<string, number> = {};
    for (const [key, cached] of entryCache) {
      if (hidden.has(key)) continue;
      flat[key] = cached.wrapper.value;
      if (cached.wrapper.meta?.updated !== undefined) {
        meta[key] = cached.wrapper.meta.updated;
      }
    }
    const entries = expandFlatKeys(flat) as CodexData;

    // Defensive shallow copies: callers (e.g. setAlias) load the map, mutate
    // it in place, then call save with the mutated reference. Under the old
    // (non-mtime-cached) sidecar path, this was safe because every scanAndSync
    // reassigned `aliasesCache` to a fresh JSON.parse result — the caller's
    // mutated copy was no longer the cache. Now that we reuse the cache
    // across scans when mtime is unchanged, we have to hand out copies so
    // caller mutation doesn't silently pollute the cache (which would make
    // the dirty-check in save() return "no change" and skip the write).
    const result: UnifiedData = {
      entries,
      aliases: { ...(aliasesCache?.data ?? {}) },
      confirm: { ...(confirmCache?.data ?? {}) },
    };
    if (Object.keys(meta).length > 0) {
      result._meta = meta;
    }
    if (hidden.size > 0) result.hidden = [...hidden.keys()].sort();
    return result;
  }

  /**
   * Replace the whole store with `data`: every entry absent from it is
   * deleted, both sidecars become exactly its maps. For a caller whose new
   * state does not depend on the current one (import replace, reset). A
   * caller that read the store to compute `data` must use update() instead —
   * whatever another process wrote since that read is deleted here (#254).
   */
  function save(data: UnifiedData): void {
    update(() => data);
  }

  /**
   * Read-modify-write as one transaction under the store lock (#254).
   *
   * `fn` gets the store as it stands under the lock — rescanned, both
   * sidecars re-read from disk — in fresh objects it may mutate, and returns
   * the state to write (or null: write nothing). The write is the same diff
   * save() always did, against that same state, so what another process
   * wrote before the lock is in what `fn` sees and survives unless `fn`
   * itself removes it. Before this, every write loaded first, outside the
   * lock, and the full save deleted what was written in between.
   *
   * `fn` must be synchronous and must not touch this store: the lock is not
   * re-entrant (a nested write waits for it and fails), and the epoch is odd
   * (a nested load spins in its seqlock retry). If `fn` throws, nothing is
   * written and the epoch goes back to even.
   *
   * A failure of the store's own file operations is a StoreWriteError
   * (#271), naming the file; what `fn` throws is thrown as it is.
   */
  function update(fn: (current: UnifiedData) => UnifiedData | null): void {
    const progress: CommitProgress = { changed: false };
    try {
      commitUpdate(fn, progress);
    } catch (err) {
      dirMtimeMs = -1;   // the caches may no longer match the directory: rescan
      if (progress.fnFailure && progress.fnFailure.err === err) throw err;
      throw toStoreWriteError(err, !progress.changed);
    }
  }

  /** update()'s body. `progress` says whether `fn` threw and whether a file may have changed. */
  function commitUpdate(fn: (current: UnifiedData) => UnifiedData | null, progress: CommitProgress): void {
    const dir = getDirPath();
    assertNotTestCheckout(dir);
    ensureStoreDir(dir);
    // #305 L25: the store's README and .gitignore are seeded once the
    // commit is past every refusal (step 4), and a refused commit takes
    // back an `_epoch.json` it created: a refused command left all three
    // in a store that had none, which dirtied a cloned repository.
    let applying = false;

    // 0. Begin commit: bump epoch to the next odd value. Readers that
    //    observe an odd epoch loop in their seqlock retry until we finish.
    //    readEpoch() returns 0 if the file is missing, so the first save
    //    on a fresh store transitions 0 → 1 → 2. Ahead of the scan, so a
    //    reader that overlaps the scan retries. Every way out of the steps
    //    below writes the even value back (#262).
    withStoreLock(dir, () => underOddEpoch(dir, () => {
      // 1. The store as it stands, read under the lock. A full scan: the
      //    directory-mtime fast skip trusts a timestamp, and on a
      //    filesystem with coarse mtimes another process's write can
      //    share one with our last scan. Sidecars re-read from disk for
      //    the same reason (see rereadSidecar).
      dirMtimeMs = -1;
      scanAndSync();
      aliasesCache = rereadSidecar<Record<string, string>>(path.join(dir, ALIASES_FILE), 'aliases');
      confirmCache = rereadSidecar<Record<string, true>>(path.join(dir, CONFIRM_FILE), 'confirm');

      // 2. The caller's change, decided from that state.
      let data: UnifiedData | null;
      try {
        data = fn(snapshot());
      } catch (err) {
        progress.fnFailure = { err };
        throw err;
      }

      // Nothing to write: the epoch goes back to even, and the scan above
      // makes the directory token current.
      if (data === null) return;

      // 3. Compute deltas, from the new entries flattened to leaves.
      //    #267: an entry stored under another entry is not in the tree
      //    `fn` got (see snapshot), so it is absent from what `fn` returns
      //    whatever `fn` did. Its file is deleted only when the write
      //    removes it: by naming it, or a key above it, in `removed`, or by
      //    removing the entry it is hidden under (`rm ns.k` takes
      //    `ns.k.sub` with it). Every other write — an alias, a flag, a
      //    rename elsewhere — deleted it without a word.
      const newFlat = flattenObject(data.entries);
      const hidden = entriesUnderEntries(entryCache.keys());
      const removed = data.removed ?? [];
      const toDelete: string[] = [];
      for (const key of entryCache.keys()) {
        if (Object.hasOwn(newFlat, key)) continue;
        const under = hidden.get(key);
        if (under === undefined
          || !Object.hasOwn(newFlat, under)
          || removed.some(r => key === r || key.startsWith(`${r}.`))) toDelete.push(key);
      }
      // #305 L16/L17: a file this scan could not read goes only when the
      // write names it — `rm` of an invalid file, `data reset` — and never
      // a directory in an entry's place, which stays and is still reported.
      for (const key of data.removeUnreadable ?? []) {
        const only = data.removeUnreadableOnly;
        // #305 L17: the file the caller found invalid reads again (repaired
        // while `rm` waited): this write is not the one the caller decided,
        // and dropping the key's aliases would leave the entry without them.
        if (only !== undefined && entryCache.has(key)) {
          throw new StoreFileChangedError(`${displayPath(entryFilePath(dir, key))} was repaired while the command waited, and now reads: nothing was removed. Run the command again to remove the entry.`);
        }
        if (entryCache.has(key) || !isValidEntryKey(key)) continue;
        if (only !== undefined) {
          const u = unreadableEntries.get(key);
          if (u === undefined) continue;   // gone, or no longer the file the caller checked
          if (!only.includes(u.file.reason)) throw new StoreUnreadableError([u.file], 'write');
        }
        // One the scan recorded, or a symbolic link it skips (#159).
        const p = unreadableEntries.get(key)?.file.path ?? entryFilePath(dir, key);
        try {
          const st = fs.lstatSync(p);
          if (st.isDirectory()) continue;
          if (!unreadableEntries.has(key) && !st.isSymbolicLink()) continue;
        } catch {
          continue;   // gone already
        }
        toDelete.push(key);
      }
      const toWrite: [string, CodexValue, number | undefined][] = [];
      for (const [key, value] of Object.entries(newFlat)) {
        const current = entryCache.get(key);
        const newUpdated = data._meta?.[key];
        const unchanged =
          !!current &&
          valueEquals(current.wrapper.value, value) &&
          current.wrapper.meta?.updated === newUpdated;
        if (!unchanged) toWrite.push([key, value, newUpdated]);
      }
      // #305 F12: nor a key whose file name would not fit. A longer key
      // already stored is not written unless it changes, so it stays.
      for (const [key] of toWrite) {
        const tooLong = keyTooLong(key);
        if (tooLong) throw tooLong;
      }
      const aliasPath = path.join(dir, ALIASES_FILE);
      const confirmPath = path.join(dir, CONFIRM_FILE);
      // #305 L16: `data reset` replaces a sidecar that cannot be read. It
      // loaded as {}, so writing {} looked like no change: the reset said
      // the list was empty and left the broken file.
      // #215 step 3: `rvr resolve` replaces a conflicted file, and only the
      // one whose bytes it rebuilt both sides from. Checked from a fresh read
      // under the lock: a file changed since (resolved through git, merged
      // again, repaired) refuses the write, and nothing is written.
      const resolving = data.resolveConflict;
      if (resolving !== undefined) {
        const p = entryFilePath(dir, resolving.key);
        if (!toWrite.some(([k]) => k === resolving.key) || !holdsConflict(p, resolving.raw, raw => parseEntryWrapper(raw) === null)) {
          throw new StoreFileChangedError(resolveChangedMessage(p));
        }
      }
      const resolvingSidecar = data.resolveSidecar;
      if (resolvingSidecar !== undefined) {
        const p = path.join(dir, resolvingSidecar.kind === 'aliases' ? ALIASES_FILE : CONFIRM_FILE);
        if (!holdsConflict(p, resolvingSidecar.raw, () => readSidecar(p, resolvingSidecar.kind).unreadable?.reason === 'conflict')) {
          throw new StoreFileChangedError(resolveChangedMessage(p));
        }
      }
      // #305 F152: but not one its directory lists under another name. The
      // write goes through that name and leaves it (run on APFS), so the
      // reset said the list was empty and the file stayed as unreadable as
      // it was: refused below, with the rename that is its way out.
      const asksAliases = (data.replaceUnreadable ?? []).includes('aliases') || resolvingSidecar?.kind === 'aliases';
      const asksConfirm = (data.replaceUnreadable ?? []).includes('confirm') || resolvingSidecar?.kind === 'confirm';
      const replaceAliases = !!aliasesCache?.unreadable && aliasesCache.unreadable.reason !== 'name' && asksAliases;
      const replaceConfirm = !!confirmCache?.unreadable && confirmCache.unreadable.reason !== 'name' && asksConfirm;
      const rewriteAliases = replaceAliases || !aliasesCache || aliasesCache.mtimeMs === -1 || !shallowEquals(aliasesCache.data, data.aliases);
      const rewriteConfirm = replaceConfirm || !confirmCache || confirmCache.mtimeMs === -1 || !shallowEquals(confirmCache.data, data.confirm);
      // #305 F156, F157: a confirmation list or an alias map that is not on
      // the disk is made by this write, any write. Where git tracks one (a
      // checkout deleted it), or gives no answer inside a work tree, that is
      // refused: the new file would read as the store's own from then on,
      // with none of the tracked flags or names, and a write made without
      // it loses them another way (a rename moves no flag to the new name,
      // and the list, written back from git, flags the old one). So is a
      // change to one that git tracks a second path for (F155): the way
      // out of that state writes git's text over it. Asked of git only
      // here, where one is absent or changes. setOne writes one entry
      // file and neither of the two.
      const absent = [
        ...(!confirmCache || confirmCache.mtimeMs === -1 ? [CONFIRM_FILE] as const : []),
        ...(!aliasesCache || aliasesCache.mtimeMs === -1 ? [ALIASES_FILE] as const : []),
      ];
      const changing = [
        ...(rewriteConfirm && !absent.some(f => f === CONFIRM_FILE) ? [CONFIRM_FILE] as const : []),
        ...(rewriteAliases && !absent.some(f => f === ALIASES_FILE) ? [ALIASES_FILE] as const : []),
      ];
      const inGit = sidecarRefusal(dir, absent, changing);
      if (inGit !== undefined) throw inGit;

      // 3b. Refuse to replace a file that does not parse (#215). An
      //     unreadable entry is absent from entryCache, so a write to its key
      //     lands in toWrite looking like a new entry; an unreadable sidecar
      //     loaded as {}, so any change to it looks like a rewrite from
      //     empty. Either write would discard both sides of a git conflict.
      //     Decided from a fresh read of each target, not from the scan.
      //     All-or-nothing: checked before any delta is applied.
      const refused: UnreadableFile[] = [];
      for (const [key] of toWrite) {
        if (key === resolving?.key) continue;   // the conflict `resolve` read, checked above
        const broken = probeEntryFile(entryFilePath(dir, key), key);
        if (broken) refused.push(broken);
      }
      if ((rewriteAliases || asksAliases) && !replaceAliases) {
        const broken = readSidecar(aliasPath, 'aliases').unreadable;
        if (broken) refused.push(broken);
      }
      if ((rewriteConfirm || asksConfirm) && !replaceConfirm) {
        const broken = readSidecar(confirmPath, 'confirm').unreadable;
        if (broken) refused.push(broken);
      }
      if (refused.length > 0) throw new StoreUnreadableError(refused, 'write');

      // 3c. Nor a write to an ancestor or a descendant of an unreadable entry
      //     (#215). The store cannot see that entry, so `a.b.c` would land
      //     beside an unreadable `a.b` — a leaf and a subtree under one name
      //     — and once the file is resolved the next full save deletes one
      //     of them. setOne() sends every such write here: it detects the
      //     collision from the file names and returns false.
      for (const [key] of toWrite) {
        for (const u of unreadableEntries.values()) {
          if (u.file.key !== undefined && keysCollide(key, u.file.key)) throw nameCollisionError(key, u.file);
        }
      }

      // 3d. Nor a new key whose path opens another entry's file (#246) —
      //     copy, rename and import write through here. An entry this same
      //     save deletes is not in the way: the write lands in its file, and
      //     step 4 then leaves that file alone.
      const deleting = new Set(toDelete);
      // #305 L61 (#336 review F1): an entry whose file cannot be read is a
      // stored key too; its twin in another form would land beside it.
      let forms: Map<string, string[]> | undefined;
      for (const [key] of toWrite) {
        // A key whose own file is there, readable or not (`resolve` writes
        // over a conflicted one), lands in that file: no twin of anything.
        if (entryCache.has(key) || unreadableEntries.has(key)) continue;
        const twin = foldTwin(dir, key, entryCache.keys());
        if (twin !== undefined && !deleting.has(twin)) throw new KeyCollisionError({ kind: 'fold', key, existing: [twin] });
        // #305 L61: nor beside its twin in another Unicode form, which this
        // disk would keep as a second file.
        forms ??= foldIndex([
          ...entryCache.keys(),
          ...[...unreadableEntries.values()].flatMap(u => (u.file.key !== undefined ? [u.file.key] : [])),
        ]);
        const formed = formTwin(dir, key, forms);
        if (formed !== undefined && !deleting.has(formed)) throw new KeyCollisionError({ kind: 'form', key, existing: [formed] });
      }

      applying = true;
      ensureStoreSeeds(dir);

      // 4. Apply deltas, every write before any delete (#259). A write can
      //    fail (a name too long for the filesystem, a directory in the
      //    way, a file made immutable); a delete done before it is not
      //    undone, so a rename lost its source and kept only the keys it had
      //    written so far. Each atomicWriteFileSync is individually atomic;
      //    concurrent readers detect mid-commit state via the odd epoch we
      //    wrote in step 0 and retry their scan in load().
      //
      //    The confirmation list goes first when it gains flags, and last
      //    when it loses them: whichever write fails, nothing that was
      //    gated before or after this commit is ungated in between. A
      //    rename adds the new keys' flags — a renamed command must never
      //    exist on disk without its flag. A list that both gains and loses
      //    is written twice: the union first, the final list last.
      //
      //    When the commit deletes no file, that last write is still inside
      //    the undo: if it fails, the entries and the alias map it was
      //    written with are taken back (#268, #257). `set <key> <value>
      //    --no-confirm` and `set <key> --no-confirm -a <alias>` write a list
      //    that loses a flag, and left the value or the alias behind when the
      //    list could not be written. With deletes, it stays after them, as
      //    before: a delete is not undone, and the list goes last.
      const oldConfirm = confirmCache?.data ?? {};
      const unionConfirm = { ...oldConfirm, ...data.confirm };
      const confirmGains = rewriteConfirm && !shallowEquals(oldConfirm, unionConfirm);
      const confirmLoses = rewriteConfirm && !shallowEquals(unionConfirm, data.confirm);
      const finalConfirm = rewriteConfirm && (confirmLoses || !confirmGains);
      const finalConfirmUndoable = finalConfirm && toDelete.length === 0;
      // The alias map as it stood, to put back: undefined when there was no file.
      const priorAliases = aliasesCache && aliasesCache.mtimeMs !== -1 ? { ...aliasesCache.data } : undefined;
      const written: [string, EntryWrapper][] = [];
      // What each write replaced, to put back if a later one fails. Found by
      // the file the key's path opens, not by the key: on a filesystem that
      // folds names the write of `Deploy` lands in the file of a stored
      // `deploy`, and undoing it by unlinking that path deleted `deploy`.
      const replaced: (PriorFile | undefined)[] = [];
      // The cached keys by the file each opens, built the first time a write
      // lands in a file not cached under its own key: once per commit, not
      // once per such write (an import re-casing many keys).
      let cachedByFile: Map<string, string> | undefined;
      const priorOf = (key: string): PriorFile | undefined => {
        const filePath = entryFilePath(dir, key);
        const exact = entryCache.get(key);
        if (exact) return { path: filePath, content: serializeEntryWrapper(exact.wrapper) };
        const id = fileIdentity(filePath);
        if (id === undefined) return undefined;   // a new file: undone by removing it
        if (!cachedByFile) {
          cachedByFile = new Map();
          for (const other of entryCache.keys()) {
            const otherId = fileIdentity(entryFilePath(dir, other));
            if (otherId !== undefined && !cachedByFile.has(otherId)) cachedByFile.set(otherId, other);
          }
        }
        const other = cachedByFile.get(id);
        const cached = other !== undefined ? entryCache.get(other) : undefined;
        if (other !== undefined && cached) {
          return { path: entryFilePath(dir, other), content: serializeEntryWrapper(cached.wrapper) };
        }
        // A file the scan did not read: never through a symlink (#159, #283).
        // The scan skips a symlinked entry file, and reading it here took the
        // link target's bytes — `~/.aws/credentials` — which the undo then
        // wrote into the store as a regular file. The link itself is put back.
        try {
          if (fs.lstatSync(filePath).isSymbolicLink()) return { path: filePath, link: fs.readlinkSync(filePath) };
          return { path: filePath, content: readStoreFile(filePath) };
        } catch {
          return undefined;
        }
      };
      let confirmTouched = false;
      let aliasesTouched = false;
      try {
        if (confirmGains) {
          atomicWriteFileSync(confirmPath, serializeSidecar(unionConfirm));
          confirmTouched = true;
        }
        for (const [key, value, updated] of toWrite) {
          // Preserve `meta.created` from the existing wrapper if present; set it
          // to `updated` only on first write. Untracked entries (migrated without
          // a timestamp) stay bare — no `meta` block at all.
          // #215 step 3: a resolved conflict keeps the kept side's own.
          const existingCreated = entryCache.get(key)?.wrapper.meta?.created
            ?? (key === resolving?.key ? resolving.created : undefined);
          const wrapper: EntryWrapper = updated !== undefined
            ? { value, meta: { created: existingCreated ?? updated, updated } }
            : { value };
          const prior = priorOf(key);
          atomicWriteFileSync(entryFilePath(dir, key), serializeEntryWrapper(wrapper));
          written.push([key, wrapper]);
          replaced.push(prior);
        }
        if (rewriteAliases) {
          atomicWriteFileSync(aliasPath, serializeSidecar(data.aliases));
          aliasesTouched = true;
        }
        if (finalConfirmUndoable) atomicWriteFileSync(confirmPath, serializeSidecar(data.confirm));
      } catch (err) {
        // Put back what this commit wrote; delete nothing. Best effort: a
        // file that cannot be restored is left as written — and then the
        // confirmation list keeps the flags it gained, so that leftover is
        // gated too (a flag too many gates nothing that exists).
        // Last write first: two writes can land in one file (two spellings of
        // a key, folded), and the later one's prior state is the earlier
        // one's bytes. Undone in write order, the earlier write was taken
        // back first and then rewritten from the later one's copy.
        let undoFailed = false;
        let sidecarUndoFailed = false;
        for (let i = written.length - 1; i >= 0; i--) {
          const [key] = written[i];
          const prior = replaced[i];
          try {
            if (prior && 'link' in prior) restoreSymlink(prior.path, prior.link);
            else if (prior) atomicWriteFileSync(prior.path, prior.content);
            else fs.unlinkSync(entryFilePath(dir, key));
          } catch (undo) {
            undoFailed = true;
            debug(`Could not undo the write of ${key}: ${String(undo)}`);
          }
        }
        if (aliasesTouched) {
          try {
            if (priorAliases !== undefined) atomicWriteFileSync(aliasPath, serializeSidecar(priorAliases));
            else fs.unlinkSync(aliasPath);
          } catch (undo) {
            sidecarUndoFailed = true;
            debug(`Could not undo the alias map: ${String(undo)}`);
          }
        }
        if (confirmTouched && !undoFailed) {
          try {
            atomicWriteFileSync(confirmPath, serializeSidecar(oldConfirm));
          } catch (undo) {
            sidecarUndoFailed = true;
            debug(`Could not undo the confirmation list: ${String(undo)}`);
          }
        }
        // Every file put back: the store is as it was (#271's message says so).
        progress.changed = undoFailed || sidecarUndoFailed;
        throw err;
      }
      // #271: from here the message may not say "Nothing was written" —
      // unless this commit changed nothing yet, and then a failed delete
      // leaves the store as it was. A sidecar written where there was none,
      // with nothing in it, changes nothing: a missing one reads as empty.
      if (written.length > 0 || confirmTouched
        || (aliasesTouched && (replaceAliases || !shallowEquals(priorAliases ?? {}, data.aliases)))
        || (finalConfirmUndoable && (replaceConfirm || !shallowEquals(oldConfirm, data.confirm)))) progress.changed = true;
      for (const [key, wrapper] of written) {
        entryCache.set(key, { wrapper, mtimeMs: fs.statSync(entryFilePath(dir, key)).mtimeMs });
        unreadableEntries.delete(key);
      }
      // A deleted key whose path is the file a written key now holds — the
      // same name in another normalization, or another fold of it (3d) —
      // is not deleted: that would delete what was just written.
      const writtenFiles = toDelete.length > 0 ? new Set(written.map(([k]) => fileIdentity(entryFilePath(dir, k)))) : new Set<string | undefined>();
      writtenFiles.delete(undefined);
      // #271: a file that cannot be deleted (immutable, no permission) was
      // logged and skipped, and the command reported the entry removed. The
      // rest are still deleted; then the commit fails, naming the first, and
      // the list keeps any flag it would have lost after them (step 5): the
      // entry is still there, and a flag too many gates nothing that is gone.
      let deleteFailure: { err: unknown } | undefined;
      const notDeleted: string[] = [];
      for (const key of toDelete) {
        const filePath = entryFilePath(dir, key);
        if (!writtenFiles.has(fileIdentity(filePath))) {
          try {
            fs.unlinkSync(filePath);
            progress.changed = true;
          } catch (err) {
            if (!isENOENT(err)) {
              debug(`Failed to delete entry file for ${key}: ${String(err)}`);
              deleteFailure ??= { err };
              notDeleted.push(key);
              continue;   // still on disk: it stays cached
            }
          }
        }
        entryCache.delete(key);
        unreadableEntries.delete(key);
      }
      if (deleteFailure) {
        // #305 L21: the alias map went before the deletes, without the
        // aliases of every key this commit meant to delete. Put back each
        // one whose target is still on disk — a key that could not be
        // deleted, or a namespace above one — so only the aliases of what
        // is really gone are dropped.
        if (aliasesTouched && priorAliases !== undefined && notDeleted.length > 0) {
          const kept = { ...data.aliases };
          let restored = false;
          for (const [alias, target] of Object.entries(priorAliases)) {
            if (Object.hasOwn(kept, alias)) continue;
            if (notDeleted.some(k => k === target || k.startsWith(`${target}.`))) {
              kept[alias] = target;
              restored = true;
            }
          }
          if (restored) {
            try {
              atomicWriteFileSync(aliasPath, serializeSidecar(kept));
            } catch (undo) {
              debug(`Could not put back the aliases of entries still on disk: ${String(undo)}`);
            }
          }
        }
        // Neither sidecar cache can be trusted to match the disk now: re-read both.
        aliasesCache = null;
        confirmCache = null;
        throw deleteFailure.err;
      }

      // 5. Sidecar caches; the final confirmation list when it lost flags.
      //    After a write, pick up the new mtime from statSync so future
      //    scans can skip the re-read.
      if (rewriteAliases) {
        aliasesCache = { data: { ...data.aliases }, mtimeMs: fs.statSync(aliasPath).mtimeMs };
      }
      if (rewriteConfirm) {
        if (finalConfirm && !finalConfirmUndoable) {
          atomicWriteFileSync(confirmPath, serializeSidecar(data.confirm));
          // #305 L19: a list that changed is a change, even when every
          // delete before it found its file already gone.
          if (replaceConfirm || !shallowEquals(oldConfirm, data.confirm)) progress.changed = true;
        }
        confirmCache = { data: { ...data.confirm }, mtimeMs: fs.statSync(confirmPath).mtimeMs };
      }

      // 6. End commit: underOddEpoch bumps the epoch to the next even
      //    value. Any reader that snapshots the epoch from then on will see
      //    a stable, committed state.
    }, () => {
      // 7. Refresh the dir-mtime fast-skip token. Our own writes bumped the
      //    dir mtime, and without this the next load() always pays a full
      //    rescan. Safe here: scanAndSync ran under this lock (step 1) and
      //    every later mutation was ours, the even epoch included.
      refreshDirToken(dir);
    }, () => !applying));
  }

  /**
   * Read the store as it stands under its lock, and decide something from
   * it while the lock is still held (#259). For a transaction that writes
   * another store and has to read this one consistently with that write: a
   * rename reads the other store's confirmation list, and no flag can be set
   * there until the rename is done.
   *
   * Writes nothing, so the epoch stays even and readers are not held up.
   * `fn` gets the same fresh state update() hands its caller (full scan,
   * both sidecars re-read) and `unreadable()` is current while it runs. It
   * must be synchronous and must not write this store. It may update
   * another store: that is how two locks are held at once — see
   * updateUnderBothLocks in store.ts, the only caller, for the lock order.
   */
  function inspect<T>(fn: (current: UnifiedData) => T): T {
    const dir = getDirPath();
    let entered = false;
    const read = (): T => {
      entered = true;
      dirMtimeMs = -1;
      scanAndSync();
      aliasesCache = rereadSidecar<Record<string, string>>(path.join(dir, ALIASES_FILE), 'aliases');
      confirmCache = rereadSidecar<Record<string, true>>(path.join(dir, CONFIRM_FILE), 'confirm');
      return fn(snapshot());
    };
    // The lock file sits beside the store directory. Where even its parent
    // is missing, no store has ever been written here and there is nothing
    // to hold still: read the empty store without the lock. Where this
    // process may not write that directory (a project checked out
    // read-only, a data dir owned by another user) it can neither take the
    // lock nor clear a stale one, nor write this store: read it as it is,
    // as a reader does, without waiting on a lock it can never have.
    const lockDir = path.dirname(path.resolve(getStoreLockKey(dir)));
    if (!fs.existsSync(lockDir) || !isWritableDir(lockDir)) return read();
    try {
      return withStoreLock(dir, read);
    } catch (err) {
      // The same, found out only on trying: the lock file could not be
      // created. Only a failure to take the lock is retried this way,
      // never one from `fn`.
      if (entered || !isUnwritableError(err)) throw err;
      debug(`inspect(${dir}): no lock (${String(err)}), reading without it`);
      return read();
    }
  }

  /**
   * Refresh the dir-mtime fast-skip token after writes of our own. Only
   * after a scan under the lock: then every later change was ours, and the
   * caches are authoritative.
   */
  function refreshDirToken(dir: string): void {
    try {
      dirMtimeMs = fs.statSync(dir).mtimeMs;
    } catch {
      dirMtimeMs = -1;
    }
  }

  /**
   * Fast-path single-entry read. Bypasses scanAndSync entirely — one stat +
   * one read + one parse, regardless of how many other entries exist. Used by
   * `getEntryFast` in `store.ts` for the common leaf-key lookup case.
   *
   * Returns `undefined` on ENOENT (no entry, or `key` is a parent of multiple
   * stored leaves — the slow path via `load()` is required to materialize a
   * subtree). Throws StoreUnreadableError when the file exists but does not
   * parse (#215): that is not a miss, and reporting it as one is what sends a
   * caller off to write a fresh entry over a git conflict.
   */
  function getOne(key: string): CodexValue | undefined {
    if (!isValidEntryKey(key)) return undefined;
    const dir = getDirPath();
    let filePath: string;
    try {
      filePath = entryFilePath(dir, key);
    } catch {
      return undefined;
    }
    let raw: string;
    try {
      raw = readStoreFile(filePath);
    } catch (err) {
      if (!isENOENT(err)) {
        debug(`getOne(${key}) failed: ${String(err)}`);
      }
      // #305 F64, F3, F66: a file that is there and cannot be read — a
      // symbolic link, a directory, no read permission — is not a miss.
      const broken = unreadableEntryAt(filePath, key, err);
      if (broken) throw new StoreUnreadableError([broken], 'read');
      return undefined;
    }
    const wrapper = parseEntryWrapper(raw);
    if (!wrapper) {
      throw new StoreUnreadableError(
        [{ kind: 'entry', path: filePath, key, reason: classifyUnparseable(raw) }],
        'read',
      );
    }
    return wrapper.value;
  }

  /**
   * Fast-path single-entry write. Performs one cheap `readdirSync` for
   * collision detection, writes the wrapper file under the store lock, and
   * bumps the seqlock epoch — but skips the full `scanAndSync` that the
   * normal `save()` path performs.
   *
   * Returns `false` (without writing) if a collision is detected, comparing
   * keys case-insensitively:
   *   - **Parent-leaf collision:** any ancestor of `key` exists as a stored
   *     leaf (e.g. `key="a.b.c"` and `a.json` or `a.b.json` exists).
   *   - **Child collision:** any stored entry has `key + '.'` as a prefix
   *     (e.g. `key="a"` and `a.b.json` exists).
   *   - **Case collision:** a stored key differs from `key` only by case
   *     (#216) — the same file on a case-insensitive filesystem.
   *
   * In each case the caller (`storage.ts:setValue`) falls back to the slow
   * path, which loads the tree and refuses the write, naming the entries in
   * the way (#224). It used to restructure there, silently removing them.
   */
  function setOne(key: string, value: CodexValue, updated: number): boolean {
    const progress: CommitProgress = { changed: false };
    try {
      return writeOne(key, value, updated, progress);
    } catch (err) {
      // #271: a file operation the filesystem refused, named in one line.
      throw toStoreWriteError(err, !progress.changed);
    }
  }

  /** setOne()'s body. `progress.changed`: the entry file was written. */
  function writeOne(key: string, value: CodexValue, updated: number, progress: CommitProgress): boolean {
    if (!isValidEntryKey(key)) {
      throw new Error(`Invalid store key: ${jsonName(key)}`);
    }
    // #305 F12: a key whose file name would not fit, refused before anything is written.
    const tooLong = keyTooLong(key);
    if (tooLong) throw tooLong;
    const dir = getDirPath();
    assertNotTestCheckout(dir);
    ensureStoreDir(dir);

    return withStoreLock(dir, () => {
      // Whether the dir-mtime fast-skip token is current right now. Unlike
      // save(), this path never scans, so we may only refresh the token after
      // writing if it was already valid — refreshing a stale token would make
      // the next load() fast-skip past another process's earlier writes.
      let cacheWasCurrent = false;
      try {
        cacheWasCurrent = dirMtimeMs !== -1 && fs.statSync(dir).mtimeMs === dirMtimeMs;
      } catch { /* treat as stale */ }

      // Single readdir for collision detection. Cheap (one syscall) compared
      // to scanAndSync's per-entry stat + read.
      let dirEntries: string[];
      try {
        dirEntries = fs.readdirSync(dir);
      } catch (err) {
        if (isENOENT(err)) {
          dirEntries = [];
        } else {
          throw err;
        }
      }

      // Collision with another entry: an ancestor that is a leaf, an entry
      // under this key, or a key that differs only by case (#216 — one file
      // on a case-insensitive filesystem). Compared case-insensitively on
      // every filesystem. The caller falls back to the slow path, which
      // names the entries in the way and refuses (#224).
      const otherKeys = dirEntries.filter(isEntryFilename).map(keyFromFilename);
      if (collidesWithAny(key, otherKeys)) {
        return false;
      }
      // #246: a spelling the name check cannot see that opens another entry's
      // file. Refused here: the slow path compares names too, and its save()
      // would write the same file.
      if (!otherKeys.includes(key)) {
        const twin = foldTwin(dir, key, otherKeys);
        if (twin !== undefined) throw new KeyCollisionError({ kind: 'fold', key, existing: [twin] });
        // #305 L61: nor its twin in another Unicode form, kept as a second file.
        const formed = formTwin(dir, key, foldIndex(otherKeys));
        if (formed !== undefined) throw new KeyCollisionError({ kind: 'form', key, existing: [formed] });
      }

      // Read the existing entry before anything is touched: to preserve
      // `meta.created`, and to refuse the write when the file is there but
      // does not parse (#215) — replacing it would discard both sides of a
      // git conflict and reset `created`. Refusing here, ahead of the epoch
      // bump, leaves the store byte-for-byte as it was.
      const filePath = entryFilePath(dir, key);
      let existingCreated: number | undefined;
      let existingRaw: string | undefined;
      try {
        // #159: reject a symlinked existing entry file rather than reading
        // its target. The atomicWriteFileSync below renames a tmp file over
        // filePath, replacing the symlink with a real file, so the write
        // still lands safely inside the (verified real) store dir.
        existingRaw = readStoreFile(filePath);
      } catch (err) {
        if (!isENOENT(err)) {
          debug(`setOne(${key}) read-existing failed: ${String(err)}`);
        }
        // #305 F64: a file that is there and cannot be read (no permission,
        // a directory) is refused, not replaced: its value was lost. A
        // symbolic link is replaced, as above.
        const broken = isSymlink(filePath) ? undefined : unreadableEntryAt(filePath, key, err);
        if (broken) throw new StoreUnreadableError([broken], 'write');
      }
      if (existingRaw !== undefined) {
        const existing = parseEntryWrapper(existingRaw);
        if (!existing) {
          throw new StoreUnreadableError(
            [{ kind: 'entry', path: filePath, key, reason: classifyUnparseable(existingRaw) }],
            'write',
          );
        }
        existingCreated = existing.meta?.created;
      }

      // #305 L25: seeded past every refusal above, as update() does.
      ensureStoreSeeds(dir);

      // 0. Begin commit: bump epoch odd. Mirrors save()'s seqlock contract so
      //    concurrent readers see the in-progress state and retry their scan.
      //    6. End commit: underOddEpoch bumps it even on every way out, so a
      //    partially-failed write still leaves the seqlock in a stable state
      //    for readers (#262).
      underOddEpoch(dir, () => {
        const wrapper: EntryWrapper = {
          value,
          meta: { created: existingCreated ?? updated, updated },
        };
        atomicWriteFileSync(filePath, serializeEntryWrapper(wrapper));
        progress.changed = true;

        // Refresh the per-entry cache so a subsequent load() doesn't re-read
        // a file we just wrote ourselves.
        // The write went through, so the file parses: it was read fresh above.
        // Drop any record of it as unreadable left by an earlier scan (#215).
        unreadableEntries.delete(key);
        try {
          const mtimeMs = fs.statSync(filePath).mtimeMs;
          entryCache.set(key, { wrapper, mtimeMs });
        } catch (err) {
          debug(`setOne(${key}) post-write stat failed: ${String(err)}`);
        }
      });

      if (cacheWasCurrent) {
        try {
          dirMtimeMs = fs.statSync(dir).mtimeMs;
        } catch {
          dirMtimeMs = -1;
        }
      }

      return true;
    });
  }

  function storedKeys(): string[] {
    return [...entryCache.keys()];
  }

  /**
   * #305 L23: the key the last scan listed for the entry file `key`'s path
   * opens — `key` itself, or the spelling the store lists it under when a
   * filesystem that folds names (case, Unicode form) opens the same file.
   * `get` reads through the path, so it finds the entry under any such
   * spelling; a removal has to name the key as stored. Asked of the
   * filesystem by lstat identity, as foldTwin does. A stat per stored key,
   * only when `key` is not stored as typed.
   */
  function storedSpelling(key: string): string | undefined {
    if (entryCache.has(key)) return key;
    if (!isValidEntryKey(key)) return undefined;
    const dir = getDirPath();
    const id = fileIdentity(entryFilePath(dir, key));
    if (id === undefined) return undefined;
    for (const other of entryCache.keys()) {
      if (fileIdentity(entryFilePath(dir, other)) === id) return other;
    }
    return undefined;
  }

  /**
   * #305 L16: the paths named like an entry that the scan does not read — a
   * symbolic link (never followed, #159) or a directory at `<key>.json` —
   * which `data reset` removes (a link, never its target) or names (a
   * directory). One listing and an lstat per entry-named path.
   */
  function strayEntryPaths(): { key: string; path: string; directory: boolean }[] {
    const dir = getDirPath();
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const stray: { key: string; path: string; directory: boolean }[] = [];
    for (const name of names) {
      if (!isEntryFilename(name)) continue;
      const p = path.join(dir, name);
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink() || st.isDirectory()) stray.push({ key: keyFromFilename(name), path: p, directory: st.isDirectory() });
      } catch { /* gone */ }
    }
    return stray;
  }

  return { load, loadConfirm, save, update, inspect, storedKeys, storedSpelling, strayEntryPaths, clear, getOne, setOne, unreadable };
}

// ── Migration ──────────────────────────────────────────────────────────

/** Result of a migration attempt. */
export interface DirectoryMigrationResult {
  /**
   * - `no-op`: neither the old file nor the new directory exists (fresh install)
   * - `already-present`: the new directory already exists (nothing to do)
   * - `migrated`: successfully converted the old file to the new directory layout
   */
  status: 'no-op' | 'already-present' | 'migrated';
  entryCount: number;
  backupPath?: string;
}

/**
 * Migrate a unified-format store file to the file-per-entry directory layout.
 *
 * - If `newDirPath` already exists as a directory: no-op (returns `already-present`).
 *   If `oldFilePath` also exists alongside it, rename it to `.backup` as cleanup,
 *   unless `lingering` is `leave` (#305 F141: the global store's caller, which
 *   refuses a legacy file beside a store directory and renames none aside).
 * - If `oldFilePath` does not exist: no-op (returns `no-op`).
 * - Otherwise: read the unified file, write per-entry wrapper files and sidecars
 *   into `newDirPath`, then rename the old file to `<oldFilePath>.backup`.
 *
 * The migration preserves each entry's `_meta.updated` timestamp as
 * `meta.created` AND `meta.updated` in the new wrapper (see design decision #9
 * in the Phase 1 comment). Untracked entries (no `_meta` timestamp) migrate
 * with no `meta` block, preserving the `[untracked]` staleness label.
 *
 * Concurrency: wrapped in `withFileLock` using the same lock key as the
 * steady-state store (`<newDirPath>.lock`). This serializes concurrent
 * first-run migrations — the second process waits, then observes the new
 * directory and returns `already-present`. It also guarantees that a
 * migration never races a normal `save()` on the same store.
 *
 * The parent directory of `newDirPath` is guaranteed to exist before this
 * is called: for the global store, `getGlobalStore()` runs
 * `ensureDataDirectoryExists()` first; for the project store, the parent
 * is the project root which the user creates explicitly via `rvr init`.
 * If the parent is somehow missing, `withFileLock` will throw under the
 * v1.11 fail-closed semantics (set `RVR_DISABLE_LOCKING=1` for tests
 * that intentionally exercise the unlocked path).
 */
export function migrateFileToDirectory(
  oldFilePath: string,
  newDirPath: string,
  options: { lingering?: 'leave' } = {}
): DirectoryMigrationResult {
  // Every process asks this at startup, reads included. With the directory
  // in place and no old file there is nothing to migrate — the locked path
  // would answer the same — so don't wait on a lock another writer holds.
  if (!fs.existsSync(oldFilePath)) {
    try {
      if (fs.statSync(newDirPath).isDirectory()) return { status: 'already-present', entryCount: 0 };
    } catch { /* no directory yet: take the lock and look again */ }
  }
  assertNotTestCheckout(newDirPath);   // #274: the lock, the directory, the backup
  // #305 F11: with a legacy file there to migrate, wait as a store write
  // does. The default 31 ms gave up on a lock another process's migration
  // held (LockTimeoutError), and the caller ran with no project.
  return withFileLock(getStoreLockKey(newDirPath), () =>
    migrateFileToDirectoryLocked(oldFilePath, newDirPath, options.lingering === 'leave')
  , STORE_LOCK_WAIT_MS);
}

/**
 * Core migration body. Invoked from {@link migrateFileToDirectory} while
 * holding the store lock. Not exported — callers should always go through
 * the locked entry point.
 */
function migrateFileToDirectoryLocked(
  oldFilePath: string,
  newDirPath: string,
  leaveLingering: boolean
): DirectoryMigrationResult {
  // If the new directory already exists, it's authoritative. Clean up the
  // old file if it somehow lingers (e.g., aborted prior migration).
  if (fs.existsSync(newDirPath)) {
    try {
      const stat = fs.statSync(newDirPath);
      if (!stat.isDirectory()) {
        throw new Error(
          `Expected ${newDirPath} to be a directory, but found a file. ` +
          `Resolve this conflict manually before upgrading.`
        );
      }
    } catch (err) {
      if (!isENOENT(err)) throw err;
    }
    if (!leaveLingering && fs.existsSync(oldFilePath)) {
      try {
        fs.renameSync(oldFilePath, oldFilePath + '.backup');
        debug(`Cleaned up lingering ${oldFilePath} after previous migration`);
      } catch (err) {
        debug(`Failed to clean up ${oldFilePath}: ${String(err)}`);
      }
    }
    return { status: 'already-present', entryCount: 0 };
  }

  if (!fs.existsSync(oldFilePath)) {
    return { status: 'no-op', entryCount: 0 };
  }

  // Read and parse the old unified file.
  let parsed: Record<string, unknown>;
  try {
    const raw = readStoreFile(oldFilePath);
    parsed = (raw?.trim() ? JSON.parse(raw) : {}) as Record<string, unknown>;
  } catch (err) {
    // #305 F144: of a symbolic link this said "delete the file" too. A
    // unified file holds the confirmation flags; with the link deleted no
    // legacy file was left, or older ones that lack a flag it held, and an
    // entry it flagged ran. Said of "any" flags and of an entry "only they"
    // flag: the file is not read, and another list may flag the entry too.
    const advice = isSymlink(oldFilePath)
      ? 'Put a regular file that holds the store in its place. If it is deleted instead, any confirmation flags it holds go with it, and an entry that only they flag then runs unasked.'
      : 'Fix the JSON manually or delete the file before upgrading.';
    throw new Error(
      `Failed to parse old store file ${oldFilePath}: ${String(err)}. ${advice}`,
      { cause: err }
    );
  }

  const entries = (parsed.entries ?? {}) as CodexData;
  const aliases = (parsed.aliases ?? {}) as Record<string, string>;
  const confirm = (parsed.confirm ?? {}) as Record<string, true>;
  const meta = (parsed._meta ?? {}) as Record<string, number>;

  // Write to a sibling temporary directory first, then atomically rename it to
  // newDirPath. This ensures that a crash or power loss mid-migration never
  // leaves a partially-populated newDirPath that would be treated as authoritative
  // on the next run (the existsSync guard at the top would skip migration if it
  // found a partially-written newDirPath).
  //
  // #305 F147 (owner, 2026-12-09): a directory this migration makes, under a
  // name of its own, and no directory it finds is deleted. It was
  // `<newDirPath>.tmp`, cleared first as a failed attempt's leftover: a store
  // directory that had been moved aside to that name (`store.tmp`, or a
  // project's `.reverie.tmp`) was deleted with all in it, and nothing said.
  // What a migration that is killed leaves behind now stays where it is.
  const flat = flattenObject(entries);
  const tmpDirPath = fs.mkdtempSync(newDirPath + '.migrating-');

  // Write each entry as a wrapper file.
  let entryCount = 0;
  try {
    for (const [key, value] of Object.entries(flat)) {
      if (!isValidEntryKey(key)) {
        // #305 F107: a legacy file's key, spelled as F83 spells a name, in any output mode.
        const spelled = spelledName(key);
        debug(`Skipping entry with invalid key during migration: ${spelled === key ? `'${key}'` : spelled}`);
        continue;
      }
      const updated = meta[key];
      const wrapper: EntryWrapper = updated !== undefined
        ? { value, meta: { created: updated, updated } }
        : { value };  // untracked entries stay bare
      atomicWriteFileSync(entryFilePath(tmpDirPath, key), serializeEntryWrapper(wrapper));
      entryCount++;
    }

    // Write sidecars (even if empty — lets the store unambiguously report
    // "aliases: {}" vs "aliases: never-existed").
    atomicWriteFileSync(path.join(tmpDirPath, ALIASES_FILE), serializeSidecar(aliases));
    atomicWriteFileSync(path.join(tmpDirPath, CONFIRM_FILE), serializeSidecar(confirm));

    // Seed the epoch at 0 (stable/even). The first post-migration save()
    // will bump it to 1 → 2, and readers running concurrently with that
    // first save will correctly detect the in-progress commit.
    writeEpoch(tmpDirPath, 0);

    // Seed the hand-edit README and the per-clone .gitignore alongside the
    // data files, so the migrated directory matches a fresh store (#187).
    ensureStoreSeeds(tmpDirPath);

    // Atomic swap: rename the fully-written tmp directory to the final path.
    fs.renameSync(tmpDirPath, newDirPath);
  } catch (err) {
    // Clean up the incomplete tmp directory so the next run can retry.
    try { fs.rmSync(tmpDirPath, { recursive: true, force: true }); } catch { /* best-effort */ }
    throw err;
  }

  // Rename old file to .backup (idempotent if a prior .backup exists: overwrite it).
  const backupPath = oldFilePath + '.backup';
  try {
    if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
  } catch { /* best-effort */ }
  fs.renameSync(oldFilePath, backupPath);

  debug(`Migrated ${entryCount} entries from ${oldFilePath} to ${newDirPath}`);
  return { status: 'migrated', entryCount, backupPath };
}
