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

/**
 * The global store cannot be opened: a legacy file cannot be migrated and
 * there is no store directory yet. Its message is the whole story, with the
 * code IO on every surface (isStoreIoError). It carries no `code` of its
 * own: callers take an `E…` code for a write the filesystem refused, and
 * let another store stand in.
 */
export class LegacyMigrationRefusal extends Error {
  constructor(file: UnreadableLegacyFile) {
    // The confirmation list is never skipped, so "move it away" is no way out for it.
    const wayOut = path.basename(file.path) === 'confirm.json'
      ? 'Repair it, or put a confirm.json that holds every confirmation flag in its place. It is not skipped: migrated without its flags, every entry it flags would run unasked.'
      : 'Repair it, or move it away and the legacy store is migrated without it.';
    super(`The global store is not available: the legacy store file ${file.path} ${file.why}, so nothing was migrated, renamed or overwritten. ${wayOut}`);
    this.name = 'LegacyMigrationRefusal';
  }
}

/**
 * The first legacy file in `dataDir` that is there and cannot be read as a
 * JSON object: not a regular file (a FIFO, a socket, a directory), no read
 * permission, invalid JSON, or JSON that is not an object. Undefined when
 * each one that is there reads. An empty file is an empty object, as before.
 * A symbolic link is followed, as before (the data directory is the user's
 * own), and one to nothing is no file, as before.
 */
export function unreadableLegacyFile(dataDir: string): UnreadableLegacyFile | undefined {
  for (const name of LEGACY_FILES) {
    const file = path.join(dataDir, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      continue;   // no file a stat reaches, as `fs.existsSync` answered it
    }
    // Looked at before it is read: a FIFO's read waits for a writer.
    if (!st.isFile()) return { path: file, why: 'is not a regular file' };
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return { path: file, why: `cannot be read (${systemReason(err)})` };
    }
    if (!text.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { path: file, why: 'is not valid JSON' };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { path: file, why: 'does not hold a JSON object' };
  }
  return undefined;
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
