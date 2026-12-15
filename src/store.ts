import fs from 'fs';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import { CodexData, CodexValue } from './types';
import {
  getUnifiedDataFilePath,
  getDataDirectory,
  getAliasFilePath,
  getConfirmFilePath,
  getGlobalStoreDirPath,
  ensureDataDirectoryExists,
  findProjectFile,
  findProjectFileWithDiagnostic,
  clearProjectFileCache,
  projectStoreInUse,
  findProjectStoreDir,
  projectStoreDirLookedUp,
} from './utils/paths';

export { findProjectFile, clearProjectFileCache } from './utils/paths';
import { saveJsonSorted } from './utils/saveJsonSorted';
import { createDirectoryStore, getStoreLockKey, migrateFileToDirectory } from './utils/directoryStore';
import { STORE_LOCK_WAIT_MS, withFileLock } from './utils/fileLock';
import { flattenObject, removeFlatKeysUnder } from './utils/objectPath';
import { debug } from './utils/debug';
import { registerUnreadableSource, type UnreadableFile } from './utils/unreadable';
import { toStoreWriteError } from './utils/storeWriteError';
import { LegacyMigrationRefusal, hasLegacyFile, legacyStagesRun, refusalBesideStore, unreadableLegacyFile } from './utils/legacyStore';
import { registerStoredKeysSource } from './utils/keyCollision';
import { registerReplyStoreDirs } from './utils/replyStoreDirs';
import { resolveScopeForWrite, ProjectResolutionError, registerProjectStoreLookup } from './projectResolution';

// ── Types ──────────────────────────────────────────────────────────────

export interface UnifiedData {
  entries: CodexData;
  aliases: Record<string, string>;
  confirm: Record<string, true>;
  _meta?: Record<string, number> | undefined;
  /**
   * #267: entry keys stored under another entry (`ns.k.sub` beside `ns.k`, left by
   * a hand edit or a git merge), which `entries` cannot show. Set by a load,
   * only when there are any; a write ignores it.
   */
  hidden?: string[] | undefined;
  /**
   * #267: keys a write removes, each with every entry stored under it — the
   * hidden ones too, which the tree cannot show removed. A write deletes no
   * hidden entry otherwise, unless it removes the entry it is hidden under.
   */
  removed?: string[] | undefined;
  /**
   * #305 L16/L17: entry keys whose files the store cannot read that the
   * write deletes: `rm` of an invalid file, `data reset`. Every other write
   * leaves such a file alone. Never a directory: one in an entry's place
   * stays. A write ignores a key whose file reads (or is gone) by then.
   */
  removeUnreadable?: string[] | undefined;
  /**
   * #305 L17: with removeUnreadable, the only reasons a file may have to be
   * deleted (`rm` of an invalid file: 'parse'). A file found otherwise under
   * the lock — conflict markers written since the caller looked — refuses
   * the write (STORE_UNREADABLE). Unset: any reason (`data reset`).
   */
  removeUnreadableOnly?: UnreadableFile['reason'][] | undefined;
  /**
   * #305 L16: sidecars the write replaces although they cannot be read
   * (`data reset`). Any other write to an unreadable sidecar is refused.
   */
  replaceUnreadable?: ('aliases' | 'confirm')[] | undefined;
  /**
   * #215 step 3 (`rvr resolve --keep`): the one entry whose conflicted file
   * the write replaces, the exact bytes the caller rebuilt both sides from,
   * and the kept side's `created`. Allowed past the refusal to replace an
   * unreadable file only while the file still holds those bytes and they are
   * a conflict; otherwise the write refuses (StoreFileChangedError).
   */
  resolveConflict?: { key: string; raw: string; created?: number | undefined } | undefined;
  /** #215 step 3 (`rvr resolve _aliases`, `_confirm`): the same, for a sidecar the write replaces with its merge. */
  resolveSidecar?: { kind: 'aliases' | 'confirm'; raw: string } | undefined;
}

export type Scope = 'project' | 'global' | 'auto';


// ── ScopedStore ────────────────────────────────────────────────────────

export interface ScopedStore {
  /**
   * The store, from caches kept by mtime: an entry file or sidecar written
   * in place can be missed by a long-lived process. Its `confirm` is no
   * source for a gate decision; that is loadConfirm().
   */
  load(): UnifiedData;
  /**
   * The confirmation list as it is on disk right now (#304): read on every
   * call, never kept by a timestamp. Scans first, as load() does, so
   * unreadable() is current, an unreadable list included.
   */
  loadConfirm(): Record<string, true>;
  /**
   * Replace the whole store with `data`. Only for a new state that does not
   * depend on the current one (reset, import replace): anything another
   * process wrote since `data` was computed is deleted. Otherwise update().
   */
  save(data: UnifiedData): void;
  /**
   * Read-modify-write under the store lock (#254): `fn` gets the store as it
   * stands under the lock and returns the state to write, or null to write
   * nothing. Synchronous, and must not touch the store itself — the lock is
   * not re-entrant.
   */
  update(fn: (current: UnifiedData) => UnifiedData | null): void;
  /**
   * Read the store under its lock and decide from it while the lock is held
   * (#259); writes nothing. `fn` is synchronous, must not write this store,
   * and may update another one — see updateUnderBothLocks.
   */
  inspect<T>(fn: (current: UnifiedData) => T): T;
  /**
   * The entry keys as the last scan listed them, one per file (#259). No
   * I/O. Unlike the nested `entries`, this keeps a leaf and an entry under
   * it that a store written by hand or by a merge can hold side by side.
   */
  storedKeys(): string[];
  /**
   * #305 L23: the key the last scan listed for the file `key`'s path opens:
   * `key`, another spelling of it on a filesystem that folds names, or
   * undefined. One stat per stored key when `key` is not stored as typed.
   */
  storedSpelling(key: string): string | undefined;
  /**
   * #305 L16: paths named like an entry that the scan does not read — a
   * symbolic link or a directory at `<key>.json`. Lists the directory.
   */
  strayEntryPaths(): { key: string; path: string; directory: boolean }[];
  clear(): void;
  /**
   * Fast-path single-entry read. Reads exactly one entry file (no directory
   * scan). Returns `undefined` on miss — including the case where `key` is a
   * parent of multiple stored entries (the slow path via `load()` is required
   * to materialize a subtree).
   */
  getOne(key: string): CodexValue | undefined;
  /**
   * Fast-path single-entry write. Writes exactly one entry file (no full
   * pre-load + diff). Returns `false` if a collision is detected that would
   * require restructuring multiple files (parent-leaf conflict, or existing
   * children that would need to be removed) — the caller must fall back to
   * the full `save()` path in that case.
   */
  setOne(key: string, value: CodexValue, updated: number): boolean;
  /**
   * Store files that exist but did not parse, as of the last scan this
   * instance ran (#215). No I/O.
   */
  unreadable(): UnreadableFile[];
}

// ── Global store singleton ─────────────────────────────────────────────
//
// Note: the old `createScopedStore` factory (single-file, mtime-cached) was
// removed when the file-per-entry layout landed. The store is now always a
// directory (`createDirectoryStore`). The legacy file migration path remains
// below — `migrateToUnifiedFile` handles pre-v1.0 layouts, then
// `migrateFileToDirectory` converts the unified file into the directory.

let globalStore: ScopedStore | null = null;
let migrationDone = false;
// #305 F138: a global migration that was tried and did not finish, not tried
// again within this command or MCP call (cleared by rescanStores and
// clearStoreCaches, as the project store's is, L50). Each try waits the store
// lock out, and one call reaches the global store several times.
// F141: so does the question a legacy file beside a store directory raises.
let globalMigrationRefusal: LegacyMigrationRefusal | null = null;

/** Ensure the v1.10.0 global store directory exists. */
/**
 * Whether this call made the directory: the store's first write, which
 * makes its confirmation list and its alias map with it (#305 F159). Said
 * by `mkdirSync` itself, which names what it made: a directory that was
 * there, with neither file, is not taken for a new one.
 */
function ensureGlobalStoreDirExists(): boolean {
  ensureDataDirectoryExists();  // parent (~/.reverie/) must exist first
  const storeDir = getGlobalStoreDirPath();
  if (fs.existsSync(storeDir)) return false;
  return fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 }) !== undefined;
}

function getGlobalStore(): ScopedStore {
  if (!globalStore) {
    if (!migrationDone) {
      if (globalMigrationRefusal) throw globalMigrationRefusal;
      // Two-stage migration chain:
      //   1. Legacy → unified: handles pre-v1.0 data (entries.json + aliases.json + confirm.json)
      //      and the pre-rename data.json format. Produces a unified data.json in the data dir.
      //   2. Unified → directory (v1.10.0): converts the unified file to the file-per-entry
      //      layout at ~/.reverie/store/. This is the new canonical layout.
      //
      // (v1.0.0-beta.1+: the data dir itself is auto-migrated from ~/.codexcli/ to
      // ~/.reverie/ in ensureDataDirectoryExists() before this chain runs.)
      //
      // Ensure the parent directory (~/.reverie/) exists before the
      // directory migration runs, so its file lock (placed at
      // `<storeDir>.lock`, a sibling of the store dir) can be created.
      // Without this, pristine installs would fall through to the
      // unlocked fallback in withFileLock — still safe on a truly-fresh
      // system, but we prefer locked from the start.
      try {
        ensureDataDirectoryExists();
      } catch (err) {
        debug(`Failed to ensure global data directory before migration: ${String(err)}`);
      }
      // #305 F129: neither stage runs past a legacy file that cannot be read
      // as a JSON object. The first read it, waited on a FIFO, and took any
      // other failure for an empty file; the second migrates a `data.json`
      // on its own. F141: nor beside a store directory, where the second
      // renamed the file aside unmigrated. This throws, and nothing above is
      // latched but the refusal of this call: the next call looks again, so
      // a long-lived process migrates as soon as the file is dealt with.
      refuseLegacyMigration();
      let failure: unknown;
      let warning: string | undefined;
      // What a refusal says of renames from here on (the review of #346, 6):
      // the stages have a legacy file to rename.
      if (hasLegacyFile(getDataDirectory())) legacyStagesRun();
      try {
        migrateToUnifiedFile();
      } catch (err) {
        debug(`Legacy→unified migration error: ${String(err)}`);
        failure = err;
      }
      try {
        // #305 F139: not after a first stage that failed. A `data.json` it
        // did not unify (entries only, the layout before the unified file,
        // with `data.json.lock` held) reads here as a unified file with no
        // `entries`: this made an empty store directory and renamed the
        // file aside, an entry the legacy list flagged ran unasked, and the
        // next command's migration replaced `data.json.backup`, the only
        // copy of the entries. With no store directory the refusal below
        // answers, and the next call tries both stages again.
        // F141: a directory that came to be there since the look above is
        // left with its file beside it, for the look below.
        if (failure === undefined) migrateFileToDirectory(getUnifiedDataFilePath(), getGlobalStoreDirPath(), { lingering: 'leave' });
      } catch (err) {
        debug(`Unified→directory migration error (global): ${String(err)}`);
        failure = err;
        warning = String(err);
      }
      if (failure !== undefined && !fs.existsSync(getGlobalStoreDirPath())) {
        // #305 F138: a migration that did not finish, for any reason (the
        // lock another command's migration holds, a directory that takes no
        // write, a process killed part-way), leaves the legacy store as the
        // user's store. This went on with an empty one: an entry the legacy
        // list flagged ran unasked, and the first write made a store
        // directory, beside which the next command renamed the legacy files
        // aside unmigrated. It throws as the refusal above does, with
        // nothing latched, so the next call tries the migration again.
        if (hasLegacyFile(getDataDirectory())) {
          globalMigrationRefusal = new LegacyMigrationRefusal({ dataDir: getDataDirectory(), failure });
          throw globalMigrationRefusal;
        }
        // With no legacy file there is nothing to lose (a new install whose
        // data directory takes no write): the store is empty, and says why.
        if (warning !== undefined) {
          console.warn(
            `[Reverie] Warning: store migration failed and no store directory was created. ` +
            `Your existing data may be inaccessible until migration succeeds. ` +
            `Error: ${warning}`
          );
        }
      }
      // #305 F141: asked again of what the stages found or left. A directory
      // another command's migration put in place since the first look, with
      // a legacy file still beside it (that command killed before its last
      // rename; a stage here that failed), is no store to open either. Nor
      // is the one these stages made from a unified `data.json` while an
      // older `entries.json`, `aliases.json` or `confirm.json` that holds
      // something else is still there: the first stage takes the unified
      // file, and renames aside only what that file holds.
      refuseLegacyBesideStore();
      migrationDone = true;
    }
    globalStore = createDirectoryStore(getGlobalStoreDirPath, ensureGlobalStoreDirExists);
  }
  return globalStore;
}

// ── Project store singleton ────────────────────────────────────────────

let projectStore: ScopedStore | null = null;
let projectStoreDirPath: string | null = null;
// #305 L50: a legacy `.codexcli.json` whose migration failed, not tried again
// within this command or MCP call (cleared by rescanStores and
// clearStoreCaches). Every default-scope read used to try it again: the
// lock, the read and the parse.
let legacyMigrationFailed: string | null = null;

function getProjectStore(): ScopedStore | null {
  // v1.10.0 on-demand migration: if no `.reverie/` directory is found but a
  // legacy `.codexcli.json` file exists at the same logical location, convert
  // it in place before resolving the store. (Note: legacy `.codexcli/` dirs
  // are auto-migrated to `.reverie/` inline by paths.ts walk-up resolution,
  // so by the time we get here, the only legacy form left is the pre-v1.10
  // single-file `.codexcli.json`.)
  // #305 F11: whether the directory lookup below answers from an earlier one.
  const lookedUpBefore = projectStoreDirLookedUp();
  // #305 L47: a store directory removed since it was found is no project store.
  let projectDir = projectStoreInUse();

  if (!projectDir) {
    const legacyPath = findProjectFile();
    if (legacyPath && path.basename(legacyPath) === '.reverie' && !lookedUpBefore && findProjectStoreDir() === null) {
      // #305 F11: the full lookup found a store directory the directory
      // lookup just missed: another process migrating a legacy store put it
      // in place between the two. Look again. Only when this call's own
      // lookup found none: a store found earlier and removed since stays
      // refused (L47), and a process that found none earlier does not move
      // to a store that appeared later (L48).
      clearProjectFileCache();
      projectDir = projectStoreInUse();
    } else if (legacyPath && path.basename(legacyPath) === '.codexcli.json' && legacyPath !== legacyMigrationFailed) {
      // findProjectFile may return either a file or a directory. We only want to
      // trigger migration if it's specifically a legacy `.codexcli.json` file.
      // Migrate directly to the canonical `.reverie/` layout (skipping the
      // intermediate `.codexcli/` directory format that v1.10–v1.0.0-beta.0 used).
      const newDir = path.join(path.dirname(legacyPath), '.reverie');
      try {
        // #305 F114: a `.reverie` that is a symbolic link is never a store
        // (#159), so no target: the migration followed it, took it for a
        // store already in place, and moved the file aside unmigrated, and
        // the walk went on to a farther store. The file stays as it is, and
        // there is no project store, as at any legacy store that cannot be
        // migrated (F95). Not the global store's migration: its directory
        // is the user's own, and a link there is followed, as at the global
        // backups (L57).
        if (fs.lstatSync(newDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error(`${newDir} is a symbolic link, never a project store`);
        }
        const result = migrateFileToDirectory(legacyPath, newDir);
        if (result.status === 'migrated') {
          debug(`Migrated project store: ${legacyPath} -> ${newDir}`);
        }
        clearProjectFileCache();
        projectDir = projectStoreInUse();
      } catch (err) {
        debug(`Project store migration failed for ${legacyPath}: ${String(err)}`);
      }
      if (!projectDir) legacyMigrationFailed = legacyPath;
    }
  }

  if (!projectDir) {
    projectStore = null;
    projectStoreDirPath = null;
    return null;
  }

  // Recreate the store if the resolved directory changed (rare within one process).
  if (projectStoreDirPath !== projectDir) {
    const resolved = projectDir;  // local const so closures capture a non-null string
    projectStore = createDirectoryStore(
      () => resolved,
      () => {
        // #305 L47: the directory existed when it was found. Gone since (a
        // project removed under a running server), the write is refused:
        // it used to recreate a bare `.reverie/`.
        if (!fs.existsSync(resolved)) throw projectStoreRefusal();
      }
    );
    projectStoreDirPath = resolved;
  }

  return projectStore;
}

// ── Scope resolution ───────────────────────────────────────────────────

export function getEffectiveScope(scope?: Scope): 'project' | 'global' {
  if (scope === 'project') return 'project';
  if (scope === 'global') return 'global';
  // auto: the project store when there is one
  return hasProjectStore() ? 'project' : 'global';
}

/**
 * Is there a project store — the one resolveStore('project') uses? What a
 * caller in the default scope asks before it reads `'project'`. Not
 * findProjectFile(): it also finds a legacy `.codexcli.json` that cannot be
 * migrated, which gives the store nothing (#294, #296).
 */
export function hasProjectStore(): boolean {
  return getProjectStore() !== null;
}

// The directory, so a write can tell a project the store is not using from
// the one it is (#305 L48).
registerProjectStoreLookup(() => (getProjectStore() !== null ? projectStoreDirPath : null));

/**
 * The project store for a caller that named project scope, or a refusal:
 * never the global store in its place (#294, #296). Outside a project an
 * explicit `scope: "project"` / `-P` used to read and write the global store
 * while the checks before the write looked at the absent project store, so a
 * reset emptied the global store with no backup and a refused alias left its
 * entry written.
 *
 * "No project" is getProjectStore's answer, the store every load and save
 * uses, so the refusal and the write target cannot disagree. It is cached:
 * an MCP server that started outside a project refuses until restarted,
 * even after a project is created.
 */
function requireProjectStore(): ScopedStore {
  const ps = getProjectStore();
  if (ps) return ps;
  throw projectStoreRefusal();
}

/**
 * Project scope with no project store. A project the resolver finds that the
 * store is not using (it appeared after the cached lookup, or is a legacy
 * file that could not be migrated) is named in the refusal.
 */
function projectStoreRefusal(): ProjectResolutionError {
  const { path: found, diagnostic } = findProjectFileWithDiagnostic();
  return new ProjectResolutionError(diagnostic, 'project', found ?? undefined);
}

/**
 * Refuse project scope when there is no project: throws
 * ProjectResolutionError (PROJECT_UNRESOLVED) for `scope === 'project'` with
 * no project store, does nothing otherwise. For the entry points that must
 * refuse before any side effect — a prompt, a backup, a command run — rather
 * than at the first load or save, where resolveStore refuses anyway.
 */
export function assertProjectScope(scope?: Scope): void {
  if (scope === 'project') requireProjectStore();
}

/**
 * The directory of the store a write in `scope` lands in, as the store layer
 * uses it (paths.ts, with its checks on the project directory): for what
 * lives beside the entries and outside the store's own files, the reply
 * threads (#189). Project scope with no project store is refused.
 */
export function storeDirOf(scope: 'project' | 'global'): string {
  if (scope === 'global') return getGlobalStoreDirPath();
  requireProjectStore();
  return projectStoreDirPath!;
}

registerReplyStoreDirs(storeDirOf);

function resolveStore(scope?: Scope  ): ScopedStore {
  // Project scope — named, or an auto write resolveScopeForWrite resolved to
  // it — is the project store or a refusal (#294, #296).
  if (scope === 'project') return requireProjectStore();
  if (scope === 'global') return getGlobalStore();
  // Auto: the project store when there is one, else the global store. Reads
  // fall through; auto writes never get here (resolveScopeForWrite, #99).
  return getProjectStore() ?? getGlobalStore();
}

// ── Section accessors ──────────────────────────────────────────────────

export function loadEntries(scope?: Scope  ): CodexData {
  return resolveStore(scope).load().entries;
}

// ── Writes (#254) ───────────────────────────────────────────────────────
// Every write is a read, a change and a write. The `update*` helpers do all
// three under the store lock: the caller passes the change as a function of
// the state it gets there, never a value computed from an earlier load —
// another process may have written since, and a full save deletes whatever
// is absent from the data it is given. The function must be synchronous and
// must not read or write the store (the lock is not re-entrant).
//
// The `save*` helpers replace a section wholesale with a value that does not
// depend on the current one: reset, import replace.

/**
 * Change one store's entries under its lock. `fn` mutates `entries` (the
 * nested tree) and `meta` (updated-timestamps by flat key) in place; return
 * false to write nothing.
 */
export function updateEntries(
  fn: (entries: CodexData, meta: Record<string, number>) => boolean | void,
  scope?: Scope,
): void {
  resolveStore(scope).update(current => {
    const meta = { ...(current._meta ?? {}) };
    if (fn(current.entries, meta) === false) return null;
    return { ...current, _meta: meta };
  });
}

/** Replace one store's entries wholesale. See "Writes" above. */
export function saveEntries(data: CodexData, scope?: Scope  ): void {
  resolveStore(scope).update(current => ({ ...current, entries: data }));
}

/** Fast-path leaf read. Returns undefined on miss; caller falls back to loadEntries. */
export function getEntryFast(key: string, scope?: Scope): CodexValue | undefined {
  return resolveStore(scope).getOne(key);
}

/**
 * Fast-path leaf write. Returns true on success. Returns false if a parent /
 * child collision means the slow path (full load + diff in `save()`) is needed
 * to keep the on-disk store consistent.
 */
export function setEntryFast(key: string, value: CodexValue, scope?: Scope): boolean {
  return resolveStore(scope).setOne(key, value, Date.now());
}

export function loadAliasMap(scope?: Scope  ): Record<string, string> {
  return resolveStore(scope).load().aliases;
}

/**
 * Change one store's alias map under its lock: `fn` gets the map as it
 * stands and returns the new one, or null to write nothing.
 */
export function updateAliasMap(
  fn: (aliases: Record<string, string>) => Record<string, string> | null,
  scope?: Scope,
): void {
  resolveStore(scope).update(current => {
    const aliases = fn(current.aliases);
    return aliases === null ? null : { ...current, aliases };
  });
}

/** Replace one store's alias map wholesale. See "Writes" above. */
export function saveAliasMap(data: Record<string, string>, scope?: Scope  ): void {
  updateAliasMap(() => data, scope);
}

/** One store's confirmation list, read from disk (#304: see ScopedStore.loadConfirm). */
export function loadConfirmMap(scope?: Scope  ): Record<string, true> {
  return resolveStore(scope).loadConfirm();
}

/**
 * Change one store's confirmation list under its lock: `fn` gets the list
 * as it stands and returns the new one, or null to write nothing.
 */
export function updateConfirmMap(
  fn: (confirm: Record<string, true>) => Record<string, true> | null,
  scope?: Scope,
): void {
  resolveStore(scope).update(current => {
    const confirm = fn(current.confirm);
    return confirm === null ? null : { ...current, confirm };
  });
}

/** Replace one store's confirmation list wholesale. See "Writes" above. */
export function saveConfirmMap(data: Record<string, true>, scope?: Scope  ): void {
  updateConfirmMap(() => data, scope);
}

/** The sections an import writes. A section left undefined is not touched. */
export interface StoreSections {
  entries?: CodexData | undefined;
  aliases?: Record<string, string> | undefined;
  confirm?: Record<string, true> | undefined;
  /** #267: hidden keys the write removes (see UnifiedData.removed). */
  removed?: string[] | undefined;
  /** #305 L16: see UnifiedData.removeUnreadable and replaceUnreadable. */
  removeUnreadable?: string[] | undefined;
  replaceUnreadable?: ('aliases' | 'confirm')[] | undefined;
}

/**
 * Write one or more sections inside a single store write so multi-section
 * imports are atomic (#77): no tear between sections on process death or
 * disk error. `fn` gets the store's sections as they stand under its lock —
 * the merge base of a merge import (#254) — and returns the sections to
 * write. Section keys left undefined preserve the current value. `hidden`
 * lists the entries stored under another entry, which `entries` cannot
 * show (#267); a replace names the ones it drops in `removed`.
 */
export function updateAll(
  fn: (current: { entries: CodexData; aliases: Record<string, string>; confirm: Record<string, true>; hidden: string[]; unreadable?: UnreadableFile[]; stray?: { key: string; path: string; directory: boolean }[] }) => StoreSections,
  scope?: Scope,
): void {
  // Bulk transactional write (#77): import handlers + reset paths route here.
  const effectiveScope = resolveScopeForWrite(scope);
  const store = resolveStore(effectiveScope);
  store.update(current => {
    // Copies: a merge builds on what it is handed, and what is written for
    // a section it leaves out — and the stamp below — is the store as it was.
    const sections = fn({
      entries: structuredClone(current.entries),
      aliases: { ...current.aliases },
      confirm: { ...current.confirm },
      hidden: [...(current.hidden ?? [])],
      // #305 L16: what the scan under the lock could not read, and the
      // entry-named links and directories it skips (reset removes them).
      unreadable: store.unreadable(),
      stray: store.strayEntryPaths(),
    });

    // Stamp _meta for new/changed leaves when entries are written. Without
    // this, imported entries land bare and surface as [untracked]. Preserve
    // the existing timestamp when the value is unchanged so --merge imports
    // don't bump every untouched entry. See #87.
    const nextMeta = sections.entries !== undefined
      ? stampImportMeta(sections.entries, current.entries, current._meta ?? {})
      : undefined;

    return {
      ...current,
      ...(sections.entries !== undefined && {
        entries: sections.entries,
        _meta: nextMeta,
      }),
      ...(sections.aliases !== undefined && { aliases: sections.aliases }),
      ...(sections.confirm !== undefined && { confirm: sections.confirm }),
      ...(sections.removed !== undefined && { removed: sections.removed }),
      ...(sections.removeUnreadable !== undefined && { removeUnreadable: sections.removeUnreadable }),
      ...(sections.replaceUnreadable !== undefined && { replaceUnreadable: sections.replaceUnreadable }),
    };
  });
}

/** updateAll with sections that do not depend on the store (import replace). */
export function saveAll(sections: StoreSections, scope?: Scope): void {
  updateAll(() => sections, scope);
}

/**
 * One store write that changes several sections at once (#268): `set <key>
 * <value> --confirm` writes the entry, its flag and its alias together, so
 * it completes or writes nothing. `fn` gets the store as it stands under its
 * lock, in fresh objects it may change, and returns the state to write or
 * null. See "Writes" above.
 */
export function updateStore(fn: (current: UnifiedData) => UnifiedData | null, scope?: Scope): void {
  resolveStore(resolveScopeForWrite(scope)).update(fn);
}

/** One store as a two-store transaction sees it, under that store's lock. */
export interface LockedStore {
  scope: 'project' | 'global';
  /** The store directory, for what only the filesystem answers: which file a key opens. */
  dir: string;
  /** The store as it stands under its lock, in fresh objects. */
  data: UnifiedData;
  /** Its entry keys, one per file, as the scan under the lock listed them (see ScopedStore.storedKeys). */
  keys: string[];
  /** Its files that do not parse, as of the scan under the lock (#215). */
  unreadable: UnreadableFile[];
}

/**
 * Change one store while holding the locks of both (#259), for a write that
 * decides from the other store too. A rename flags each entry it moves that
 * a flag in EITHER list gates; `confirm set` checks that its key still names
 * an entry, in either store. With only the written store's lock held, the
 * other store could change between that read and the write.
 *
 * `fn(target, other)` gets the store `scope` writes and the other store
 * (undefined when there is no project store), each as it stands under its
 * lock, and returns the target's new state, or null to write nothing. Only
 * the target is written. The contract of update(): `fn` is synchronous and
 * reads or writes no store itself.
 *
 * LOCK ORDER: the project store's lock first, then the global store's,
 * whichever of the two is written. Nothing else holds two store locks —
 * every other write holds its own store's lock and waits for no other — so
 * two of these transactions cannot wait on each other in a cycle. The global
 * lock, which every project shares, is the one held for less time. If the
 * second lock times out (LockTimeoutError) the first is released and nothing
 * is written.
 */
export function updateUnderBothLocks(
  scope: 'project' | 'global',
  fn: (target: LockedStore, other: LockedStore | undefined) => UnifiedData | null,
): void {
  const global = getGlobalStore();
  const globalDir = getGlobalStoreDirPath();
  // Writing the project store needs one: refused, as resolveStore refuses (#294, #296).
  const project = scope === 'project' ? requireProjectStore() : getProjectStore();
  const projectDir = projectStoreDirPath;
  const view = (store: ScopedStore, which: 'project' | 'global', dir: string, data: UnifiedData): LockedStore =>
    ({ scope: which, dir, data, keys: store.storedKeys(), unreadable: store.unreadable() });

  // One store, or one directory reached under both names: one lock.
  if (!project || projectDir === null || path.resolve(projectDir) === path.resolve(globalDir)) {
    if (scope === 'project' && project && projectDir !== null) {
      project.update(current => fn(view(project, 'project', projectDir, current), undefined));
    } else {
      global.update(current => fn(view(global, 'global', globalDir, current), undefined));
    }
    return;
  }
  // #305 L24: the other store's own file operations fail as a store write
  // does, IO naming the file. Inside update() their error counted as fn's
  // and came through raw, as RUNTIME. What fn throws is thrown as it is.
  const inspectOther = <T>(store: ScopedStore, read: (data: UnifiedData) => T): T => {
    let inFn = false;
    try {
      return store.inspect(data => { inFn = true; return read(data); });
    } catch (err) {
      throw inFn ? err : toStoreWriteError(err, true);
    }
  };
  if (scope === 'project') {
    project.update(current => inspectOther(global, other =>
      fn(view(project, 'project', projectDir, current), view(global, 'global', globalDir, other))));
  } else {
    inspectOther(project, other => {
      global.update(current =>
        fn(view(global, 'global', globalDir, current), view(project, 'project', projectDir, other)));
    });
  }
}

/**
 * Read both stores as they stand under their locks and decide from them,
 * writing nothing (#256): which list a confirmation flag goes in. Same lock
 * order as updateUnderBothLocks, the project's first. A store this process
 * cannot write is read without its lock, as inspect() does, so a read-only
 * project or data directory does not fail a command that will not write it.
 * `project` is undefined when there is no project store, or when it is the
 * global store's directory. `fn` is synchronous and reads or writes no
 * store itself.
 */
export function inspectBothStores<T>(fn: (project: LockedStore | undefined, global: LockedStore) => T): T {
  const global = getGlobalStore();
  const globalDir = getGlobalStoreDirPath();
  const project = getProjectStore();
  const projectDir = projectStoreDirPath;
  const view = (store: ScopedStore, which: 'project' | 'global', dir: string, data: UnifiedData): LockedStore =>
    ({ scope: which, dir, data, keys: store.storedKeys(), unreadable: store.unreadable() });
  if (!project || projectDir === null || path.resolve(projectDir) === path.resolve(globalDir)) {
    return global.inspect(current => fn(undefined, view(global, 'global', globalDir, current)));
  }
  return project.inspect(projectCurrent => global.inspect(globalCurrent =>
    fn(view(project, 'project', projectDir, projectCurrent), view(global, 'global', globalDir, globalCurrent))));
}

function stampImportMeta(
  next: CodexData,
  current: CodexData,
  existing: Record<string, number>,
): Record<string, number> {
  const now = Date.now();
  const newFlat = flattenObject(next);
  const currentFlat = flattenObject(current);
  const fresh: Record<string, number> = {};
  for (const [key, value] of Object.entries(newFlat)) {
    const prev = existing[key];
    fresh[key] = (prev !== undefined && currentFlat[key] === value) ? prev : now;
  }
  return fresh;
}

// ── Merged accessors (project + global fallthrough) ────────────────────

export function loadEntriesMerged(): CodexData {
  const project = getProjectStore();
  const global = getGlobalStore();
  if (!project) return global.load().entries;

  const globalEntries = global.load().entries;
  const projectEntries = project.load().entries;
  // Shallow merge: project top-level keys override global
  return { ...globalEntries, ...projectEntries };
}

export function loadAliasMapMerged(): Record<string, string> {
  const project = getProjectStore();
  const global = getGlobalStore();
  if (!project) return global.load().aliases;

  return { ...global.load().aliases, ...project.load().aliases };
}

/**
 * Every flag in either list (#241). A list rvr writes holds only `true`, but
 * a project's `_confirm.json` arrives with the repository, and a hand-written
 * one can hold anything: spread over the global list, a project `false` or
 * `null` replaced the global `true`, and the user's flag stopped gating that
 * key inside the clone. Only `true` is taken from each list, so nothing in
 * one can turn the other's flag off (owner rule, 2026-11-25). No prototype:
 * a key such as `constructor` must not read as present. Each list is read
 * from disk on every call (#304), so the run gate sees a flag written in
 * place while the process runs.
 */
export function loadConfirmMapMerged(): Record<string, true> {
  const merged = Object.create(null) as Record<string, true>;
  const take = (list: Record<string, unknown>) => {
    for (const [key, flag] of Object.entries(list)) if (flag === true) merged[key] = true;
  };
  take(getGlobalStore().loadConfirm());
  const project = getProjectStore();
  if (project) take(project.loadConfirm());
  return merged;
}

// ── Unreadable files (#215) ─────────────────────────────────────────────
// Project first, then global. Listing reads the singletons lazily and never
// instantiates one: listUnreadableFiles() (utils/unreadable.ts) reports what
// this process's own reads turned up, nothing more. The refresh callbacks are
// for the write pre-flight, which must look before a command's first write.

registerUnreadableSource('project', () => projectStore?.unreadable() ?? [], () => { getProjectStore()?.load(); });
registerUnreadableSource('global', () => globalStore?.unreadable() ?? [], () => { getGlobalStore().load(); });

// #267: the keys each store holds, one per file, for lint — read the same way.
registerStoredKeysSource('project', () => projectStore?.storedKeys() ?? [], key => projectStore?.storedSpelling(key));
registerStoredKeysSource('global', () => globalStore?.storedKeys() ?? [], key => globalStore?.storedSpelling(key));

// ── Cache management ───────────────────────────────────────────────────

export function clearStoreCaches(): void {
  globalStore?.clear();
  projectStore?.clear();
  // Reset singletons so migration re-runs on next access
  globalStore = null;
  projectStore = null;
  projectStoreDirPath = null;
  legacyMigrationFailed = null;
  globalMigrationRefusal = null;
  migrationDone = false;
  clearProjectFileCache();
}

/**
 * Scan each store this process holds again, from disk, dropping what it kept
 * from earlier scans: as a new process would see them. The MCP server calls
 * this at the start of every tool call (#270, #303). Between calls it
 * checked only the store directory's mtime and then each file's, and a file
 * written in place (an editor save, `echo … >`, a permission change) moves
 * neither the directory nor, inside one tick or under a pinned mtime, the
 * file: the server kept serving an entry broken in place, or an alias map's
 * old targets, until it restarted. Each store is scanned, not only dropped,
 * so the warnings every call appends still name every unreadable file of
 * both stores. A scan that fails is left for the call's own read to meet and
 * report. The CLI starts each command from nothing and never needs this.
 * Within a call the caches work as before.
 */
export function rescanStores(): void {
  legacyMigrationFailed = null;   // #305 L50: one try per call
  globalMigrationRefusal = null;  // #305 F138: and one of the global store's
  // #305 F141: a legacy file put beside a store this process has open is
  // asked about as a new process asks, on each call while it is there. The
  // open store answered on, as if the file were not there.
  if (migrationDone && hasLegacyFileInDataDir()) {
    globalStore?.clear();
    globalStore = null;
    migrationDone = false;
  }
  for (const store of [globalStore, projectStore]) {
    if (!store) continue;
    store.clear();
    try { store.load(); } catch { /* the call's own read meets it, and reports it */ }
  }
}

/** Is a legacy file in the data directory? False when the directory cannot be named. */
function hasLegacyFileInDataDir(): boolean {
  try {
    return hasLegacyFile(getDataDirectory());
  } catch {
    return false;
  }
}

// ── Meta (staleness tracking) ─────────────────────────────────────────

export function loadMeta(scope?: Scope  ): Record<string, number> {
  return resolveStore(scope).load()._meta ?? {};
}

export function touchMeta(key: string, scope?: Scope  ): void {
  updateEntries((_entries, meta) => { meta[key] = Date.now(); }, scope);
}

export function removeMeta(key: string, scope?: Scope  ): void {
  updateEntries((_entries, meta) => removeFlatKeysUnder(meta, key), scope);
}

export function loadMetaMerged(): Record<string, number> {
  const project = getProjectStore();
  const global = getGlobalStore();
  if (!project) return global.load()._meta ?? {};
  return { ...(global.load()._meta ?? {}), ...(project.load()._meta ?? {}) };
}

// ── Staleness helpers ─────────────────────────────────────────────────

export const STALE_DAYS = 30;
export const STALE_MS = STALE_DAYS * 86400000;

/**
 * Returns a staleness tag for an entry key based on its _meta timestamp.
 * - Fresh (within STALE_DAYS): returns ''
 * - Stale (older than STALE_DAYS): returns ' [Nd]'
 * - Untracked (no timestamp): returns ' [untracked]'
 */
export function getStalenessTag(key: string, meta: Record<string, number>): string {
  // Object.hasOwn: a key may be named `toString` (context.prototypeKeys).
  const ts = Object.hasOwn(meta, key) ? meta[key] : undefined;
  if (ts === undefined) return ' [untracked]';
  if (ts < Date.now() - STALE_MS) return ` [${Math.floor((Date.now() - ts) / 86400000)}d]`;
  return '';
}

// ── Migration ──────────────────────────────────────────────────────────

/**
 * #305 F129: the legacy migration refuses (utils/legacyStore.ts). All or
 * nothing: one legacy file that cannot be read as a JSON object stops it.
 * The global store is then not available, and this throws: the legacy store
 * is the user's store, and a write that made an empty one beside it left
 * the legacy files to be renamed aside, unmigrated, by the first command
 * after the file was repaired.
 *
 * F141 (owner, 2026-12-07): it refuses beside a store directory too,
 * whatever that directory holds and whether the legacy files read or not.
 * Beside one that held an entry, an alias, a flag or a reply this warned of
 * a file that did not read and went on, and the stages renamed one that did
 * read aside unmigrated: an entry only the legacy list flagged ran unasked,
 * and with the lists alone a `data.json.backup` was replaced. (F138 had
 * refused the directory that holds none of them, and one that cannot be
 * listed.) Moving the files or the directory is the way out, and the
 * refusal says which.
 */
function refuseLegacyMigration(): void {
  refuseLegacyBesideStore();
  const file = unreadableLegacyFile(getDataDirectory());
  if (file !== undefined) throw new LegacyMigrationRefusal(file);
  const storeDir = getGlobalStoreDirPath();
  if (fs.statSync(storeDir, { throwIfNoEntry: false })?.isDirectory() === false) {
    globalMigrationRefusal = new LegacyMigrationRefusal({ notADirectory: storeDir });
    throw globalMigrationRefusal;
  }
}

/** F141's question, asked with the store's lock held (refusalBesideStore). Latched for this call: asking can wait that lock out. */
function refuseLegacyBesideStore(): void {
  const refusal = refusalBesideStore(getDataDirectory(), getGlobalStoreDirPath());
  if (refusal === undefined) return;
  globalMigrationRefusal = refusal;
  throw refusal;
}

/**
 * The first stage: the legacy files into one unified `data.json`.
 *
 * #305 F140: under the store's lock, as the second stage is. It read the
 * legacy files, wrote the unified file and renamed the lists aside with a
 * lock around the write alone. Of two commands migrating at once, the one
 * that read the entries before the other wrote, and the lists after the
 * other had renamed them, took the lists for absent and wrote a unified
 * file with no alias and no flag over the other's. When the command in the
 * second stage then died, the next one migrated that file, and every entry
 * the list had flagged ran unasked. Under the lock a second command reads
 * nothing until the first has written and renamed, and then finds the
 * unified file.
 *
 * With no legacy file there is nothing to do, and no lock is taken: a lock
 * that is held, or a directory that takes none, is then the second stage's
 * to report, as before.
 */
function migrateToUnifiedFile(): { data: UnifiedData; mtime: number } | null {
  if (!hasLegacyFile(getDataDirectory())) return null;
  return withFileLock(getStoreLockKey(getGlobalStoreDirPath()), migrateToUnifiedFileLocked, STORE_LOCK_WAIT_MS);
}

function migrateToUnifiedFileLocked(): { data: UnifiedData; mtime: number } | null {
  const unifiedPath = getUnifiedDataFilePath();
  const asFound = legacyFilesAsFound();

  // If unified file already exists, check if it's the new format
  try {
    const stat = fs.statSync(unifiedPath);
    const raw = fs.readFileSync(unifiedPath, 'utf8');
    const parsed = legacyObject(unifiedPath, raw);
    if ('entries' in parsed && typeof parsed.entries === 'object') {
      renameAsideWhatUnifiedHolds(parsed, asFound);
      // Already in new format — return parsed data to prime the store cache
      return {
        data: {
          entries: (parsed.entries ?? {}) as CodexData,
          aliases: (parsed.aliases ?? {}) as Record<string, string>,
          confirm: (parsed.confirm ?? {}) as Record<string, true>,
          _meta: (parsed._meta ?? undefined) as Record<string, number> | undefined,
        },
        mtime: stat.mtimeMs,
      };
    }
    // Legacy data.json (entries-only from pre-rename era)
    // Treat entire content as entries
    debug('Migrating legacy data.json (entries-only) to unified format');
    const legacyEntries = parsed as CodexData;
    const unified: UnifiedData = {
      entries: legacyEntries,
      aliases: readJsonFileOr<Record<string, string>>(getAliasFilePath()),
      confirm: readJsonFileOr<Record<string, true>>(getConfirmFilePath()),
    };
    ensureDataDirectoryExists();
    if (somethingAtStoreDir()) return null;
    assertLegacyFilesAsFound(asFound);
    saveJsonSorted(unifiedPath, unified as unknown as Record<string, unknown>);
    backupOldFile(getAliasFilePath());
    backupOldFile(getConfirmFilePath());
    return null;
  } catch (error) {
    // File doesn't exist — fall through to check old separate files
    if (!(error && typeof error === 'object' && 'code' in error && (error as { code: string }).code === 'ENOENT')) {
      // #305 F138 (its review, B): anything else stops the migration. It
      // fell through to the separate files, where `data.json` is the old
      // entries file: a list that could not be read here, and could a
      // moment later, had the unified file written and then renamed aside
      // as that old file, with no store and no error. unreadableLegacyFile
      // has passed each file by now, so this is one that changed since, a
      // write that failed, or a lock that was held; the next call tries
      // again.
      throw error;
    }
  }

  // Check for old separate files
  const dataDir = getDataDirectory();
  const entriesPath = path.join(dataDir, 'entries.json');
  const oldDataPath = path.join(dataDir, 'data.json'); // pre-rename era
  const aliasPath = getAliasFilePath();
  const confirmPath = getConfirmFilePath();

  const hasEntries = fs.existsSync(entriesPath);
  const hasOldData = fs.existsSync(oldDataPath);
  const hasAliases = fs.existsSync(aliasPath);
  const hasConfirm = fs.existsSync(confirmPath);

  if (!hasEntries && !hasOldData && !hasAliases && !hasConfirm) {
    // Fresh install, nothing to migrate
    return null;
  }

  debug('Migrating separate files to unified data.json');

  let entries: CodexData = {};
  if (hasEntries) {
    entries = readJsonFileOr<CodexData>(entriesPath);
  } else if (hasOldData) {
    entries = readJsonFileOr<CodexData>(oldDataPath);
  }

  const unified: UnifiedData = {
    entries,
    aliases: hasAliases ? readJsonFileOr<Record<string, string>>(aliasPath) : {},
    confirm: hasConfirm ? readJsonFileOr<Record<string, true>>(confirmPath) : {},
  };

  ensureDataDirectoryExists();
  if (somethingAtStoreDir()) return null;
  assertLegacyFilesAsFound(asFound);
  saveJsonSorted(unifiedPath, unified as unknown as Record<string, unknown>);

  // Backup old files
  if (hasEntries) backupOldFile(entriesPath);
  if (hasOldData && !hasEntries) backupOldFile(oldDataPath);
  if (hasAliases) backupOldFile(aliasPath);
  if (hasConfirm) backupOldFile(confirmPath);
  return null;
}

/**
 * The review of #346 (3): the renames a first stage did not get to. Killed
 * after it wrote the unified file and before it had renamed `entries.json`,
 * `aliases.json` and `confirm.json` aside, it left them beside that file.
 * The next command migrated the unified file and was then refused for them,
 * and so was every command after it until they were moved by hand, at seven
 * kill points beyond the one F141's rule accepts. Each that holds exactly
 * what its section of the unified file holds is renamed aside here, as that
 * stage would have done.
 *
 * All of them, or none (the pass on that round, D4): they were renamed one
 * by one, so of an older store one of whose files holds something else the
 * files that matched went aside and the command was refused for the one
 * left. The way out that keeps the legacy store was then a migration of
 * what was left: with an `aliases.json` left, one with no flag, and the
 * entry ran. A killed stage leaves every file as the unified file holds
 * it. Where one holds anything else they are an older store of the user's:
 * they all stay, and the look after the stages refuses for them beside the
 * store.
 *
 * None behind a link (D1): the stage reads a unified `data.json` through a
 * symbolic link, and the second stage reads no store file through one. The
 * older files went aside, the second stage refused the link, and with the
 * link deleted, as that refusal says, no legacy file was left to migrate:
 * the store was empty, and the entry ran. They stay, and are migrated once
 * the link is gone.
 */
function renameAsideWhatUnifiedHolds(unified: Record<string, unknown>, asFound: readonly string[]): void {
  if (isSymbolicLink(getUnifiedDataFilePath())) return;
  const sections: [string, unknown][] = [
    [path.join(getDataDirectory(), 'entries.json'), unified.entries ?? {}],
    [getAliasFilePath(), unified.aliases ?? {}],
    [getConfirmFilePath(), unified.confirm ?? {}],
  ];
  const there = sections.filter(([file]) => fs.existsSync(file));
  const holdsItsSection = ([file, section]: [string, unknown]): boolean => isDeepStrictEqual(readJsonFileOr<unknown>(file), section);
  if (there.length === 0 || !there.every(holdsItsSection)) return;
  if (somethingAtStoreDir()) return;
  assertLegacyFilesAsFound(asFound);
  for (const [file] of there) backupOldFile(file);
}

function isSymbolicLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Is something at the global store directory's path: a directory, a file, a
 * link to nothing? Asked with the store's lock held, before the first stage
 * writes or renames: a directory another command's migration put in place
 * since this command's look (its own legacy files being a unified
 * `data.json` and older files that hold something else) had the older files
 * unified and renamed aside beside it. F141's rule is that nothing is; the
 * stage does nothing, and the look after the stages refuses.
 */
function somethingAtStoreDir(): boolean {
  try {
    fs.lstatSync(getGlobalStoreDirPath());
    return true;
  } catch {
    return false;
  }
}

/** The four legacy files, in the order the stage reads them. */
const LEGACY_FILE_NAMES = ['data.json', 'entries.json', 'aliases.json', 'confirm.json'] as const;

/**
 * Each legacy file as a read of it finds it now (the stage reads through a
 * link): which file, its size and when it was written. Empty for a name
 * that leads to no file.
 */
function legacyFilesAsFound(): string[] {
  const dataDir = getDataDirectory();
  return LEGACY_FILE_NAMES.map(name => {
    try {
      const st = fs.statSync(path.join(dataDir, name));
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return '';
    }
  });
}

/**
 * #305 F140, what its lock left: the first stage writes nothing when a
 * legacy file is no longer the one it found. The store's lock keeps other
 * commands out while this one reads, and a lock goes stale after ten
 * seconds: a stage stalled for longer had its lock broken by a second
 * command, which migrated the files, and then read the lists as absent and
 * wrote a unified file with no alias and no flag over that command's. It
 * compares after its reads and before its one write, so a file that has
 * only become unreadable is still refused by its own name (legacyObject).
 * It throws, and the refusal that follows names the file; the next call
 * finds what the other command left.
 */
function assertLegacyFilesAsFound(asFound: readonly string[]): void {
  const now = legacyFilesAsFound();
  const changed = LEGACY_FILE_NAMES.filter((_name, i) => now[i] !== asFound[i]);
  if (changed.length === 0) return;
  throw new Error(`${changed.map(name => path.join(getDataDirectory(), name)).join(', ')} changed while the legacy store was being read (another command migrated it, or another program wrote the file), so nothing was written`);
}

/**
 * A legacy file's object: an empty one for a file that is not there or holds
 * nothing. #305 F138: any other failure throws, and the migration stops on
 * it (getGlobalStore). It was taken for an empty file. unreadableLegacyFile
 * has looked at each file by now, so this is a file that changed between
 * that look and this read.
 */
function readJsonFileOr<T>(filePath: string): T {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return {} as T;
    throw err;
  }
  return legacyObject(filePath, content) as T;
}

/**
 * A legacy file's text as its object; an empty file is an empty one. It
 * throws with the file's name: the refusal that stops the migration repeats
 * the message, and a parse error alone named no file (#305 F138, the
 * confirmation pass on its second round). JSON that is no object throws too
 * (the review's C): a `confirm.json` that had become `null` or `[]` since
 * the look was migrated as a list with no flag.
 */
function legacyObject(filePath: string, text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${filePath} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${filePath} does not hold a JSON object`);
  return parsed as Record<string, unknown>;
}

function backupOldFile(filePath: string): void {
  const backupPath = filePath + '.backup';
  try {
    if (fs.existsSync(filePath)) {
      fs.renameSync(filePath, backupPath);
      debug(`Backed up ${filePath} -> ${backupPath}`);
    }
  } catch (err) {
    debug(`Failed to backup ${filePath}: ${String(err)}`);
  }
}
