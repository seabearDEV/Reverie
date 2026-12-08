/**
 * The single files a data directory held before the store directory
 * (`store/`), and the rule their migration follows (#305 F129): all or
 * nothing. If one of them is there and cannot be read as a JSON object,
 * nothing is migrated, nothing is renamed aside and nothing is overwritten.
 *
 * The migration read each file as it came and took any failure for an empty
 * file. A FIFO's read waits for a writer, so every command that reaches the
 * global store hung. A `confirm.json` that was truncated, or a directory, was
 * migrated as a list with no flag and renamed aside, and every entry it
 * flagged then ran unasked, without a warning. A truncated `data.json` was
 * overwritten with an empty store before it was renamed.
 *
 * No store or paths imports: store.ts asks before its migration, the global
 * backup asks before it copies anything, and both name the data directory.
 */
import fs from 'fs';
import path from 'path';
import { isEntryFilename, isValidEntryKey, keyFromFilename, parseEntryWrapper } from './directoryStore';
import { jsonName } from './keyCollision';
import { REPLIES_DIR, parseReplyFilename } from './replies';

/** In the order the migration reads them. */
const LEGACY_FILES = ['data.json', 'entries.json', 'aliases.json', 'confirm.json'] as const;

/** A legacy file that is there and cannot be read as a JSON object, and what is wrong with it. */
export interface UnreadableLegacyFile {
  path: string;
  /** Completes "`<path>` …": `is not a regular file`, `is not valid JSON`. */
  why: string;
}

/** A migration that was tried and did not finish: the data directory, and what stopped it. */
export interface FailedLegacyMigration {
  dataDir: string;
  failure: unknown;
}

/** A legacy store beside a store directory that is no store: the data directory, that directory, and what is known of it. */
export interface EmptyStoreBesideLegacy {
  dataDir: string;
  emptyStore: string;
  /** The names in it that `rvr` does not seed: none is an entry, alias, flag or reply that can be read. */
  others?: string[];
  /** Why it could not be listed, when it could not. */
  unlisted?: string;
}

/**
 * The global store cannot be opened: the legacy store cannot be migrated, or
 * was not (#305 F138), and there is no store directory yet, or one that
 * holds nothing. Its message is the whole story, with the code IO on every surface (isStoreIoError). It
 * carries no `code` of its own: callers take an `E…` code for a write the
 * filesystem refused, and let another store stand in.
 */
export class LegacyMigrationRefusal extends Error {
  constructor(cause: UnreadableLegacyFile | FailedLegacyMigration | EmptyStoreBesideLegacy) {
    super('failure' in cause ? notMigratedMessage(cause) : 'emptyStore' in cause ? emptyStoreMessage(cause) : unreadableMessage(cause));
    this.name = 'LegacyMigrationRefusal';
  }
}

function unreadableMessage(file: UnreadableLegacyFile): string {
  // A file that holds the confirmation flags is never skipped, so "move it
  // away" is no way out for it: the list, and a `data.json`, which holds the
  // list of a unified store (and cannot say which layout it is when it does
  // not parse).
  const name = path.basename(file.path);
  const wayOut = name === 'confirm.json'
    ? 'Repair it, or put a confirm.json that holds every confirmation flag in its place. It is not skipped: migrated without its flags, every entry it flags would run unasked.'
    : name === 'data.json'
      ? 'Repair it, or put a data.json that holds the store in its place. It is not skipped: it holds the confirmation flags, and without them every entry they flag would run unasked.'
      : 'Repair it, or move it away and the legacy store is migrated without it.';
  return `The global store is not available: the legacy store file ${file.path} ${file.why}, so nothing was migrated, renamed or overwritten. ${wayOut}`;
}

function notMigratedMessage(failed: FailedLegacyMigration): string {
  const reason = failed.failure instanceof Error ? failed.failure.message : String(failed.failure);
  // What stopped it says what to do: a lock's own message says to try
  // again. This said so for every failure, and running the command again
  // clears no directory that takes no write and no key too long for a file
  // name (#305 F138, its review, E).
  return `The global store is not available: the legacy store in ${failed.dataDir} was not migrated, and nothing reads or writes an empty store in its place. What stopped it: ${reason}${/[.!?]$/.test(reason) ? '' : '.'} Each command tries the migration again: it goes through once what stopped it is gone.`;
}

function emptyStoreMessage(found: EmptyStoreBesideLegacy): string {
  const present = legacyFilesIn(found.dataDir);
  const legacy = `the legacy store beside it (${present.join(', ')} in ${found.dataDir}) was not migrated`;
  if (found.unlisted !== undefined) {
    return `The global store is not available: the store directory ${found.emptyStore} cannot be read (${found.unlisted}), and ${legacy}. Nothing was renamed or overwritten. Make ${found.emptyStore} a directory that can be read, or move it aside, and run the command again.`;
  }
  // What is in the directory that `rvr` did not put there is named, and is
  // moved aside, not removed: a `.git`, a file of the user's own.
  const holds = found.others ? ` that can be read (it holds ${listed(found.others)})` : '';
  const wayOut = found.others ? `Move ${found.emptyStore} aside, or remove it if nothing in it is wanted,` : `Remove ${found.emptyStore}`;
  // The review of #344 (D): with a legacy file that cannot be read, the next
  // command refuses again, for that file. This promised a migration.
  const unreadable = unreadableLegacyFile(found.dataDir);
  const then = unreadable === undefined
    ? 'the legacy store is then migrated, with its flags.'
    : `the legacy store is migrated, with its flags, once ${unreadable.path} can be read too (it ${unreadable.why}).`;
  return `The global store is not available: the store directory ${found.emptyStore} holds no entry, alias or flag${holds}, and ${legacy}. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. ${entriesAsideHint(found.dataDir, present)}${wayOut} and run the command again: ${then}`;
}

/** Up to five names, each quoted as a refusal quotes a name (jsonName), and how many more there are. */
function listed(names: readonly string[]): string {
  const shown = names.slice(0, 5).map(name => jsonName(name)).join(', ');
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

/** The files that hold a legacy store's entries. */
const ENTRY_FILES: readonly string[] = ['data.json', 'entries.json'];

/**
 * #305 F139: what to do first when the legacy files beside the empty store
 * directory are the lists alone and a file of entries was renamed aside. A
 * migration whose first stage failed left that (1.3.0, on a `data.json` that
 * holds entries only): `data.json.backup` is the only copy of the entries,
 * and the migration this message asks for would go on without them and
 * replace that file with its own. Empty when there is nothing to say.
 */
function entriesAsideHint(dataDir: string, present: readonly string[]): string {
  if (present.some(name => ENTRY_FILES.includes(name))) return '';
  const aside = ENTRY_FILES.map(name => `${name}.backup`).filter(name => fs.existsSync(path.join(dataDir, name)));
  if (aside.length === 0) return '';
  const [are, one] = aside.length > 1 ? ['are', 'one'] : ['is', 'it'];
  // Only `data.json.backup` is replaced: the second stage renames the unified file it migrated over it.
  const replaced = aside.includes('data.json.backup') ? ', and data.json.backup is replaced' : '';
  return `No data.json or entries.json is among them, and ${aside.join(' and ')} ${are} there: if ${one} holds the entries, a migration that did not finish renamed it aside, so rename it back (to its name without .backup) first. Otherwise the store is migrated with no entry${replaced}. `;
}

/** The legacy files that are there, whatever each is: a file, a directory, a link to nothing. */
function legacyFilesIn(dataDir: string): string[] {
  return LEGACY_FILES.filter(name => {
    try {
      fs.lstatSync(path.join(dataDir, name));
      return true;
    } catch {
      return false;
    }
  });
}

/** Is one of the legacy files there, whatever it is: a file, a directory, a link to nothing? */
export function hasLegacyFile(dataDir: string): boolean {
  return legacyFilesIn(dataDir).length > 0;
}

/** What a store directory is seeded with (directoryStore's ensureStoreSeeds and its epoch): none of it is the user's. */
const STORE_SEEDS: ReadonlySet<string> = new Set(['_README.md', '.gitignore', '_epoch.json']);
/** The alias map and the confirmation list, with what a value of each is. */
const STORE_LISTS: ReadonlyMap<string, (value: unknown) => boolean> = new Map<string, (value: unknown) => boolean>([
  ['_aliases.json', value => typeof value === 'string'],
  ['_confirm.json', value => value === true],
]);

/**
 * #305 F138: a legacy store beside a store directory that is no store, or
 * undefined. Beside a legacy file a directory is a store only when it holds
 * what a store reads: an entry, an alias, a flag or a reply.
 *
 * Such a directory was taken for the store, so the legacy files were renamed
 * aside unmigrated, and an entry only the legacy list flagged ran unasked.
 * The migration never leaves one: it writes both lists and every entry
 * before it puts the directory in place. A failed first write does (1.3.0
 * left a `_README.md`), and so do `mkdir` and `data reset`.
 *
 * The review of #344: this was "holds only what `rvr` seeds", and anything
 * else in the directory made it a store. With a `.DS_Store`, a write's
 * leftover `.tmp`, a `.git`, a file of the user's own, an entry file that
 * does not parse or a name in `_replies/` that is no reply, the entry still
 * ran; with a list that cannot be read every run asked, and ran once the
 * list was repaired, the legacy flags long renamed aside. So it is now what
 * the directory is shown to hold, and what it holds besides is named
 * (`others`), for the message to say "move it aside".
 *
 * A directory that cannot be listed (no permission; a regular file where it
 * goes) is refused too (`unlisted`): the first ended the command with a
 * runtime error, the legacy file renamed aside, and the entry ran once the
 * mode was restored; the second ended every command with an uncaught ENOTDIR.
 *
 * Undefined with no legacy file, with no store directory (the migration
 * makes one), and for what the migration's second stage leaves for a moment
 * (secondStageMidway, the review's C).
 */
export function noStoreBesideLegacy(dataDir: string, storeDir: string): EmptyStoreBesideLegacy | undefined {
  if (!hasLegacyFile(dataDir)) return undefined;
  let names: string[];
  try {
    names = fs.readdirSync(storeDir).sort();
  } catch (err) {
    if (isGone(err)) return undefined;
    return { dataDir, emptyStore: storeDir, unlisted: systemReason(err) };
  }
  const others: string[] = [];
  for (const name of names) {
    const held = heldAt(storeDir, name);
    if (held === 'store') return undefined;
    if (held === 'other') others.push(name);
  }
  // Looked at again, after the directory: a migration that was finishing
  // when this began has renamed its file aside by now, and there is no
  // legacy file left to refuse for.
  const present = legacyFilesIn(dataDir);
  if (present.length === 0) return undefined;
  if (others.length === 0 && secondStageMidway(dataDir, present)) return undefined;
  return others.length > 0 ? { dataDir, emptyStore: storeDir, others } : { dataDir, emptyStore: storeDir };
}

/**
 * What one name in a store directory is: `store` for an entry, an alias, a
 * flag or a reply that can be read; `nothing` for a seed, an empty list and
 * an empty reply directory; `other` for anything else, a list or an entry
 * file that cannot be read among them.
 */
function heldAt(storeDir: string, name: string): 'store' | 'nothing' | 'other' {
  if (STORE_SEEDS.has(name)) return 'nothing';
  const file = path.join(storeDir, name);
  try {
    // Looked at before it is read: a FIFO's read waits for a writer. A link is not followed, as the store follows none.
    const st = fs.lstatSync(file);
    if (name === REPLIES_DIR) {
      if (!st.isDirectory()) return 'other';
      const replies = fs.readdirSync(file);
      if (replies.some(reply => parseReplyFilename(reply) !== undefined && holdsJsonObject(path.join(file, reply)))) return 'store';
      return replies.length === 0 ? 'nothing' : 'other';
    }
    const isValue = STORE_LISTS.get(name);
    if (isValue !== undefined) {
      if (!st.isFile()) return 'other';
      const text = fs.readFileSync(file, 'utf8');
      if (!text.trim()) return 'nothing';
      const parsed: unknown = JSON.parse(text);
      if (!isPlainObject(parsed)) return 'other';
      const values = Object.values(parsed);
      if (values.some(isValue)) return 'store';
      return values.length === 0 ? 'nothing' : 'other';
    }
    if (isEntryFilename(name) && isValidEntryKey(keyFromFilename(name)) && st.isFile() && parseEntryWrapper(fs.readFileSync(file, 'utf8')) !== null) return 'store';
    return 'other';
  } catch {
    return 'other';
  }
}

/** Is `file` a regular file that holds a JSON object? */
function holdsJsonObject(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile() && isPlainObject(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return false;
  }
}

/**
 * The review of #344 (C): is this what the migration's second stage leaves
 * for a moment? It puts the store directory in place and then renames the
 * unified `data.json` aside. On a legacy store with no entry, alias or flag
 * the directory holds nothing, so a command arriving between the two was
 * refused (26 of 1,200 concurrent reads). There is nothing in that file to
 * lose or to ask for, and letting the command through does what the
 * migrating command is about to do.
 *
 * Only that state: `data.json` the one legacy file, a unified file whose
 * sections are empty, and no `data.json.backup` for the rename to replace.
 * This was "a legacy store that holds nothing", whatever its files (the
 * confirmation pass on that round): with two empty lists beside the
 * directory and the entries renamed aside as `data.json.backup` (what
 * 1.3.0's failed first stage left, F139), the command went on, unified the
 * lists into an empty `data.json`, and the second stage renamed it over
 * `data.json.backup`, the only copy of the entries. A read did it.
 */
function secondStageMidway(dataDir: string, present: readonly string[]): boolean {
  if (present.length !== 1 || present[0] !== 'data.json') return false;
  const file = path.join(dataDir, 'data.json');
  try {
    // Looked at before it is read: a FIFO's read waits for a writer.
    if (!fs.statSync(file).isFile()) return false;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.entries)) return false;
    const empty = ['entries', 'aliases', 'confirm'].every(section => {
      const held = parsed[section];
      return held === undefined || (isPlainObject(held) && Object.keys(held).length === 0);
    });
    if (!empty) return false;
  } catch (err) {
    // Gone since it was listed: the rename aside has just happened.
    return isGone(err);
  }
  try {
    // lstat: a link named data.json.backup that leads nowhere is there too.
    fs.lstatSync(`${file}.backup`);
  } catch (err) {
    return isGone(err);
  }
  // A backup is there. It is the one this migration has just made when
  // `data.json` is gone by now; with both there, the rename would replace it.
  try {
    fs.lstatSync(file);
    return false;
  } catch (err) {
    return isGone(err);
  }
}

/**
 * The first legacy file in `dataDir` that is there and cannot be read as a
 * JSON object: not a regular file (a FIFO, a socket, a directory), no read
 * permission, invalid JSON, JSON that is not an object, or a unified
 * `data.json` with a section that is not one. Undefined when each one that
 * is there reads. An empty file is an empty object, as before.
 * A symbolic link is followed, as before (the data directory is the user's
 * own); one that leads to no file is there and cannot be read.
 */
export function unreadableLegacyFile(dataDir: string): UnreadableLegacyFile | undefined {
  for (const name of LEGACY_FILES) {
    const file = path.join(dataDir, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch (err) {
      // A symbolic link that leads nowhere is there, and holds nothing to
      // read. It was taken for no file, as `fs.existsSync` answers it: a
      // `confirm.json` link whose target was gone migrated the store with no
      // flag, and every entry the list flagged ran unasked.
      if (isSymbolicLink(file)) return { path: file, why: leadsNowhere(err) ? 'is a symbolic link that leads to no file' : `is a symbolic link that cannot be followed (${systemReason(err)})` };
      continue;   // nothing at the path
    }
    // Looked at before it is read: a FIFO's read waits for a writer.
    if (!st.isFile()) return { path: file, why: 'is not a regular file' };
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      // Gone since the stat: another command's migration has renamed it
      // aside, and it is no more there than one that never was (#305 F138,
      // its review, D: one of several commands at once on a healthy legacy
      // store failed on it). A link whose target went is still there.
      if (isGone(err) && !isSymbolicLink(file)) continue;
      return { path: file, why: `cannot be read (${systemReason(err)})` };
    }
    if (!text.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { path: file, why: 'is not valid JSON' };
    }
    if (!isPlainObject(parsed)) return { path: file, why: 'does not hold a JSON object' };
    if (name === 'data.json') {
      const section = brokenSection(parsed);
      if (section !== undefined) return { path: file, why: `holds ${section === 'entries' ? 'an' : 'a'} "${section}" section that is not a JSON object` };
    }
  }
  return undefined;
}

/**
 * The first section of a unified `data.json` that is there and is not a JSON
 * object. Its `confirm` as a number or as null was migrated as a list with
 * no flag, and every entry the file flagged ran unasked; an array or a
 * string became a list the store refuses. A section that is absent is an
 * empty one, as before.
 *
 * Only a file the migration reads as unified has sections, by the
 * migration's own test: an `entries` member that is an object (an array and
 * null are objects to `typeof`, and it took them for one). Without it the
 * whole file is the entries, from before the rename: `aliases`, `confirm`
 * and a scalar `entries` are then entries of those names, and the flags come
 * from `confirm.json`, which is looked at on its own.
 */
function brokenSection(data: Record<string, unknown>): string | undefined {
  if (!('entries' in data) || typeof data.entries !== 'object') return undefined;
  return ['entries', 'aliases', 'confirm'].find(section => section in data && !isPlainObject(data[section]));
}

function isSymbolicLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** A stat that found nothing at the end of the link: no target, a target under a file, or a link to itself. */
function leadsNowhere(err: unknown): boolean {
  const code = !!err && typeof err === 'object' && 'code' in err ? err.code : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

function isGone(err: unknown): boolean {
  return !!err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * What a process says once, beside a store directory: the store is read as
 * it is. No legacy file is migrated into a store that exists (one that reads
 * is renamed aside), so nothing is missed; here the files are left as they
 * are, and moving the file away is what ends the warning.
 */
export function legacyFileWarning(file: UnreadableLegacyFile, storeDir: string): string {
  return `the legacy store file ${file.path} ${file.why}. The store in ${storeDir} is read as it is: nothing is migrated into a store that exists, and no legacy file was renamed or overwritten. Move the file away to end this warning.`;
}

/** `permission denied, EACCES` from `EACCES: permission denied, open '<path>'`. */
function systemReason(err: unknown): string {
  const code = !!err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  const message = err instanceof Error ? err.message : String(err);
  const reason = message.replace(/^E[A-Z0-9]+: /, '').split(', ')[0];
  return code !== undefined ? `${reason}, ${code}` : reason;
}
