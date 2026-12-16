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
import { isDeepStrictEqual } from 'util';
import { getStoreLockKey, isEntryFilename, isValidEntryKey, keyFromFilename, parseEntryWrapper } from './directoryStore';
import { STORE_LOCK_WAIT_MS, withFileLock } from './fileLock';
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

/** Something else, a file say, at the store directory's path, with no legacy file beside it. */
export interface NoStoreDirectory {
  notADirectory: string;
}

/**
 * #305 F141: legacy files beside something at the store directory's path.
 * `present` is the one listing of them, made with the store's lock held: the
 * refusal names these, and lists nothing again. The rest says what the
 * directory is shown to hold, which only picks the advice.
 */
export interface LegacyBesideStore {
  dataDir: string;
  storeDir: string;
  present: string[];
  /** It holds an entry, an alias, a flag or a reply that can be read. */
  store?: true;
  /** The names in it that `rvr` does not seed, when none is an entry, alias, flag or reply that can be read. */
  others?: string[];
  /** Why it could not be listed, when it could not. */
  unlisted?: string;
  /** What kept the store's lock from being taken, when it was not: nothing was looked at under it. */
  lock?: Error;
  /**
   * Asked once this process has run its migration stages (legacyStagesRun):
   * the refusal then says nothing of what was renamed, since a stage may
   * have renamed a file aside before the directory was there.
   */
  after?: true;
}

/**
 * The global store cannot be opened: the legacy store cannot be migrated, or
 * was not (#305 F138), or it stands beside a store directory (F141). Its
 * message is the whole story, with the code IO on every surface (isStoreIoError). It
 * carries no `code` of its own: callers take an `E…` code for a write the
 * filesystem refused, and let another store stand in.
 */
export class LegacyMigrationRefusal extends Error {
  constructor(cause: UnreadableLegacyFile | FailedLegacyMigration | LegacyBesideStore | NoStoreDirectory) {
    super('notADirectory' in cause ? `The global store is not available: ${cause.notADirectory} is not a directory, and the store is one. Nothing was written. Move it away, and run the command again.` : 'failure' in cause ? notMigratedMessage(cause) : 'storeDir' in cause ? besideStoreMessage(cause) : unreadableMessage(cause));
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
  // Each way out leads to a migration, and so to what it replaces.
  return `The global store is not available: the legacy store file ${file.path} ${file.why}, so nothing was migrated, renamed or overwritten. ${wayOut}${backupsOfAnyMigration(path.dirname(file.path))}`;
}

function notMigratedMessage(failed: FailedLegacyMigration): string {
  const reason = failed.failure instanceof Error ? failed.failure.message : String(failed.failure);
  // What stopped it says what to do: a lock's own message says to try
  // again. This said so for every failure, and running the command again
  // clears no directory that takes no write and no key too long for a file
  // name (#305 F138, its review, E).
  return `The global store is not available: the legacy store in ${failed.dataDir} was not migrated, and nothing reads or writes an empty store in its place. What stopped it: ${reason}${/[.!?]$/.test(reason) ? '' : '.'} Each command tries the migration again: it goes through once what stopped it is gone.${backupsOfAnyMigration(failed.dataDir)}`;
}

/**
 * #305 F141: what to do about legacy files beside a store directory. Nothing
 * here is done by `rvr`: it migrates nothing into a directory that exists,
 * and renames no legacy file aside beside one.
 *
 * No sentence names a directory to remove unless it was shown to hold no
 * entry, alias, flag or reply, with the store's lock held when the legacy
 * files were listed: a command that met a migration between its last two
 * renames was told to remove what was the live store a moment later (the
 * confirmation pass on #344's third round, W4).
 */
function besideStoreMessage(found: LegacyBesideStore): string {
  const { dataDir, storeDir, present } = found;
  const files = `${present.join(', ')} in ${dataDir}`;
  const untouched = found.after ? 'No legacy file is renamed aside beside a store directory.' : 'Nothing was renamed or overwritten.';
  const rule = `Nothing is migrated into a store directory that exists, and ${found.after ? 'no legacy file is renamed aside beside one' : 'nothing was renamed or overwritten'}.`;
  if (found.lock !== undefined) {
    // Nothing to move or remove is named: a migration may hold the lock, and
    // the directory is then the store a moment later. One killed there
    // leaves its lock for ten seconds, which the lock's own message says.
    const reason = found.lock.message;
    return `The global store is not available: legacy store files (${files}) are beside the store directory ${storeDir}, and the store's lock could not be taken, so it is not known whether a migration is finishing there. What stopped it: ${reason}${/[.!?]$/.test(reason) ? '' : '.'} ${untouched}`;
  }
  const legacy = `the legacy store beside it (${files}) was not migrated`;
  const aside = entriesAside(dataDir, present);
  const replaces = backupsReplaced(dataDir, present);
  // #305 F146 (owner, 2026-12-09): each sentence that offers moving the
  // directory aside says what that costs. Moved aside, the flags a store
  // held were gone, and a project's entry that only its list flagged ran,
  // with nothing said of it. Said of "what only it holds": a directory that
  // cannot be listed, or one with a list that cannot be read, may hold some.
  // The same words in each (the pass on the fourth round, H3).
  const cost = ` What only ${storeDir} holds (an entry, an alias, a flag) is not in the migrated store.`;
  if (found.unlisted !== undefined) {
    // O1 of that pass: this said nothing of a `data.json.backup` that holds
    // the entries, and with the directory moved aside the migration replaced it.
    return `The global store is not available: the store directory ${storeDir} cannot be read (${found.unlisted}), and ${legacy}. ${untouched} ${aside.hint}Make ${storeDir} a directory that can be read, or move it aside, and run the command again. Moved aside, what only it holds (an entry, an alias, a flag) is not in the migrated store.${replaces}`;
  }
  const then = thenMigrated(dataDir, present, aside.back);
  if (found.store) {
    // The review of #346 (1): this said that after a migration stopped
    // before its last step "the directory then holds everything that file
    // holds", of any unified `data.json` beside any store. Nothing compares
    // the two, and where the file had been put beside a store of the user's
    // the entry its list flags ran once the file was moved out. It says
    // what moving the files out costs, which is true either way.
    const keep = `To keep the store that is in ${storeDir}, move ${series(present)} out of ${dataDir} and run the command again: the store is then read as it is, and what only ${present.length > 1 ? 'those files hold' : 'that file holds'} (an entry, an alias, a flag) is not in it.`;
    // The same review (2): with the lists alone there is no legacy store to
    // keep in the directory's place unless a file of entries was renamed
    // aside. Moving the directory aside was offered all the same, and with a
    // unified `data.json.backup` renamed back first it came round to this
    // refusal again.
    const instead = present.some(name => ENTRY_FILES.includes(name))
      ? `To keep the legacy store instead, move ${storeDir} aside and run the command again: ${then}${cost}${replaces}`
      : aside.back
        ? `To keep the legacy store instead: ${aside.hint}Then move ${storeDir} aside and run the command again: ${then}${cost}${replaces}`
        : 'No data.json or entries.json is among them, so there is no legacy store to keep instead.';
    return `The global store is not available: the store directory ${storeDir} holds a store, and ${legacy}. ${rule} ${keep} ${instead}`;
  }
  // What is in the directory that `rvr` did not put there is named, and is
  // moved aside, not removed: a `.git`, a file of the user's own.
  const holds = found.others ? ` that can be read (it holds ${listed(found.others)})` : '';
  const wayOut = found.others ? `Move ${storeDir} aside, or remove it if nothing in it is wanted,` : `Remove ${storeDir}`;
  return `The global store is not available: the store directory ${storeDir} holds no entry, alias or flag${holds}, and ${legacy}. ${rule} ${aside.hint}${wayOut} and run the command again: ${then}${found.others ? cost : ''}${replaces}`;
}

/**
 * What the migration a refusal asks for replaces, said after the way out
 * that leads to it; empty when it replaces nothing (owner, 2026-12-09).
 * Every refusal that leads to a migration says it: beside a store
 * directory, of a legacy file that cannot be read, and of a migration that
 * was stopped (a `data.json` that is a link, with the three older files
 * beside it: "delete the file" is followed by a migration of those three,
 * which replaced the backup of each). The one that names no way out does
 * not: beside a store directory whose lock could not be taken.
 *
 * Each stage renames what it migrated to its name with `.backup`, over a
 * file of that name: the first `entries.json`, `aliases.json` and
 * `confirm.json`, the second the unified `data.json`. The refusal named
 * `data.json.backup` alone, and only where the lists stand alone
 * (entriesAside). With a stray `confirm.json` beside an emptied store
 * directory and the backups of a finished migration, the message followed
 * to the end replaced `confirm.json.backup` without a word of it; with a
 * `data.json` or an `entries.json` there it said nothing of
 * `data.json.backup` either.
 *
 * Named: the `.backup` of each legacy file that is there, and
 * `data.json.backup` wherever a file of entries is (where none is,
 * entriesAside has spoken of it). A file the migration leaves out is named
 * too: of a unified `data.json` and older files that hold the same, the
 * older ones are renamed aside all the same (store.ts,
 * renameAsideWhatUnifiedHolds), and a backup named that is not replaced
 * costs a move, where one replaced unnamed is gone.
 */
function backupsReplaced(dataDir: string, present: readonly string[]): string {
  const names = LEGACY_FILES
    .filter(name => name === 'data.json' ? present.some(file => ENTRY_FILES.includes(file)) : present.includes(name))
    .map(name => `${name}.backup`)
    .filter(name => isThere(path.join(dataDir, name)));
  if (names.length === 0) return '';
  return ` A migration renames each legacy file it takes to its name with .backup, and replaces a file that has that name: move ${series(names)} out of ${dataDir} first if ${names.length > 1 ? 'they are' : 'it is'} wanted.`;
}

/**
 * backupsReplaced for a refusal in which entriesAside does not speak: of a
 * legacy file that cannot be read, and of a migration that was stopped.
 * `data.json.backup` is named there whichever legacy files are: every
 * migration ends by renaming the unified file over it, one of the lists
 * alone too (an `aliases.json` that does not parse beside a `confirm.json`,
 * moved away as the refusal says: the migration of the flags replaced
 * `data.json.backup`, and it was not named).
 */
function backupsOfAnyMigration(dataDir: string): string {
  const present = legacyFilesIn(dataDir);
  return backupsReplaced(dataDir, present.length > 0 ? ['data.json', ...present] : present);
}

/** Is anything at `file`: a file, a directory, a link to nothing? */
function isThere(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * How a refusal that asks for the directory to be moved ends: what the next
 * command does with the legacy files.
 *
 * The review of #344 (D): with a legacy file that cannot be read, the next
 * command refuses again, for that file. This promised a migration.
 * O2 of the pass on #344's third round: so it does for a unified `data.json`
 * that is a symbolic link, whose target reads or not: the second stage reads
 * no store file through a link. One that holds entries only is rewritten in
 * place by the first stage, as a file.
 * The review of #346 (5): it promised "with its flags" of files that hold
 * none, and of every file where one is left out. With a `data.json` and an
 * `entries.json` the first stage takes the first; a unified `data.json` is
 * migrated alone. What is left out is named, and no flag is promised where
 * no file there holds one.
 */
function thenMigrated(dataDir: string, present: readonly string[], hinted = false): string {
  const unified = path.join(dataDir, 'data.json');
  if (isSymbolicLink(unified) && !holdsEntriesOnly(unified)) {
    return `the legacy store is migrated, with its flags, once ${unified} is a regular file that holds the store (it is a symbolic link, and a unified store file is not read through one).`;
  }
  const unreadable = unreadableLegacyFile(dataDir);
  // After the rename-back hint this says nothing of flags: the hint has
  // given the rule, and whose they are depends on what the file renamed
  // back holds (G1). And it promises no migration outright: a file named
  // there to rename back may not read, and the next command then says so.
  if (hinted) {
    return unreadable !== undefined
      ? `the legacy store is migrated once each of its files can be read (${unreadable.path} ${unreadable.why}).`
      : 'the legacy store is then migrated, if each of its files can be read.';
  }
  const alone = present.includes('data.json') && !holdsEntriesOnly(unified);
  if (unreadable !== undefined) return `the legacy store is migrated${alone || present.includes('confirm.json') ? ', with its flags,' : ''} once ${unreadable.path} can be read too (it ${unreadable.why}).`;
  const left = present.filter(name => name !== 'data.json' && (alone || (name === 'entries.json' && present.includes('data.json'))));
  const flags = alone || present.includes('confirm.json')
    ? 'with its flags'
    : `with no flag: there is no confirm.json${fs.existsSync(path.join(dataDir, 'confirm.json.backup')) ? ' (confirm.json.backup is there)' : ''}`;
  if (left.length === 0) return `the legacy store is then migrated, ${flags}.`;
  return `${alone ? 'data.json' : 'the legacy store'} is then migrated, ${flags}, and nothing is taken from ${series(left)}.`;
}

/** Does `file`, followed if it is a link, read as a JSON object that the first stage takes for entries alone (no `entries` section)? */
function holdsEntriesOnly(file: string): boolean {
  const data = jsonObjectIn(file);
  return data !== undefined && !isUnified(data);
}

/** The unified store that `file` holds, followed if it is a link; undefined for anything else. */
function unifiedIn(file: string): Record<string, unknown> | undefined {
  const data = jsonObjectIn(file);
  return data !== undefined && isUnified(data) ? data : undefined;
}

/** As the first stage tells a unified file from one of entries only (store.ts, migrateToUnifiedFileLocked). */
function isUnified(data: Record<string, unknown>): boolean {
  return 'entries' in data && typeof data.entries === 'object';
}

/**
 * The JSON object a regular file holds; undefined for anything else. No FIFO
 * is opened. An empty file holds an empty object, as the first stage reads
 * it (the review of #346, 8: a `data.json` link to one got the link's tail).
 */
function jsonObjectIn(file: string): Record<string, unknown> | undefined {
  try {
    if (!fs.statSync(file).isFile()) return undefined;
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return {};
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** `a`, `a and b`, `a, b and c`. */
function series(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Up to five names, each quoted as a refusal quotes a name (jsonName), and how many more there are. */
function listed(names: readonly string[]): string {
  const shown = names.slice(0, 5).map(name => jsonName(name)).join(', ');
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

/** The files that hold a legacy store's entries. */
const ENTRY_FILES: readonly string[] = ['data.json', 'entries.json'];

/**
 * #305 F139: what to do first when the legacy files beside the store
 * directory are the lists alone and a file of entries was renamed aside. A
 * migration whose first stage failed left that (1.3.0, on a `data.json` that
 * holds entries only): `data.json.backup` is the only copy of the entries,
 * and the migration this message asks for would go on without them and
 * replace that file with its own. `hint` is empty when there is nothing to
 * say; `back` says whether it names a file to rename back.
 *
 * The review of #346 (2): a `data.json.backup` that holds a unified store is
 * what every finished migration leaves, and it was named as one to rename
 * back. Renamed back it is migrated alone, the lists are refused beside the
 * store it makes, and the same hint was given again. It is no file of
 * entries to rename back; that the migration replaces it is still said.
 *
 * The pass on that round (D2): nor is the `entries.json.backup` beside it
 * that holds what its entries hold. A finished migration of the three files
 * leaves both, and "a migration that did not finish renamed it aside" was
 * said of every one: renamed back beside a stray `confirm.json`, the entries
 * were migrated with that list's flags alone, and an entry the store had
 * flagged ran. (D3): where `entries.json.backup` is the file to rename back
 * and a `data.json.backup` is there too, the migration replaces the second
 * whether the first is renamed back or not, and that was said of the
 * "otherwise" alone: renamed back as told, what only the unified backup
 * held was nowhere.
 *
 * The pass on the second round (E1, and F145 for the same words on main):
 * the hint cannot know whose lists are there. It said "a migration that did
 * not finish renamed it aside" as a fact and "migrated, with its flags" of
 * what follows: with a `confirm.json` that is not the list of the store the
 * backup came from (a stray one, a restored one), the entries renamed back
 * were migrated with that list's flags, and an entry the earlier store had
 * flagged ran. Telling the finished case by its files (D2) closed one such
 * state and not the next (the unified backup deleted). So it says what is
 * so in every one: a file of entries is migrated with the flags of the
 * `confirm.json` that is there, or none, and an entry that list does not
 * flag runs unasked (a project's own list aside, which the gate reads too).
 *
 * The pass on the third round (G1): that was said as a claim, "the store is
 * then migrated with the flags of the confirm.json that is there", also of
 * a `data.json.backup` that did not read when the refusal was written.
 * Renamed back and repaired, such a file can hold a whole store: it is
 * migrated alone, with its own flags, and the claim was false. It is said
 * as the rule for each kind of file, and the tail after the hint says
 * nothing of flags, and "if each of its files can be read": the file
 * renamed back is refused first where it does not parse.
 */
function entriesAside(dataDir: string, present: readonly string[]): { hint: string; back: boolean } {
  if (present.some(name => ENTRY_FILES.includes(name))) return { hint: '', back: false };
  const there = ENTRY_FILES.map(name => `${name}.backup`).filter(name => fs.existsSync(path.join(dataDir, name)));
  // Of the two, only `data.json.backup` is replaced: the second stage renames the unified file it migrated over it, and no `entries.json` is there to be renamed over the other.
  const replaced = there.includes('data.json.backup');
  const unifiedAside = replaced ? unifiedIn(path.join(dataDir, 'data.json.backup')) : undefined;
  const back = there.filter(name => name === 'data.json.backup'
    ? unifiedAside === undefined
    : !(unifiedAside !== undefined && isDeepStrictEqual(jsonObjectIn(path.join(dataDir, name)), unifiedAside.entries ?? {})));
  if (back.length === 0) {
    return { hint: replaced ? `No data.json or entries.json is among them, so the store is migrated with no entry, and data.json.backup, which holds a store, is replaced: move it out of ${dataDir} first if it is wanted. ` : '', back: false };
  }
  const [are, one] = back.length > 1 ? ['are', 'one'] : ['is', 'it'];
  // Renamed back, `data.json.backup` is not there to be replaced; left beside an `entries.json.backup` that is renamed back, it is.
  const either = replaced && !(back.length === 1 && back[0] === 'data.json.backup');
  // Whose flags the store then has (the pass on the second round, E1; F145),
  // as a rule and not as a claim (the pass on the third round, G1): a
  // `data.json.backup` that does not read as a JSON object is named here
  // too, and repaired once renamed back it may hold a whole store, which is
  // migrated alone, with its own flags. Said of the store's flags, not of
  // the file's entries: the global list gates a project's entry of the same
  // name too.
  const list = present.includes('confirm.json')
    ? "with the flags of the confirm.json that is there and no others, and an entry that list does not flag runs unasked unless a project's own list flags it"
    : `with no flag, there being no confirm.json${fs.existsSync(path.join(dataDir, 'confirm.json.backup')) ? ' (confirm.json.backup is there)' : ''}, and every entry runs unasked unless a project's own list flags it`;
  // The alias map is taken from `aliases.json` alone: its backup is the only copy where that is not there.
  const aliases = !present.includes('aliases.json') && fs.existsSync(path.join(dataDir, 'aliases.json.backup'))
    ? ' There is no aliases.json, and aliases.json.backup is there: rename it back too, or the store is migrated with no alias.' : '';
  const whole = back.includes('data.json.backup') ? '; a data.json that holds a whole store is migrated alone, with its own flags' : '';
  return {
    hint: `No data.json or entries.json is among them, and ${back.join(' and ')} ${are} there: if ${one} holds the entries (a migration that did not finish may have renamed it aside), rename it back (to its name without .backup) first. Otherwise the store is migrated with no entry${replaced && !either ? ', and data.json.backup is replaced' : ''}. ${either ? `Either way a data.json.backup that is left there is replaced: move it out of ${dataDir} first if it is wanted. ` : ''}Renamed back, a file of entries is migrated ${list}${whole}.${aliases} `,
    back: true,
  };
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
 * #305 F141 (owner, 2026-12-07: refuse): with a legacy file beside anything
 * at the store directory's path, the global store is not available until
 * the files or the directory are moved. Nothing is migrated into a directory
 * that exists, and no legacy file is renamed aside beside one.
 *
 * Before it, a directory that held an entry, an alias, a flag or a reply was
 * the store, and a legacy file beside it that read was renamed aside
 * (`.backup`) without a word: its entries, aliases and flags were not taken,
 * and an entry only that list flagged ran unasked. With the lists alone and
 * a `data.json.backup` there, that backup was replaced by the unified lists
 * file. One that did not read stayed, with a warning.
 *
 * F138 had refused the directory that holds none of them (1.3.0 left one
 * holding a `_README.md`; `mkdir` and `data reset` leave one), and one that
 * cannot be listed. What a directory holds now only picks the advice
 * (storeDirHolds).
 *
 * A migration puts the directory in place and then renames its unified
 * file aside, so for a moment a healthy one looks like this too. It does
 * both with the store's lock held, so this asks with that lock held: by
 * then the file is renamed aside, and there is nothing to refuse for. Two
 * rounds of #344 inferred "a migration is midway" from the files alone,
 * and each let another state through (a `data.json.backup` replaced; a
 * `data.json` link to a file that was gone, read as "just renamed aside").
 * Without the lock, or with it held by another process for the whole wait
 * (a migration killed there leaves it for ten seconds), nothing is
 * inferred: the refusal says the lock could not be taken, names nothing to
 * move or remove, and the next command asks again.
 *
 * The lock is held for the listing of the legacy files alone. What the
 * directory holds is read after: 3,000 entry files that do not parse take
 * seconds, and other commands wait a second for this lock.
 */
export function refusalBesideStore(dataDir: string, storeDir: string): LegacyMigrationRefusal | undefined {
  // Without the lock first: every command asks, and few have a legacy file.
  if (legacyBesideStore(dataDir, storeDir) === undefined) return undefined;
  const asked = stagesRun ? { after: true as const } : {};
  let found: Pick<LegacyBesideStore, 'dataDir' | 'storeDir' | 'present'> | undefined;
  try {
    found = withFileLock(getStoreLockKey(storeDir), () => legacyBesideStore(dataDir, storeDir), STORE_LOCK_WAIT_MS);
  } catch (err) {
    const unasked = legacyBesideStore(dataDir, storeDir);
    return unasked === undefined ? undefined : new LegacyMigrationRefusal({ ...unasked, ...asked, lock: err instanceof Error ? err : new Error(String(err)) });
  }
  if (found === undefined) return undefined;
  const holds = storeDirHolds(storeDir);
  // Reading the directory takes time, and the legacy files were listed
  // before it. One gone since (a migration whose lock went stale, ending;
  // the user's own move) leaves nothing to refuse for, and "remove the
  // directory" would be said of the store the next command reads.
  if (legacyBesideStore(dataDir, storeDir) === undefined) return undefined;
  return new LegacyMigrationRefusal({ ...found, ...asked, ...holds });
}

/**
 * The review of #346 (6): whether this process has run its migration
 * stages on a legacy file. A refusal asked for before them says "nothing was renamed or
 * overwritten"; one asked for after says only what the rule is, since a
 * stage may have renamed a file aside before the directory was there. That
 * was told by the call: an MCP server migrates when it starts, and its
 * first call, which asks as a new command does, said nothing was renamed
 * after the server had renamed `data.json` itself.
 */
let stagesRun = false;

/** Called before the migration stages of the global store, when there is a legacy file for them. */
export function legacyStagesRun(): void {
  stagesRun = true;
}

/** The legacy files in `dataDir`, when one is there and something is at `storeDir`: a directory, a file, a link to nothing. */
function legacyBesideStore(dataDir: string, storeDir: string): Pick<LegacyBesideStore, 'dataDir' | 'storeDir' | 'present'> | undefined {
  const present = legacyFilesIn(dataDir);
  if (present.length === 0) return undefined;
  try {
    fs.lstatSync(storeDir);
  } catch {
    return undefined;   // no store directory yet: the migration makes one
  }
  return { dataDir, storeDir, present };
}

/**
 * What a store directory is shown to hold, for the refusal's advice: a
 * store (an entry, an alias, a flag or a reply that can be read), or the
 * names in it that are none of them and that `rvr` did not seed, or why it
 * could not be listed.
 *
 * The review of #344: "holds nothing" was "holds only what `rvr` seeds".
 * With a `.DS_Store`, a write's leftover `.tmp`, a `.git`, a file of the
 * user's own, an entry file that does not parse or a name in `_replies/`
 * that is no reply, the directory was a store and the entry ran; so it is
 * what the directory is shown to hold, and what it holds besides is named.
 */
function storeDirHolds(storeDir: string): Pick<LegacyBesideStore, 'store' | 'others' | 'unlisted'> {
  let names: string[];
  try {
    names = fs.readdirSync(storeDir).sort();
  } catch (err) {
    return { unlisted: isSymbolicLink(storeDir) && leadsNowhere(err) ? 'it is a symbolic link that leads to no directory' : systemReason(err) };
  }
  const others: string[] = [];
  for (const name of names) {
    const held = heldAt(storeDir, name);
    if (held === 'store') return { store: true };
    if (held === 'other') others.push(name);
  }
  return others.length > 0 ? { others } : {};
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

/** `permission denied, EACCES` from `EACCES: permission denied, open '<path>'`. */
function systemReason(err: unknown): string {
  const code = !!err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  const message = err instanceof Error ? err.message : String(err);
  const reason = message.replace(/^E[A-Z0-9]+: /, '').split(', ')[0];
  return code !== undefined ? `${reason}, ${code}` : reason;
}
