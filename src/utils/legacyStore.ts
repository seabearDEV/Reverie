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

/** A legacy store beside a store directory that holds nothing: the data directory, and that directory. */
export interface EmptyStoreBesideLegacy {
  dataDir: string;
  emptyStore: string;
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
  const files = present.join(', ');
  return `The global store is not available: the store directory ${found.emptyStore} holds no entry, alias or flag, and the legacy store beside it (${files} in ${found.dataDir}) was not migrated. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. ${entriesAsideHint(found.dataDir, present)}Remove ${found.emptyStore} and run the command again: the legacy store is then migrated, with its flags.`;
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
  return `No data.json or entries.json is among them, and ${aside.join(' and ')} ${are} there: if ${one} holds the entries, a migration that did not finish renamed it aside, so rename it back (to its name without .backup) first. Otherwise the store is migrated with no entry, and that file is replaced. `;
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
/** The alias map and the confirmation list: nothing, while each is an empty object. */
const STORE_LISTS: ReadonlySet<string> = new Set(['_aliases.json', '_confirm.json']);
const STORE_REPLIES = '_replies';

/**
 * #305 F138: does the store directory hold no entry, alias, flag or reply?
 * True for an empty directory, and for one that holds only its seeds, empty
 * lists and an empty reply directory: what a failed first write leaves
 * (1.3.0 left a `_README.md`), what `mkdir` makes, and what a store emptied
 * by `data reset` is.
 *
 * Beside a legacy file such a directory is no store that was migrated: the
 * migration writes both lists and every entry before it puts the directory
 * in place. It was taken for one, so the legacy files were renamed aside
 * unmigrated, and an entry only the legacy list flagged ran unasked.
 *
 * False for no directory, for one that cannot be listed, and for anything
 * else in it (an entry file, a list that holds something or cannot be read,
 * a name this does not know): that is a store, read as it is.
 */
export function storeDirHoldsNothing(storeDir: string): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(storeDir);
  } catch {
    return false;
  }
  return names.every(name => {
    if (STORE_SEEDS.has(name)) return true;
    const file = path.join(storeDir, name);
    try {
      if (name === STORE_REPLIES) return fs.lstatSync(file).isDirectory() && fs.readdirSync(file).length === 0;
      if (!STORE_LISTS.has(name)) return false;
      // Looked at before it is read: a FIFO's read waits for a writer.
      if (!fs.lstatSync(file).isFile()) return false;
      const text = fs.readFileSync(file, 'utf8');
      if (!text.trim()) return true;
      const parsed: unknown = JSON.parse(text);
      return isPlainObject(parsed) && Object.keys(parsed).length === 0;
    } catch {
      return false;
    }
  });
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
