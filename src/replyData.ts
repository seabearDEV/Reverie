/**
 * The store-aware half of an export's and an import's `replies` section
 * (#186 slice 10), for `data export|import` and reverie_export|reverie_import:
 * which store each thread is read from and written to. What a section holds,
 * and what an import decides from it, is utils/replySection.ts.
 */
import { loadData, entryStoreOf, type Scope } from './storage';
import { handoffStoreOf } from './reply';
import { resolveScopeForWrite } from './projectResolution';
import { debug } from './utils/debug';
import { deepMerge } from './utils/deepMerge';
import { entriesUnderEntries, storedKeysOf } from './utils/keyCollision';
import { pruneEmptyBranches } from './utils/importSections';
import { expandFlatKeys, flattenObject } from './utils/objectPath';
import { replyStoreDir } from './utils/replyStoreDirs';
import {
  exportReplies, parseRepliesSection, planReplyImport, previewReplyCounts, previewReplyLines, repliesArriving, repliesToAdd,
  retiredByImport, type ExportedReplies, type ReplyPreviewCounts,
} from './utils/replySection';
import { listUnreadableFiles } from './utils/unreadable';
import type { CodexData } from './types';

/** A store's directory for its replies, or undefined (no such store, or a store module mocked in a test). */
function replyDirOf(id: 'project' | 'global'): string | undefined {
  try {
    return replyStoreDir(id);
  } catch (err) {
    debug(`no reply directory for ${id}: ${String(err)}`);
    return undefined;
  }
}

/**
 * The reply threads of the entries an export in `scope` carries (`entries`,
 * as loadData(scope) gave them): each key's from the store its entry is in,
 * the handoff notes from the store they go to in that scope.
 */
export function exportedReplies(entries: CodexData, scope: Scope | undefined, includeEncrypted: boolean): ExportedReplies {
  // No store to read threads from (a store module mocked in a test registers
  // none): nothing to ask the store layer which store holds what.
  if (replyDirOf('project') === undefined && replyDirOf('global') === undefined) return { unreadable: [] };
  return exportReplies(
    Object.keys(flattenObject(entries)), entryStoreOf(scope), handoffStoreOf(scope), replyDirOf, includeEncrypted,
  );
}

/**
 * The store directory an import's replies go to: the store its write
 * resolves to. Undefined when it cannot be had — the write refuses then
 * (#99), or a store module is mocked in a test.
 */
export function writtenReplyDir(scope: Scope | undefined): string | undefined {
  try {
    return replyDirOf(resolveScopeForWrite(scope));
  } catch (err) {
    debug(`no reply directory for the import: ${String(err)}`);
    return undefined;
  }
}

/**
 * A preview's reply lines, decided as the apply decides them (planReplyImport)
 * but on the store `written` as it stands, and the same as counts for
 * `--json` (#305 F27). Undefined when the import touches no thread. Throws
 * the refusal the apply would give; `includesEncrypted` as parseRepliesSection.
 */
export function previewReplies(
  entriesSection: Record<string, unknown> | undefined,
  repliesSection: Record<string, unknown> | undefined,
  merge: boolean,
  written: 'project' | 'global',
  includesEncrypted = false,
): { add: string[]; remove: string[]; retire: string[]; counts: ReplyPreviewCounts } | undefined {
  const replies = repliesSection ? parseRepliesSection(repliesSection, includesEncrypted) : [];
  const replace = !merge && entriesSection !== undefined;
  if (replies.length === 0 && !replace) return undefined;
  const dir = replyDirOf(written);
  const entries = loadData(written);
  // #267: the entries stored under another entry, which the tree cannot show.
  const hidden = [...entriesUnderEntries(storedKeysOf(written)).keys()];
  const incoming = entriesSection ? expandFlatKeys(entriesSection) as CodexData : undefined;
  // A merge drops empty groups first, as computeImportSections does: `{"x": {}}`
  // over a leaf `x` leaves `x` there (review R2).
  const next = incoming === undefined ? undefined
    : replace ? incoming : deepMerge(structuredClone(entries), pruneEmptyBranches(incoming)) as CodexData;
  const going = planReplyImport(dir, replies, replace, { entries, hidden, unreadable: listUnreadableFiles(written) }, next);
  // #305 F59: a superseded reply is not added, and those added retire what they supersede.
  const arriving = repliesArriving(dir, replies);
  const adding = repliesToAdd(dir, arriving.write);
  const added = new Set(adding);
  const retiring = dir === undefined ? []
    : retiredByImport(dir, arriving.write.filter(r => added.has(r.name))).filter(n => !going.includes(n));
  const lines = previewReplyLines(adding, going, retiring);
  return lines.add.length > 0 || lines.remove.length > 0 || lines.retire.length > 0
    ? { ...lines, counts: previewReplyCounts(adding, going, retiring) } : undefined;
}
