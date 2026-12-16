#!/usr/bin/env bun
/* eslint-disable @typescript-eslint/require-await */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { execSync } from "child_process";
import fs from "fs";
import path from "path";

import { loadData, getValue, getValueWithStore, setValue, setValueWithMeta, removeValue, getEntriesFlat, Scope, validateImportEntries, validateImportAliases, validateImportConfirm } from "./storage";
import { dueFoldHint, dueHeading, dueStoreMark, dueSummary, dueThreads, foldDueNote, foldLeftNote, foldRefusal, foldedLine, threadFoldDue } from "./compaction";
import { isValidEntryKey, unreadableWriteTargets } from "./utils/directoryStore";
import {
  flattenObject,
  expandFlatKeys,
  setNestedValue,
} from "./utils/objectPath";
import {
  loadAliases,
  setAlias,
  removeAlias,
  resolveTypedName,
  aliasListed,
  globalAliasLeft,
  globalAliasRemovalMessage,
  buildKeyToAliasMap,
  renameAliasAnswer,
  aliasSetRefusal,
  globalAliasesLeftByRemoval,
  removalNotes,
  type AliasErrorDetail,
  nameView,
  resolveNameNow,
  unreadableAliasMapsFor,
  assertAliasMapsReadable,
  unreadableGlobalAliasesFor,
  unreadableGlobalAliasesReason,
  assertNoAliasHidesNow,
  aliasOverEntryFor,
  restoredAliasesOverEntries,
  otherStoreAliases,
} from "./alias";
import { chainMemberContext, typedContext } from "./utils/nameResolver";
import {
  ensureDataDirectoryExists,
  setProjectRootOverride,
  projectStoreInUse,
} from "./utils/paths";
import { fileURLToPath } from "url";
import { hasProjectStore, updateStore, updateAll, loadMeta, loadMetaMerged, getStalenessTag, getEffectiveScope, assertProjectScope, rescanStores, storeDirOf } from "./store";
import { copyFlaggedLine, gatedCopySources } from "./copy";
import { resetSections } from "./utils/resetSections";
import { repliesPhrase, replyLeftNote, REPLY_TYPES, type CascadeOutcome, type ReplyFile } from "./utils/replies";
import {
  ReplyImportRefusal, addedRepliesLine, applyReplyImport, parseRepliesSection, planReplyImport,
  removedRepliesLine, notAddedNotes, retiredLeftImportNote, retiredRepliesLine, unexportedRepliesNote, type ImportedReply,
} from "./utils/replySection";
import { exportedReplies, previewReplies, writtenReplyDir } from "./replyData";
import { threadFor, threadLines } from "./utils/threadView";
import { HANDOFF_KEY } from "./utils/handoff";
import { replyTo, ReplyRefusal, orphanedRepliesUnder, removeOrphanedThreads, retiredLeftNote, retiredLine, handoffStoreOf, isHandoffKey, handoffPostWarning } from "./reply";
// #305 F110: for its warnings, `resolve` registers what it says of a file it cannot rebuild (registerRebuildRefusal).
import "./resolve";
import { createAutoBackup } from "./utils/autoBackup";
import { LegacyMigrationRefusal } from "./utils/legacyStore";
import { hasConfirm, loadConfirmKeys, flagsListedUnder, assertConfirmListsExportable } from "./confirm";
import { renameKey, RenameRefusal, renameNotes } from "./rename";
import { loadConfig, getConfigSetting, setConfigSetting, unsetConfigSetting, VALID_CONFIG_KEYS } from "./config";
import { computeImportSections, assertImportedAliasesFree, assertImportedEntriesUnhidden, assertReplaceStorable } from "./utils/importSections";
import { assertAliasNameFreeNow, otherStoreEntryKeys, aliasOverEntryMessage } from "./utils/aliasNames";
import { KeyCollisionError, assertKeysWritable, pairsProblem, renameDestinationProblem, hiddenKeysUnder, storedSpellingOf, entriesUnderEntries, storedKeysOf, printableName, quotedName, spelledName, shownCommand, jsonName } from "./utils/keyCollision";
import { version as pkgVersion } from "../package.json";
import { wrapExport, tryUnwrapImport } from "./utils/envelope";
import { formatTree, resetColorCache } from "./formatting";
import { indentValue, shownLogValue, underFirstLine } from "./utils/wordWrap";
import { isEncrypted, maskEncryptedValues, encryptValue, decryptValue } from "./utils/crypto";
import { runPreview, interpolateExec, interpolateObject, collectRunReferences, walkUnchecked, interpolateForRead, unresolvedWarning, unresolvedOverflowNote, cycleWarning, StrictInterpolationError, type ReferenceTrace } from "./utils/interpolate";
import type { UnresolvedOnRead, EntryStore } from "./utils/interpolate";
import { logToolCall, computeStats, classifyOp, getTelemetryPath, getMissPathsPath, TelemetryExtras, MissWindowTracker, appendMissPath, getSessionId, extractNamespace, keyIsEntryKey } from "./utils/telemetry";
import { getProjectId } from "./utils/projectId";
import { resolveAgentIdentity } from "./utils/agentIdentity";
import { logAudit, queryAuditLog, sanitizeParams, getAuditPath } from "./utils/audit";
import { formatStatsReport } from "./commands/statsReport";
import type { ErrorCode } from "./utils/output";
import { resolveScopeForWrite, ProjectResolutionError, unusedProjectReason, autoWriteRefused } from "./projectResolution";
import { confirmListInGitReasons } from "./utils/trackedList";
import { isStoreIoError } from "./utils/storeWriteError";
import type { CodexValue } from "./types";
import { StoreUnreadableError, assertSidecarsAsGitHasThem, assertSidecarsWritable, assertSubtreeReadable, invalidEntryFile, unreadableAliasSetRefusal, StoreFileChangedError, bootstrapListed, bootstrapUnreadableLines, confirmListUnreadable, ownAliasMapUnread, listUnreadableFiles, readForWrite, setAbsoluteDisplayPaths, unreadableWarning, unreadableWarningBlock, type UnreadableFile } from "./utils/unreadable";
import { getEffectiveInstructions } from "./llm-instructions";
import { parsePeriodDays } from "./utils";
import { getBinaryName } from "./utils/binaryName";
import { recordWrite, formatWriteAmpWarning, writeAmpStore } from "./utils/writeAmp";
import { AsyncLocalStorage } from "node:async_hooks";

// The scope a tool was given. scope:"project" with no project never reaches a
// handler: the server.tool wrapper refuses it first (#294, #296).
function toScope(scopeParam?: string): Scope {
  return (scopeParam ?? 'auto') as Scope;
}

function textResponse(text: string) {
  return { content: [{ type: "text" as const, text }] };
}
// The code an error result carries for the telemetry and audit rows (#203).
// Kept beside the result, not in it: the client's payload is unchanged.
const errorCodes = new WeakMap<object, ErrorCode>();

function errorResponse(text: string, code?: ErrorCode) {
  const response = { content: [{ type: "text" as const, text }], isError: true };
  if (code !== undefined) errorCodes.set(response, code);
  return response;
}

/**
 * A NOT_FOUND that names a global alias (#305 L39): an alias command without
 * a scope changes the project's list only (#260). The message, then a JSON
 * block with the code and the alias — its name, store and target — so a
 * client can tell it from "no such alias" without parsing prose.
 */
function globalAliasErrorResponse(text: string, alias: AliasErrorDetail) {
  const structured = JSON.stringify({ code: 'NOT_FOUND', alias }, null, 2);
  const response = {
    content: [
      { type: "text" as const, text },
      { type: "text" as const, text: '```json\n' + structured + '\n```' },
    ],
    isError: true,
  };
  errorCodes.set(response, 'NOT_FOUND');
  return response;
}

/**
 * Tools whose output already carries the unreadable-file report, or that
 * never read the store — the server is long-lived, so a tool that ran no scan
 * would only repeat what an earlier call saw.
 */
const NO_UNREADABLE_WARNING_TOOLS = new Set([
  'reverie_context', 'reverie_config_get', 'reverie_config_set', 'reverie_config_unset', 'reverie_stats', 'reverie_audit',
]);

/**
 * MCP has no stderr, so the unreadable-file warning (#215) rides the tool
 * result as an extra text block: one line per file this call's own reads
 * turned up, minus any the error above already named. No extra scan. The
 * files a bootstrap left out are one block, its fix stated once, as the CLI
 * prints them (#305 F125).
 */
function appendUnreadableWarnings(tool: string, result: unknown, named: Set<string>): void {
  // The bootstrap names its files in the body — up to a cap, past which it
  // only counts them. Those it left out still get a block here.
  const inBootstrap = tool === 'reverie_context';
  if (NO_UNREADABLE_WARNING_TOOLS.has(tool) && !inBootstrap) return;
  try {
    const content = (result as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    const files = listUnreadableFiles();
    if (inBootstrap) {
      for (const f of bootstrapListed(files)) named.add(f.path);
      const rest = unreadableWarningBlock(files.filter(f => !named.has(f.path)));
      if (rest.length > 0) content.push({ type: 'text', text: rest.join('\n') });
      return;
    }
    for (const file of files) {
      if (named.has(file.path)) continue;
      content.push({ type: 'text', text: `warning: ${unreadableWarning(file)}` });
    }
  } catch { /* reporting must not break the tool call */ }
}

/**
 * Render a StoreUnreadableError (#215) the way a project-resolution refusal
 * is rendered: the message, then a JSON block with the code and the files,
 * so a client can branch on `STORE_UNREADABLE` without parsing prose.
 */
function storeUnreadableErrorResponse(err: StoreUnreadableError) {
  const structured = JSON.stringify({
    code: err.code,
    attempted: err.attempted,
    files: err.files.map(f => ({ kind: f.kind, ...(f.key !== undefined && { key: f.key }), file: f.path, reason: f.reason, ...(f.listedAs !== undefined && { listedAs: f.listedAs }) })),
  }, null, 2);
  const response = {
    content: [
      { type: "text" as const, text: err.message },
      { type: "text" as const, text: '```json\n' + structured + '\n```' },
    ],
    isError: true,
  };
  errorCodes.set(response, 'STORE_UNREADABLE');
  return response;
}

/**
 * Render a ProjectResolutionError (#99) as a two-block MCP tool result: the
 * human-readable refusal message in the first content item and a JSON code
 * block carrying `code` + `diagnostic` for programmatic consumers in the
 * second. Both ride the same `isError: true` envelope so the client can
 * surface the failure like any other tool error.
 */
function projectResolutionErrorResponse(err: ProjectResolutionError) {
  // `requested`: 'project' for an explicit scope:"project" (#294, #296), else
  // 'auto'; `unusable`: a project this process found but is not using.
  const structured = JSON.stringify({
    code: err.code,
    requested: err.requested,
    ...(err.unusable !== undefined && { unusable: err.unusable }),
    diagnostic: err.diagnostic,
  }, null, 2);
  const response = {
    content: [
      { type: "text" as const, text: err.message },
      { type: "text" as const, text: '```json\n' + structured + '\n```' },
    ],
    isError: true,
  };
  errorCodes.set(response, 'PROJECT_UNRESOLVED');
  return response;
}

ensureDataDirectoryExists();

// #215: this process's working directory is whatever the client launched it
// in; the project comes from RVR_PROJECT or the client's roots. A path
// relative to the cwd would name a file the reader cannot find.
setAbsoluteDisplayPaths(true);

// Shared Zod param for the 15 tools that take a data scope. The reverie_reset
// variant (extra note on the log types) stays inline. "project" with no
// project is refused by every tool, reads included (#294, #296).
const SCOPE_PARAM = z.enum(["project", "global"]).optional().describe("Data scope (omit for auto: project if available, else global; \"project\" with no project refuses)");

// #305 F142, F149: the CLI's `--exact` (#341) for the tools that write,
// remove or read the entry a name means. Without it a name is read through
// the aliases and loses one trailing colon, so with an alias that has an
// entry's name the call writes, removes or shows the alias's target.
const EXACT_PARAM = z.boolean().optional().describe("The name is the key itself: no alias is looked up, no trailing colon dropped");
const EXACT_TOOLS = new Set(['reverie_set', 'reverie_remove', 'reverie_get']);

// Human labels for import/reset section types.
const TYPE_LABELS = { all: "Entries, aliases, and confirm keys", entries: "Entries", aliases: "Aliases", confirm: "Confirm keys" } as const;

// --- Confirmation token store for two-step reverie_run ---
// Tokens are one-time-use and expire after 5 minutes.
import crypto from 'crypto';
const CONFIRM_TOKEN_TTL = 5 * 60 * 1000;
const pendingConfirmations = new Map<string, { key: string; command: string; fingerprint: string; expires: number }>();

/** A value `reverie_run` runs, and the store it was read from — where its references resolve (#280). */
interface RunValue {
  value: string;
  from: EntryStore;
}

/**
 * #243: what a confirm_token approves — the previewed command, the stored
 * value of every entry the run reaches through `${key}` or `$(key)` (aliases
 * resolved), and what each name the run looks up names (#305 F97). A `$(key)` shows in the preview as written, so the preview text
 * alone would not change when the command it names does. The token is
 * redeemed only while this is unchanged. #280: entries as the run reads
 * them, each in its store — the value in the store a reference resolves in,
 * not whichever a lookup by name finds first.
 */
function runFingerprint(command: string, runs: RunValue[], trace: ReferenceTrace): string {
  // The gate's walk (#289: in order, each value with its own exec cache), the
  // one the run executes from (#305 F61): a second walk could read another
  // store state than the one that runs.
  const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0);
  const values = [...trace.reads].sort(byKey);
  // #305 F97: and what each name it looked up named — the key, the store and
  // the value, or why the lookup failed. An alias retargeted to an entry the
  // run already reads changes no value read and, through a `$(name)` the
  // preview shows as written, no text; it changes what runs.
  const names = [...trace.lookups].sort(byKey).map(([at, found]) => ('error' in found
    ? [at, 'error', found.error instanceof Error ? found.error.message : String(found.error)]
    : [at, found.named.key, found.store, found.value ?? null]));
  return crypto.createHash('sha256').update(JSON.stringify([command, runs.map((r) => [r.from, r.value]), values, names])).digest('hex');
}

// --- Miss-path tracker for observed exploration cost ---
const missTracker = new MissWindowTracker();

/**
 * The client's roots, once asked for (startMcpServer): every tool call waits
 * for them, so the first does not resolve from the working directory and
 * the next from the roots (#305 F9). Bounded by applyClientRootsOverride's
 * 2 s timeout. Unset when nothing asks.
 */
let clientRootsApplied: Promise<void> | undefined;

function createConfirmToken(key: string, command: string, fingerprint: string): string {
  // Sweep expired tokens — abandoned previews (token issued, never passed
  // back) would otherwise accumulate for the life of the server. The map
  // stays tiny, so a full sweep per create is fine.
  const now = Date.now();
  for (const [t, entry] of pendingConfirmations) {
    if (now > entry.expires) pendingConfirmations.delete(t);
  }
  const token = crypto.randomBytes(8).toString('hex');
  pendingConfirmations.set(token, { key, command, fingerprint, expires: now + CONFIRM_TOKEN_TTL });
  return token;
}

/** The approved fingerprint, or null when the token is unknown, used, expired or for another key. */
function consumeConfirmToken(token: string, key: string): string | null {
  const entry = pendingConfirmations.get(token);
  if (!entry) return null;
  pendingConfirmations.delete(token);
  if (Date.now() > entry.expires) return null;
  if (entry.key !== key) return null;
  return entry.fingerprint;
}

const llmInstructions = getEffectiveInstructions();

const server = new McpServer(
  { name: "reverie", version: pkgVersion },
  { ...(llmInstructions && { instructions: llmInstructions }) },
);

// Wrap server.tool to auto-log telemetry and audit for every tool call
const _origTool = server.tool.bind(server);
import { SELF_REF_TOOLS, BULK_OPS, captureValue, captureCopySource, captureBulkCount, deriveAfterValue, isRedundantWrite } from "./utils/instrumentation";

// ── Per-call guardrail signals ──────────────────────────────────────
// Handlers stash guardrail outcomes here (size-budget shedding for #100,
// write-amp warning for #101). AsyncLocalStorage makes each tool-call
// invocation see its own store so concurrent in-flight requests cannot
// bleed signals into each other's telemetry/audit rows.
interface GuardrailSignals {
  degraded?: boolean;
  shedNamespaces?: string[];
  // reverie_context index-first shape (#188)
  tier?: string;
  pinned?: number;
  indexed?: number;
  demotedNamespaces?: string[];
  gistChars?: number;
  writeAmpWarning?: boolean;
  writeAmpCount?: number;
}
const guardrailStorage = new AsyncLocalStorage<GuardrailSignals>();
function emitGuardrailSignals(signals: GuardrailSignals): void {
  const store = guardrailStorage.getStore();
  if (store) Object.assign(store, signals);
}

function extractKey(name: string, params: Record<string, unknown>): string | undefined {
  if (name === 'reverie_copy') return (params.dest ?? params.source) as string | undefined;
  if (name === 'reverie_alias_set') return params.alias as string | undefined;
  return (params.key ?? params.source ?? params.oldKey ?? params.alias ?? params.query) as string | undefined;
}

// --- Token-efficiency metric helpers ---

/** Extract the text content from an MCP tool result */
function extractResponseText(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const content = (result as { content?: { text?: string }[] }).content;
  if (!Array.isArray(content)) return '';
  return content.map(c => c.text ?? '').join('');
}

/** Known empty-result patterns that indicate a read "miss" */
const MISS_PATTERNS = [
  'not found',
  'no entries found',
  'no entries stored',
  'no results found',
  'no aliases defined',
  'no audit entries',
];

/** Determine if a read operation was a hit (returned useful data) */
function determineHit(result: unknown, success: boolean): boolean {
  if (!success) return false;
  const text = extractResponseText(result).toLowerCase();
  return !MISS_PATTERNS.some(p => text.includes(p));
}

/** Try to extract entry count from response text */
/**
 * #305 F98: the `error` a tool call's audit row records. A read that
 * decrypts reads the decrypted text, and its failure can quote it (a `:?`
 * guard's message, a cycle's chain): the row holds `[encrypted]` instead,
 * as F46 keeps a value asked to be encrypted out of the log
 * (sanitizeParams). The response is not changed.
 */
function auditedError(tool: string, params: Record<string, unknown>, error: string | undefined): string | undefined {
  if (error === undefined) return undefined;
  if (tool === 'reverie_get' && params.decrypt === true) return '[encrypted]';
  return error;
}

function extractEntryCount(text: string): number | undefined {
  // reverie_context footer: "(N entries)", "(1 entry)"
  const tierMatch = /\((\d+) entr(?:y|ies)[):]/.exec(text);
  if (tierMatch) return parseInt(tierMatch[1], 10);
  // Count non-empty content lines (rough approximation for listings)
  // A `warning:` line is about the entries, not one of them (#202).
  const lines = text.split('\n').filter(l => l.trim() && !l.startsWith('[tier:') && !l.startsWith('Aliases:') && !l.startsWith('warning:'));
  return lines.length > 0 ? lines.length : undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
server.tool = ((...args: any[]) => {
  const name = args[0] as string;
  const origHandler = args[args.length - 1] as (params: Record<string, unknown>, extra: unknown) => Promise<unknown>;
  args[args.length - 1] = async (params: Record<string, unknown>, extra: unknown) => {
    if (clientRootsApplied !== undefined) await clientRootsApplied;   // #305 F9
    const startTime = Date.now();
    // #270, #303: every call reads the stores from disk, as a CLI command
    // does: a file written in place since the last call is seen.
    rescanStores();
    const key = extractKey(name, params);

    // The config tools' key is a setting, not an entry (#206): the settings
    // are global, whatever project the server runs in (#273), and a store
    // alias of the same name does not apply to them.
    const configTool = !keyIsEntryKey(name);
    const scope = configTool ? 'global' : toScope(params.scope as string | undefined);
    const resolvedScope: 'project' | 'global' = getEffectiveScope(scope);

    // #294, #296: scope:"project" with no project is refused before anything
    // reads, writes or runs — the handler, and the alias and before-value
    // reads below. It used to reach the global store while some checks looked
    // at the absent project store. Thrown in the try below, so the refusal is
    // rendered and logged as any project-resolution refusal is. The store
    // refuses too (resolveStore), with the same answer.
    let scopeRefusal: Error | undefined;
    if (!configTool && params.scope === 'project') {
      try { assertProjectScope('project'); } catch (err) { scopeRefusal = err instanceof Error ? err : new Error(String(err)); }
    }

    // #305 F142: with `exact` the name is the key itself. No alias is looked
    // up for the row, and the value before is that entry's.
    const exactKey = EXACT_TOOLS.has(name) && params.exact === true;

    // Resolve alias for audit trail. reverie_copy is special-cased: extractKey
    // returns dest for the audit-key field, but the alias that matters is the
    // source alias (dest is usually a new canonical key, not an alias). #94.
    let aliasResolved: string | undefined;
    if (scopeRefusal !== undefined) {
      // Refused: nothing is read.
    } else if (name === 'reverie_copy') {
      const source = params.source as string | undefined;
      if (source) {
        try {
          const resolved = resolveTypedName(source, scope).key;
          if (resolved !== source) aliasResolved = resolved;
        } catch { /* ignore — alias resolution is best-effort */ }
      }
    } else if (key && !configTool && !exactKey) {
      try {
        const resolved = resolveTypedName(key, scope).key;
        if (resolved !== key) aliasResolved = resolved;
      } catch { /* ignore — alias resolution is best-effort */ }
    }

    const selfRef = SELF_REF_TOOLS.has(name) ? true : undefined;
    const op = classifyOp(name);
    const isWrite = op === 'write' || op === 'exec' || op === 'remove';

    // #99: detect the "rescued by explicit scope:'global'" path. If the
    // caller passed scope:'global' AND the call would have refused under
    // scope:'auto' (#305 L49: the same answer, not a separate lookup). We
    // capture this so telemetry can measure how often the escape hatch is used.
    const explicitGlobal = (params.scope as string | undefined) === 'global';
    const rescuedByExplicitGlobal = isWrite && explicitGlobal && autoWriteRefused() ? true : undefined;

    // Capture before-value for writes
    let before: string | undefined;
    let copySourceValue: string | undefined;
    if (scopeRefusal !== undefined) {
      // Refused: nothing is read.
    } else if (isWrite && !BULK_OPS.has(name)) {
      before = captureValue(name, key, scope, exactKey);
      if (name === 'reverie_copy') {
        copySourceValue = captureCopySource(params.source as string | undefined, scope);
      }
    } else if (isWrite && BULK_OPS.has(name)) {
      before = captureBulkCount(scope);
    }

    // Execute handler
    let result: unknown;
    let success = true;
    let errorMsg: string | undefined;
    let refusedReason: string | undefined;
    const guardrailSignals: GuardrailSignals = {};
    const unreadableNamed = new Set<string>();
    try {
      if (scopeRefusal !== undefined) throw scopeRefusal;
      result = await guardrailStorage.run(guardrailSignals, () => origHandler(params, extra));
      if (result && typeof result === 'object' && 'isError' in result && (result as { isError: boolean }).isError) {
        success = false;
        const content = (result as { content?: { text?: string }[] }).content;
        errorMsg = content?.[0]?.text;
      }
    } catch (err) {
      success = false;
      errorMsg = String(err);
      // #99: convert project-resolution refusals into the structured
      // two-block response right here, so every write tool surfaces the
      // diagnostic uniformly without each handler having to special-case
      // the error type. Telemetry/audit downstream pick up refusedReason
      // from this branch.
      if (err instanceof ProjectResolutionError) {
        result = projectResolutionErrorResponse(err);
        refusedReason = 'project_unresolved';
      } else if (err instanceof StoreUnreadableError) {
        // #215: the message is complete on its own — what, why, how to fix.
        // A refused write is recorded as a refusal; a failed read is an error.
        result = storeUnreadableErrorResponse(err);
        if (err.attempted === 'write') refusedReason = 'store_unreadable';
        for (const f of err.files) unreadableNamed.add(f.path);
      } else if (isStoreIoError(err)) {
        // #261: the store was busy for the whole wait; nothing was written.
        // #271: or the filesystem refused a store file, named in the message.
        result = errorResponse(err.message, 'IO');
      } else {
        throw err;
      }
    } finally {
      appendUnreadableWarnings(name, result, unreadableNamed);

      const duration = Date.now() - startTime;

      // Capture after-value for writes: shared with the CLI wrapper via
      // deriveAfterValue (derives from params/before rather than re-reading).
      let after: string | undefined;
      if (isWrite && success && !BULK_OPS.has(name)) {
        after = deriveAfterValue(name, {
          // #189: a reply's text is its after-value.
          writeValue: (name === 'reverie_reply' ? params.text : params.value) as string | undefined,
          before,
          copySourceValue,
          aliasPath: params.path as string | undefined,
          key,
          encrypted: params.encrypt === true,
          scope,
        });
      } else if (isWrite && BULK_OPS.has(name) && success) {
        after = captureBulkCount(scope);
      }

      // Token-efficiency metrics
      const responseText = extractResponseText(result);
      const responseSize = Buffer.byteLength(responseText, 'utf8');
      const requestSize = Buffer.byteLength(JSON.stringify(params), 'utf8');
      const hit = op === 'read' ? determineHit(result, success) : undefined;
      const tier = name === 'reverie_context' ? (params.tier as string ?? 'standard') : undefined;
      const entryCount = op === 'read' && success ? extractEntryCount(responseText) : undefined;
      const redundant = isRedundantWrite(name, op, params, before, after);
      // #203: the code the failure carries, when its response was built with one.
      const errorCode = !success && result !== null && typeof result === 'object' ? errorCodes.get(result) : undefined;

      // Consume any guardrail signals stashed by the handler (#100/#101).
      const guardrails = guardrailSignals;

      // Telemetry (enriched, moved here so we have duration + metrics).
      // #305 L49: the project store the store uses, as the audit row says.
      const projectFile = projectStoreInUse();
      const project = projectFile ? path.dirname(projectFile) : undefined;
      const telemetryExtras: TelemetryExtras = {
        duration,
        hit,
        redundant,
        responseSize,
        success,
        ...(errorCode !== undefined && { errorCode }),
        project,
        refusedReason,
        rescuedByExplicitGlobal,
        selfRef,
        ...guardrails,
      };
      // #305 F19: the reply waits for both rows (awaited below), so a client
      // that ends the session on the reply does not lose them.
      const telemetryRow = logToolCall(name, key, 'mcp', resolvedScope, telemetryExtras);

      const auditRow = logAudit({
        src: 'mcp',
        tool: name,
        op,
        key,
        scope: configTool ? 'global' : (params.scope as string) ?? 'auto',
        success,
        before: isWrite ? before : undefined,
        after: isWrite ? after : undefined,
        error: auditedError(name, params, errorMsg),
        ...(errorCode !== undefined && { errorCode }),
        params: sanitizeParams(params),
        duration,
        aliasResolved,
        responseSize,
        requestSize,
        hit,
        tier,
        entryCount,
        redundant,
        refusedReason,
        rescuedByExplicitGlobal,
        selfRef,
        ...guardrails,
      });

      // Miss-path tracking: feed every call to the tracker — except a config
      // call (#206), whose key is a setting name: it is not a lookup, so it
      // opens no miss window and closes none. A window keeps the project of
      // the call that opened it, the telemetry row's (#226 slice 2) — but
      // only when that read looked in the project store: a global-scope miss
      // inside a project is not that project's.
      const missProject = resolvedScope === 'project' ? project : undefined;
      const closedPaths = !keyIsEntryKey(name) ? [] : missTracker.onToolCall({
        session: getSessionId(),
        tool: name,
        namespace: extractNamespace(key),
        key: key ?? '',
        op,
        hit,
        responseSize,
        agent: resolveAgentIdentity().agent,
        agentDetected: resolveAgentIdentity().agentDetected,
        project: missProject,
        ...(missProject !== undefined && { projectId: getProjectId(missProject) }),
      });
      // #305 F92: and for the miss rows of the windows this call closed.
      const missRows = closedPaths.map(mp => appendMissPath(mp));

      await Promise.all([telemetryRow, auditRow, ...missRows]);
    }

    return result;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
  return (_origTool as (...a: any[]) => unknown)(...args);
}) as typeof server.tool;

// --- reverie_set ---
server.tool(
  "reverie_set",
  "Store a project-knowledge entry at a dot-notation key (e.g. arch.api) — persists insights across sessions. For a nickname pointing at an existing key, use reverie_alias_set (aliases store no data).",
  { key: z.string().describe("Dot-notation key (e.g. server.prod.ip)"), value: z.string().describe("Value to store"), alias: z.string().optional().describe("Create an alias for this key"), encrypt: z.boolean().optional().describe("Encrypt the value with the provided password"), password: z.string().optional().describe("Password for encryption (required when encrypt is true)"), fold: z.boolean().optional().describe("Delete the entry's replies: the value takes them in"), exact: EXACT_PARAM, scope: SCOPE_PARAM },
  async ({ key, value, alias, encrypt, password, fold, exact, scope: scopeParam }) => {
    try {
      const scope = toScope(scopeParam);
      ensureDataDirectoryExists();
      const resolved = resolveTypedName(key, scope, exact === true).key;
      // #305 F7 / F68: a key no entry may have is refused as the input it
      // is, with its code; setValue's throw answered with none.
      if (!isValidEntryKey(resolved)) {
        return errorResponse(`Invalid store key: ${jsonName(resolved)}`, 'INVALID_INPUT');
      }
      // Pre-validate the alias name BEFORE any writes. Without this,
      // setValue would persist the entry, then setAlias would throw on a
      // bad alias name, leaving the store in a partial state (entry stored,
      // alias rejected, user gets an error and doesn't realize the entry
      // was already saved).
      if (alias !== undefined && !isValidEntryKey(alias)) {
        return errorResponse(`Invalid alias name: ${jsonName(alias)}`, 'INVALID_INPUT');
      }
      let storedValue = value;
      if (encrypt) {
        if (!password) {
          return errorResponse("Password is required when encrypt is true.");
        }
        storedValue = encryptValue(value, password);
      }
      // #215: the value and the alias map are two writes. Check the map
      // before the value lands, so a refusal leaves nothing half-written.
      if (alias) assertSidecarsWritable(() => resolveScopeForWrite(scope), ['aliases']);
      // #279: likewise an alias named after an entry, the one this call
      // writes included. setAlias checks again under the lock.
      if (alias) assertAliasNameFreeNow(alias, [resolved]);
      // #305 L15: no entry under this name while an alias map the lookup
      // read cannot be read: the name may be an alias there.
      let exists = true;
      try {
        exists = getValue(resolved, scope) !== undefined;
      } catch { /* an entry that cannot be read: setValue refuses it */ }
      if (!exists) {
        const maps = unreadableAliasMapsFor(scope);
        if (maps.length > 0) {
          resolveScopeForWrite(scope);   // an unresolved project stays the answer
          throw unreadableAliasSetRefusal(resolved, maps);
        }
      }
      // #227 (O7): not the handoff key, nor a key whose thread another entry
      // shares; refused before the value lands. The replies go after it.
      let folded: CascadeOutcome | undefined;
      if (fold) {
        const refused = foldRefusal(resolved, scope);
        if (refused) return errorResponse(refused.message, refused.code);
        folded = setValueWithMeta(resolved, storedValue, scope, { fold: true }).folded;
      } else {
        setValue(resolved, storedValue, scope);
      }
      if (alias) {
        setAlias(alias, resolved, scope);
      }
      // Surface where the write actually landed. scope:"project" means the
      // project store: with no project the call was refused (#294). The
      // path is the store's (#305 L49).
      const projectFile = projectStoreInUse();
      const wroteTo: 'project' | 'global' =
        scope === 'project' ? 'project' :
        scope === 'global' ? 'global' :
        projectFile ? 'project' : 'global';
      // #125: quiet confirmation — never echo the value back. The agent
      // just sent it; re-paying it in the response costs ~12× the CLI's
      // confirmation on a 1KB seed. Key + byte count + landing scope only.
      const byteCount = Buffer.byteLength(value, 'utf8');
      const lines: string[] = [
        `Set: ${resolved} (${byteCount}B${encrypt ? ', encrypted' : ''}) → ${wroteTo}${wroteTo === 'project' && projectFile ? ` (${projectFile})` : ''}`,
      ];
      if (folded) {
        lines.push(foldedLine(resolved, folded));
        for (const left of folded.left) lines.push(`warning: ${foldLeftNote(left)}`);
      }
      if (alias) lines.push(`Alias set: ${alias} -> ${resolved}`);
      // #215 step 2 (O3): the post is written; a handoff note is the way that never conflicts.
      if (isHandoffKey(resolved)) lines.push(`warning: ${handoffPostWarning(`reverie_reply on ${HANDOFF_KEY}`)}`);
      // #202: the write stands; say what a reader will get. Safe pass, never
      // executes; an encrypted value is not inspected.
      if (!encrypt) {
        try {
          const read = interpolateForRead(value, wroteTo);
          if (read.unresolved) lines.push(`warning: ${unresolvedWarning(resolved, read.unresolved)}`);
        } catch (err) {
          // #305 L26: a cycle this value completes is said; a `:?` guard is
          // the failure on read the author asked for.
          if (err instanceof StrictInterpolationError && err.cycle) lines.push(`warning: ${cycleWarning(resolved, err, wroteTo)}`);
        }
      }

      // Write-amp guard (#101) — warn when the same key has been written
      // 3+ times in this session within a 30-min window. Informational
      // only; the write itself succeeded. Counted per store: the same key
      // in another project, or in the global store, is another entry.
      const ampResult = recordWrite(getSessionId(), resolved, Date.now(), writeAmpStore(wroteTo, projectFile));
      if (ampResult) {
        lines.push(`warning: ${formatWriteAmpWarning(ampResult)}`);
        emitGuardrailSignals({ writeAmpWarning: true, writeAmpCount: ampResult.count });
      }

      return textResponse(lines.join('\n'));
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      // #216 / #224: the refusal is complete on its own.
      if (err instanceof KeyCollisionError) return errorResponse(err.message, err.code);
      return errorResponse(`Error setting entry: ${String(err)}`);
    }
  }
);

/**
 * A listing's `key: value` lines, the values read with the read rule:
 * interpolated, never executed; a reference that does not resolve keeps the
 * value as written and is named after the lines, past ten counted. A `:?` or
 * a cycle throws, failing the listing. `indent` starts each line and its
 * value's further lines.
 */
function listedValueLines(flat: Record<string, CodexValue>, from: EntryStore, indent = ''): string[] {
  const unresolved: [string, UnresolvedOnRead][] = [];
  const interpFlat = interpolateObject(flat, (k, u) => { unresolved.push([k, u]); }, from);
  const lines = Object.entries(interpFlat).map(([k, v]) => {
    const strVal = typeof v === 'string' ? v : JSON.stringify(v);
    return `${indent}${spelledName(k)}: ${isEncrypted(strVal) ? '[encrypted]' : indentValue(strVal, indent)}`;
  });
  // #202: name what came back as written; past ten, count the rest.
  for (const [k, u] of unresolved.slice(0, 10)) lines.push(`warning: ${unresolvedWarning(k, u)}`);
  if (unresolved.length > 10) lines.push(`warning: ${unresolvedOverflowNote(unresolved.length - 10)}.`);
  return lines;
}

// --- reverie_get ---
server.tool(
  "reverie_get",
  "Retrieve an entry and its replies by dot-notation key (e.g. arch.api). Browse with reverie_context; search with reverie_find.",
  {
    key: z.string().optional().describe("Dot-notation key to retrieve (omit for all entries)"),
    format: z.enum(["flat", "tree"]).optional().describe("Output format: flat (default) or tree"),
    aliases_only: z.boolean().optional().describe("Show aliases only"),
    values: z.boolean().optional().describe("Include values in output (default: false; leaf values always include their value)"),
    depth: z.coerce.number().optional().describe("Limit key depth (e.g. 1 for top-level only, 2 for two levels)"),
    decrypt: z.boolean().optional().describe("Decrypt an encrypted value"),
    password: z.string().optional().describe("Password for decryption (required when decrypt is true)"),
    scope: SCOPE_PARAM,
    all: z.boolean().optional().describe("Show entries from all scopes (project + global) when listing"),
    exact: EXACT_PARAM,
  },
  async ({ key, format, aliases_only, values, depth, decrypt: decryptOpt, password, scope: scopeParam, all: showAll, exact }) => {
    try {
      // #305 F149: a listing has no name to read as a key, as `rvr get --exact` says.
      if (exact && !key) return errorResponse('exact names an entry by its key: give the key.', 'INVALID_INPUT');
      const hasProject = hasProjectStore();
      // For listings: default to project-only when project exists (unless --all or explicit scope)
      const listingScope: Scope = scopeParam ?? ((hasProject && !showAll) ? 'project' : 'auto');
      // For single-key lookups: auto fallthrough
      const lookupScope = toScope(scopeParam);
      const data = loadData(listingScope);
      const keyToAliasMap = buildKeyToAliasMap();

      // No key — return entries and/or aliases
      if (!key) {
        // Aliases only
        if (aliases_only) {
          const aliases = loadAliases(listingScope);
          const entries = Object.entries(aliases);
          if (entries.length === 0) {
            return textResponse("No aliases defined.");
          }
          const lines = entries.map(([a, t]) => `${a} -> ${printableName(t)}`);   // #305 F83
          return textResponse(lines.join("\n"));
        }

        // Show all scopes with section headers
        if (showAll && hasProject) {
          const sections: string[] = [];
          for (const s of ['project', 'global'] as const) {
            const sData = loadData(s);
            const label = s === 'project' ? 'Project' : 'Global';
            sections.push(`${label}:`);
            if (Object.keys(sData).length > 0) {
              const flat = flattenObject(sData, '', depth);
              const showValues = values ?? false;
              if (showValues) {
                // #305 F91: read as the subtree listing reads them, from the section's store.
                sections.push(listedValueLines(flat, s, '  ').join("\n"));
              } else {
                sections.push(Object.keys(flat).map(k => `  ${spelledName(k)}`).join("\n"));
              }
            } else {
              sections.push("  No entries found.");
            }
          }
          return textResponse(sections.join("\n"));
        }

        const sections: string[] = [];

        // Entries
        if (Object.keys(data).length > 0) {
          const showValues = values ?? false;
          if (format === "tree") {
            // #280: one store's entries — the project's, or the global
            // store's (with scope:"global", or outside a project).
            const listingStore: EntryStore = listingScope === 'project' ? 'project' : 'global';
            sections.push(formatTree(data, keyToAliasMap, '', '', false, false, undefined, false, !showValues, depth, 1, listingStore));
          } else {
            const flat = flattenObject(data, '', depth);
            if (showValues) {
              // #305 F91: read as the subtree listing reads them. They were
              // printed as stored. #280: from the store listed.
              sections.push(listedValueLines(flat, listingScope === 'project' ? 'project' : 'global').join("\n"));
            } else {
              sections.push(Object.keys(flat).map(spelledName).join("\n"));
            }
          }
        } else {
          sections.push("No entries found.");
        }

        return textResponse(sections.join("\n"));
      }

      // Resolve potential alias; with `exact` the name is the key (#305 F149).
      const resolvedKey = resolveTypedName(key, lookupScope, exact === true).key;
      const found = getValueWithStore(resolvedKey, lookupScope);
      const value = found?.value;

      // #305 L42 (#300): read through an alias that stands in front of an
      // entry — said also when the alias's target is missing.
      // Not with `exact`: no alias stood in front of the name, as `get --exact`.
      const overEntry = exact ? undefined : aliasOverEntryFor(key, lookupScope);
      const overNote = overEntry ? `\nwarning: ${aliasOverEntryMessage(overEntry)}` : '';

      if (found === undefined || value === undefined) {
        // #305 L13: the name may be an alias in a map that cannot be read.
        const maps = unreadableAliasMapsFor(lookupScope);
        if (maps.length > 0) throw new StoreUnreadableError(maps, 'read');
        // #215 step 2 (owner decision 2026-12-01): handoff notes with no post
        // open their thread alone, from the store they are written to.
        if (isHandoffKey(resolvedKey)) {
          const thread = threadFor(handoffStoreOf(lookupScope), HANDOFF_KEY);
          const response = thread.replies.length > 0
            ? textResponse(`${threadLines(thread.replies).join('\n')}${overNote}`)
            : errorResponse(`Key ${quotedName(key)} not found.${overNote}`, 'NOT_FOUND');
          // Notes that cannot be read are said with or without a readable one, as the CLI does.
          for (const file of thread.unreadable) response.content.push({ type: 'text', text: `warning: ${unreadableWarning(file)}` });
          return response;
        }
        return errorResponse(`Key ${quotedName(key)} not found.${overNote}`, 'NOT_FOUND');
      }

      // Leaf value
      if (typeof value !== "object" || value === null) {
        const strVal = String(value);
        let display: string | number | boolean;
        let unresolvedNote = '';
        if (isEncrypted(strVal)) {
          if (decryptOpt) {
            if (!password) {
              return errorResponse("Password is required when decrypt is true.");
            }
            let decrypted: string;
            try {
              decrypted = decryptValue(strVal, password);
            } catch {
              return errorResponse("Decryption failed. Wrong password or corrupted data.");
            }
            // #305 F98: the decrypted text is read as `get -d` reads it, and
            // as a value that is not encrypted is below: interpolated (never
            // executed) in the entry's store. It was returned as stored.
            const read = interpolateForRead(decrypted, found.store);
            display = read.value;
            if (read.unresolved) unresolvedNote = `\nwarning: ${unresolvedWarning(resolvedKey, read.unresolved)}`;
          } else {
            display = '[encrypted]';
          }
        } else if (typeof value === 'string') {
          // StrictInterpolationError = user opted in to fail-loud (`:?`,
          // circular): it propagates. Anything else that does not resolve
          // comes back as written, with a line saying so (#202) — it used to
          // come back as written with no sign that anything was unresolved.
          const read = interpolateForRead(strVal, found.store);
          display = read.value;
          if (read.unresolved) unresolvedNote = `\nwarning: ${unresolvedWarning(resolvedKey, read.unresolved)}`;
        } else {
          display = value;
        }
        const getMeta = lookupScope === 'auto' ? loadMetaMerged() : loadMeta(lookupScope);
        // #305 F24: labelled and tagged under the key as the store lists it
        // (`arch.api` for `ARCH.API` on a disk that folds names), as `get`.
        const shown = storedSpellingOf(found.store, resolvedKey) ?? resolvedKey;
        const staleTag = getStalenessTag(shown, getMeta);
        // #189 slice 4: the post, then its replies — those of the store that
        // holds the entry (threadView.ts), or for the handoff key those of
        // the store its notes are written to (#215 step 2). After the post's
        // own notes, so nothing a reply says sits between the value and a
        // warning about it. A reply file that cannot be read gets a block of
        // its own, as an unreadable store file does, and never fails the read.
        const threadStore = isHandoffKey(resolvedKey) ? handoffStoreOf(lookupScope) : found.store;
        const thread = threadFor(threadStore, resolvedKey);
        const replyLines = threadLines(thread.replies);
        // #227: a thread due for a fold says so under it, with what to call.
        if (threadFoldDue(resolvedKey, thread.replies, lookupScope)) replyLines.push(foldDueNote(resolvedKey, threadStore, 'mcp'));
        // #305 F54: a value's further lines indented, so none reads as a reply or a warning.
        const response = textResponse(`${shown}: ${typeof display === 'string' ? indentValue(display) : display}${staleTag}${unresolvedNote}${overNote}${replyLines.length > 0 ? `\n\n${replyLines.join('\n')}` : ''}`);
        for (const file of thread.unreadable) response.content.push({ type: 'text', text: `warning: ${unreadableWarning(file)}` });
        return response;
      }

      // Object subtree
      const showSubtreeValues = values ?? false;
      if (format === "tree") {
        return textResponse(formatTree(value, keyToAliasMap, '', resolvedKey, false, false, undefined, false, !showSubtreeValues, depth, 1, found.store) + overNote);
      }
      const flat = flattenObject(value, resolvedKey, depth);
      if (showSubtreeValues) {
        return textResponse(listedValueLines(flat, found.store).join("\n") + overNote);
      }
      return textResponse(Object.keys(flat).map(spelledName).join("\n") + overNote);
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error retrieving entry: ${String(err)}`);
    }
  }
);

// --- reverie_remove ---
server.tool(
  "reverie_remove",
  "Remove an entry by key; aliases pointing at it (or its children) cascade-remove. To remove only a nickname, use reverie_alias_remove or pass is_alias:true.",
  {
    key: z.string().describe("Dot-notation key to remove"),
    is_alias: z.boolean().optional().describe("If true, remove the alias only (keep the entry)"),
    exact: EXACT_PARAM,
    scope: SCOPE_PARAM,
  },
  async ({ key, is_alias, exact, scope: scopeParam }) => {
    try {
      const scope = toScope(scopeParam);
      // #305 F142: exact names an entry's key, is_alias an alias. One call
      // cannot mean both, and dropping either without a word would remove
      // the other thing (as `rvr rm -a --exact`, #341).
      if (is_alias && exact) {
        return errorResponse('exact names an entry by its key, and is_alias removes an alias: use one. reverie_alias_remove takes an alias by its exact name.', 'INVALID_INPUT');
      }
      if (is_alias) {
        // #215: an unreadable map loads as empty — "not found" would be the
        // wrong answer about a file that could not be read.
        assertSidecarsWritable(() => resolveScopeForWrite(scope), ['aliases']);
        if (!aliasListed(key, scope)) {
          return errorResponse(`Alias ${quotedName(key)} not found.`, 'NOT_FOUND');
        }
        // #260: without a scope, the project's alias only — as reverie_alias_remove.
        return aliasRemovalResponse(key, scope, removeAlias(key, scope));
      }

      const resolvedKey = resolveTypedName(key, scope, exact === true).key;
      // #215: a file that exists but does not parse must not be reported as
      // "not found" (getValue throws for it), and the cascade below cannot
      // see what points at this key while a sidecar is unreadable — refuse
      // before the entry is gone. Nor may an unreadable entry UNDER this key
      // be left on disk while the cascade drops its alias and its flag.
      assertSubtreeReadable(() => resolveScopeForWrite(scope), resolvedKey, 'remove');
      // #305 L17: an entry file that is simply not valid is removed; a
      // conflict stays refused (getValue throws for it).
      const invalid = invalidEntryFile(() => resolveScopeForWrite(scope), resolvedKey);
      if (invalid === undefined && orphanedRepliesUnder(resolvedKey, scope) > 0) {
        // #189 (owner decision 2026-11-30): replies whose entry is gone from
        // the store this removal writes are removed by a removal of their
        // key, though the other store may hold an entry there.
        const outcome = removeOrphanedThreads(resolvedKey, scope);
        const leftLines = outcome.left.map(l => `warning: ${replyLeftNote(l)}`);
        if (outcome.done === 0) {
          return outcome.left.length === 0 ? errorResponse(`Key ${quotedName(key)} not found.`, 'NOT_FOUND') : errorResponse(leftLines.join('\n'), 'IO');
        }
        const lines = [`Removed: ${repliesPhrase(outcome.done)} to ${resolvedKey}, whose entry is gone`, ...leftLines];
        if (getValue(resolvedKey, scope) !== undefined) {
          lines.push(`note: '${resolvedKey}' is still an entry in the global store: remove it there with scope: "global".`);
        }
        return textResponse(lines.join('\n'));
      }
      if (invalid !== undefined || getValue(resolvedKey, scope) !== undefined) {
        assertSidecarsWritable(() => resolveScopeForWrite(scope), ['aliases', 'confirm']);
      }
      // #305 L22: the entries stored under this one, which the tree cannot show, go with it.
      let hidden: string[] = [];
      try {
        // An invalid file goes alone (#305 L17), so nothing under it goes with it.
        const id = resolveScopeForWrite(scope);
        if (invalid === undefined) hidden = hiddenKeysUnder(id, storedSpellingOf(id, resolvedKey) ?? resolvedKey);
      } catch { /* the removal reports an unresolved project */ }
      let replies: CascadeOutcome | undefined;
      const removed = removeValue(invalid?.key ?? resolvedKey, scope, { invalidFile: invalid !== undefined, onReplies: o => { replies = o; } });
      if (!removed) {
        // #305 F6: the name may be an alias in a map that cannot be read.
        // After the removal, whose unresolved project stays the answer.
        assertAliasMapsReadable(scope);
        return errorResponse(`Key ${quotedName(key)} not found.`, 'NOT_FOUND');
      }
      // The aliases for this key or its children went with it, in the same
      // store write (#268). The confirmation flags stay (#244): a flag gates
      // its name in every project, and only reverie's confirm removal clears one.
      const kept = flagsListedUnder(resolvedKey, scope);
      const lines = [`Removed: ${resolvedKey}`];
      if (hidden.length > 0) lines.push(`Also removed, hidden under it: ${hidden.join(', ')}`);
      // #189: the thread went with it.
      const goneReplies = replies?.done ?? 0;
      if (goneReplies > 0) lines.push(`Also removed: ${repliesPhrase(goneReplies)}`);
      for (const l of replies?.left ?? []) lines.push(`warning: ${replyLeftNote(l)}`);
      if (kept.length > 0) lines.push(`Confirmation flags kept (a flag gates its name in every project): ${kept.join(', ')}`);
      // #305 L32: a global alias of what was removed from the project is left; say so.
      const left = globalAliasesLeftByRemoval(resolvedKey, scope);
      const removeGlobalAlias = (alias: string) => `reverie_alias_remove with alias "${alias}" and scope: "global"`;
      for (const note of removalNotes(left, scope === 'project' ? 'project' : 'auto', removeGlobalAlias)) lines.push(`note: ${note}`);
      return textResponse(lines.join('\n'));
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      // #305 L17: the invalid file was repaired since the call looked; nothing was removed.
      if (err instanceof StoreFileChangedError) return errorResponse(err.message);
      return errorResponse(`Error removing entry: ${String(err)}`);
    }
  }
);

// --- reverie_reply ---
// #189 (forum slice 3): one reply to an entry's thread, shared with `rvr reply` (reply.ts).
server.tool(
  "reverie_reply",
  "Add an append-only reply to an entry's thread; only handoff notes (context.next_session) load at bootstrap. Types: note, verified (names a commit), changed, question.",
  {
    key: z.string().describe("Entry key"),
    text: z.string().describe("The reply"),
    type: z.enum(REPLY_TYPES).optional().describe("Default note"),
    commit: z.string().optional().describe("Commit SHA (verified only)"),
    scope: SCOPE_PARAM,
  },
  async ({ key, text, type, commit, scope: scopeParam }) => {
    try {
      const scope = toScope(scopeParam);
      const typed = resolveTypedName(key, scope);
      const outcome = replyTo({ key: typed.key, typed: typed.name, text, type, commit }, scope);
      const projectFile = projectStoreInUse();
      const byteCount = Buffer.byteLength(text, 'utf8');
      // As reverie_set: never echo the text back.
      const lines = [
        `Replied: ${outcome.key} (${outcome.type}, ${byteCount}B, by ${outcome.by}) → ${outcome.store}${outcome.store === 'project' && projectFile ? ` (${projectFile})` : ''}`,
      ];
      if (outcome.retired) lines.push(retiredLine(outcome));
      if (outcome.warning !== undefined) lines.push(`warning: ${outcome.warning}`);
      for (const left of outcome.retiredLeft ?? []) lines.push(`warning: ${retiredLeftNote(left, outcome.type)}`);
      // #189: a reply counts as a write to its entry for the write-amp guard (#101).
      const ampResult = recordWrite(getSessionId(), outcome.key, Date.now(), writeAmpStore(outcome.store, projectFile));
      if (ampResult) {
        lines.push(`warning: ${formatWriteAmpWarning(ampResult)}`);
        emitGuardrailSignals({ writeAmpWarning: true, writeAmpCount: ampResult.count });
      }
      return textResponse(lines.join('\n'));
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      if (err instanceof ReplyRefusal) return errorResponse(err.message, err.code);
      return errorResponse(`Error writing reply: ${String(err)}`);
    }
  }
);

// --- reverie_copy ---
server.tool(
  "reverie_copy",
  "Duplicate an entry's value to a new key. For a nickname without duplication, use reverie_alias_set; for moving, use reverie_rename.",
  {
    source: z.string().describe("Source dot-notation key to copy from"),
    dest: z.string().describe("Destination dot-notation key to copy to"),
    force: z.boolean().optional().describe("Overwrite destination if it already exists"),
    scope: SCOPE_PARAM,
  },
  async ({ source, dest, force, scope: scopeParam }) => {
    try {
      // #305 F68's class: refused with its code, as reverie_rename refuses one.
      if (!isValidEntryKey(dest)) {
        return errorResponse(`Cannot copy ${quotedName(source)} to ${quotedName(dest)}: that is not a valid key.`, 'INVALID_INPUT');
      }
      const scope = toScope(scopeParam);
      ensureDataDirectoryExists();
      // The lookup's gate names go with its key: what a run by that name asks for (#305 F158).
      const asked = resolveTypedName(source, scope);
      const resolvedSource = asked.key;
      const value = getValue(resolvedSource, scope);

      if (value === undefined) {
        assertAliasMapsReadable(scope);   // #305 F6: the name may be an alias there
        return errorResponse(`Key ${quotedName(source)} not found.`, 'NOT_FOUND');
      }

      // #215: a destination that does not parse is a refused write, not a
      // failed read — worded and audited as one, as on the CLI.
      const existing = readForWrite<CodexValue | undefined, Scope>(s => getValue(dest, s), scope, () => resolveScopeForWrite(scope));
      if (existing !== undefined && !force) {
        return errorResponse(`Key '${dest}' already exists. Pass force: true to overwrite.`, 'INVALID_INPUT');
      }

      // #305 F158: the copy of a gated entry is gated. Asked before anything is written.
      const sources = typeof value === "string" ? [resolvedSource] : Object.keys(flattenObject({ [resolvedSource]: value }));
      const { gated, by: flaggedBy } = gatedCopySources(resolvedSource, sources, asked.gateNames, unreadableGlobalAliasesFor(typedContext(scope)));
      let flagged: string[] = [];
      if (typeof value === "string") {
        if (gated.has(resolvedSource)) {
          // The value and its flag in one store write (#268).
          setValueWithMeta(dest, value, scope, { confirm: true });
          flagged = [dest];
        } else {
          setValue(dest, value, scope);
        }
      } else {
        // Batch: load once, set all leaves, save once.
        // Apply the project-resolution guard before the bulk write — this
        // path bypasses storage.ts setValue, so #99's refusal would
        // otherwise be missed.
        const writeScope = resolveScopeForWrite(scope);
        // This path does not go through setValue: validate the destination
        // here, or an unsafe segment is dropped silently and the copy
        // reports success having written nothing.
        if (!isValidEntryKey(dest)) return errorResponse(`Invalid key: ${jsonName(dest)}`);
        const leaves = Object.entries(flattenObject({ [resolvedSource]: value }))
          .map(([flatKey, flatVal]): [string, string] => [dest + flatKey.slice(resolvedSource.length), String(flatVal)]);
        flagged = [...gated].map(from => dest + from.slice(resolvedSource.length)).sort();
        // #305 F37: a source holding a pair would make a new one: refused, as import is.
        const pairs = pairsProblem(leaves.map(([leafKey]) => leafKey), `Cannot copy '${resolvedSource}' to '${dest}': the copy contains`);
        if (pairs !== undefined) return errorResponse(pairs, 'INVALID_INPUT');
        // #305 L43: no leaf lands under an alias's name, in either store.
        assertNoAliasHidesNow(leaves.map(([leafKey]) => leafKey), writeScope);
        // #254: under the store lock, against the store as it stands there.
        // #305 F158: with the flags of the gated leaves, in the same write.
        updateStore((current) => {
          // #216 / #224: every destination leaf is checked against the
          // store as it stands, before the first is set. A refusal saves
          // nothing.
          assertKeysWritable(current.entries, leaves.map(([leafKey]) => leafKey));
          for (const [leafKey, leafValue] of leaves) setNestedValue(current.entries, leafKey, leafValue);
          const confirm = { ...current.confirm };
          for (const key of flagged) confirm[key] = true;
          return { ...current, _meta: { ...(current._meta ?? {}), [dest]: Date.now() }, confirm };
        }, writeScope);
      }

      return textResponse(flagged.length > 0
        ? `Copied: ${resolvedSource} -> ${dest}\n${copyFlaggedLine(flaggedBy, dest, flagged)}`
        : `Copied: ${resolvedSource} -> ${dest}`);
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      // #216 / #224: the refusal is complete on its own.
      if (err instanceof KeyCollisionError) return errorResponse(err.message, err.code);
      return errorResponse(`Error copying entry: ${String(err)}`);
    }
  }
);

// --- reverie_rename ---
server.tool(
  "reverie_rename",
  "Move an entry key to a new name (alias when is_alias:true), preserving value and metadata. reverie_copy duplicates instead.",
  {
    oldKey: z.string().describe("Current dot-notation key (or alias name when is_alias is true)"),
    newKey: z.string().describe("New dot-notation key (or alias name when is_alias is true)"),
    is_alias: z.boolean().optional().describe("If true, rename the alias itself (not the entry key)"),
    alias: z.string().optional().describe("Create a new alias for the renamed entry"),
    scope: SCOPE_PARAM,
  },
  async ({ oldKey, newKey, is_alias, alias, scope: scopeParam }) => {
    try {
      const scope = toScope(scopeParam);

      // Alias rename mode
      if (is_alias) {
        // #305 L31: decided from the list the rename writes.
        const refusal = renameAliasAnswer(oldKey, newKey, scope, 'scope: "global"');
        if (refusal !== undefined) {
          return refusal.alias ? globalAliasErrorResponse(refusal.message, refusal.alias) : errorResponse(refusal.message, refusal.code);
        }
        return textResponse(`Alias '${oldKey}' renamed to '${newKey}'.`);
      }

      // Entry key rename
      const resolvedOld = resolveTypedName(oldKey, scope).key;
      // #215: an unreadable entry under the old key would be left behind
      // while its alias and its confirmation flag move to the new name.
      assertSubtreeReadable(() => resolveScopeForWrite(scope), resolvedOld, 'rename');
      const value = getValue(resolvedOld, scope);
      if (value === undefined) {
        assertAliasMapsReadable(scope);   // #305 F6: the name may be an alias there
        return errorResponse(`Key ${quotedName(oldKey)} not found.`, 'NOT_FOUND');
      }

      // #224: a destination that would be removed with the source, or that
      // cannot be stored at all.
      const destinationProblem = renameDestinationProblem(resolvedOld, newKey, isValidEntryKey);
      if (destinationProblem) return errorResponse(destinationProblem, 'INVALID_INPUT');

      const existing = readForWrite<CodexValue | undefined, Scope>(s => getValue(newKey, s), scope, () => resolveScopeForWrite(scope)); // #215, as reverie_copy
      if (existing !== undefined) {
        return errorResponse(`Key '${newKey}' already exists. Remove it first or choose a different key.`, 'INVALID_INPUT');
      }

      // #259: the move, the alias re-point and the flags in one transaction,
      // decided from the stores as they stand under their locks — the same
      // code as `rvr rename`. It asks again what was checked above, and
      // refuses another spelling of the source (#247) and an unreadable
      // confirmation list in either store (#245).
      const renamed = renameKey(resolvedOld, newKey, scope, alias);

      // #260: a global alias of what moved was left alone, or an alias hides the new key; say so.
      const notes = renameNotes(renamed).map(n => `\nnote: ${n}`).join('');
      // #189: the threads moved with their entries.
      const movedReplies = renamed.replies?.done ?? 0;
      const replyLines = (movedReplies > 0 ? `\nAlso moved: ${repliesPhrase(movedReplies)}` : '')
        + (renamed.replies?.left ?? []).map(l => `\nwarning: ${replyLeftNote(l)}`).join('');
      return textResponse(`Renamed: ${resolvedOld} -> ${newKey}${replyLines}${notes}`);
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      // #216 / #224 / #247: the refusal is complete on its own.
      if (err instanceof KeyCollisionError || err instanceof RenameRefusal) return errorResponse(err.message, err.code);
      return errorResponse(`Error renaming entry: ${String(err)}`);
    }
  }
);

// --- reverie_find ---
server.tool(
  "reverie_find",
  "Search entries by keyword or regex across keys and values — when you know roughly what, not the exact key. Exact key: reverie_get; list all: reverie_context.",
  {
    query: z.string().describe("Query string to find (case-insensitive substring, or regex if regex=true)"),
    regex: z.boolean().optional().describe("Treat query as a regular expression"),
    keysOnly: z.boolean().optional().describe("Match against keys only and return keys without values"),
    valuesOnly: z.boolean().optional().describe("Match against values only (skip keys)"),
    aliasesOnly: z.boolean().optional().describe("Search only in aliases"),
    entriesOnly: z.boolean().optional().describe("Search only in data entries"),
    scope: SCOPE_PARAM,
  },
  async ({ query, regex, keysOnly, valuesOnly, aliasesOnly, entriesOnly, scope: scopeParam }) => {
    try {
      if (keysOnly && valuesOnly) {
        return errorResponse("'keysOnly' and 'valuesOnly' are mutually exclusive.");
      }
      const scope = toScope(scopeParam);
      let match: (text: string) => boolean;
      try {
        if (regex) {
          if (query.length > 500) {
            return errorResponse("Regex pattern too long (max 500 characters).");
          }
          const re = new RegExp(query, 'i');
          match = (text: string) => re.test(text);
        } else {
          const lc = query.toLowerCase();
          match = (text: string) => text.toLowerCase().includes(lc);
        }
      } catch (err) {
        return errorResponse(`Invalid regex: ${err instanceof Error ? err.message : String(err)}`);
      }
      const results: string[] = [];

      if (!aliasesOnly) {
        const flat = getEntriesFlat(scope);
        for (const [k, v] of Object.entries(flat)) {
          const encrypted = isEncrypted(v);
          const keyMatch = !valuesOnly && match(k);
          const valueMatch = !keysOnly && !encrypted && match(String(v));

          if (keyMatch || valueMatch) {
            // keysOnly is a projection too (#127): the caller asked to match
            // on keys, so don't make them pay for the values in the response.
            results.push(keysOnly ? k : `${k}: ${encrypted ? '[encrypted]' : indentValue(String(v))}`);
          }
        }
      }

      if (!entriesOnly) {
        const aliases = loadAliases(scope);
        for (const [alias, target] of Object.entries(aliases)) {
          if (match(alias) || match(target)) {
            results.push(`[alias] ${alias} -> ${printableName(target)}`);   // #305 F83
          }
        }
      }

      if (results.length === 0) {
        return textResponse(`No results found for ${quotedName(query)}.`);
      }
      return textResponse(results.join("\n"));
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error searching: ${String(err)}`);
    }
  }
);

// --- reverie_alias_set ---
server.tool(
  "reverie_alias_set",
  "Create a short nickname resolving to an existing entry key (e.g. 'api' -> 'arch.api'). Stores NO data — for new content, use reverie_set.",
  {
    alias: z.string().describe("Alias name"),
    key: z.string().describe("Dot-notation key the alias points to"),
    scope: SCOPE_PARAM,
  },
  async ({ alias, key, scope: scopeParam }) => {
    try {
      const scope = toScope(scopeParam);
      // #305 F7: refused with its code, saying only why.
      const refusal = aliasSetRefusal(alias, key);
      if (refusal !== undefined) return errorResponse(refusal.message, refusal.code);
      setAlias(alias, key, scope);
      return textResponse(`Alias set: ${alias} -> ${key}`);
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      // #279: an alias named after an entry — the refusal is complete on its own.
      if (err instanceof KeyCollisionError) return errorResponse(err.message, err.code);
      return errorResponse(`Error setting alias: ${String(err)}`);
    }
  }
);

/**
 * The answer to an alias removal by name (reverie_alias_remove, and
 * reverie_remove with is_alias). #260: without a scope only the project's
 * alias is removed: a global alias of the name is named — the refusal when
 * it is the only one, a note when the project's was removed.
 */
function aliasRemovalResponse(name: string, scope: Scope, removed: boolean) {
  const global = globalAliasLeft(name, scope);
  if (!removed) {
    if (global === undefined) return errorResponse(`Alias ${quotedName(name)} not found.`, 'NOT_FOUND');
    return globalAliasErrorResponse(globalAliasRemovalMessage(name, global, false, 'scope: "global"'), { name, scope: 'global', target: global });
  }
  return textResponse(global === undefined ? `Alias removed: ${name}` : `Alias removed: ${name}\nnote: ${globalAliasRemovalMessage(name, global, true, 'scope: "global"')}`);
}

// --- reverie_alias_remove ---
server.tool(
  "reverie_alias_remove",
  "Remove a nickname without touching its target entry. Entries themselves: reverie_remove.",
  { alias: z.string().describe("Alias name to remove"), scope: SCOPE_PARAM },
  async ({ alias, scope: scopeParam }) => {
    try {
      const scope = toScope(scopeParam);
      return aliasRemovalResponse(alias, scope, removeAlias(alias, scope));
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error removing alias: ${String(err)}`);
    }
  }
);

// --- reverie_alias_list ---
server.tool(
  "reverie_alias_list",
  "List all nicknames (alias -> key mappings).",
  { scope: SCOPE_PARAM },
  async ({ scope: scopeParam }) => {
    try {
      const scope = toScope(scopeParam);
      const aliases = loadAliases(scope);
      const entries = Object.entries(aliases);
      if (entries.length === 0) {
        return textResponse("No aliases defined.");
      }
      const lines = entries.map(([a, t]) => `${a} -> ${printableName(t)}`);   // #305 F83
      return textResponse(lines.join("\n"));
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error listing aliases: ${String(err)}`);
    }
  }
);

// Shared dry → confirm → exec gate for both reverie_run paths (single and
// chain). ONE gate sequence on purpose: the v1.2.1 exec-on-read RCE class was
// "two parallel run paths, one fixed" — keeping a single gate means a future
// confirm/interpolation fix cannot miss a branch.
function runGated(
  key: string,
  runs: RunValue[],
  gateNames: string[],
  opts: { dry?: boolean | undefined; force?: boolean | undefined; confirm_token?: string | undefined; aliasesUnread?: UnreadableFile | undefined },
) {
  // The caller's gateNames are the top-level/chain keys, each as typed and
  // as its alias resolves (#279). #158: a confirm-gated command pulled in
  // transitively via ${key}/$(key) must also force the gate — enumerate the
  // referenced keys (no execution) and OR them in. Done here so both the
  // single-key and chain callsites are covered. #289: walked as exec runs
  // them — in order, each value with its own exec cache, as below.
  const trace = collectRunReferences(runs, false);

  // Safe (non-exec) display command for dry output and the confirm prompt.
  // SECURITY: building the preview must not execute `$(key)` exec refs, so
  // the safe pass (display) and exec pass (interpolateExec) run separately.
  // #280: each value in its own store, in every pass. #305 F97: read from
  // the walk, as the run is, so the text shown and the token's fingerprint
  // are of what runs. It was a live read made before the walk.
  let command: string;
  try {
    const preview = runPreview(trace);
    command = runs.map((r) => preview(r.value, r.from)).join(' && ');
  } catch (err) {
    // #215: a `${key}` naming an unreadable entry is not an interpolation
    // error. Let the wrapper render it, with its code.
    if (err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
    return errorResponse(`Interpolation error: ${err instanceof Error ? err.message : String(err)}`);
  }
  let needsConfirm = gateNames.some((k) => hasConfirm(k)) || [...trace.keys].some((k) => hasConfirm(k));
  // #289: fail closed when the walk stopped past a command exec would run:
  // what follows was not checked. The preview says so.
  const unchecked = walkUnchecked(trace) ? trace.incomplete : undefined;
  if (unchecked !== undefined) needsConfirm = true;
  // #215: fail closed. A confirmation list that does not parse loads as
  // empty, so "no flag" proves nothing while one is unreadable — every entry
  // is gated until it is resolved. A flag was looked up above, which is the
  // scan this check reads.
  if (!needsConfirm && confirmListUnreadable()) needsConfirm = true;
  // #294 review: so is a project this server found but is not using (one
  // created after it started, say). Its list was never read. The ask names it.
  const unusedProject = nameView().unusedProject;
  if (unusedProject !== undefined) needsConfirm = true;
  // #303 item 1: so is a run that read project aliases while the global
  // alias map cannot be read. The caller decides it (unreadableGlobalAliasesFor).
  // The third fix round of #353: a run that asks for the project's own alias
  // map alone (F160) is asked of git as it was before F160. So is one that
  // asks for the global map alone, having read no other (the review of
  // #354): ownAliasMapUnread says which.
  const ownMapOnly = !needsConfirm && ownAliasMapUnread(opts.aliasesUnread);
  if (opts.aliasesUnread !== undefined && !ownMapOnly) needsConfirm = true;
  // #305 F155, F156: and when git tracks more of a store's confirmation list
  // than the store reads (trackedList.ts). Asked of git last, and only for a
  // run that would otherwise go unasked, or asks for one of those two alias
  // maps alone.
  const listInGit = needsConfirm || opts.force || opts.dry ? [] : confirmListInGitReasons();
  if (listInGit.length > 0 || ownMapOnly) needsConfirm = true;

  // #305 F54: what the text shows. `command` itself is what the token
  // approves and stays as stored. #305 F103: a line holding a control
  // character spelled, `$'…'`.
  const shown = indentValue(shownCommand(command));
  if (opts.dry) return textResponse(`$ ${shown}`);

  if (needsConfirm && !opts.force) {
    const fingerprint = runFingerprint(command, runs, trace);
    const unusedWhy = unusedProject === undefined ? '' : unusedProjectReason(unusedProject);
    const aliasesWhy = opts.aliasesUnread === undefined ? '' : unreadableGlobalAliasesReason(opts.aliasesUnread);
    // #305 F103: why the walk stopped can quote a stored value: spelled as the command is.
    const why = (unchecked === undefined ? '' : `Not every reference it reaches could be checked for a confirmation flag (${indentValue(shownCommand(unchecked))}).\n`)
      + (unusedWhy === '' ? '' : `${unusedWhy.charAt(0).toUpperCase()}${unusedWhy.slice(1)}.\n`)
      // What git shows goes before an alias map's reason (beside one it is there only with F160's).
      + listInGit.map(w => `${w.charAt(0).toUpperCase()}${w.slice(1)}.\n`).join('')
      + (aliasesWhy === '' ? '' : `${aliasesWhy.charAt(0).toUpperCase()}${aliasesWhy.slice(1)}.\n`);
    const prompt = () =>
      `⚠ This command requires confirmation before execution:\n$ ${shown}\n${why}\nTo execute, call reverie_run again with confirm_token: "${createConfirmToken(key, command, fingerprint)}"`;
    if (opts.confirm_token) {
      const approved = consumeConfirmToken(opts.confirm_token, key);
      if (!approved) {
        return errorResponse(`Invalid or expired confirm_token for '${key}'.`);
      }
      // #243: the token approves what was previewed. If the key now runs
      // something else — its value, an alias's target, or a key it reaches
      // changed — refuse, and preview what it would run now.
      if (approved !== fingerprint) {
        return errorResponse(`The command for '${key}' changed after that confirm_token was issued, so it was not run.\n${prompt()}`);
      }
      // Token valid — fall through to execution
    } else {
      return textResponse(prompt());
    }
  }

  // Past the gates — resolve exec refs for real. #305 F61: every reference
  // as the gate's walk read it.
  let execCommand: string;
  try {
    execCommand = runs.map((r) => interpolateExec(r.value, trace, r.from)).join(' && ');
  } catch (err) {
    if (err instanceof StoreUnreadableError || isStoreIoError(err)) throw err; // #215, as above
    return errorResponse(`Interpolation error: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const stdout = execSync(execCommand, {
      encoding: "utf-8",
      shell: process.env.SHELL ?? "/bin/sh",
      timeout: 30000,
    });
    return textResponse(`$ ${shown}\n${stdout}`);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "status" in err) {
      const execErr = err as { status: number; stderr?: string };
      return errorResponse(
        `$ ${shown}\nCommand failed (exit ${execErr.status}): ${execErr.stderr ?? ""}`
      );
    }
    return errorResponse(`Error running command: ${String(err)}`);
  }
}

// --- reverie_run ---
server.tool(
  "reverie_run",
  "Execute a stored shell command by key (e.g. commands.build). Supports ${key}/$(key) interpolation, chain:true for &&-chaining, dry:true to preview. Confirm-gated entries are two-step: first call returns a confirm_token + preview; pass the token back to execute.",
  {
    key: z.string().describe("Dot-notation key (or alias) whose value is a shell command"),
    dry: z.boolean().optional().describe("If true, return the command without executing it"),
    force: z.boolean().optional().describe("If true, skip the confirm check for entries marked --confirm"),
    confirm_token: z.string().optional().describe("One-time token from a previous confirmation prompt — pass this to execute a confirmed command"),
    chain: z.boolean().optional().describe("If true, treat stored value as space-separated key references to resolve and &&-chain"),
    capture: z.boolean().optional().describe("Capture output (MCP always captures; included for API consistency)"),
    scope: SCOPE_PARAM,
  },
  async ({ key, dry, force, confirm_token, chain, scope: scopeParam }) => {
    const scope = toScope(scopeParam);
    // What the names of this call mean (utils/nameResolver).
    const named = typedContext(scope);
    const top = resolveNameNow(named, key);
    const found = getValueWithStore(top.key, scope);
    const value = found?.value;

    // #305 L42 (#300): the name ran through an alias that stands in front
    // of an entry. Said beside whatever the run answers, "not found" too.
    const overEntry = aliasOverEntryFor(key, scope);
    const warned = <R extends { content: { type: 'text'; text: string }[] }>(r: R): R => {
      if (overEntry) r.content.push({ type: 'text', text: `warning: ${aliasOverEntryMessage(overEntry)}` });
      return r;
    };

    if (found === undefined || value === undefined) {
      assertAliasMapsReadable(scope);   // #305 F6: the name may be an alias there
      return warned(errorResponse(`Key ${quotedName(key)} not found.`, 'NOT_FOUND'));
    }
    // #279: the key as typed is gated as well as the key its alias names.
    const gateNames = [...top.gateNames];
    // #303 item 1: decided for the call's own lookup, which a chain's
    // members follow (a global chain's members are global names).
    const aliasesUnread = unreadableGlobalAliasesFor(named);
    if (typeof value !== "string") {
      return errorResponse(`Value at '${key}' is not a string command.`);
    }

    // --chain: split value into key references, resolve each, and &&-chain
    if (chain) {
      const trimmedValue = value.trim();
      if (!trimmedValue) {
        return errorResponse(`Value at '${key}' is empty and cannot be used with chain mode.`);
      }
      const chainKeys = trimmedValue.split(/\s+/).filter(Boolean);
      // First pass: validate every chain key and collect raw values. No
      // interpolation yet — SECURITY: building the preview must not execute
      // `$(key)` exec refs, so we keep the raw values and run the safe pass
      // (display) and exec pass (interpolateExec) separately below.
      // #280: the keys a chain entry lists are references in it, so they
      // resolve in its store — a global chain runs global entries only.
      const members = chainMemberContext(named, found.store);
      const runs: RunValue[] = [];
      for (const ck of chainKeys) {
        const member = resolveNameNow(members, ck);
        const memberFound = getValueWithStore(member.key, member.scope);
        const cv = memberFound?.value;
        if (memberFound === undefined || cv === undefined) {
          // #305 F6: with the scope the member's own lookup had (L35).
          assertAliasMapsReadable(member.scope);
          return errorResponse(`Chain key ${quotedName(ck)} not found.`, 'NOT_FOUND');
        }
        if (typeof cv !== 'string') return errorResponse(`Chain key '${ck}' is not a string command.`);
        if (isEncrypted(cv)) return errorResponse(`Chain key '${ck}' is encrypted.`);
        // #279: each member as typed and as its alias resolves.
        gateNames.push(...member.gateNames);
        runs.push({ value: cv, from: memberFound.store });
      }

      // Confirm if ANY key on the chain — or the chain entry itself — is
      // confirm-flagged.
      return warned(runGated(key, runs, gateNames, { dry, force, confirm_token, aliasesUnread }));
    }

    if (isEncrypted(value)) {
      return errorResponse(`Value at '${key}' is encrypted. Decryption is not supported via MCP.`);
    }

    return warned(runGated(key, [{ value, from: found.store }], gateNames, { dry, force, confirm_token, aliasesUnread }));
  }
);

// --- reverie_config_get ---
server.tool(
  "reverie_config_get",
  "Get a Reverie user-preference setting (colors, theme). Project knowledge lives in reverie_get.",
  {
    key: z.string().optional().describe("Config key (colors, theme). Omit for all settings."),
  },
  async ({ key }) => {
    try {
      if (!key) {
        const config = loadConfig();
        // #305 F131: a setting's value, spelled `$'…'` when it holds a control character, as the CLI prints it (spelledName: in every output mode).
        const lines = Object.entries(config).map(([k, v]) => `${k}: ${spelledName(String(v))}`);
        return textResponse(lines.join("\n"));
      }

      const value = getConfigSetting(key);
      if (value === null) {
        // #305 F131: the key it was given, spelled `$'…'` when it holds a control character, as the CLI names it.
        return errorResponse(`Unknown config key: ${quotedName(key)}`, 'NOT_FOUND');
      }
      return textResponse(`${key}: ${spelledName(String(value))}`);
    } catch (err) {
      if (err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error getting config: ${String(err)}`);
    }
  }
);

// --- reverie_config_set ---
server.tool(
  "reverie_config_set",
  "Set a Reverie user-preference setting. Project knowledge writes go through reverie_set.",
  {
    key: z.string().describe("Config key to set (colors, theme)"),
    value: z.string().describe("Value to set"),
  },
  async ({ key, value }) => {
    try {
      if (!(VALID_CONFIG_KEYS as readonly string[]).includes(key)) {
        return errorResponse(
          `Unknown config key: ${quotedName(key)}. Valid keys: ${VALID_CONFIG_KEYS.join(", ")}`,
          'NOT_FOUND'
        );
      }

      // A rejected value writes nothing and fails the call (#273).
      const result = setConfigSetting(key, value);
      if (!result.ok) return errorResponse(result.message, result.code);
      resetColorCache();
      return textResponse(`Config set: ${key} = ${spelledName(value)}`);
    } catch (err) {
      if (err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      // config.json does not parse (#213), or the write failed: nothing was written.
      return errorResponse(err instanceof Error ? err.message : String(err), 'IO');
    }
  }
);

// --- reverie_config_unset ---
server.tool(
  "reverie_config_unset",
  "Return a Reverie config setting to its default.",
  {
    key: z.string().describe("Config key to reset"),
  },
  async ({ key }) => {
    try {
      if (!(VALID_CONFIG_KEYS as readonly string[]).includes(key)) {
        return errorResponse(
          `Unknown config key: ${quotedName(key)}. Valid keys: ${VALID_CONFIG_KEYS.join(", ")}`,
          'NOT_FOUND'
        );
      }

      const result = unsetConfigSetting(key);
      if (!result.ok) return errorResponse(result.message, result.code);
      resetColorCache();
      return textResponse(`Config unset: ${key} = ${spelledName(String(getConfigSetting(key)))} (default)`);
    } catch (err) {
      if (err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(err instanceof Error ? err.message : String(err), 'IO');
    }
  }
);

// --- reverie_export ---
server.tool(
  "reverie_export",
  "Export entries/aliases/confirm as a JSON envelope (version + sha256) for backup, sharing, or version control.",
  {
    type: z.enum(["entries", "aliases", "confirm", "all"]).describe("What to export"),
    pretty: z.boolean().optional().describe("Pretty-print the JSON (default false)"),
    includeEncrypted: z.boolean().optional().describe("Emit real ciphertext for encrypted values instead of the [encrypted] placeholder — output contains sensitive material."),
    scope: SCOPE_PARAM,
  },
  async ({ type, pretty, includeEncrypted, scope: scopeParam }) => {
    try {
      const scope = toScope(scopeParam);
      // #305 F134: a list that cannot be read is not exported as an empty one.
      if (type === 'confirm' || type === 'all') assertConfirmListsExportable(scope);
      const indent = pretty ? 2 : 0;
      const envelopeScope: 'project' | 'global' = getEffectiveScope(scope);
      const maskEntries = (d: Record<string, unknown>) => includeEncrypted ? d : maskEncryptedValues(d);

      const payload: Record<string, unknown> = {};
      // #186 slice 10: the reply threads ride with the entries.
      let replies: Record<string, ReplyFile> | undefined;
      let repliesNote: string | undefined;
      if (type === 'entries' || type === 'all') {
        const entries = loadData(scope);
        payload.entries = maskEntries(entries);
        const exported = exportedReplies(entries, scope, !!includeEncrypted);
        replies = exported.section;
        if (exported.unreadable.length > 0) repliesNote = unexportedRepliesNote(exported.unreadable);
      }
      if (type === 'aliases' || type === 'all') payload.aliases = loadAliases(scope);
      if (type === 'confirm' || type === 'all') payload.confirm = loadConfirmKeys(scope);

      const wrapped = wrapExport({
        type,
        scope: envelopeScope,
        includesEncrypted: !!includeEncrypted && (type === 'entries' || type === 'all'),
        payload,
        replies,
        version: pkgVersion,
      });
      const response = textResponse(JSON.stringify(wrapped, null, indent));
      // A block of its own, so the first stays the file's JSON.
      if (repliesNote !== undefined) response.content.push({ type: "text", text: `warning: ${repliesNote}` });
      return response;
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error exporting: ${String(err)}`);
    }
  }
);

// --- reverie_import ---
server.tool(
  "reverie_import",
  "Import entries/aliases/confirm from JSON (reverie_export envelope or bare {entries:{...}}). Merges by default (merge:false replaces); preview:true shows the diff without writing.",
  {
    data: z.union([z.string(), z.record(z.string(), z.unknown())]).describe("Data to import — either a JSON string or an object literal"),
    type: z.enum(["entries", "aliases", "confirm", "all"]).optional().describe("What to import (default: entries)"),
    merge: z.boolean().optional().describe("Merge with existing data instead of replacing (default true — merge:false replaces each section present in the file; omitted sections are left untouched)"),
    preview: z.boolean().optional().describe("Preview changes without modifying data (returns diff text)"),
    scope: SCOPE_PARAM,
  },
  async ({ data, type: typeParam, merge: mergeParam, preview, scope: scopeParam }) => {
    try {
      const type = typeParam ?? "entries";
      const merge = mergeParam ?? true;
      let parsed: unknown;
      if (typeof data === "string") {
        // Size cap (#80) for string payloads — keep OOM out of the MCP
        // server process. Objects passed in-process skip this because
        // the caller already materialized them.
        const configured = Number(getConfigSetting('import_max_bytes'));
        const maxBytes = Number.isFinite(configured) && configured > 0 ? configured : 50 * 1024 * 1024;
        const byteLength = Buffer.byteLength(data, 'utf8');
        if (byteLength > maxBytes) {
          return errorResponse(
            `Import payload too large: ${byteLength} bytes exceeds the ${maxBytes}-byte limit. ` +
            `Raise 'import_max_bytes' via ${getBinaryName()} config set if this is expected.`
          );
        }
        try {
          parsed = JSON.parse(data);
        } catch {
          return errorResponse("Invalid JSON string.");
        }
      } else {
        parsed = data;
      }

      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return errorResponse("JSON must be an object.");
      }

      const obj = parsed as Record<string, unknown>;
      const scope = toScope(scopeParam);

      // Try to unwrap the integrity envelope. Throws on shape errors or
      // sha256 mismatch; envelope=null for bare-shape back-compat.
      let envelope;
      let envelopePayload: Record<string, unknown>;
      let envelopeWarnings: string[];
      try {
        const unwrap = tryUnwrapImport(obj, pkgVersion);
        envelope = unwrap.envelope;
        envelopePayload = unwrap.payload;
        envelopeWarnings = unwrap.warnings;
      } catch (err) {
        return errorResponse(`Envelope check failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      if (envelope && envelope.type !== type && envelope.type !== 'all' && type !== 'all') {
        return errorResponse(`Import type mismatch: file was exported as '${envelope.type}', but import requested '${type}'.`);
      }
      // #305 F60: data that says it carries the ciphertext holds no placeholder.
      const includesEncrypted = envelope?.includesEncrypted === true;

      const isAll = type === 'all';
      const entriesSection: Record<string, unknown> | undefined = envelope
        ? ((type === 'entries' || isAll) && envelopePayload.entries && typeof envelopePayload.entries === 'object' && !Array.isArray(envelopePayload.entries)
            ? envelopePayload.entries as Record<string, unknown> : undefined)
        : (type === 'entries' ? obj :
          isAll && obj.entries && typeof obj.entries === 'object' && !Array.isArray(obj.entries)
            ? obj.entries as Record<string, unknown> : undefined);
      const aliasesSection: Record<string, unknown> | undefined = envelope
        ? ((type === 'aliases' || isAll) && envelopePayload.aliases && typeof envelopePayload.aliases === 'object' && !Array.isArray(envelopePayload.aliases)
            ? envelopePayload.aliases as Record<string, unknown> : undefined)
        : (type === 'aliases' ? obj :
          isAll && obj.aliases && typeof obj.aliases === 'object' && !Array.isArray(obj.aliases)
            ? obj.aliases as Record<string, unknown> : undefined);
      const confirmSection: Record<string, unknown> | undefined = envelope
        ? ((type === 'confirm' || isAll) && envelopePayload.confirm && typeof envelopePayload.confirm === 'object' && !Array.isArray(envelopePayload.confirm)
            ? envelopePayload.confirm as Record<string, unknown> : undefined)
        : (type === 'confirm' ? obj :
          isAll && obj.confirm && typeof obj.confirm === 'object' && !Array.isArray(obj.confirm)
            ? obj.confirm as Record<string, unknown> : undefined);
      // #186 slice 10: reply threads ride with the entries. Bare data typed
      // "entries" is the entries themselves, where `replies` is a namespace.
      const rawReplies: unknown = type === 'entries' || isAll
        ? (envelope ? envelopePayload.replies : isAll ? obj.replies : undefined)
        : undefined;
      if (rawReplies !== undefined && (rawReplies === null || typeof rawReplies !== 'object' || Array.isArray(rawReplies))) {
        return errorResponse("Import section 'replies' must be an object.", 'INVALID_INPUT');
      }
      const repliesSection = rawReplies as Record<string, unknown> | undefined;

      // Preview mode: compute diff and return without modifying data
      if (preview) {
        // #305 F29: resolved as the apply resolves it, outside the try that
        // relabels errors INVALID_INPUT: an unscoped preview outside a
        // project refuses (PROJECT_UNRESOLVED) as its apply does.
        const previewed = resolveScopeForWrite(scope);
        let replyPreview: ReturnType<typeof previewReplies>;
        // Validate the raw input the same way the apply path does, so a
        // preview never says "here's what would change" for an import
        // that the apply path would reject. Pre-fix, the preview silently
        // dropped bad keys (e.g. __proto__) from the diff because it ran
        // through flattenObject which trips the __proto__ getter trap.
        try {
          if (entriesSection) validateImportEntries(entriesSection, includesEncrypted);
          if (aliasesSection) {
            const hasNonStringValues = Object.values(aliasesSection).some(v => typeof v !== 'string');
            if (!hasNonStringValues) validateImportAliases(aliasesSection);
          }
          if (confirmSection) validateImportConfirm(confirmSection);
          // #279: an alias the apply would refuse, refused here too —
          // checked against the store the import writes, as it stands.
          if (aliasesSection) {
            assertImportedAliasesFree({ entries: entriesSection, aliases: aliasesSection }, !!merge, {
              entries: () => loadData(previewed),
              aliases: () => loadAliases(previewed),
              otherEntryKeys: () => otherStoreEntryKeys(previewed),
            });
          }
          // #305 F8: an entry the apply would refuse under an alias name, refused here too.
          assertImportedEntriesUnhidden({ entries: entriesSection, aliases: aliasesSection }, !!merge, {
            entries: () => loadData(previewed),
            aliases: () => loadAliases(previewed),
            written: previewed,
            otherAliases: () => otherStoreAliases(previewed),
          });
          // #186 slice 10: the replies, as the apply decides them, on the store as it stands.
          replyPreview = previewReplies(entriesSection, repliesSection, !!merge, previewed, includesEncrypted);
        } catch (err) {
          // The data is what is wrong, not the store: INVALID_INPUT, as the
          // CLI reports a file that fails the same checks.
          return errorResponse(`Preview failed: ${err instanceof Error ? err.message : String(err)}`, 'INVALID_INPUT');
        }

        const lines: string[] = [];
        envelopeWarnings.forEach(w => lines.push(`⚠ ${w}`));
        if (envelope?.includesEncrypted) {
          lines.push('⚠ Import contains decryptable ciphertext (includesEncrypted: true).');
        }

        // #305 F69: own keys only, as the CLI's computeDiff: `key in` is
        // true for `toString` in any plain object.
        const has = Object.hasOwn;
        // #305 F54: a value's further lines start past the rows' own indent.
        const shown = (v: string): string => indentValue(String(v), '  ');
        // #305 F88: an entry's encrypted value shows as `[encrypted]`, as the CLI's preview.
        const shownEntry = (v: string): string => isEncrypted(v) ? '[encrypted]' : shown(v);
        const diffEntries = (current: Record<string, string>, incoming: Record<string, string>, doMerge: boolean, show = shown): string[] => {
          const result: string[] = [];
          if (doMerge) {
            const allKeys = new Set([...Object.keys(current), ...Object.keys(incoming)]);
            for (const key of [...allKeys].sort()) {
              if (has(incoming, key) && !has(current, key)) {
                result.push(`  [add]    ${key}: ${show(incoming[key])}`);
              } else if (has(incoming, key) && has(current, key) && current[key] !== incoming[key]) {
                result.push(`  [modify] ${key}: ${show(current[key])} → ${show(incoming[key])}`);
              }
            }
          } else {
            for (const key of Object.keys(current).sort()) {
              if (!has(incoming, key) || current[key] !== incoming[key]) {
                result.push(`  [remove] ${key}: ${show(current[key])}`);
              }
            }
            for (const key of Object.keys(incoming).sort()) {
              if (!has(current, key) || current[key] !== incoming[key]) {
                result.push(`  [add]    ${key}: ${show(incoming[key])}`);
              }
            }
          }
          return result;
        };

        // #305 L37: every section is diffed against the store the import
        // writes, never the merged view (see the CLI's showImportPreview).
        if (entriesSection) {
          const importObj = expandFlatKeys(entriesSection);
          const currentFlat = flattenObject(loadData(previewed));
          const importFlat = flattenObject(importObj);
          lines.push(`Entries (${merge ? "merge" : "replace"}):`);
          const diff = diffEntries(currentFlat, importFlat, !!merge, shownEntry);
          if (!merge) {
            // #305 L20: a replace also deletes each entry stored under
            // another entry (#267) that the data does not hold, which the
            // tree above cannot show. Read from the store the import writes.
            const written = getEffectiveScope(scope);
            loadData(written);
            for (const [key, under] of [...entriesUnderEntries(storedKeysOf(written))].sort(([x], [y]) => x.localeCompare(y))) {
              if (!Object.hasOwn(importFlat, key)) diff.push(`  [remove] ${key} (hidden under '${under}')`);
            }
          }
          lines.push(...(diff.length > 0 ? diff : ["  No changes"]));
        }

        if (aliasesSection) {
          const currentAliases = loadAliases(previewed);
          const currentFlat: Record<string, string> = {};
          const importFlat: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentAliases)) currentFlat[k] = v;
          for (const [k, v] of Object.entries(aliasesSection)) importFlat[k] = String(v);
          lines.push(`Aliases (${merge ? "merge" : "replace"}):`);
          const diff = diffEntries(currentFlat, importFlat, !!merge);
          lines.push(...(diff.length > 0 ? diff : ["  No changes"]));
        }

        if (confirmSection) {
          const currentConfirm = loadConfirmKeys(previewed);
          const currentFlat: Record<string, string> = {};
          const importFlat: Record<string, string> = {};
          for (const k of Object.keys(currentConfirm)) currentFlat[k] = "true";
          for (const k of Object.keys(confirmSection)) importFlat[k] = "true";
          lines.push(`Confirm keys (${merge ? "merge" : "replace"}):`);
          const diff = diffEntries(currentFlat, importFlat, !!merge);
          lines.push(...(diff.length > 0 ? diff : ["  No changes"]));
        }

        // #186 slice 10: only when the import touches a thread.
        if (replyPreview) lines.push(`Replies (${merge ? "merge" : "replace"}):`, ...replyPreview.remove, ...replyPreview.retire, ...replyPreview.add);

        lines.push("\nThis is a preview. No data was modified.");
        return textResponse(lines.join("\n"));
      }

      // Apply path. For 'all' imports we still require at least one non-
      // empty section; match the CLI error text for consistency.
      if (isAll && !entriesSection && !aliasesSection && !confirmSection) {
        return errorResponse(
          'Import with type "all" requires {"entries": {...}, "aliases": {...}, "confirm": {...}} (at least one section).'
        );
      }

      // Validate + shape-check everything BEFORE any save. #77: multi-
      // section imports need to be transactional — one validation failure
      // must not leave a half-applied store.
      let replies: ImportedReply[] = [];
      try {
        if (entriesSection) validateImportEntries(entriesSection, includesEncrypted);
        if (aliasesSection) {
          if (Object.values(aliasesSection).some(v => typeof v !== "string")) {
            return errorResponse("Alias values must all be strings (dot-notation paths).", 'INVALID_INPUT');
          }
          validateImportAliases(aliasesSection);
        }
        if (confirmSection) validateImportConfirm(confirmSection);
        if (repliesSection) replies = parseRepliesSection(repliesSection, includesEncrypted);
      } catch (err) {
        // As in the preview above: data that fails validation — invalid
        // keys, or two keys that cannot both be stored (#216) — is
        // INVALID_INPUT. Worded as the catch-all below words it.
        return errorResponse(`Error importing: ${String(err)}`, 'INVALID_INPUT');
      }

      // #305 F26 (owner decision 2026-12-02, #333): a replace backs up first,
      // as the CLI's does (#74) and reverie_reset (L16). It replaces the
      // entries, and since #333 takes the threads of the entries it removes;
      // with no backup a global store had no way back. Resolved first, as
      // reset's is: a replace that is refused (no project for an unscoped
      // write) writes no backup. A reply section the apply would refuse is
      // refused before the backup, as in the CLI (#333 R3); the apply
      // decides again under the lock.
      if (!merge) {
        const target = resolveScopeForWrite(scope);
        if (repliesSection) previewReplies(entriesSection, repliesSection, false, target, includesEncrypted);
        // #305 S1: as the CLI does (commands/data-management.ts importData).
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
        // #305 F156 (review of #351): and what git shows of the sidecars, as the CLI asks.
        assertSidecarsAsGitHasThem(target, [...(aliasesSection ? ['aliases'] as const : []), ...(confirmSection ? ['confirm'] as const : [])]);
        try {
          createAutoBackup('pre-import', target);
        } catch (err) {
          if (err instanceof ProjectResolutionError || err instanceof LegacyMigrationRefusal) throw err;   // #305 F129: a refusal, not a failed backup
          return errorResponse(`Aborting: auto-backup failed (${err instanceof Error ? err.message : String(err)}). No changes were made.`, 'IO');
        }
      }

      // Compute each section's final value (shared #133 contract: omitted
      // sections are never touched, including type:'all' replace), and
      // commit all sections in a single store write.
      const written = getEffectiveScope(scope);
      const otherKeys = aliasesSection ? otherStoreEntryKeys(written) : [];
      // #305 F8: as the CLI does (commands/data-management.ts importData).
      const otherAliases = entriesSection ? otherStoreAliases(written) : undefined;
      let hiddenRemoved: string[] = [];
      // #186 slice 10: as the CLI does (commands/data-management.ts importData).
      const replace = !merge && entriesSection !== undefined;
      const replyDir = replies.length > 0 || replace ? writtenReplyDir(scope) : undefined;
      let repliesGoing: string[] = [];
      updateAll(current => {
        const next = computeImportSections(
        {
          entries: entriesSection,
          aliases: aliasesSection as Record<string, string> | undefined,
          confirm: confirmSection as Record<string, true> | undefined,
        },
        !!merge,
        {
          // The merge base is the one store the import writes to, not the
          // default view that layers the project over the global store:
          // that view copied every global entry, alias and confirm flag into
          // the project on each merge. Read under that store's lock (#254):
          // a base loaded earlier drops whatever was written since.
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
        repliesGoing = planReplyImport(replyDir, replies, replace, current, next.entries);
        return next;
      }, scope);
      const replyOutcome = applyReplyImport(replyDir, repliesGoing, replies);
      const replyNotes = [
        ...(replyOutcome.removed.done > 0 ? [`\n${removedRepliesLine(replyOutcome.removed.done)}.`] : []),
        ...replyOutcome.removed.left.map(l => `\nwarning: ${replyLeftNote(l)}`),
        ...(replyOutcome.added.added + replyOutcome.added.present + replyOutcome.superseded > 0
          ? [`\n${addedRepliesLine(replyOutcome.added.added, replyOutcome.added.present, replyOutcome.superseded)}.`] : []),
        ...notAddedNotes(replyOutcome.added.left).map(note => `\nwarning: ${note}`),
        // #305 F59: the stored replies the imported ones supersede.
        ...(replyOutcome.retired.done > 0 ? [`\n${retiredRepliesLine(replyOutcome.retired.done)}.`] : []),
        ...replyOutcome.retired.left.map(l => `\nwarning: ${retiredLeftImportNote(l)}`),
      ].join('');

      const warningPrefix = envelopeWarnings.length > 0 ? envelopeWarnings.map(w => `⚠ ${w}\n`).join('') : '';
      // #305 L20: the entries hidden under another entry that the replace deleted.
      const hiddenNote = hiddenRemoved.length > 0
        ? `\nwarning: The replace also removed ${hiddenRemoved.length === 1 ? 'an entry' : `${hiddenRemoved.length} entries`} stored under another entry, which a listing does not show: ${hiddenRemoved.join(', ')}`
        : '';
      // #305 L45: a pair the file brought back is said, as lint reports it.
      const restoredNote = aliasesSection
        ? restoredAliasesOverEntries(Object.keys(aliasesSection), getEffectiveScope(scope)).map(p => `\nwarning: ${aliasOverEntryMessage(p)}`).join('')
        : '';
      return textResponse(
        `${warningPrefix}${TYPE_LABELS[type]} ${merge ? "merged" : "imported"} successfully.${replyNotes}${hiddenNote}${restoredNote}`
      );
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      // #216 / #224: the refusal is complete on its own.
      if (err instanceof KeyCollisionError) return errorResponse(err.message, err.code);
      // #186 slice 10: so is a reply no entry will own.
      if (err instanceof ReplyImportRefusal) return errorResponse(err.message, err.code);
      return errorResponse(`Error importing: ${String(err)}`);
    }
  }
);

// --- reverie_reset ---
server.tool(
  "reverie_reset",
  "Wipe entries/aliases/confirm (type:'all') or clear audit/telemetry/miss-path logs. Destructive and scope-wide — reverie_export first for a backup. Single entries: reverie_remove.",
  {
    type: z.enum(["entries", "aliases", "confirm", "all", "audit", "telemetry", "miss-paths"]).describe("What to reset ('all' covers entries+aliases+confirm, not logs)"),
    scope: z.enum(["project", "global"]).optional().describe("Data scope (omit for auto: project if available, else global; \"project\" with no project refuses, for logs too). Logs are global."),
  },
  async ({ type, scope: scopeParam }) => {
    try {
      // Log-file resets — global only
      if (type === "audit" || type === "telemetry" || type === "miss-paths") {
        const file = type === "audit" ? getAuditPath() : type === "telemetry" ? getTelemetryPath() : getMissPathsPath();
        if (fs.existsSync(file)) fs.unlinkSync(file);
        const label = type === "audit" ? "Audit log" : type === "telemetry" ? "Telemetry" : "Miss-path log";
        return textResponse(`${label} has been cleared.`);
      }

      const scope = toScope(scopeParam);
      // #305 L16 (owner decision 2026-11-28): the CLI's reset — the same
      // backup first, then the files the store cannot read go too. It
      // reported a broken alias map or confirmation list reset and left it,
      // and left invalid and conflicted entry files.
      // Resolved first: a reset that is refused (no project for an
      // unscoped write) writes no backup either.
      const target = resolveScopeForWrite(scope);
      // #305 F152, F156 (review of #351): what the store would refuse, before the backup, as the CLI asks.
      assertSidecarsWritable(() => target, type === 'all' ? ['aliases', 'confirm'] : type === 'aliases' || type === 'confirm' ? [type] : [], true);
      try {
        createAutoBackup('pre-reset', target);
      } catch (err) {
        if (err instanceof ProjectResolutionError || err instanceof LegacyMigrationRefusal) throw err;   // #305 F129: a refusal, not a failed backup
        return errorResponse(`Aborting: auto-backup failed (${err instanceof Error ? err.message : String(err)}). No changes were made.`, 'IO');
      }
      const { kept, replies, repliesLeft } = resetSections(type, target);
      const lines = [`${TYPE_LABELS[type]} reset to empty state.`];
      // #189: the reply threads go with the entries.
      if (replies > 0) lines.push(`Also removed: ${repliesPhrase(replies)}.`);
      for (const p of kept) lines.push(`warning: ${printableName(p)} was left: it is a directory in an entry's place, and the store does not remove a directory.`);   // #305 F83
      for (const l of repliesLeft) lines.push(`warning: ${replyLeftNote(l)}`);
      return textResponse(lines.join('\n'));
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error resetting: ${String(err)}`);
    }
  }
);

// --- reverie_context ---

import {
  composeContext,
  contextLines,
  contextNotices,
  storeProblemWarnings,
  GLOBAL_STORE_REFUSED,
  contextSignals,
  formatContextFooter,
  computeContextSizeReport,
  formatContextSizeReport,
  resolveBootstrapBudget,
  resolveGistChars,
  threadLookup,
  handoffNotes,
  handoffGetHint,
  openQuestionsFor,
  emptyPageLines,
  handoffThreadLine,
  MCP_HINTS,
} from "./commands/context";

/**
 * #305 F138 (its review, F): the line that says the global store is refused,
 * for the two pages that print none of the store's warnings: the size
 * report, and a store with nothing to list.
 */
function refusedStoreLines(problems: readonly { code: string; message: string }[]): string[] {
  return problems.filter(p => p.code === GLOBAL_STORE_REFUSED).flatMap(p => [`warning: ${p.message}`, '']);
}

server.tool(
  "reverie_context",
  "Front page of stored project knowledge — call FIRST at session start. standard (default): pinned namespaces (project/commands/conventions) in full + a one-line gist per other entry; open any entry with reverie_get. essential: pinned only. full: everything, bypasses the size budget. Tiers: docs/schema-guide.md.",
  {
    scope: SCOPE_PARAM,
    tier: z.enum(["essential", "standard", "full"]).optional().describe("essential (pinned namespaces only — focused work, or when standard would demote), standard (default: pinned in full + a one-line index of everything else), full (every value — refactors, architecture, onboarding). Override the pinned set with a system.bootstrap.pinned entry. See docs/schema-guide.md \"Bootstrap tiers\""),
    sizeOnly: z.boolean().optional().describe("Return per-namespace entry/byte counts and the budget instead of content"),
  },
  async ({ scope: scopeParam, tier, sizeOnly }) => {
    try {
      // The scope a store is read in: a project file the store cannot use is
      // no project store, and the default scope reads the global one. The
      // header names that store (#305 L49), not what a lookup finds.
      const storeHasProject = hasProjectStore();
      const projectFile = storeHasProject ? projectStoreInUse() : null;
      const hasProject = !!projectFile;
      const effectiveScope: Scope = scopeParam ?? (storeHasProject ? 'project' : 'auto');

      const flat = getEntriesFlat(effectiveScope);
      const effectiveTier = tier ?? 'standard';

      // Header: declare the resolved project file so agents know where
      // writes will land.
      const headerLine = hasProject
        ? `[project: ${projectFile}]`
        : `[project: NONE — writes need scope:"global" (without it they refuse, as does scope:"project"). Pin RVR_PROJECT in the MCP server env to use a project store.]`;
      // What it adds to the page: itself and a blank line, less the final newline the CLI's page has and this one does not.
      const headerBytes = Buffer.byteLength(`${headerLine}\n`, 'utf8');

      // Size projection (#127): answer "how big is my bootstrap" without
      // paying for the bootstrap. Estimates handoff/alias/footer overhead
      // without rendering.
      if (sizeOnly) {
        const header = hasProject ? `[project: ${projectFile}]` : '[project: NONE]';
        // #215: the size report renders no entries, but a store with files
        // it cannot read must still say so (reverie_context is exempt from
        // the wrapper's generic warning block because the bootstrap shows it).
        const unreadableBlock = bootstrapUnreadableLines(listUnreadableFiles());
        const sizeProblems = storeProblemWarnings(scopeParam);
        const report = formatContextSizeReport(computeContextSizeReport(flat, effectiveTier, effectiveScope, MCP_HINTS, {
          extraOverheadBytes: headerBytes, problems: sizeProblems.map(p => p.message),
        }));
        return textResponse([header, '', ...(unreadableBlock.length > 0 ? [...unreadableBlock, ''] : []), ...refusedStoreLines(sizeProblems), report].join('\n'));
      }

      const aliases = loadAliases(effectiveScope);
      const meta = effectiveScope === 'auto' ? loadMetaMerged() : loadMeta(effectiveScope);

      // Shared composer (#188): partition by tier, gist the unpinned
      // entries, demote then shed to fit the budget. The CLI renders the
      // same payload; only the header line and hint wording differ.
      const threads = threadLookup(effectiveScope);
      // #305 L42/L44: in the view a name typed with this call's scope reads
      // (both stores when it is omitted), not only the store the listing shows.
      const problems = storeProblemWarnings(scopeParam);
      const payload = composeContext(flat, {
        tier: effectiveTier,
        meta,
        aliases,
        budgetBytes: resolveBootstrapBudget(),
        gistChars: resolveGistChars(),
        hints: MCP_HINTS,
        textPage: true,
        extraOverheadBytes: headerBytes,
        // The loads above scanned the store(s); this reports what they found.
        unreadable: listUnreadableFiles(),
        problems: problems.map(p => p.message),
        threads,
        handoffNotes: handoffNotes(effectiveScope),
        handoffGetHint: handoffGetHint(MCP_HINTS, effectiveScope),
        questions: effectiveTier === 'essential' ? [] : openQuestionsFor(effectiveScope, Object.keys(flat), threads),
      });

      // #305 F75: a page the budget emptied is no empty store: its notices and footer say what was shed.
      const nothingListed = !payload.handoff && payload.order.length === 0 && Object.keys(aliases).length === 0
        && payload.unreadable.length === 0 && payload.questionLines.length === 0;
      if (nothingListed && payload.shed.length === 0 && payload.demoted.length === 0) {
        // #305 F55, F63: a store that holds something says what, and is no miss.
        const empty = emptyPageLines(flat, effectiveTier, effectiveScope, MCP_HINTS);
        return textResponse([headerLine, '', ...refusedStoreLines(problems), empty.length > 0 ? empty.join('\n') : MCP_HINTS.noEntries].join('\n'));
      }

      emitGuardrailSignals(contextSignals(payload));

      const lines: string[] = [headerLine, ''];

      // Unreadable store files lead (#215): the usual casualty is the handoff
      // itself, and what is said first is what survives a 2 KB preview.
      if (payload.unreadableLines.length > 0) {
        lines.push(...payload.unreadableLines, '');
      }

      // Banner first (#212): a persisted result reaches the agent as a 2 KB
      // preview — the handoff must be in it. Shape notices go at the end.
      if (payload.handoff) {
        lines.push(...payload.handoff.lines);
        if (payload.order.length > 0 || Object.keys(aliases).length > 0 || payload.questionLines.length > 0) {
          lines.push('');
        }
      }

      // #305 L42/L44: what a merge left, after the banner (#212) and before the entries.
      if (problems.length > 0) {
        lines.push(...problems.map(p => `warning: ${p.message}`), '');
      }

      for (const line of contextLines(payload, meta, true)) {
        lines.push(`${line.key}: ${indentValue(line.text)}${line.ageTag}${line.replyTag}`);
      }

      if (Object.keys(aliases).length > 0) {
        lines.push('');
        lines.push('Aliases:');
        for (const [a, t] of Object.entries(aliases)) {
          lines.push(`  ${spelledName(a)} -> ${spelledName(t)}`);   // #305 F83, as the budget counts it
        }
      }

      // Open questions (#226): after the aliases, before the notices.
      if (payload.questionLines.length > 0) {
        if (payload.order.length > 0 || Object.keys(aliases).length > 0) lines.push('');
        lines.push(...payload.questionLines);
      }

      // Notices — demoted, trimmed, pathological, config — after the entries
      // so the handoff leads (#100/#188/#212).
      const notices = contextNotices(payload, MCP_HINTS);
      if (payload.pinnedWarning) notices.push(`[warning: ${payload.pinnedWarning}]`);
      if (notices.length > 0) {
        lines.push('');
        lines.push(...notices);
      }

      // #305 F75: a page the budget emptied still names the handoff thread with no post (F55).
      const thread = nothingListed ? handoffThreadLine(effectiveScope, MCP_HINTS) : undefined;
      if (thread !== undefined) lines.push('', thread);

      const footer = formatContextFooter(payload, MCP_HINTS);
      if (footer) {
        lines.push('');
        lines.push(footer);
      }

      return textResponse(lines.join("\n"));
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error loading context: ${String(err)}`);
    }
  }
);

// --- reverie_stale ---
server.tool(
  "reverie_stale",
  "List entries not written in N days (default 30) — knowledge that may have drifted. Write-based; a stale entry may still be read often.",
  {
    days: z.coerce.number().int().min(0).optional().describe("Threshold in days (default: 30). Entries not updated in this many days are returned."),
    scope: SCOPE_PARAM,
  },
  async ({ days, scope: scopeParam }) => {
    try {
      const threshold = days ?? 30;
      const scope = toScope(scopeParam);
      const meta = scope === 'auto' ? loadMetaMerged() : loadMeta(scope);
      const flat = getEntriesFlat(scope);
      const cutoff = Date.now() - threshold * 86400000;

      const stale: { key: string; ts: number | undefined }[] = [];
      for (const key of Object.keys(flat)) {
        const ts = meta[key];
        if (ts === undefined || ts < cutoff) {
          stale.push({ key, ts });
        }
      }
      // Sort: untracked first (most suspect), then oldest-first
      stale.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));

      let text: string;
      if (stale.length === 0) {
        text = `No entries older than ${threshold} days.`;
      } else {
        const lines = stale.map(({ key, ts }) => {
          const age = ts ? `${Math.floor((Date.now() - ts) / 86400000)}d ago` : 'untracked';
          return `${spelledName(key)}  (${age})`;
        });
        text = `${stale.length} ${stale.length === 1 ? 'entry' : 'entries'} not updated in ${threshold}+ days:\n${lines.join('\n')}`;
      }
      // #227: the threads due for a fold, whatever their posts' age.
      const due = dueThreads(scope, flat);
      if (due.length > 0) {
        text += `\n\n${dueHeading(due.length)}\n${due.map(d => `${spelledName(d.key)}  (${dueSummary(d)})${dueStoreMark(d, due)}`).join('\n')}`
          + `\n${dueFoldHint(due, 'mcp')}`;
      }
      return textResponse(text);
    } catch (err) {
      if (err instanceof ProjectResolutionError || err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error checking staleness: ${String(err)}`);
    }
  }
);

// --- reverie_stats ---
server.tool(
  "reverie_stats",
  "Aggregate usage stats — read/write ratio, bootstrap rate, top tools, namespace activity. Per-call history with filters: reverie_audit.",
  {
    period: z.enum(["7d", "30d", "90d", "all"]).optional().describe("Time period to analyze (default: 30d)"),
    detailed: z.boolean().optional().describe("Include namespace activity, project breakdown, and top tools (default: false)"),
    include_test: z.boolean().optional().describe("Include RVR_TEST-tagged rows (excluded by default)"),
  },
  async ({ period, detailed, include_test }) => {
    try {
      const stats = computeStats(parsePeriodDays(period), Boolean(include_test));

      if (stats.totalCalls === 0) {
        return textResponse("No telemetry data yet. Usage will be tracked automatically as MCP tools are called.");
      }

      const lines = formatStatsReport(stats, { detailed: Boolean(detailed) });
      return textResponse(lines.join('\n'));
    } catch (err) {
      if (err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error computing stats: ${String(err)}`);
    }
  }
);

// --- reverie_audit ---
server.tool(
  "reverie_audit",
  "Query the per-call audit log with filters (key prefix, period, writes-only, hits/misses, source). Aggregates: reverie_stats.",
  {
    key: z.string().optional().describe("Filter by exact key or key prefix"),
    period: z.enum(["7d", "30d", "90d", "all"]).optional().describe("Time period to query (default: 30d)"),
    writes_only: z.boolean().optional().describe("Show only write operations"),
    src: z.enum(["mcp", "cli"]).optional().describe("Filter by source: mcp or cli"),
    project: z.string().optional().describe("Filter by project directory path"),
    hits_only: z.boolean().optional().describe("Show only read operations that returned data (hits)"),
    misses_only: z.boolean().optional().describe("Show only read operations that found nothing (misses)"),
    redundant_only: z.boolean().optional().describe("Show only writes where value didn't change"),
    detailed: z.boolean().optional().describe("Show per-entry metrics (duration, sizes, hit/miss) (default: false)"),
    limit: z.coerce.number().int().min(1).max(500).optional().describe("Max entries to return (default: 50)"),
    include_test: z.boolean().optional().describe("Include RVR_TEST-tagged rows (excluded by default)"),
    include_self_ref: z.boolean().optional().describe("Include stats/audit self-instrumentation rows (excluded by default)"),
  },
  async ({ key, period, writes_only, src, project, hits_only, misses_only, redundant_only, detailed, limit, include_test, include_self_ref }) => {
    try {
      const entries = queryAuditLog({ key, periodDays: parsePeriodDays(period), writesOnly: writes_only, src, project, hitsOnly: hits_only, missesOnly: misses_only, redundantOnly: redundant_only, limit: limit ?? 50, includeTest: include_test, includeSelfRef: include_self_ref });

      if (entries.length === 0) {
        return textResponse("No audit entries found.");
      }

      const lines: string[] = [];
      lines.push(`Audit Log (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'})\n`);   // #305 F71

      for (const e of entries) {
        const time = new Date(e.ts).toISOString().replace('T', ' ').slice(0, 19);
        const status = e.success ? 'OK' : 'FAIL';
        // #305 F131: as `audit` prints a row. A name holding a control character
        // (the key a caller typed, the project, the agent, an alias's target) is
        // spelled `$'…'`, and so is a line of a logged value or error that
        // holds a terminal control. spelledName: a tool's text is text whatever
        // output mode the server was started in.
        const keyStr = spelledName(e.key ?? '(bulk)');
        const parts = [`${time}  ${e.src}  ${e.tool.padEnd(20)}  ${keyStr}  [${e.scope ?? 'auto'}]  ${status}`];
        if (e.project) parts[0] += `  project=${spelledName(e.project)}`;
        if (e.agent) parts[0] += `  agent=${spelledName(e.agent)}`;
        lines.push(parts[0]);

        if (e.before !== undefined) lines.push(`  - ${underFirstLine(shownLogValue(e.before), '    ')}`);
        if (e.after !== undefined) lines.push(`  + ${underFirstLine(shownLogValue(e.after), '    ')}`);
        if (e.error) lines.push(`  error: ${underFirstLine(shownLogValue(e.error), '    ')}`);

        // Metrics tags (detailed only)
        if (detailed) {
          const tags: string[] = [];
          if (e.duration !== undefined) tags.push(`${e.duration}ms`);
          if (e.aliasResolved) tags.push(`alias->${spelledName(e.aliasResolved)}`);
          if (e.responseSize !== undefined) tags.push(`res=${e.responseSize}B`);
          if (e.requestSize !== undefined) tags.push(`req=${e.requestSize}B`);
          if (e.hit !== undefined) tags.push(e.hit ? 'hit' : 'miss');
          if (e.tier !== undefined) tags.push(`tier=${e.tier}`);
          if (e.entryCount !== undefined) tags.push(`n=${e.entryCount}`);
          if (e.redundant) tags.push('redundant');
          if (tags.length > 0) lines.push(`  [${tags.join(', ')}]`);
        }
      }

      return textResponse(lines.join('\n'));
    } catch (err) {
      if (err instanceof StoreUnreadableError || isStoreIoError(err)) throw err;
      return errorResponse(`Error querying audit log: ${String(err)}`);
    }
  }
);

// --- Flush miss-path windows on shutdown ---
/** Write every open miss window as a timeout, synchronously: the process is ending. */
function flushMissWindows(): void {
  for (const mp of missTracker.flushAll()) {
    void appendMissPath(mp, true); // sync write for shutdown — promise resolves immediately
  }
}
// #305 F92: on 'exit', not 'beforeExit', which runs only when the process
// runs out of work: a process.exit() (the CLI's EPIPE handler, when the
// client stopped reading) skipped it. Signals: startMcpServer.
process.on('exit', flushMissWindows);

// --- Start server ---
/**
 * Try to learn the active project directory from the MCP client's `roots`.
 * Called once the client says it is initialized (#305 F9), when no launcher
 * hint named a directory. Best-effort: failures are silent because not every
 * client implements `roots/list`.
 */
async function applyClientRootsOverride(): Promise<void> {
  // RVR_PROJECT (handled in paths.ts) takes precedence — don't override it.
  if (process.env.RVR_PROJECT) return;
  try {
    // McpServer wraps the low-level Server. Only request roots if the client
    // advertised the capability during initialize — otherwise the request
    // can hang or error on clients that don't implement roots/list.
    const lowLevel = (server as unknown as {
      server: {
        getClientCapabilities: () => { roots?: unknown } | undefined;
        listRoots: (params: undefined, options: { timeout: number; signal: AbortSignal }) => Promise<{ roots?: { uri: string }[] }>;
      }
    }).server;
    const caps = lowLevel.getClientCapabilities?.();
    if (!caps?.roots) return;

    // Hard timeout in case the client advertises the capability but stalls.
    // #305 F92: both timers end with the answer: this one is cleared, and
    // the request's own (the SDK's, 60 s by default) is the same 2 s. Left
    // running, they held the process up to 2 s, or 60 s, after its input
    // ended.
    const timeoutMs = 2000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // #305 F92: a client whose input ends before it answers never will:
    // the request ends with the input (the SDK clears its timer and tells
    // the client it was cancelled), so the server is not held the 2 s.
    // Only this request: calls still in flight keep their replies.
    const inputEnded = new AbortController();
    const onEnd = (): void => { inputEnded.abort(new Error('input ended')); };
    if (process.stdin.readableEnded) onEnd();
    else process.stdin.once('end', onEnd);
    const result = await Promise.race([
      lowLevel.listRoots(undefined, { timeout: timeoutMs, signal: inputEnded.signal }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('listRoots timeout')), timeoutMs); }),
    ]).finally(() => {
      clearTimeout(timer);
      process.stdin.off('end', onEnd);
    });
    const first = result?.roots?.[0]?.uri;
    if (!first) return;
    let dir: string;
    if (first.startsWith('file://')) {
      dir = fileURLToPath(first);
    } else if (first.startsWith('/')) {
      dir = first;
    } else {
      return;
    }
    setProjectRootOverride(dir);
  } catch {
    // Client doesn't support roots, or request failed — fall back to cwd.
  }
}

export async function startMcpServer(): Promise<void> {
  // Where the project is looked for (owner decision 2026-12-04, #305 F9):
  // RVR_PROJECT, then a launcher hint (RVR_PROJECT_DIR, --cwd), then the
  // client's roots, then the working directory.
  const projectDir = process.env.RVR_PROJECT_DIR
    ?? (process.argv.includes('--cwd') ? process.argv[process.argv.indexOf('--cwd') + 1] : undefined);
  if (projectDir) {
    setProjectRootOverride(projectDir);
  } else {
    // The roots were asked for right after connect, before the client's
    // initialize said whether it has any, so they never were. Asked once it
    // has; every tool call waits for the answer.
    server.server.oninitialized = () => { clientRootsApplied = applyClientRootsOverride(); };
  }

  // #305 F92: a server ended by a signal (a client stopping it, Ctrl-C)
  // writes its open miss windows first, then ends by the signal as before.
  // Here, not at module scope: in-process tests import this module.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      flushMissWindows();
      process.kill(process.pid, signal);
    });
  }

  // #305 F104: stdout is the JSON-RPC stream, written by the transport
  // alone (process.stdout.write). A console line from code a tool shares
  // with the CLI (setAlias's "Alias 'x' added successfully.", a DEBUG=true
  // line) was a line in it that is not JSON. Those go to stderr, which a
  // client logs. Under Bun these methods do not go through
  // process.stdout.write, so each is replaced, not the stream.
  const toStderr = (...args: unknown[]): void => { console.error(...args); };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  console.dir = toStderr;
  console.table = toStderr;

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Auto-start when run directly (e.g. `bun dist/mcp-server.js`, `rvr-dev-mcp`, or production `rvr-mcp`)
// When imported by index.ts for the `mcp-server` subcommand, the caller invokes startMcpServer() explicitly.
if (process.argv[1] && (process.argv[1].endsWith('mcp-server.js') || process.argv[1].endsWith('rvr-dev-mcp') || process.argv[1].endsWith('rvr-mcp'))) {
  // #305 F99: as index.ts does for `rvr mcp-server` (#305 F45): a client
  // that stopped reading fails the next reply with EPIPE, which killed this
  // entry with a stack trace and exit 1. It ends quietly; process.exit runs
  // the 'exit' flush of the open miss windows (F92).
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
    throw err;
  });
  startMcpServer().catch((err) => {
    process.stderr.write(`MCP server error: ${err}\n`);
    process.exit(1);
  });
}
