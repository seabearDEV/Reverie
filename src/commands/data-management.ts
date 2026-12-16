import { loadData, getValue, setValue, handleError, Scope, validateImportEntries, validateImportAliases, validateImportConfirm } from '../storage';
import { color } from '../formatting';
import { indentValue } from '../utils/wordWrap';
import fs from 'fs';
import { loadAliases, otherStoreAliases, restoredAliasesOverEntries } from '../alias';
import { loadConfirmKeys, assertConfirmListsExportable } from '../confirm';
import { ExportOptions, ImportOptions, ResetOptions } from '../types';
import path from 'path';
import { validateDataType, validateResetType, confirmOrAbort, refusedWithoutTerminal, getInvalidDataTypeMessage, getInvalidResetTypeMessage, printSuccess, printError, printWarning } from './helpers';
import { flattenObject, expandFlatKeys } from '../utils/objectPath';
import { computeImportSections, assertImportedAliasesFree, assertImportedEntriesUnhidden, assertReplaceStorable } from '../utils/importSections';
import { otherStoreEntryKeys, aliasOverEntryMessage, ALIAS_OVER_ENTRY } from '../utils/aliasNames';
import { isEncrypted, maskEncryptedValues } from '../utils/crypto';
import { debug } from '../utils/debug';
import { createAutoBackup } from '../utils/autoBackup';
import { LegacyMigrationRefusal } from '../utils/legacyStore';
import { resetSections, type ResetSection } from '../utils/resetSections';
import { repliesPhrase, replyLeftNote, type ReplyFile } from '../utils/replies';
import {
  ReplyImportRefusal, addedRepliesLine, applyReplyImport, parseRepliesSection, planReplyImport,
  removedRepliesLine, notAddedNotes, retiredLeftImportNote, retiredRepliesLine, unexportedRepliesNote, type ImportedReply,
} from '../utils/replySection';
import { exportedReplies, previewReplies, writtenReplyDir } from '../replyData';
import type { CodexData } from '../types';
import { assertNotTestCheckout, unreadableWriteTargets } from '../utils/directoryStore';
import { findProjectStoreDir, getDataDirectory, isGlobalDataDirectory } from '../utils/paths';
import { findProjectFile, clearProjectFileCache, updateAll, getEffectiveScope, assertProjectScope, loadMeta, storeDirOf } from '../store';
import { ProjectResolutionError, resolveScopeForWrite } from '../projectResolution';
import { wrapExport, tryUnwrapImport } from '../utils/envelope';
import { version as pkgVersion } from '../../package.json';
import { getConfigSetting } from '../config';
import { getBinaryName } from '../utils/binaryName';
import { isJsonMode, setResult } from '../utils/output';
import { StoreUnreadableError, assertSidecarsAsGitHasThem, assertSidecarsWritable, describeUnreadable, markUnreadableShown, displayPath } from '../utils/unreadable';
import { KeyCollisionError, entriesUnderEntries, printableName, storedKeysOf } from '../utils/keyCollision';

function resolveImportMaxBytes(): number {
  const configured = Number(getConfigSetting('import_max_bytes'));
  // Fall back to 50 MB if the config is missing, corrupted, or non-positive.
  // The config loader already clamps negatives to the default, but guard
  // again here so a hand-edited config file can't disable the cap.
  return Number.isFinite(configured) && configured > 0 ? configured : 50 * 1024 * 1024;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
import { getAuditPath } from '../utils/audit';
import { getTelemetryPath, getMissPathsPath } from '../utils/telemetry';
import { scanCodebase, ScaffoldEntry } from './scan';
import { generateClaudeMd, generateAgentsMd, previewInitFile } from './claude-md';

/**
 * The scope -G / -P name. `-P` with no project refuses here, first — before
 * a prompt, a backup or a read (#296): it used to fall back to the global
 * store, so `data reset -P` outside a project emptied the global store with
 * no backup, and `export -P` exported it labeled "project".
 */
function resolveScope(options: { global?: boolean | undefined, project?: boolean | undefined }): Scope | undefined {
  if (options.global) return 'global';
  if (options.project) {
    assertProjectScope('project');
    return 'project';
  }
  return undefined;
}

/** The store a write in `scope` goes to, or undefined when it refuses (#99). */
function writtenStoreOf(scope: Scope | undefined): 'project' | 'global' | undefined {
  try {
    return resolveScopeForWrite(scope);
  } catch {
    return undefined;
  }
}

/** #186 slice 10: the export's `replies` section, saying which reply files it left out. */
function exportedRepliesSection(entries: CodexData, scope: Scope | undefined, includeEncrypted: boolean): Record<string, ReplyFile> | undefined {
  const { section, unreadable } = exportedReplies(entries, scope, includeEncrypted);
  if (unreadable.length > 0) printWarning(unexportedRepliesNote(unreadable));
  return section;
}

// Concrete scope for the envelope meta field. 'auto' (undefined) resolves to
// project when a project store exists, else global — mirroring the lookup
// fallthrough that actually produced the exported data (getEffectiveScope).

/** #305 F151: something is at the name an export with no `-o` would take. */
class ExportNameTaken extends Error {}

/**
 * Write one export file (#305 F151). A file named with `-o` is written as
 * before. A default name is in the working directory, which a cloned
 * repository fills, and it can be told in advance, to the second: that file
 * is created with 'wx'. O_EXCL follows no symbolic link, one that points at
 * nothing included, and writes over nothing.
 */
function writeExportFile(file: string, json: string, named: boolean): void {
  try {
    fs.writeFileSync(file, json, { encoding: 'utf8', mode: 0o600, flag: named ? 'w' : 'wx' });
  } catch (err) {
    if (named || (err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw new ExportNameTaken(
      `Not exporting to ${file}: something is already at that name. Without -o an export makes a new file: it does not write over one, or through a symbolic link. Name the file with -o <file>.`,
    );
  }
}

export function exportData(type: string, options: ExportOptions): { type: string; files: string[] } | undefined {
  debug('exportData called', { type, options });
  if (!validateDataType(type)) {
    printError(getInvalidDataTypeMessage(type), 'INVALID_INPUT');
    return;
  }
  // Before the try: a refusal is reported by the wrapper, as for import and reset.
  const scope = resolveScope(options);
  // #305 F134: before the first file is written, the entries and aliases files of `all --split` included.
  if (type === 'confirm' || type === 'all') assertConfirmListsExportable(scope);
  try {
    const defaultDir = process.cwd();
    const timestamp = new Date().toISOString().replace(/:/g, '-').split('.')[0];
    const indent = options.pretty ? 2 : 0;
    const envelopeScope = getEffectiveScope(scope);
    const includesEncrypted = !!options.includeEncrypted;
    const written: string[] = [];
    // As getOutputFile below reads it: an empty -o is no name.
    const named = !!options.output;

    // Single-file 'all' export (default in v1.12.2+). Produces one wrapped
    // file that `data import all` can consume directly — restores the
    // advertised export-all → import-all round-trip (#76). Pass --split
    // to get the legacy per-section files.
    if (type === 'all' && !options.split) {
      const outputFile = options.output ?? path.join(defaultDir, `reverie-all-${timestamp}.json`);
      const entries = loadData(scope);
      const entriesPayload = includesEncrypted ? entries : maskEncryptedValues(entries);
      const wrapped = wrapExport({
        type: 'all',
        scope: envelopeScope,
        includesEncrypted,
        payload: {
          entries: entriesPayload,
          aliases: loadAliases(scope),
          confirm: loadConfirmKeys(scope),
        },
        replies: exportedRepliesSection(entries, scope, includesEncrypted),
        version: pkgVersion,
      });
      writeExportFile(outputFile, JSON.stringify(wrapped, null, indent), named);
      printSuccess(`All data exported to: ${color.cyan(outputFile)}`);
      if (includesEncrypted) {
        printWarning('Export contains decryptable ciphertext. Store the file securely.');
      }
      return { type, files: [outputFile] };
    }

    // Split path: each section gets its own wrapped file. Runs for single-
    // type exports (entries/aliases/confirm) and for `all --split`.
    const getOutputFile = (typeName: string, defaultName: string): string => {
      if (!options.output) return path.join(defaultDir, defaultName);
      if (type !== 'all') return options.output;
      const ext = path.extname(options.output);
      const base = options.output.slice(0, options.output.length - ext.length);
      return `${base}-${typeName}${ext || '.json'}`;
    };

    if (type === 'entries' || type === 'all') {
      const outputFile = getOutputFile('entries', `reverie-entries-${timestamp}.json`);
      const entries = loadData(scope);
      const entriesPayload = includesEncrypted ? entries : maskEncryptedValues(entries);
      const wrapped = wrapExport({
        type: 'entries',
        scope: envelopeScope,
        includesEncrypted,
        payload: { entries: entriesPayload },
        replies: exportedRepliesSection(entries, scope, includesEncrypted),
        version: pkgVersion,
      });
      writeExportFile(outputFile, JSON.stringify(wrapped, null, indent), named);
      printSuccess(`Entries exported to: ${color.cyan(outputFile)}`);
      if (includesEncrypted) {
        printWarning('Export contains decryptable ciphertext. Store the file securely.');
      }
      written.push(outputFile);
    }

    if (type === 'aliases' || type === 'all') {
      const outputFile = getOutputFile('aliases', `reverie-aliases-${timestamp}.json`);
      const wrapped = wrapExport({
        type: 'aliases',
        scope: envelopeScope,
        includesEncrypted: false,
        payload: { aliases: loadAliases(scope) },
        version: pkgVersion,
      });
      writeExportFile(outputFile, JSON.stringify(wrapped, null, indent), named);
      printSuccess(`Aliases exported to: ${color.cyan(outputFile)}`);
      written.push(outputFile);
    }

    if (type === 'confirm' || type === 'all') {
      const outputFile = getOutputFile('confirm', `reverie-confirm-${timestamp}.json`);
      const wrapped = wrapExport({
        type: 'confirm',
        scope: envelopeScope,
        includesEncrypted: false,
        payload: { confirm: loadConfirmKeys(scope) },
        version: pkgVersion,
      });
      writeExportFile(outputFile, JSON.stringify(wrapped, null, indent), named);
      printSuccess(`Confirm keys exported to: ${color.cyan(outputFile)}`);
      written.push(outputFile);
    }
    return { type, files: written };
  } catch (error) {
    // #305 F151: a refusal that says what is in the way and what to do, not a fault.
    if (error instanceof ExportNameTaken) {
      printError(error.message, 'IO');
      return undefined;
    }
    handleError('Error exporting data:', error);
    return undefined;
  }
}

export async function importData(type: string, file: string, options: ImportOptions): Promise<void> {
  debug('importData called', { type, file, options });
  // Validate type parameter
  if (!validateDataType(type)) {
    printError(getInvalidDataTypeMessage(type), 'INVALID_INPUT');
    return;
  }
  const scope = resolveScope(options);
  try {
    // Check if file exists
    if (!fs.existsSync(file)) {
      printError(`Import file not found: ${file}`, 'NOT_FOUND');
      return;
    }

    // Reject oversized files before reading into memory (#80). Prevents a
    // misplaced heap dump or adversarial payload from OOM'ing the Node
    // process with a cryptic V8 error instead of a clear user message.
    const maxBytes = resolveImportMaxBytes();
    const fileSize = fs.statSync(file).size;
    if (fileSize > maxBytes) {
      printError(
        `Import file too large: ${formatBytes(fileSize)} exceeds the ${formatBytes(maxBytes)} limit. ` +
        `Set the 'import_max_bytes' config if you really need to import a file this size:\n  ${getBinaryName()} config set import_max_bytes ${fileSize}`,
        'INVALID_INPUT'
      );
      return;
    }

    // Parse and validate JSON
    let importedData: unknown;
    try {
      importedData = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      printError('The import file contains invalid JSON.', 'INVALID_INPUT');
      return;
    }

    if (typeof importedData !== 'object' || importedData === null || Array.isArray(importedData)) {
      printError('The import file must contain a JSON object.', 'INVALID_INPUT');
      return;
    }

    const validData = importedData as Record<string, unknown>;

    // Try to unwrap the integrity envelope. Throws on shape errors or
    // sha256 mismatch; returns envelope=null for bare-shape files (back-
    // compat path for pre-v1.12.2 exports and hand-written JSON).
    let envelope;
    let envelopePayload: Record<string, unknown>;
    let envelopeWarnings: string[];
    try {
      const unwrap = tryUnwrapImport(validData, pkgVersion);
      envelope = unwrap.envelope;
      envelopePayload = unwrap.payload;
      envelopeWarnings = unwrap.warnings;
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      return;
    }

    // Type compatibility: envelope.type must match user's requested type,
    // or one side must be 'all' (compatible as a subset extraction).
    if (envelope && envelope.type !== type && envelope.type !== 'all' && type !== 'all') {
      printError(`Import type mismatch: file was exported as '${envelope.type}', but import requested '${type}'.`, 'INVALID_INPUT');
      return;
    }

    envelopeWarnings.forEach(w => printWarning(w));
    // #305 F60: a file that says it carries the ciphertext holds no placeholder.
    const includesEncrypted = envelope?.includesEncrypted === true;

    // Confirm before overwriting unless --force or --preview is used.
    // Surface includesEncrypted so the user knows decryptable ciphertext
    // is about to land in the store.
    if (!options.force && !options.preview) {
      if (refusedWithoutTerminal(`data import ${type}${scopeFlag(options)}`, 'Look over what --preview shows, then pass --force.')) return;
      console.log(color.yellow(`⚠ This will ${options.merge ? 'merge' : 'replace'} your ${type} file.`));
      if (envelope?.includesEncrypted) {
        console.log(color.yellow('⚠ Import contains decryptable ciphertext (includesEncrypted: true).'));
      }
      const confirmed = await confirmOrAbort('Continue? [y/N] ');
      if (!confirmed) return;
    }

    const isAll = type === 'all';

    // Pick the raw per-section values out of the source, preserving the
    // undefined-vs-present distinction. A present-but-malformed section
    // (e.g. `aliases: "not-an-object"`) used to be silently coerced to
    // undefined here and then dropped from the import — letting a torn
    // backup half-apply with no error. Shape-validate explicitly below
    // so #77's transactional guarantee holds for shape errors too (#89).
    const rawEntries: unknown = envelope
      ? envelopePayload.entries
      : (type === 'entries' ? importedData : validData.entries);
    const rawAliases: unknown = envelope
      ? envelopePayload.aliases
      : (type === 'aliases' ? importedData : validData.aliases);
    const rawConfirm: unknown = envelope
      ? envelopePayload.confirm
      : (type === 'confirm' ? importedData : validData.confirm);
    // #186 slice 10: reply threads ride with the entries. A bare `entries`
    // file is the entries themselves, where `replies` is a namespace.
    const rawReplies: unknown = envelope
      ? envelopePayload.replies
      : (type === 'all' ? validData.replies : undefined);

    const isPlainObject = (v: unknown): v is Record<string, unknown> =>
      !!v && typeof v === 'object' && !Array.isArray(v);
    const shapeTypeName = (v: unknown): string =>
      v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;

    const wantsEntries = type === 'entries' || isAll;
    const wantsAliases = type === 'aliases' || isAll;
    const wantsConfirm = type === 'confirm' || isAll;

    if (wantsEntries && rawEntries !== undefined && !isPlainObject(rawEntries)) {
      printError(`Import section 'entries' must be an object (got ${shapeTypeName(rawEntries)}).`, 'INVALID_INPUT');
      return;
    }
    if (wantsAliases && rawAliases !== undefined && !isPlainObject(rawAliases)) {
      printError(`Import section 'aliases' must be an object (got ${shapeTypeName(rawAliases)}).`, 'INVALID_INPUT');
      return;
    }
    if (wantsConfirm && rawConfirm !== undefined && !isPlainObject(rawConfirm)) {
      printError(`Import section 'confirm' must be an object (got ${shapeTypeName(rawConfirm)}).`, 'INVALID_INPUT');
      return;
    }
    if (wantsEntries && rawReplies !== undefined && !isPlainObject(rawReplies)) {
      printError(`Import section 'replies' must be an object (got ${shapeTypeName(rawReplies)}).`, 'INVALID_INPUT');
      return;
    }

    const entriesSection: Record<string, unknown> | undefined =
      wantsEntries && isPlainObject(rawEntries) ? rawEntries : undefined;
    const aliasesSection: Record<string, unknown> | undefined =
      wantsAliases && isPlainObject(rawAliases) ? rawAliases : undefined;
    const confirmSection: Record<string, unknown> | undefined =
      wantsConfirm && isPlainObject(rawConfirm) ? rawConfirm : undefined;
    const repliesSection: Record<string, unknown> | undefined =
      wantsEntries && isPlainObject(rawReplies) ? rawReplies : undefined;

    if (isAll && !entriesSection && !aliasesSection && !confirmSection) {
      printError('Import with type "all" requires {"entries": {...}, "aliases": {...}, "confirm": {...}} (at least one section).', 'INVALID_INPUT');
      return;
    }

    // Preview mode: show diff without modifying data
    if (options.preview) {
      // #305 F29: the store the apply writes, resolved as the apply resolves
      // it, before the try below that calls every error the file's fault:
      // outside a project an unscoped preview refuses (PROJECT_UNRESOLVED)
      // as its apply does, instead of diffing the file against the global store.
      const previewed = resolveScopeForWrite(scope);
      let replyPreview: ReturnType<typeof previewReplies>;
      // Validate raw input the same way the apply path does. Pre-fix the
      // preview silently dropped bad keys via flattenObject's prototype-
      // getter trap, so the user saw a clean preview for an import the
      // apply would reject.
      try {
        if (entriesSection) validateImportEntries(entriesSection, includesEncrypted);
        if (aliasesSection) {
          const hasNonStringValues = Object.values(aliasesSection).some(v => typeof v !== 'string');
          if (!hasNonStringValues) validateImportAliases(aliasesSection);
        }
        if (confirmSection) validateImportConfirm(confirmSection);
        // #279: an alias the apply would refuse, refused here too — checked
        // against the store the import writes, as it stands.
        if (aliasesSection) {
          assertImportedAliasesFree({ entries: entriesSection, aliases: aliasesSection }, !!options.merge, {
            entries: () => loadData(previewed),
            aliases: () => loadAliases(previewed),
            otherEntryKeys: () => otherStoreEntryKeys(previewed),
          });
        }
        // #305 F8: an entry the apply would refuse under an alias name, refused here too.
        assertImportedEntriesUnhidden({ entries: entriesSection, aliases: aliasesSection }, !!options.merge, {
          entries: () => loadData(previewed),
          aliases: () => loadAliases(previewed),
          written: previewed,
          otherAliases: () => otherStoreAliases(previewed),
        });
        // #186 slice 10: the replies, as the apply decides them, on the store as it stands.
        replyPreview = previewReplies(entriesSection, repliesSection, !!options.merge, previewed, includesEncrypted);
      } catch (err) {
        // #305 F129: but not a global store that cannot be opened, which is IO as everywhere.
        if (err instanceof LegacyMigrationRefusal) throw err;
        // The file is what is wrong, not the store or the process.
        printError(err instanceof Error ? err.message : String(err), 'INVALID_INPUT');
        return;
      }
      showImportPreview({ entries: entriesSection, aliases: aliasesSection, confirm: confirmSection }, !!options.merge, previewed, replyPreview);
      return;
    }

    // #186 slice 10 (review R3): a reply section the apply would refuse is
    // refused before a replace's backup, so a refusal leaves no backup behind
    // (or rotates an older one out). Asked of the store the write resolves
    // to; when there is none, the backup and the write refuse as before. The
    // apply decides again under the store's lock.
    if (!options.merge && repliesSection) {
      const target = writtenStoreOf(scope);
      if (target !== undefined) {
        try {
          if (entriesSection) validateImportEntries(entriesSection, includesEncrypted);
          previewReplies(entriesSection, repliesSection, false, target, includesEncrypted);
        } catch (err) {
          if (err instanceof LegacyMigrationRefusal) throw err;   // #305 F129: IO, not the file's fault
          printError(err instanceof Error ? err.message : String(err), 'INVALID_INPUT');
          return;
        }
      }
    }

    // Validate every section up front BEFORE any save. This fixes #77
    // failure mode #2: a validation error in aliases or confirm used to
    // fire AFTER entries had already been written, leaving the store
    // partially applied. Validators also run before expandFlatKeys because
    // flattenObject's __proto__ getter trap silently normalizes some bad
    // keys and erases the evidence that the input was invalid. And before a
    // replace's backup (#305 F28), as reverie_import: a refused file leaves
    // no backup behind and rotates none out.
    let replies: ImportedReply[] = [];
    try {
      if (entriesSection) validateImportEntries(entriesSection, includesEncrypted);
      if (aliasesSection) {
        if (Object.values(aliasesSection).some(v => typeof v !== 'string')) {
          printError('Alias values must all be strings (dot-notation paths).', 'INVALID_INPUT');
          return;
        }
        validateImportAliases(aliasesSection);
      }
      if (confirmSection) validateImportConfirm(confirmSection);
      if (repliesSection) replies = parseRepliesSection(repliesSection, includesEncrypted);
    } catch (err) {
      // The file is what is wrong, not the store or the process.
      printError(err instanceof Error ? err.message : String(err), 'INVALID_INPUT');
      return;
    }

    // Auto-backup before destructive import (replace, not merge). If the
    // backup throws, abort — a destructive import with no rollback point
    // is exactly the failure mode #74 was filed to prevent.
    if (!options.merge) {
      // #305 S1, F105: and an alias or entry the apply would refuse (#279,
      // F8, F12), refused before the backup too; thrown as the apply throws
      // it. Where no store resolves, the backup refuses as before.
      const target = writtenStoreOf(scope);
      if (target !== undefined) {
        assertReplaceStorable({ entries: entriesSection, aliases: aliasesSection, confirm: confirmSection }, {
          entries: () => loadData(target),
          meta: () => loadMeta(target),
          aliases: () => loadAliases(target),
          stored: () => storedKeysOf(target),
          written: target,
          otherAliases: () => otherStoreAliases(target),
          otherEntryKeys: () => otherStoreEntryKeys(target),
          unreadable: (keys, sidecars) => unreadableWriteTargets(storeDirOf(target), keys, sidecars),
        });
        // #305 F156 (review of #351): and what git shows of the sidecars,
        // which the store refuses after the backup.
        assertSidecarsAsGitHasThem(target, [...(aliasesSection ? ['aliases'] as const : []), ...(confirmSection ? ['confirm'] as const : [])]);
      }
      try {
        createAutoBackup('pre-import', scope);
      } catch (err) {
        if (err instanceof ProjectResolutionError || err instanceof LegacyMigrationRefusal) throw err;   // #296, #305 F129: a refusal, not a failed backup
        printError(`Aborting: auto-backup failed (${err instanceof Error ? err.message : String(err)}). No changes were made.`, 'IO');
        return;
      }
    }

    // Compute the final per-section payloads (shared #133 contract: omitted
    // sections are never touched), then commit them together in a single
    // store write. Closes the cross-section tear window: even with process
    // death or disk error mid-apply, the store never ends up with new
    // entries and stale aliases / confirm (or vice versa).
    const written = getEffectiveScope(scope);
    const otherKeys = aliasesSection ? otherStoreEntryKeys(written) : [];
    // #305 F8: the other store's aliases, which an imported entry must not
    // be named after either; read before the lock, as its keys are.
    const otherAliases = entriesSection ? otherStoreAliases(written) : undefined;
    let hiddenRemoved: string[] = [];
    // #186 slice 10: the store the import writes keeps the replies (handoff
    // notes too: a `set` in this scope writes there). Asked only when the
    // import can touch a thread, so an import without replies does as before.
    const replace = !options.merge && entriesSection !== undefined;
    const replyDir = replies.length > 0 || replace ? writtenReplyDir(scope) : undefined;
    let repliesGoing: string[] = [];
    updateAll(current => {
      const next = computeImportSections(
      {
        entries: entriesSection,
        aliases: aliasesSection as Record<string, string> | undefined,
        confirm: confirmSection as Record<string, true> | undefined,
      },
      !!options.merge,
      {
        // The merge base is the one store the import writes to. In the
        // default scope `loadData(scope)` and its siblings return the project
        // layered over the global store, so every merge copied the global
        // entries, aliases and confirm flags into the project — and where a
        // global key differed from a project key only by case, replaced the
        // project's value with the global one. Read under that store's lock
        // (#254): a base loaded earlier drops whatever was written since.
        entries: () => current.entries,
        aliases: () => current.aliases,
        confirm: () => current.confirm,
        hidden: () => current.hidden,
        // #279: an imported alias must not be named after an entry of the
        // other store either. Read before the lock, as that store is not
        // the one written.
        otherEntryKeys: () => otherKeys,
        written,
        otherAliases: () => otherAliases,
      },
      );
      hiddenRemoved = next.removed ?? [];
      // Refuses a reply no entry will own; decides what a replace takes.
      repliesGoing = planReplyImport(replyDir, replies, replace, current, next.entries);
      return next;
    }, scope);
    const replyOutcome = applyReplyImport(replyDir, repliesGoing, replies);

    if (entriesSection) printSuccess(`Entries ${options.merge ? 'merged' : 'imported'} successfully`);
    if (replyOutcome.removed.done > 0) printSuccess(removedRepliesLine(replyOutcome.removed.done));
    for (const l of replyOutcome.removed.left) printWarning(replyLeftNote(l));
    const { added, present } = replyOutcome.added;
    if (added + present + replyOutcome.superseded > 0) printSuccess(addedRepliesLine(added, present, replyOutcome.superseded));
    for (const note of notAddedNotes(replyOutcome.added.left)) printWarning(note);
    // #305 F59: the stored replies the imported ones supersede.
    if (replyOutcome.retired.done > 0) printSuccess(retiredRepliesLine(replyOutcome.retired.done));
    for (const l of replyOutcome.retired.left) printWarning(retiredLeftImportNote(l));
    // #305 L20: the entries hidden under another entry that the replace deleted.
    if (hiddenRemoved.length > 0) {
      printWarning(`The replace also removed ${hiddenRemoved.length === 1 ? 'an entry' : `${hiddenRemoved.length} entries`} stored under another entry, which a listing does not show: ${hiddenRemoved.join(', ')}`);
    }
    if (aliasesSection) printSuccess(`Aliases ${options.merge ? 'merged' : 'imported'} successfully`);
    if (confirmSection) printSuccess(`Confirm keys ${options.merge ? 'merged' : 'imported'} successfully`);
    // #305 F27: what the lines above say, for --json.
    if (isJsonMode()) {
      setResult({
        store: written,
        mode: options.merge ? 'merge' : 'replace',
        sections: [entriesSection && 'entries', aliasesSection && 'aliases', confirmSection && 'confirm'].filter(Boolean),
        ...((entriesSection !== undefined || replies.length > 0) && {
          replies: {
            added, present, removed: replyOutcome.removed.done, superseded: replyOutcome.superseded, retired: replyOutcome.retired.done,
          },
          hiddenRemoved,
        }),
      });
    }
    // #305 L45: a pair the file brought back is said, as lint reports it.
    if (aliasesSection) {
      for (const p of restoredAliasesOverEntries(Object.keys(aliasesSection), getEffectiveScope(scope))) {
        printWarning(aliasOverEntryMessage(p), ALIAS_OVER_ENTRY);
      }
    }
  } catch (error) {
    // #186 slice 10: the file is what is wrong (a reply no entry will own).
    if (error instanceof ReplyImportRefusal) {
      printError(error.message, error.code);
      return;
    }
    handleError('Error importing data:', error);
  }
}

/** The store the command named, for a message that repeats it: without the flag it would name another. */
function scopeFlag(options: { global?: boolean | undefined; project?: boolean | undefined }): string {
  return options.global ? ' -G' : options.project ? ' -P' : '';
}

export async function resetData(type: string, options: ResetOptions): Promise<void> {
  debug('resetData called', { type, options });
  // Validate type parameter
  if (!validateResetType(type)) {
    printError(getInvalidResetTypeMessage(type), 'INVALID_INPUT');
    return;
  }
  const scope = resolveScope(options);
  try {
    // Confirm before resetting unless --force is used
    if (!options.force) {
      if (refusedWithoutTerminal(`data reset ${type}${scopeFlag(options)}`, 'Pass --force to reset without being asked.')) return;
      console.log(color.yellow(`⚠ This will reset your ${type} to an empty state.`));
      const confirmed = await confirmOrAbort('Continue? [y/N] ');
      if (!confirmed) return;
    }

    // Log-file resets (audit, telemetry, miss-paths) — global only, no backup needed
    if (type === 'audit' || type === 'telemetry' || type === 'miss-paths') {
      const file = type === 'audit' ? getAuditPath() : type === 'telemetry' ? getTelemetryPath() : getMissPathsPath();
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
      const label = type === 'audit' ? 'Audit log' : type === 'telemetry' ? 'Telemetry' : 'Miss-path log';
      printSuccess(`${label} has been cleared`);
      return;
    }

    // #305 L51: the store the reset writes, resolved before its backup, as
    // reverie_reset does. An unscoped reset that refused (no project, or one
    // this process is not using) wrote a global backup first.
    const target = resolveScopeForWrite(scope);

    // #305 F152, F156 (review of #351): what the store would refuse, asked
    // before the backup, which a refused reset otherwise leaves behind,
    // rotating the oldest one out.
    assertSidecarsWritable(() => target, type === 'all' ? ['aliases', 'confirm'] : type === 'aliases' || type === 'confirm' ? [type] : [], true);

    // Auto-backup before reset. Abort if the backup can't be written —
    // see #74.
    try {
      createAutoBackup('pre-reset', target);
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof LegacyMigrationRefusal) throw err;   // #296, #305 F129: a refusal, not a failed backup
      printError(`Aborting: auto-backup failed (${err instanceof Error ? err.message : String(err)}). No changes were made.`);
      return;
    }

    // #305 L16 (owner decision 2026-11-28): see resetSections. The backup
    // above holds the bytes of every file it removes.
    const { kept, replies, repliesLeft } = resetSections(type as ResetSection, target);
    // #189: the reply threads go with the entries.
    const withReplies = replies > 0 ? `, with ${repliesPhrase(replies)}` : '';
    if (type === 'entries' || type === 'all') printSuccess(`Entries have been reset to an empty state${withReplies}`);
    if (type === 'aliases' || type === 'all') printSuccess('Aliases have been reset to an empty state');
    if (type === 'confirm' || type === 'all') printSuccess('Confirm keys have been reset to an empty state');
    // #305 F83: a path holding a control character, spelled `$'…'`.
    for (const p of kept) printWarning(`${printableName(displayPath(p))} was left: it is a directory in an entry's place, and the store does not remove a directory.`);
    for (const l of repliesLeft) printWarning(replyLeftNote(l));
  } catch (error) {
    handleError('Error resetting data:', error);
  }
}

/**
 * One change an import preview lists, as its line shows it (#305 F27:
 * `--json` carries them so).
 */
interface ImportChange {
  op: 'add' | 'modify' | 'remove';
  key: string;
  /** The value the store holds: a modify's or a remove's. */
  from?: string;
  /** The value the file brings: an add's or a modify's. */
  to?: string;
  /** A replace's removal of an entry stored under another entry: that entry (#305 L20). */
  hiddenUnder?: string;
}

function computeDiff(current: Record<string, string>, incoming: Record<string, string>, merge: boolean): ImportChange[] {
  const changes: ImportChange[] = [];
  // #305 F69: own keys only. Both are plain objects, and `key in` is true
  // for `toString` in either, which read the inherited function.
  const has = Object.hasOwn;

  if (merge) {
    const allKeys = new Set([...Object.keys(current), ...Object.keys(incoming)]);
    for (const key of [...allKeys].sort()) {
      const inCurrent = has(current, key);
      const inImport = has(incoming, key);
      if (inImport && !inCurrent) {
        changes.push({ op: 'add', key, to: incoming[key] });
      } else if (inImport && inCurrent && current[key] !== incoming[key]) {
        changes.push({ op: 'modify', key, from: current[key], to: incoming[key] });
      }
      // unchanged keys are omitted for brevity
    }
  } else {
    // Replace mode: everything current is removed, everything incoming is added
    for (const key of Object.keys(current).sort()) {
      if (!has(incoming, key) || current[key] !== incoming[key]) {
        changes.push({ op: 'remove', key, from: current[key] });
      }
    }
    for (const key of Object.keys(incoming).sort()) {
      if (!has(current, key) || current[key] !== incoming[key]) {
        changes.push({ op: 'add', key, to: incoming[key] });
      }
    }
  }

  return changes;
}

/** A change's preview line. */
function changeLine(c: ImportChange): string {
  // #305 F54: a value's further lines start past the rows' own indent.
  const shown = (v: string | undefined): string => indentValue(String(v), '  ');
  if (c.hiddenUnder !== undefined) return color.red(`  [remove] ${c.key} (hidden under '${c.hiddenUnder}')`);
  if (c.op === 'add') return color.green(`  [add]    ${c.key}: ${shown(c.to)}`);
  if (c.op === 'modify') return color.yellow(`  [modify] ${c.key}: ${shown(c.from)} → ${shown(c.to)}`);
  return color.red(`  [remove] ${c.key}: ${shown(c.from)}`);
}

function showImportPreview(sections: {
  entries?: Record<string, unknown> | undefined;
  aliases?: Record<string, unknown> | undefined;
  confirm?: Record<string, unknown> | undefined;
}, merge: boolean, written: 'project' | 'global', replies?: ReturnType<typeof previewReplies>): void {
  const { entries: entriesSection, aliases: aliasesSection, confirm: confirmSection } = sections;
  const changes: { entries?: ImportChange[]; aliases?: ImportChange[]; confirm?: ImportChange[] } = {};

  // #305 L36/L37: every section is diffed against the store the import
  // writes (-G / -P, else the project's when there is one), never the
  // merged view: an import changes only that store's entries, aliases and
  // flags, and the merged view showed the other store's as removed, or hid
  // a name the import adds because the other store had it.
  if (entriesSection) {
    const currentFlat = flattenObject(loadData(written));
    const importFlat = flattenObject(expandFlatKeys(entriesSection));
    // #305 F88: an encrypted value shows as `[encrypted]`, as `get` and an export show it.
    const mask = (v: string): string => isEncrypted(v) ? '[encrypted]' : v;
    changes.entries = computeDiff(currentFlat, importFlat, merge).map(c => ({
      ...c, ...(c.from !== undefined && { from: mask(c.from) }), ...(c.to !== undefined && { to: mask(c.to) }),
    }));
    if (!merge) {
      // #305 L20: a replace also deletes each entry stored under another
      // entry (#267) that the file does not hold. The tree above cannot show
      // them, so the preview said "No changes would be made" for a replace
      // that deleted one. Read from the store the import writes.
      loadData(written);
      for (const [key, under] of [...entriesUnderEntries(storedKeysOf(written))].sort(([a], [b]) => a.localeCompare(b))) {
        if (!Object.hasOwn(importFlat, key)) changes.entries.push({ op: 'remove', key, hiddenUnder: under });
      }
    }
  }

  if (aliasesSection) {
    const currentAliases = loadAliases(written);
    const currentFlat: Record<string, string> = {};
    const importFlat: Record<string, string> = {};
    for (const [k, v] of Object.entries(currentAliases)) currentFlat[k] = v;
    for (const [k, v] of Object.entries(aliasesSection)) importFlat[k] = String(v);
    changes.aliases = computeDiff(currentFlat, importFlat, merge);
  }

  if (confirmSection) {
    const currentConfirm = loadConfirmKeys(written);
    const currentFlat: Record<string, string> = {};
    const importFlat: Record<string, string> = {};
    for (const k of Object.keys(currentConfirm)) currentFlat[k] = 'true';
    for (const k of Object.keys(confirmSection)) importFlat[k] = 'true';
    changes.confirm = computeDiff(currentFlat, importFlat, merge);
  }

  // #305 F27: what the lines below say, for --json. A confirm flag has no value.
  if (isJsonMode()) {
    setResult({
      store: written,
      mode: merge ? 'merge' : 'replace',
      sections: {
        ...(changes.entries && { entries: changes.entries }),
        ...(changes.aliases && { aliases: changes.aliases }),
        ...(changes.confirm && { confirm: changes.confirm.map(({ op, key }) => ({ op, key })) }),
      },
      ...(replies && { replies: replies.counts }),
    });
    return;
  }

  let hasChanges = false;
  const section = (title: string, list: ImportChange[] | undefined): void => {
    if (!list) return;
    console.log(color.bold(`${title} (${merge ? 'merge' : 'replace'}):`));
    if (list.length > 0) {
      list.forEach(c => console.log(changeLine(c)));
      hasChanges = true;
    } else {
      console.log(color.gray('  No changes'));
    }
  };
  section('Entries', changes.entries);
  section('Aliases', changes.aliases);
  section('Confirm keys', changes.confirm);

  // #186 slice 10: only when the import touches a thread, so a store
  // without replies previews as before.
  if (replies) {
    console.log(color.bold(`Replies (${merge ? 'merge' : 'replace'}):`));
    replies.remove.forEach(l => console.log(color.red(l)));
    replies.retire.forEach(l => console.log(color.red(l)));
    replies.add.forEach(l => console.log(color.green(l)));
    hasChanges = true;
  }

  if (!hasChanges) {
    console.log(color.gray('No changes would be made.'));
  }

  console.log(color.gray('\nThis is a preview. No data was modified.'));
}

const PERSISTENCE_VALUE = '.reverie/ = project knowledge store (any agent, file-per-entry layout). CLAUDE.md = Claude behavioral directives. MEMORY.md = personal user preferences. Rule: if another agent would benefit, it belongs in .reverie/.';

export function handleProjectFile(options: {
  remove?: boolean;
  scaffold?: boolean;
  scan?: boolean;
  claude?: boolean;
  agents?: boolean;
  force?: boolean;
  dryRun?: boolean;
}): void {
  if (options.remove) {
    const projectPath = findProjectFile();
    if (!projectPath) {
      printError('No .reverie project store found in current directory tree.', 'NOT_FOUND');
      return;
    }
    // findProjectFile may return either a `.reverie/` directory (v1.0.0-beta.1+)
    // or a legacy `.codexcli.json` single-file (pre-v1.10). rmSync handles both
    // uniformly with `recursive: true`.
    assertNotTestCheckout(projectPath);   // #274: never the checkout's own store under test
    fs.rmSync(projectPath, { recursive: true, force: true });
    clearProjectFileCache();
    printSuccess(`Removed: ${projectPath}`);
    return;
  }

  const cwd = process.cwd();
  const target = path.join(cwd, '.reverie');
  // #274: under the test suite, nothing init writes — the store, its
  // entries, CLAUDE.md, AGENTS.md — may land in the checkout.
  if (!options.dryRun) assertNotTestCheckout(target);

  // A store this process would not use is refused before anything is
  // created: its seeds went to the global store, and since #296 they would
  // be refused half-way, after the directory was made.
  const unused = initTargetUnused(cwd, target);
  if (unused) {
    printError(unused, 'PROJECT_UNRESOLVED');
    return;
  }
  // #305 F47: the walk never takes a store at a filesystem root (paths.ts
  // walkDeclines), so the one init made there was not used and its seeds
  // refused. RVR_PROJECT naming it is the opt-in: initTargetUnused has let
  // through only one that names this directory or its store.
  if (!process.env.RVR_PROJECT && cwd === path.parse(cwd).root) {
    printError(`Cannot initialize: ${cwd} is a filesystem root, and the walk never takes a store at a filesystem root, so the one init would create here would not be used. Run init in a project directory, or set RVR_PROJECT=${target} to use a store here. Nothing was created.`, 'INVALID_INPUT');
    return;
  }

  // Single stat call to determine the target's state. lstat: a symlinked
  // store directory is never used (#159), so init must not build on one.
  let targetStat: ReturnType<typeof fs.lstatSync> | null = null;
  try {
    targetStat = fs.lstatSync(target);
  } catch { /* ENOENT — target doesn't exist yet */ }

  // Check for the edge case where target exists but is not a directory
  // (e.g. a leftover legacy file). mkdirSync would throw EEXIST in that case.
  if (targetStat !== null && !targetStat.isDirectory()) {
    const kind = targetStat.isFile() ? 'file' : targetStat.isSymbolicLink() ? 'symlink' : 'non-directory';
    printError(
      `Cannot initialize: '${target}' already exists as a ${kind}. ` +
      `Remove it manually before running '${getBinaryName()} init'.`,
      'INVALID_INPUT'
    );
    return;
  }

  const existed = targetStat !== null;

  // Create .reverie/ directory with empty sidecars if it doesn't exist
  if (!existed) {
    if (options.dryRun) {
      // #305 F32: not "Created": a dry run writes nothing.
      console.log(`Would create: ${target}`);
    } else {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      // Seed empty sidecars so the store has a consistent initial state
      fs.writeFileSync(path.join(target, '_aliases.json'), '{}\n', { mode: 0o600 });
      fs.writeFileSync(path.join(target, '_confirm.json'), '{}\n', { mode: 0o600 });
      clearProjectFileCache();
      printSuccess(`Created: ${target}`);
    }
  }

  // Scan codebase and populate entries (unless --no-scan)
  const shouldScan = options.scan !== false;
  // What the checks above cannot foresee (the walk stops at the global data
  // directory, say): the seeds would be refused one by one. Say what happened.
  if (shouldScan && !options.dryRun) {
    try {
      assertProjectScope('project');
    } catch (err) {
      if (!(err instanceof ProjectResolutionError)) throw err;
      printError(`${existed ? 'Found' : 'Created'} ${target}, but this process does not resolve it as the project store, so nothing was seeded. Check RVR_PROJECT and RVR_NO_PROJECT, and run \`${getBinaryName()} init\` where the store resolves.`, 'PROJECT_UNRESOLVED');
      return;
    }
  }
  if (shouldScan) {
    if (options.dryRun) {
      const discovered = scanCodebase(cwd);
      if (discovered.length > 0) {
        console.log(color.bold('Would scaffold:'));
        for (const { key, value } of discovered) {
          console.log(`  ${key}: ${value}`);
        }
      } else {
        printWarning('No project information detected.');
      }
    } else {
      scaffoldProject();
    }
  }

  // Seed conventions.persistence (unless --no-scan or it already exists)
  if (shouldScan && !options.dryRun) {
    if (!seedKeyTaken('conventions.persistence') && seedEntry('conventions.persistence', PERSISTENCE_VALUE)) {
      console.log(`  ${color.green('+')} conventions.persistence: ${color.white(PERSISTENCE_VALUE)}`);
    }

    // Seed context.initialized marker for agents to detect fresh scaffold
    if (!seedKeyTaken('context.initialized')) {
      const markerValue = 'scaffold — arch.* and context.* namespaces need deep analysis by an AI agent';
      if (seedEntry('context.initialized', markerValue)) {
        console.log(`  ${color.green('+')} context.initialized: ${color.white(markerValue)}`);
      }
    }
  }

  // Generate CLAUDE.md (unless --no-claude)
  if (options.claude !== false) {
    if (options.dryRun) {
      const content = generateClaudeMd({ cwd, dryRun: true });
      if (content) previewInitFile(cwd, 'CLAUDE.md', content, options.force);
    } else {
      generateClaudeMd({ cwd, force: options.force });
    }
  }

  // Generate agent-agnostic AGENTS.md (unless --no-agents). Describes the
  // CLI-driven workflow for agents that cannot run an MCP server (#117 WS2).
  if (options.agents !== false) {
    if (options.dryRun) {
      const content = generateAgentsMd({ cwd, dryRun: true });
      if (content) previewInitFile(cwd, 'AGENTS.md', content, options.force);
    } else {
      generateAgentsMd({ cwd, force: options.force });
    }
  }
}

/**
 * init's "is this seed key already there?" probe. A file that exists but does
 * not parse (#215) is taken: init must not write over it — setValue would
 * refuse anyway — and must not stop half-way either, with some seeds written
 * and CLAUDE.md / AGENTS.md never generated. Two branches both running the
 * first-session bootstrap is exactly how `context.initialized` conflicts.
 */
function seedKeyTaken(key: string): boolean {
  try {
    return getValue(key, 'project') !== undefined;
  } catch (err) {
    if (!(err instanceof StoreUnreadableError)) throw err;
    printWarning(`Skipped ${key}: ${describeUnreadable(err.files[0])}.`);
    markUnreadableShown(err.files);
    return true;
  }
}

/**
 * Write one init seed. A key that collides with an entry already in the store
 * (#216, #224) is skipped with a warning, as an unreadable one is: init must
 * not remove what is there, and must not stop half-way either.
 */
function seedEntry(key: string, value: string): boolean {
  try {
    setValue(key, value, 'project');
    return true;
  } catch (err) {
    if (!(err instanceof KeyCollisionError)) throw err;
    printWarning(`Skipped ${key}: ${err.message}`);
    return false;
  }
}

function mergeScaffoldEntries(discovered: ScaffoldEntry[]): number {
  if (discovered.length === 0) {
    printWarning('No project information detected.');
    return 0;
  }

  // Deduplicate by key (first wins — e.g., package.json name over go.mod module)
  const seen = new Set<string>();
  const unique = discovered.filter(e => {
    if (seen.has(e.key)) return false;
    seen.add(e.key);
    return true;
  });

  // Merge into existing project data (skip keys that already exist)
  let count = 0;
  for (const { key, value } of unique) {
    if (seedKeyTaken(key)) continue;
    if (!seedEntry(key, value)) continue;
    console.log(`  ${color.green('+')} ${key}: ${color.white(value)}`);
    count++;
  }

  if (count === 0) {
    console.log(color.gray('  All discovered entries already exist. Nothing to add.'));
  } else {
    printSuccess(`Scaffolded ${count} ${count === 1 ? 'entry' : 'entries'}.`);
  }

  return count;
}

/**
 * Why the store init would create in `cwd` would not be the project store
 * this process uses, or undefined. Checked before init creates anything.
 */
function initTargetUnused(cwd: string, target: string): string | undefined {
  if (process.env.RVR_NO_PROJECT) {
    return `Cannot initialize: RVR_NO_PROJECT is set, so no project store is used and the one init would create in ${cwd} would be ignored. Unset RVR_NO_PROJECT and retry. Nothing was created.`;
  }
  // #305 L59: in $HOME, ./.reverie is the global data directory.
  if (isGlobalDataDirectory(target)) {
    return `Cannot initialize: ${target} is the global data directory, which is never a project store. Run init in a project directory. Nothing was created.`;
  }
  const envPath = process.env.RVR_PROJECT;
  if (envPath) {
    const resolved = path.resolve(envPath);
    if (resolved !== target && resolved !== cwd) {
      const found = findProjectStoreDir();
      if (!found) {
        return `Cannot initialize: RVR_PROJECT is set to ${envPath}, which holds no project store, so the one init would create in ${cwd} would not be used. Unset RVR_PROJECT, or point it at ${target}, and retry. Nothing was created.`;
      }
      // #305 L53: another project's store. Init made an empty one here and
      // seeded that one. The same store by another spelling (a symlink, a
      // legacy .codexcli/ just migrated) is this one.
      if (realPath(found) !== path.join(realPath(cwd), '.reverie')) {
        return `Cannot initialize: RVR_PROJECT is set to ${envPath}, which names the project store at ${found}, so a store in ${cwd} would not be used and init would seed that one. Unset RVR_PROJECT, or point it at ${target}, and retry. Nothing was created.`;
      }
    }
    return undefined;
  }
  // #305 L52: the walk-up stops at the global data directory before it
  // looks for a store there (paths.ts), so the one init would create would
  // not be used. It was created, and then the seeds refused.
  if (path.resolve(cwd) === path.resolve(getDataDirectory())) {
    return `Cannot initialize: ${cwd} is the global data directory, where no project store is looked for, so the one init would create here would not be used. Run init in a project directory. Nothing was created.`;
  }
  return undefined;
}

/** `p` with its links resolved, or as given when it cannot be. */
function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function scaffoldProject(): void {
  const discovered = scanCodebase(process.cwd());
  mergeScaffoldEntries(discovered);
}
