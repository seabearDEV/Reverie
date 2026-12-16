import { getEntriesFlat, entryStoreOf, Scope } from '../storage';
import { color } from '../formatting';
import { findProjectFile, hasProjectStore } from '../store';
import { controlCharacterReplyFiles, foldReplyKey, repliesPhrase, scanReplies } from '../utils/replies';
import { replyStoreDir } from '../utils/replyStoreDirs';
import { HANDOFF_KEY } from '../utils/handoff';
import type { UnreadableFile } from '../utils/unreadable';
import { aliasesOverEntriesIn, loadAliases } from '../alias';
import { handoffAliases, type AliasOverEntry, type HandoffAlias } from '../utils/aliasNames';
import { projectTrackedPairs, TRACKED_PAIR_FIX } from '../utils/trackedKeys';
import { unmergedDeletions, type UnmergedDeletion } from '../utils/gitIndex';
import { getBinaryName } from '../utils/binaryName';
import { interpolateForRead, unresolvedWarning, type EntryStore } from '../utils/interpolate';
import { isJsonMode, setResult, failJson, recordErrorCode, addWarning } from '../utils/output';
import { describeUnreadable, displayPath, gitCommand, keyCommand, listUnreadableFiles, markUnreadableShown, resolutionHint, rmAnyCommand, rmCommand, setAnyCommand, setCommand } from '../utils/unreadable';
import { entriesUnderEntries, findCollidingPairs, findFormPairs, printableName, quotedName, shellSpelling, spelledName, storedKeysOf } from '../utils/keyCollision';
import { controlCharacterNames, type ControlCharacterName } from '../utils/directoryStore';
import fs from 'fs';
import path from 'path';

const DEFAULT_NAMESPACES = ['project', 'commands', 'arch', 'conventions', 'context', 'files', 'deps', 'system'];

// ── Seed-quality heuristics (#82) ────────────────────────────────────
//
// Codex entries are seeds, not knowledge stores — they select dense regions
// of the LLM's pretrained terrain rather than storing the terrain itself.
// (See conventions.seedDensity for the principle.) These heuristics flag
// entries that are likely low-amplification — restatements of common
// knowledge the LLM would generate by default, with no project-specific
// terms to anchor a denser response.
//
// Soft checks: output is "Consider rewriting" warnings, not errors. Some
// entries (literal commands, version pins) are necessarily low-amplification
// and that's fine. Treat the principle as a lens, not a rule.

/** Entries under these namespaces are exempt — they hold literal commands,
 *  version pins, ephemeral state, or project metadata that are necessarily
 *  short and declarative. */
const SEED_QUALITY_EXEMPT_PREFIXES = ['commands.', 'deps.', 'session.', 'project.'];

/** Specific keys that are exempt as a case-by-case carve-out.
 *  - context.next_session: ephemeral handoff state (see seedDensity carve-out).
 *  - conventions.seedDensity: the principle entry itself; it cites low-amp
 *    patterns as examples of what NOT to do, so the lint would trip on the
 *    entry that documents the lint's rationale. */
const SEED_QUALITY_EXEMPT_KEYS = new Set([
  'context.next_session',
  'conventions.seedDensity',
]);

/** A sampling of low-amplification phrases — entries matching any of these
 *  restate terrain the LLM would generate by default. Pattern list is kept
 *  deliberately small: false negatives are cheaper than false positives for
 *  a soft-check lint. Add a new pattern when you see the same sentence shape
 *  appearing in entries that prompted the lint. */
const LOW_AMP_PATTERNS: RegExp[] = [
  /\bnpm\s+(test|run\s+\w+|install)\s+runs?\b/i,
  /\bpackage\.json\s+contains?\b/i,
  /\b(runs?|handles?|manages?)\s+the\s+tests?\b/i,
  /\bmain\s+(entry|file)\s+(point|for)\b/i,
];

/** A value shows "project-specific signal" when it contains at least one
 *  of these markers — a file path with an extension, an identifier that
 *  looks like code (camelCase or snake_case with underscores), or backticks
 *  that typically wrap a command/filename. */
function hasProjectSpecificSignal(value: string): boolean {
  // File path with extension: `src/foo.ts`, `dist/index.js`, `.github/workflows/*.yml`
  if (/\b[\w.\-/]+\.[a-z]{1,6}\b/.test(value)) return true;
  // Backticks wrapping code/command
  if (/`[^`\n]+`/.test(value)) return true;
  // camelCase / PascalCase identifiers (2+ uppercase transitions — filters out acronyms)
  if (/\b[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]+\b/.test(value)) return true;
  // snake_case or CONSTANT_CASE identifiers
  if (/\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9]+\b/.test(value)) return true;
  // Dot-notation reference (e.g. `arch.audit`, `commands.build`) — references
  // to other entries count as project-specific signal
  if (/\b[a-z][a-z0-9]*\.[a-z][a-z0-9]+/i.test(value)) return true;
  return false;
}

export type SeedIssueCode = 'too-short' | 'low-amp-phrase' | 'interp-landmine';

export interface SeedIssue {
  key: string;
  code: SeedIssueCode;
  message: string;
}

/** `storeOf`: the store each entry is in, where its references resolve (#280). */
export function checkSeedQuality(flat: Record<string, string>, storeOf: (key: string) => EntryStore = () => 'project'): SeedIssue[] {
  const issues: SeedIssue[] = [];

  for (const [key, value] of Object.entries(flat)) {
    if (typeof value !== 'string') continue;
    if (SEED_QUALITY_EXEMPT_KEYS.has(key)) continue;
    if (SEED_QUALITY_EXEMPT_PREFIXES.some(p => key.startsWith(p))) continue;

    // Heuristic 1: short and no project-specific signal.
    // 60 chars is the rough length below which a sentence is typically
    // generic prose. Tuned to flag "runs the tests" type entries without
    // tripping on taut-but-specific entries like "ScopedStore in store.ts".
    if (value.length < 60 && !hasProjectSpecificSignal(value)) {
      issues.push({
        key,
        code: 'too-short',
        message: 'Short entry with no project-specific signal (paths, identifiers, references). Likely low-amplification.',
      });
      continue;
    }

    // Heuristic 2: matches a known low-amplification phrase.
    for (const pattern of LOW_AMP_PATTERNS) {
      if (pattern.test(value)) {
        issues.push({
          key,
          code: 'low-amp-phrase',
          message: `Matches low-amplification phrase pattern (${pattern.source}). Consider rewriting with project-specific anchoring.`,
        });
        break;
      }
    }

    // Heuristic 3: interpolation landmine (#39 follow-up) — a value whose
    // read fails: a `:?` that is not met, or a cycle. Asked of the read rule
    // itself (interpolateForRead), so the two cannot drift apart: whatever a
    // read returns as written (#202) is not one of these. Every lint lists
    // those (findUnresolvedReferences), and flagging them here too listed
    // the entry twice, once as "would error".
    try {
      interpolateForRead(value, storeOf(key));
    } catch (err) {
      issues.push({
        key,
        code: 'interp-landmine',
        message: `Interpolation would fail: ${err instanceof Error ? err.message : String(err)}. Backslash-escape the syntax or rewrite in prose.`,
      });
    }
  }

  return issues;
}

const CASE_COLLISION_FIX = 'On a case-insensitive filesystem (default macOS, Windows) each pair is one file. Rename or remove one key of each pair.';
/** #305 F73: for pairs a disk that folds names reads as one, case aside (findFormPairs). */
const FORM_PAIR_FIX = 'On a disk that folds names (APFS) each pair is one file. Rename or remove one key of each pair.';
const CASE_AND_FORM_PAIR_FIX = 'On a case-insensitive filesystem (default macOS, Windows) each pair that differs by case is one file, '
  + 'and on a disk that folds names (APFS) each other pair is too. Rename or remove one key of each pair.';

function caseCollisionHeadline(n: number): string {
  return `${n} pair${n === 1 ? '' : 's'} of keys cannot both be stored`;
}

function describePair([a, b]: [string, string]): string {
  return `'${a}' and '${b}'`;
}

/** The keys of the one store lint is looking at, for the case-collision check. */
function caseCheckedKeys(flat: Record<string, string>, global: boolean | undefined): string[] {
  if (global || !findProjectFile()) return Object.keys(flat);
  try {
    return Object.keys(getEntriesFlat('project'));
  } catch {
    return Object.keys(flat);
  }
}

/**
 * #305 L46: the entries lint checks. The default view in a project lays the
 * project's namespaces over the global ones whole (loadEntriesMerged), so a
 * global entry in a namespace the project also has was never linted. Here
 * the project's keys stand in front of the global ones key by key, as a read
 * by key falls through.
 */
function lintedEntries(scope: Scope | undefined): Record<string, string> {
  if (scope === 'global' || !hasProjectStore()) return getEntriesFlat(scope);
  return { ...getEntriesFlat('global'), ...getEntriesFlat('project') };
}

/**
 * #305 L42: how to fix an alias in front of an entry: the alias goes, or
 * takes another name. Not a rename of the entry: `rename` resolves its
 * first argument through the alias, so it would move the alias's target.
 */
function aliasOverEntryFix(p: AliasOverEntry): string {
  const bin = getBinaryName();
  const g = p.aliasStore === 'global' ? ' -G' : '';
  return `\`${keyCommand(`${bin} alias remove`, p.alias, g)}\`, or \`${keyCommand(`${bin} alias rename`, p.alias, g, ' <new name>')}\`.`;
}

/** #305 F135: an alias named after the handoff key, which is never looked up as one. */
function handoffAliasHeadline(n: number): string {
  return `${n} alias${n === 1 ? ' is' : 'es are'} named after the handoff key, which is never looked up as an alias`;
}

function describeHandoffAlias(a: HandoffAlias): string {
  return `the ${a.store} alias '${HANDOFF_KEY}' (-> ${printableName(a.target)})`;
}

function handoffAliasFix(a: HandoffAlias): string {
  const bin = getBinaryName();
  const g = a.store === 'global' ? ' -G' : '';
  return `\`${keyCommand(`${bin} alias remove`, HANDOFF_KEY, g)}\`, or \`${keyCommand(`${bin} alias rename`, HANDOFF_KEY, g, ' <new name>')}\`.`;
}

function aliasOverEntryHeadline(n: number): string {
  return `${n} alias${n === 1 ? ' stands' : 'es stand'} in front of an entry, which cannot be reached by its name`;
}

function describeAliasOverEntry(p: AliasOverEntry): string {
  return `the ${p.aliasStore} alias '${p.alias}' (-> ${printableName(p.target)}) over the ${p.entryStore} entry '${p.entry}'`;
}

/** An entry with entries stored under it (#267), as lint reports it. */
interface EntryNamespacePair {
  entry: string;
  under: string[];
}

/** What to do about such a pair; `entry` named when there is one. In the global store, -G (#305 F93). */
function entryNamespaceFix(global: boolean, entry?: string): string {
  const bin = getBinaryName();
  const g = global ? ' -G' : '';
  return `Listings and reads of the namespace show only the entry, and \`${bin} rename\` refuses it. `
    + `\`${bin} copy${g}\` what you want to keep to a free key; \`${entry !== undefined ? rmCommand(g, entry) : rmAnyCommand(g, '<entry>')}\` then removes both.`;
}

function entryNamespaceHeadline(n: number): string {
  return `${n} key${n === 1 ? ' is' : 's are'} stored both as an entry and as a namespace`;
}

function describeEntryNamespacePair({ entry, under }: EntryNamespacePair): string {
  const named = under.slice(0, 3).map(k => `'${k}'`).join(', ') + (under.length > 3 ? `, and ${under.length - 3} more` : '');
  return `'${entry}' and ${named}`;
}

/**
 * #267: entries stored under another entry — `ns.k.json` beside
 * `ns.k.sub.json`, after a hand edit or a git merge. The tree lint reads
 * holds only the entry, so the keys come from the store's own scan (see
 * storedKeysOf), in the one store lint looks at, as for case pairs.
 */
function findEntryNamespacePairs(global: boolean | undefined): EntryNamespacePair[] {
  const id = global || !findProjectFile() ? 'global' : 'project';
  const byEntry = new Map<string, string[]>();
  for (const [key, entry] of entriesUnderEntries(storedKeysOf(id))) {
    const under = byEntry.get(entry);
    if (under) under.push(key);
    else byEntry.set(entry, [key]);
  }
  return [...byEntry.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([entry, under]) => ({ entry, under: under.sort() }));
}

/** A thread whose entry is gone (#189): replies no key in their store owns. */
interface OrphanedThread {
  key: string;
  count: number;
}

/** How to clear an orphaned thread through the store (owner decision 2026-11-30). */
function orphanFix(global: boolean, keys: readonly string[]): string {
  // The global store's threads are reached with -G: outside a project a removal without it refuses.
  const g = global ? ' -G' : '';
  const one = keys.length === 1;
  const rm = one ? rmCommand(g, keys[0]) : rmAnyCommand(g);
  const set = one ? setCommand(g, keys[0]) : setAnyCommand(g, keys);
  return `\`${rm}\` removes them; \`${set}\` gives them an entry again.`;
}

/**
 * #215 step 3: modify/delete conflicts in the store lint reads (as
 * lintReplies picks it), the one kind of merge conflict that leaves no
 * markers: the file reads, or is gone, and only git's index says it is
 * unmerged. None when that store is in no git work tree.
 */
function storeDeletions(global: boolean | undefined): UnmergedDeletion[] {
  let dir: string | undefined;
  try {
    dir = replyStoreDir(global || !findProjectFile() ? 'global' : 'project');
  } catch {
    dir = undefined;
  }
  return dir === undefined ? [] : unmergedDeletions(dir);
}

/**
 * #305 F70: names the store ignores for a control character in them, in the
 * stores lint reads entries from: the project's and the global one in the
 * default view, the global one with -G or outside a project.
 */
function storeControlCharacterNames(global: boolean | undefined): ControlCharacterName[] {
  const ids: ('project' | 'global')[] = global || !hasProjectStore() ? ['global'] : ['project', 'global'];
  return ids.flatMap(id => {
    let dir: string | undefined;
    try {
      dir = replyStoreDir(id);
    } catch {
      dir = undefined;
    }
    // #305 F84: and reply files of such a key.
    return dir === undefined ? [] : [
      ...controlCharacterNames(dir),
      ...controlCharacterReplyFiles(dir).map((r): ControlCharacterName => ({ kind: 'reply', path: r.path, name: r.key })),
    ];
  });
}

function controlCharacterHeadline(n: number): string {
  return `${n} name${n === 1 ? ' holds' : 's hold'} a control character`;
}

/** Spelled as bash and zsh read it, `$'…'`: printed raw, such a name prints lines and terminal escapes of its own. */
function describeControlCharacterName(c: ControlCharacterName): string {
  if (c.kind === 'entry' || c.kind === 'reply') return `${shellSpelling(displayPath(c.path)) ?? displayPath(c.path)} (${c.kind === 'entry' ? 'an entry' : 'a reply'} file, not read)`;
  if (c.target !== undefined) return `${displayPath(c.path)}: the alias ${c.name} -> ${shellSpelling(c.target) ?? c.target}, which reaches no entry`;
  return `${displayPath(c.path)}: the ${c.kind === 'aliases' ? 'alias' : 'flag'} ${shellSpelling(c.name) ?? c.name}, ignored`;
}

const CONTROL_CHARACTER_FIX = 'A key, an alias or a flag may not hold a control character (U+0000 to U+001F, U+007F, U+0080 to U+009F), and no command reads one. '
  + 'Rename or delete such an entry or reply file by hand, and edit such a name out of _aliases.json or _confirm.json.';

function deletionHeadline(n: number): string {
  return `${n} store file${n === 1 ? ' has' : 's have'} a modify/delete conflict`;
}

function describeDeletion(d: UnmergedDeletion): string {
  const changed = d.deletedBy === 'ours' ? 'theirs' : 'ours';
  return `${displayPath(d.path)}: ${d.deletedBy} deleted it, ${changed} changed it`;
}

function deletionFix(global: boolean, ds: UnmergedDeletion[]): string {
  const d = ds.length === 1 ? ds[0] : undefined;
  const g = global ? ' -G' : '';
  // #305 F23, F51: one word per path, and `git -C` from outside the work tree; placeholders as they are.
  const git = (verb: string): string => (d ? gitCommand(verb, [d.path]) : `git ${verb} <file>`);
  const base = d ? path.basename(d.path, '.json') : '<key>';
  const drop = base.startsWith('_') ? `\`${git('rm')}\`` : `\`${d ? rmCommand(g, base) : rmAnyCommand(g, base)}\`, then \`${git('rm')}\``;
  // #305 F102: a confirmation list is never dropped: every flag the side that changed it holds would go, and those entries run unasked.
  const isConfirm = (x: UnmergedDeletion): boolean => path.basename(x.path) === '_confirm.json';
  if (d && isConfirm(d)) return `No flag either side has may be dropped: keep the file with \`${git('add')}\` (dropping it would drop every flag in it).`;
  const fix = `Which to keep is the user's call: keep the file with \`${git('add')}\`, or drop it with ${drop}.`;
  return ds.some(isConfirm) ? `${fix} Never drop the confirmation list (\`_confirm.json\`): keep it, or every entry it flags runs unasked.` : fix;
}

function orphanHeadline(n: number): string {
  return `${n} thread${n === 1 ? '' : 's'} of replies ${n === 1 ? 'has' : 'have'} no entry`;
}

function describeOrphan(t: OrphanedThread): string {
  return `'${t.key}' (${repliesPhrase(t.count)})`;
}

/**
 * #189: the reply threads of the one store lint looks at, as the case and
 * entry/namespace checks look at it. Replies whose key no stored entry
 * folds to are an orphaned thread — a merge that removed the post on one
 * side while the other replied, or a cascade that failed — and a new entry
 * at that key would take them as its own. The handoff key takes replies
 * with no post. Reply files that cannot be read are reported with the
 * store's other unreadable files.
 */
function lintReplies(global: boolean | undefined): { orphans: OrphanedThread[]; unreadable: UnreadableFile[]; inGlobal: boolean } {
  const id = global || !findProjectFile() ? 'global' : 'project';
  const inGlobal = id === 'global';
  let dir: string | undefined;
  try {
    dir = replyStoreDir(id);
  } catch {
    dir = undefined;
  }
  if (dir === undefined) return { orphans: [], unreadable: [], inGlobal };
  const scan = scanReplies(dir);
  const held = new Set([
    ...storedKeysOf(id),
    ...listUnreadableFiles(id).flatMap(f => (f.kind === 'entry' && f.key !== undefined ? [f.key] : [])),
  ].map(foldReplyKey));
  const handoff = foldReplyKey(HANDOFF_KEY);
  const orphans = [...scan.threads.entries()]
    .filter(([k]) => !held.has(k) && k !== handoff)
    .map(([, t]) => t)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const unreadable: UnreadableFile[] = scan.unreadable.map(r => ({
    kind: 'reply' as const, path: r.path, reason: r.reason, ...(r.key !== undefined && { key: r.key }),
  }));
  return { orphans, unreadable, inGlobal };
}

function loadCustomSchema(): string[] | null {
  const projectFile = findProjectFile();
  if (!projectFile) return null;
  try {
    // In v1.10.0+, findProjectFile() returns a directory path when the new layout
    // is in use (.reverie/ directory). Detect this by basename — the directory
    // has no extension, while the legacy `.codexcli.json` file ends in .json.
    // The _schema feature is not implemented for the directory layout yet.
    if (path.basename(projectFile) === '.reverie') return null;
    if (!fs.statSync(projectFile).isFile()) return null;   // #305 F124: a FIFO's read waits for a writer
    const raw = JSON.parse(fs.readFileSync(projectFile, 'utf8')) as Record<string, unknown>;
    const schema = raw._schema as { namespaces?: string[] } | undefined;
    return schema?.namespaces ?? null;
  } catch {
    return null;
  }
}

export interface LintResult {
  key: string;
  namespace: string;
  message: string;
}

/** Entries whose value has a `\${name}` that does not resolve (#202). Safe pass: never executes. */
function findUnresolvedReferences(flat: Record<string, string>, storeOf: (key: string) => EntryStore): { key: string; message: string }[] {
  const found: { key: string; message: string }[] = [];
  for (const [key, value] of Object.entries(flat)) {
    try {
      const read = interpolateForRead(value, storeOf(key));
      if (read.unresolved) found.push({ key, message: unresolvedWarning(key, read.unresolved) });
    } catch { /* `:?` or a cycle: reported by the read that hits it, not here */ }
  }
  return found;
}

export function lintEntries(options: { json?: boolean; global?: boolean; seedQuality?: boolean } = {}): void {
  const scope: Scope | undefined = options.global ? 'global' : undefined;
  const flat = lintedEntries(scope);
  // #280: each entry's references resolve in its own store.
  const storeOf = entryStoreOf(scope);

  const customNamespaces = loadCustomSchema();
  const allowedNamespaces = customNamespaces
    ? [...new Set([...DEFAULT_NAMESPACES, ...customNamespaces])]
    : DEFAULT_NAMESPACES;

  const namespaceIssues: LintResult[] = [];

  for (const key of Object.keys(flat)) {
    const ns = key.split('.')[0];
    if (!allowedNamespaces.includes(ns)) {
      namespaceIssues.push({
        key,
        namespace: ns,
        message: `Namespace '${ns}' is not in the recommended schema`,
      });
    }
  }

  // #215: files that exist but do not parse. Everything else lint reports is
  // advice; this is a broken store, and the one finding that fails the
  // command. getEntriesFlat above scanned the store(s) — no extra read.
  // Taken BEFORE the two passes below: they resolve references, a reference
  // is looked up project-first, and that scan registers the project store's
  // unreadable files. Listed after them, `lint -G` failed on a project file
  // whenever a global entry held a reference.
  // #189: and the reply files of the one store the reply check reads.
  const replies = lintReplies(options.global);
  const unreadable = [...listUnreadableFiles(), ...replies.unreadable];
  const orphans = replies.orphans;

  const seedIssues = options.seedQuality ? checkSeedQuality(flat, storeOf) : [];

  // #202: references that do not resolve, checked on every lint — this was
  // one heuristic of --seed-quality, so a default lint passed a store whose
  // entries could not be read. Advice, like the namespace check: a read
  // returns such a value as written, and only `run` fails on it.
  const unresolvedRefs = findUnresolvedReferences(flat, storeOf);

  // #216: keys in one store that differ only by case. On a case-insensitive
  // filesystem they are one file, so whoever checks the store out there gets
  // one of the two entries under both names. `rvr` no longer creates such a
  // pair; this finds one that already exists (written by an older version on
  // a case-sensitive filesystem, or by hand). Like an unreadable file it is a
  // broken store, not advice, and fails the command. Checked per store: the
  // default view merges the project store over the global one, and a key in
  // each is two files in two directories.
  const caseCheckKeys = caseCheckedKeys(flat, options.global);
  const caseCollisions = findCollidingPairs(caseCheckKeys);
  // #305 F73: and keys a disk that folds names (APFS) reads as one by
  // Unicode form or by a letter (a long s, a ligature), case aside — import
  // refuses such a pair. Only a disk that keeps both (Linux) can store one.
  // Reported, and failing the command, as a case pair.
  const formPairs = findFormPairs(caseCheckKeys);

  // #267: an entry with entries stored under it. The store shows the entry
  // and hides the rest, and writes used to delete the hidden files. A broken
  // store, like the case pairs: it fails the command.
  const entryPairs = findEntryNamespacePairs(options.global);

  // #305 L44 (#301): keys git tracks as two files that this disk keeps as
  // one — a merge of two spellings, where the case check above sees one key.
  // The project store's, when lint looks at it. Reported as a case pair.
  const trackedPairs = options.global || !findProjectFile() ? [] : projectTrackedPairs();
  const allCasePairs = [...caseCollisions, ...formPairs, ...trackedPairs];
  const pairFix = formPairs.length === 0 ? CASE_COLLISION_FIX
    : caseCollisions.length + trackedPairs.length === 0 ? FORM_PAIR_FIX : CASE_AND_FORM_PAIR_FIX;
  const caseFix = trackedPairs.length > 0 ? `${pairFix} ${TRACKED_PAIR_FIX}` : pairFix;

  // #305 L42 (#300): an alias named after an entry, in either store — a
  // merge, a hand edit or 1.3.0 put it there; #279 refuses to write one. The
  // alias is looked up first, so the entry cannot be reached by its name.
  // Fails the command, as the other pairs a write refuses do.
  const overEntries = aliasesOverEntriesIn(scope);

  // #305 F135: an alias named after the handoff key, in a store lint looks
  // at. The name is never looked up as an alias, so the alias does nothing;
  // it used to send the handoff's reads and notes to its target. No write
  // adds one. Fails the command, as the other names a write refuses do.
  const handoffAliasStores: ('project' | 'global')[] = options.global || !hasProjectStore() ? ['global'] : ['project', 'global'];
  const handoffNamed = handoffAliases(handoffAliasStores.map(store => ({ store, aliases: loadAliases(store) })));

  // #215 step 3: a modify/delete conflict leaves no markers, so nothing
  // above sees it. A broken merge, like the pairs: it fails the command.
  const deletions = storeDeletions(options.global);

  // #305 F70: names the store skips for a control character. What they say
  // is out of every listing, so lint is where they show. Fails the command,
  // as the other names a write refuses do.
  const controlNames = storeControlCharacterNames(options.global);

  if (isJsonMode()) {
    const payload: Record<string, unknown> = {
      issues: namespaceIssues,
      allowed: allowedNamespaces,
    };
    if (options.seedQuality) payload.seedQuality = seedIssues;
    if (unresolvedRefs.length > 0) payload.unresolvedReferences = unresolvedRefs;
    if (unreadable.length > 0) {
      payload.unreadable = unreadable.map(f => ({
        kind: f.kind,
        ...(f.key !== undefined && { key: f.key }),
        file: displayPath(f.path),
        reason: f.reason,
        ...(f.listedAs !== undefined && { listedAs: f.listedAs }),
        fix: resolutionHint(f),
      }));
    }
    if (allCasePairs.length > 0) payload.caseCollisions = [...caseCollisions.map(keys => ({ keys })), ...formPairs.map(keys => ({ keys, form: true })), ...trackedPairs.map(keys => ({ keys, tracked: true }))];
    if (overEntries.length > 0) payload.aliasesOverEntries = overEntries;
    if (orphans.length > 0) payload.orphanedReplies = orphans.map(t => ({ ...t, fix: orphanFix(replies.inGlobal, [t.key]) }));
    if (deletions.length > 0) payload.modifyDeleteConflicts = deletions.map(d => ({ file: displayPath(d.path), deletedBy: d.deletedBy, fix: deletionFix(replies.inGlobal, [d]) }));
    if (controlNames.length > 0) payload.controlCharacters = controlNames.map(c => ({ kind: c.kind, name: c.name, ...(c.target !== undefined && { target: c.target }), file: displayPath(c.path) }));
    if (handoffNamed.length > 0) payload.handoffAliases = handoffNamed.map(a => ({ alias: HANDOFF_KEY, aliasStore: a.store, target: a.target }));
    if (entryPairs.length > 0) {
      payload.entryNamespacePairs = entryPairs;
      for (const pair of entryPairs) {
        addWarning(`'${pair.entry}' is stored both as an entry and as a namespace (${describeEntryNamespacePair(pair)}). ${entryNamespaceFix(replies.inGlobal, pair.entry)}`, 'ENTRY_NAMESPACE_PAIR');
      }
    }
    setResult(payload);
    if (unreadable.length > 0) {
      failJson('STORE_UNREADABLE', `${unreadable.length} store file${unreadable.length === 1 ? '' : 's'} cannot be read: ${unreadable.map(describeUnreadable).join('; ')}.`);
    } else if (allCasePairs.length > 0) {
      failJson('INVALID_INPUT', `${caseCollisionHeadline(allCasePairs.length)}: ${allCasePairs.map(describePair).join('; ')}. ${caseFix}`);
    } else if (entryPairs.length > 0) {
      failJson('INVALID_INPUT', `${entryNamespaceHeadline(entryPairs.length)}: ${entryPairs.map(describeEntryNamespacePair).join('; ')}. ${entryNamespaceFix(replies.inGlobal, entryPairs.length === 1 ? entryPairs[0].entry : undefined)}`);
    } else if (overEntries.length > 0) {
      failJson('INVALID_INPUT', `${aliasOverEntryHeadline(overEntries.length)}: ${overEntries.map(p => `${describeAliasOverEntry(p)} (${aliasOverEntryFix(p)})`).join('; ')}`);
    } else if (orphans.length > 0) {
      failJson('INVALID_INPUT', `${orphanHeadline(orphans.length)}: ${orphans.map(describeOrphan).join('; ')}. ${orphanFix(replies.inGlobal, orphans.map(t => t.key))}`);
    } else if (deletions.length > 0) {
      failJson('INVALID_INPUT', `${deletionHeadline(deletions.length)}: ${deletions.map(describeDeletion).join('; ')}. ${deletionFix(replies.inGlobal, deletions)}`);
    } else if (controlNames.length > 0) {
      failJson('INVALID_INPUT', `${controlCharacterHeadline(controlNames.length)}: ${controlNames.map(describeControlCharacterName).join('; ')}. ${CONTROL_CHARACTER_FIX}`);
    } else if (handoffNamed.length > 0) {
      failJson('INVALID_INPUT', `${handoffAliasHeadline(handoffNamed.length)}: ${handoffNamed.map(a => `${describeHandoffAlias(a)} (${handoffAliasFix(a)})`).join('; ')}`);
    }
    return;
  }

  if (unreadable.length > 0) {
    console.log(color.red(color.bold(`\n${unreadable.length} store file${unreadable.length === 1 ? '' : 's'} cannot be read:\n`)));
    for (const f of unreadable) {
      console.log(`  ${color.red(describeUnreadable(f))}`);
      console.log(`    ${color.gray(resolutionHint(f))}`);
    }
    console.log('');
    // Listed here, so the wrapper need not repeat them on stderr.
    markUnreadableShown();
    recordErrorCode('STORE_UNREADABLE'); // the code the JSON branch reports (#203)
    process.exitCode = 1;
  }

  if (allCasePairs.length > 0) {
    console.log(color.red(color.bold(`\n${caseCollisionHeadline(allCasePairs.length)}:\n`)));
    for (const pair of allCasePairs) console.log(`  ${color.red(describePair(pair))}`);
    console.log(`    ${color.gray(caseFix)}`);
    console.log('');
    // The code the JSON branch reports (#203) — which, with both findings,
    // is the unreadable files': leave that one recorded.
    if (unreadable.length === 0) recordErrorCode('INVALID_INPUT');
    process.exitCode = 1;
  }

  if (entryPairs.length > 0) {
    console.log(color.red(color.bold(`\n${entryNamespaceHeadline(entryPairs.length)}:\n`)));
    for (const pair of entryPairs) console.log(`  ${color.red(describeEntryNamespacePair(pair))}`);
    console.log(`    ${color.gray(entryNamespaceFix(replies.inGlobal, entryPairs.length === 1 ? entryPairs[0].entry : undefined))}`);
    console.log('');
    if (unreadable.length === 0 && allCasePairs.length === 0) recordErrorCode('INVALID_INPUT');
    process.exitCode = 1;
  }

  if (overEntries.length > 0) {
    console.log(color.red(color.bold(`\n${aliasOverEntryHeadline(overEntries.length)}:\n`)));
    for (const p of overEntries) {
      console.log(`  ${color.red(describeAliasOverEntry(p))}`);
      console.log(`    ${color.gray(`An alias is looked up before an entry, so '${p.alias}' means ${quotedName(p.target)}. Fix: ${aliasOverEntryFix(p)}`)}`);
    }
    console.log('');
    if (unreadable.length === 0 && allCasePairs.length === 0 && entryPairs.length === 0) recordErrorCode('INVALID_INPUT');
    process.exitCode = 1;
  }

  if (orphans.length > 0) {
    console.log(color.red(color.bold(`\n${orphanHeadline(orphans.length)}:\n`)));
    for (const t of orphans) console.log(`  ${color.red(describeOrphan(t))}`);
    console.log(`    ${color.gray(`A new entry at that key would take them as its own. ${orphanFix(replies.inGlobal, orphans.map(t => t.key))}`)}`);
    console.log('');
    if (unreadable.length === 0 && allCasePairs.length === 0 && entryPairs.length === 0 && overEntries.length === 0) recordErrorCode('INVALID_INPUT');
    process.exitCode = 1;
  }

  if (deletions.length > 0) {
    console.log(color.red(color.bold(`\n${deletionHeadline(deletions.length)}:\n`)));
    for (const d of deletions) console.log(`  ${color.red(describeDeletion(d))}`);
    console.log(`    ${color.gray(`git lists ${deletions.length === 1 ? 'it' : 'them'} as unmerged, and no store check can see one. ${deletionFix(replies.inGlobal, deletions)}`)}`);
    console.log('');
    if (unreadable.length === 0 && allCasePairs.length === 0 && entryPairs.length === 0 && overEntries.length === 0 && orphans.length === 0) recordErrorCode('INVALID_INPUT');
    process.exitCode = 1;
  }

  if (controlNames.length > 0) {
    console.log(color.red(color.bold(`\n${controlCharacterHeadline(controlNames.length)}:\n`)));
    for (const c of controlNames) console.log(`  ${color.red(describeControlCharacterName(c))}`);
    console.log(`    ${color.gray(CONTROL_CHARACTER_FIX)}`);
    console.log('');
    if (unreadable.length === 0 && allCasePairs.length === 0 && entryPairs.length === 0 && overEntries.length === 0 && orphans.length === 0 && deletions.length === 0) recordErrorCode('INVALID_INPUT');
    process.exitCode = 1;
  }

  if (handoffNamed.length > 0) {
    console.log(color.red(color.bold(`\n${handoffAliasHeadline(handoffNamed.length)}:\n`)));
    for (const a of handoffNamed) {
      console.log(`  ${color.red(describeHandoffAlias(a))}`);
      console.log(`    ${color.gray(`'${HANDOFF_KEY}' always means the handoff, so this alias does nothing. Fix: ${handoffAliasFix(a)}`)}`);
    }
    console.log('');
    // Any finding before this one has recorded its code; only the unreadable files' differs.
    if (unreadable.length === 0) recordErrorCode('INVALID_INPUT');
    process.exitCode = 1;
  }

  // Namespace section
  if (namespaceIssues.length === 0) {
    // #215: with unreadable files listed above, an unqualified all-clear
    // reads as if the store were fine. It covers only what could be read.
    console.log(color.green(unreadable.length > 0 ? 'No schema issues in the entries that could be read.' : 'No schema issues found.'));
    console.log(color.gray(`Allowed namespaces: ${allowedNamespaces.join(', ')}`));
  } else {
    // Group by namespace
    const byNamespace = new Map<string, string[]>();
    for (const { key, namespace } of namespaceIssues) {
      if (!byNamespace.has(namespace)) byNamespace.set(namespace, []);
      byNamespace.get(namespace)!.push(key);
    }

    // #305 F71: one is "1 entry".
    const entries = (n: number): string => `${n} ${n === 1 ? 'entry' : 'entries'}`;
    console.log(color.bold(`\n${entries(namespaceIssues.length)} outside recommended namespaces:\n`));
    for (const [ns, keys] of byNamespace) {
      console.log(`  ${color.yellow(spelledName(ns))} (${entries(keys.length)})`);
      for (const key of keys) {
        console.log(`    ${color.gray(spelledName(key))}`);
      }
    }
    console.log(color.gray(`\nAllowed namespaces: ${allowedNamespaces.join(', ')}`));
    // #305 F34: loadCustomSchema reads only a legacy .codexcli.json, which
    // no store has after migration: say what is true of a .reverie/ store.
    console.log(color.gray('.reverie/ stores have no custom namespaces; these are warnings only.'));
    console.log('');
  }

  if (unresolvedRefs.length > 0) {
    console.log(color.bold(`\n${unresolvedRefs.length} ${unresolvedRefs.length === 1 ? 'entry holds' : 'entries hold'} a reference that does not resolve:\n`));
    for (const { message } of unresolvedRefs) console.log(`  ${color.yellow(message)}`);
    console.log(color.gray('\nA read returns these values as written; `run` fails on them.'));
    console.log('');
  }

  // Seed-quality section
  if (!options.seedQuality) return;

  if (seedIssues.length === 0) {
    console.log(color.green('\nNo seed-quality warnings.'));
    console.log(color.gray('Each entry carries project-specific signal; no low-amplification candidates flagged.'));
    return;
  }

  // Group by code for a scannable summary
  const byCode = new Map<SeedIssueCode, SeedIssue[]>();
  for (const issue of seedIssues) {
    if (!byCode.has(issue.code)) byCode.set(issue.code, []);
    byCode.get(issue.code)!.push(issue);
  }

  // #305 F109: one warning is a warning.
  console.log(color.bold(`\n${seedIssues.length} seed-quality warning${seedIssues.length === 1 ? '' : 's'} (consider rewriting):\n`));
  const codeLabels: Record<SeedIssueCode, string> = {
    'too-short': 'Short + no project-specific signal',
    'low-amp-phrase': 'Matches low-amplification phrase pattern',
    'interp-landmine': 'Interpolation landmine (would error on resolve)',
  };
  for (const [code, entries] of byCode) {
    console.log(`  ${color.yellow(codeLabels[code])} (${entries.length})`);
    for (const issue of entries) {
      console.log(`    ${color.cyan(spelledName(issue.key))}`);
      console.log(`      ${color.gray(issue.message)}`);
    }
  }
  // #305 F33: the principle itself; conventions.seedDensity is in Reverie's own store only.
  console.log(color.gray('\nAn entry should carry what a model could not infer: paths, identifiers, decisions.'));
  console.log(color.gray('Warnings are soft — some entries are necessarily low-amplification and that\'s fine.'));
  console.log('');
}
