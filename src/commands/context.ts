import { getEntriesFlat, entryStoreOf, Scope } from '../storage';
import { loadAliases, aliasesOverEntriesIn } from '../alias';
import { loadMeta, loadMetaMerged, getStalenessTag, hasProjectStore } from '../store';
import { ALIAS_OVER_ENTRY, aliasOverEntryMessage } from '../utils/aliasNames';
import { projectTrackedPairs, TRACKED_PAIR_FIX } from '../utils/trackedKeys';
import { UnreadableFile, bootstrapListed, bootstrapUnreadableLines, displayPath, listUnreadableFiles, markUnreadableShown } from '../utils/unreadable';
import { isEncrypted } from '../utils/crypto';
import { color } from '../formatting';
import { getBinaryName } from '../utils/binaryName';
import { indentValue, shownValueLine, shownValueLines } from '../utils/wordWrap';
import { HANDOFF_KEY, buildHandoffBanner, HandoffBanner, type HandoffNote } from '../utils/handoff';
import { handoffStoreOf, isHandoffKey } from '../reply';
import { shownReplyText, threadFor } from '../utils/threadView';
import { foldReplyKey, formatReplyTag, isFoldDue, type FrontPageThread, type ThreadSummary } from '../utils/replies';
import { threadSummariesOf } from '../utils/replyIndexes';
import { loadMissPaths } from '../utils/telemetry';
import { projectStoreInUse } from '../utils/paths';
import { LegacyMigrationRefusal } from '../utils/legacyStore';
import { getProjectId } from '../utils/projectId';
import {
  missQuestions, replyQuestions, orderQuestions, questionSectionLines, collapsedQuestionLine, questionSectionBytes,
  OPEN_QUESTIONS_MAX, type MissView, type OpenQuestion,
} from '../utils/openQuestions';
import fs from 'fs';
import path from 'path';
import { debug } from '../utils/debug';
import {
  shedToFitBudget,
  formatShedNotice,
  pathologicalOverflowNotice,
  DEFAULT_BOOTSTRAP_GIST_CHARS,
  indexEntryOf,
  formatIndexText,
  demoteToFitBudget,
  formatDemoteNotice,
  shrinkIndexToFitBudget,
  entryRenderBytes,
  namespaceOf,
  IndexEntry,
  ShedSegment,
  DemoteSegment,
} from '../utils/contextBudget';
import { loadConfig, DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES } from '../config';
import { isJsonMode, setResult, addWarning, recordSignals } from '../utils/output';
import { jsonName, quotedName, spelledName } from '../utils/keyCollision';
import { printError } from './helpers';

// ── Tiers and pinning (#188) ─────────────────────────────────────────
//
// The bootstrap is a front page. Pinned namespaces render in full; at the
// standard tier every other entry renders as one index line (key + gist +
// the bytes an agent gets by opening it). `essential` is the pinned set
// alone; `full` is everything in full and bypasses the budget.

export type ContextTier = 'essential' | 'standard' | 'full';
export const CONTEXT_TIERS: readonly ContextTier[] = ['essential', 'standard', 'full'];

export function isContextTier(tier: string): tier is ContextTier {
  return (CONTEXT_TIERS as readonly string[]).includes(tier);
}

/** Default pinned set — the old `essential` set, so that tier keeps its meaning. */
export const DEFAULT_PINNED_NAMESPACES: readonly string[] = ['project', 'commands', 'conventions'];
/** Store entry that overrides the pinned set: comma-separated namespaces. */
export const PINNED_CONFIG_KEY = 'system.bootstrap.pinned';
/** Prefix form of the default pinned set (kept for callers that predate #188). */
export const ESSENTIAL_PREFIXES: readonly string[] = DEFAULT_PINNED_NAMESPACES.map(n => `${n}.`);

export interface PinnedResolution {
  namespaces: string[];
  prefixes: string[];
  /** Set when the override entry was present but unusable (defaults applied). */
  warning?: string | undefined;
}

/**
 * Resolve the pinned namespace set from the flat entry map. The override
 * lives in the store (not config.json) because it is project knowledge about
 * how to bootstrap this store: it travels with the repo and is edited through
 * `rvr set`, following the system.llm.instructions precedent.
 */
export function resolvePinnedNamespaces(flat: Record<string, string>): PinnedResolution {
  const defaults: PinnedResolution = {
    namespaces: [...DEFAULT_PINNED_NAMESPACES],
    prefixes: [...ESSENTIAL_PREFIXES],
  };
  const raw = flat[PINNED_CONFIG_KEY];
  if (raw === undefined) return defaults;
  const names = raw.split(',').map(s => s.trim().replace(/\.+$/, '')).filter(s => s.length > 0);
  const valid = names.length > 0 && names.every(n => /^[A-Za-z0-9_-]+$/.test(n));
  if (!valid) {
    return {
      ...defaults,
      warning: `${PINNED_CONFIG_KEY} is not a comma-separated namespace list (${jsonName(raw)}); using the default pinned set (${DEFAULT_PINNED_NAMESPACES.join(', ')}).`,
    };
  }
  const unique = [...new Set(names)];
  return { namespaces: unique, prefixes: unique.map(n => `${n}.`) };
}

/**
 * Split the flat map by tier: `full` renders complete values, `rest` renders
 * as index lines. `essential` has no rest; `full` has no rest either — every
 * entry is in `full`.
 */
export function partitionByTier(
  flat: Record<string, string>,
  tier: ContextTier,
  pinnedPrefixes: readonly string[],
): { full: Record<string, string>; rest: Record<string, string> } {
  if (tier === 'full') return { full: { ...flat }, rest: {} };
  const full: Record<string, string> = {};
  const rest: Record<string, string> = {};
  for (const [k, v] of Object.entries(flat)) {
    if (pinnedPrefixes.some(p => k.startsWith(p))) full[k] = v;
    else if (tier === 'standard') rest[k] = v;
  }
  return { full, rest };
}

// ── Knobs ────────────────────────────────────────────────────────────

/** bootstrap_max_response_bytes, with the RVR_BOOTSTRAP_MAX_BYTES test override. */
export function resolveBootstrapBudget(): number {
  const env = process.env.RVR_BOOTSTRAP_MAX_BYTES;
  if (env && Number.isInteger(Number(env)) && Number(env) > 0) return Number(env);
  return loadConfig().bootstrap_max_response_bytes || DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES;
}

/** bootstrap_gist_chars, with the RVR_BOOTSTRAP_GIST_CHARS test override. */
export function resolveGistChars(): number {
  const env = process.env.RVR_BOOTSTRAP_GIST_CHARS;
  if (env && Number.isInteger(Number(env)) && Number(env) > 0) return Number(env);
  const configured = (loadConfig() as { bootstrap_gist_chars?: number }).bootstrap_gist_chars;
  return typeof configured === 'number' && configured > 0 ? configured : DEFAULT_BOOTSTRAP_GIST_CHARS;
}

// ── Surface hints ────────────────────────────────────────────────────
// The two surfaces render the same payload; only the wording of "how to
// open an entry" and "how to get everything" differs.

export interface SurfaceHints {
  /** e.g. `rvr get <key>` / `reverie_get <key>` */
  get: string;
  /** e.g. `use --tier full` / `pass tier:"full"` */
  full: string;
  /** e.g. `use --tier standard` / `pass tier:"standard"` */
  standard: string;
  /** What a `get` adds to read the global store: `-G` / `scope:"global"`. */
  global: string;
  /** The whole page at full tier, for the trimmed notice: `rvr context --tier full` / `reverie_context tier:"full"`. */
  fetchFull: string;
  /** The page itself, for the overflow warning: `rvr context output` / `reverie_context payload`. */
  page: string;
  /** How to change a config value: `rvr config set` / `reverie_config_set`. */
  configSet: string;
  /** The line of a page that lists nothing, where the store holds nothing. */
  noEntries: string;
  /** The pinned list's warning is a notice on the page (MCP), not a line on stderr (the CLI). */
  pinnedNotice: boolean;
}

export function cliHints(): SurfaceHints {
  const bin = getBinaryName();
  return {
    get: `${bin} get <key>`, full: 'use --tier full', standard: 'use --tier standard', global: '-G',
    fetchFull: `${bin} context --tier full`, page: `${bin} context output`, configSet: `${bin} config set`,
    noEntries: `No entries stored. Add one with "${bin} set <key> <value>"`, pinnedNotice: false,
  };
}

export const MCP_HINTS: SurfaceHints = {
  get: 'reverie_get <key>', full: 'pass tier:"full"', standard: 'pass tier:"standard"', global: 'scope:"global"',
  fetchFull: 'reverie_context tier:"full"', page: 'reverie_context payload', configSet: 'reverie_config_set',
  noEntries: 'No entries stored. Use reverie_set to add project knowledge.', pinnedNotice: true,
};

/** Footer note naming the gist width when the budget narrowed it (#211). */
function gistNote(gistChars: number): string {
  return gistChars === 0 ? ', keys only' : `, gists cut to ${gistChars} chars`;
}
const GIST_NOTE_LONGEST = gistNote(80);

// ── Bootstrap overhead estimate (shared by shed + size projection) ───
// Non-entry bytes of a rendered bootstrap: handoff banner, aliases
// section, tier footer, and a conservative allowance for the notice lines.
// Tier `full` prints no footer and no notice, so it counts neither (#305 F57).
// Uses Buffer.byteLength for accurate UTF-8 counts.

/** The handoff banner's and the aliases section's bytes: printed at every tier, whatever the budget does. */
function bannerAndAliasBytes(handoffLines: string[] | undefined, aliases: Record<string, string>): number {
  let bytes = 0;
  if (handoffLines) {
    for (const line of handoffLines) bytes += Buffer.byteLength(`${line}\n`, 'utf8');
    bytes += 1; // blank line separator
  }
  if (Object.keys(aliases).length > 0) {
    bytes += Buffer.byteLength('\nAliases:\n', 'utf8');
    // #305 F83: as the page prints it, a name holding a control character spelled `$'…'`.
    for (const [a, t] of Object.entries(aliases)) {
      bytes += Buffer.byteLength(`  ${spelledName(a)} -> ${spelledName(t)}\n`, 'utf8');
    }
  }
  return bytes;
}

/**
 * #305 F121: the non-entry bytes of a page the budget leaves as it is: the
 * banner, the aliases and its own footer, with no notice. The estimate below
 * is for a page the budget changes; used for every page, it shed entries,
 * and said so, from one that fit.
 */
function wholePageOverheadBytes(
  handoffLines: string[] | undefined,
  aliases: Record<string, string>,
  tier: ContextTier,
  nFull: number,
  nIndex: number,
  hasQuestions: boolean,
  hints: SurfaceHints,
): number {
  const footer = tierFooter(tier, nFull, nIndex, '', hints);
  // The banner and the questions are each counted with a blank line. With no
  // entry and no alias on the page, one of the two is not printed.
  const notPrinted = nFull + nIndex === 0 && Object.keys(aliases).length === 0 && (handoffLines !== undefined || hasQuestions) ? 1 : 0;
  return bannerAndAliasBytes(handoffLines, aliases) + (footer === undefined ? 0 : Buffer.byteLength(`\n${footer}\n`, 'utf8')) - notPrinted;
}

/** The bytes of a block of lines and the blank line after it; none for no lines. */
function lineBlockBytes(lines: readonly string[]): number {
  return lines.length === 0 ? 0 : lines.reduce((n, l) => n + Buffer.byteLength(`${l}\n`, 'utf8'), 1);
}

/**
 * #305 F121: the bytes of what a page prints beside all that, whatever the
 * budget does: the unreadable-file block, what a merge left (`problems`) and
 * the pinned list's warning (the CLI prints that one on stderr, which reaches
 * an agent in the same result). #305 F130: a page the budget trims counts
 * all three, as a page it leaves whole does. It counted the first alone, so
 * a trimmed page printed over its budget by as much as the other two took.
 */
function standingWarningBytes(unreadableLines: readonly string[], problems: readonly string[], pinnedWarning: string | undefined, hints: SurfaceHints): number {
  const pinned = pinnedWarning === undefined ? 0
    // MCP's is a notice, in brackets under a blank line; the CLI's is one line on stderr.
    : hints.pinnedNotice ? lineBlockBytes([`[warning: ${pinnedWarning}]`]) : Buffer.byteLength(`warning: ${pinnedWarning}\n`, 'utf8');
  return lineBlockBytes(unreadableLines) + lineBlockBytes(problems.map(p => `warning: ${p}`)) + pinned;
}

export function estimateBootstrapOverheadBytes(
  handoffLines: string[] | undefined,
  aliases: Record<string, string>,
  tier: ContextTier,
  entryCount: number,
  hints: SurfaceHints,
): number {
  let bytes = bannerAndAliasBytes(handoffLines, aliases);
  if (tier === 'full') return bytes;
  // Tier footer (present whenever tier !== 'full'); sized on its longest
  // form — indexed, with the #211 gist-width note — and the pre-shed entry
  // count as an upper bound.
  bytes += Buffer.byteLength(
    `\n[tier: ${tier} (${entryCount} entries: ${entryCount} in full, ${entryCount} indexed${GIST_NOTE_LONGEST}) — open an entry with ${hints.get}, or ${hints.full} for everything]\n`,
    'utf8');
  // Allowance for the demote + trimmed notice lines (emitted only when the
  // budget bites, but reserving it keeps the notices themselves from
  // pushing the final output over budget).
  bytes += NOTICE_ALLOWANCE_BYTES;
  return bytes;
}

/** What estimateBootstrapOverheadBytes keeps for the notices of a page the budget changes. */
const NOTICE_ALLOWANCE_BYTES = 512;

// ── Composition (shared by CLI and MCP) ───────────────────────────────

export interface ComposeOptions {
  tier: ContextTier;
  meta: Record<string, number>;
  aliases: Record<string, string>;
  budgetBytes: number;
  gistChars: number;
  hints: SurfaceHints;
  /**
   * #305 F54: the page is text (MCP, the CLI without -p): a value's further
   * lines print indented and a carriage return breaks a line (indentValue),
   * and the budget sizes them so. -p and --json print values as stored.
   */
  textPage?: boolean | undefined;
  /** Surface-specific fixed bytes outside the shared estimate (MCP header line). */
  extraOverheadBytes?: number | undefined;
  /** The messages of storeProblemWarnings the page prints, sized with it: whole (#305 F121) or trimmed (F130). */
  problems?: readonly string[] | undefined;
  /** Store files that exist but do not parse (#215). Rendered first, counted against the budget. */
  unreadable?: UnreadableFile[] | undefined;
  /** A key's reply thread, from the store that holds its entry (threadLookup). Tagged on the key's line and sized with it. */
  threads?: ((key: string) => ThreadSummary | undefined) | undefined;
  /** The handoff notes of the view's handoff store (handoffNotes). The banner leads with the newest of them and the post. */
  handoffNotes?: readonly HandoffNote[] | undefined;
  /** How the banner says to open the handoff thread (handoffGetHint). Defaults to the surface's plain `get`. */
  handoffGetHint?: string | undefined;
  /** Open questions, in front-page order (openQuestionsFor, #226). Listed after the aliases; none at `essential`. */
  questions?: readonly OpenQuestion[] | undefined;
}

export interface ContextPayload {
  tier: ContextTier;
  handoff: HandoffBanner | undefined;
  handoffValue: string | undefined;
  /** Entries rendered in full: key → display value ([encrypted] substituted). */
  full: Record<string, string>;
  /** Entries rendered as index lines. */
  index: Record<string, IndexEntry>;
  /** Render order (store order), covering every key still present. */
  order: string[];
  aliases: Record<string, string>;
  pinnedNamespaces: string[];
  pinnedWarning: string | undefined;
  demoted: DemoteSegment[];
  shed: ShedSegment[];
  pathologicalOverflow: boolean;
  /** Gist width in effect for index lines, in characters. Equals the
   *  configured cap unless the budget narrowed it (#211); 0 = keys only. */
  gistChars: number;
  /** True when the budget narrowed the gists below the configured cap. */
  gistShrunk: boolean;
  /** True when the budget changed the shape: demoted, gists narrowed, shed,
   *  or overflow. */
  degraded: boolean;
  /** Store files that exist but do not parse (#215), and the lines that
   *  announce them at the top of the bootstrap. Both empty when none. */
  unreadable: UnreadableFile[];
  unreadableLines: string[];
  /** Reply threads of the rendered entries, by key (#189 slice 5), each marked due when a fold is (#227). Empty when none. */
  replies: Record<string, FrontPageThread>;
  /** Every open question at this tier (#226), in order; none at `essential`. */
  questions: OpenQuestion[];
  /** The section as printed after the aliases: a header and at most five
   *  lines, or one line when the budget collapsed it. Empty when none. */
  questionLines: string[];
  /** True when the budget collapsed the section to one line. */
  questionsCollapsed: boolean;
  /** How many questions the section lists: at most five, every one at `full`, none when collapsed. */
  questionsListed: number;
}

const ENCRYPTED_DISPLAY = '[encrypted]';

/**
 * Each key's reply thread for a front page of `scope` (#189 slice 5), from
 * the store that holds the key's entry as a read finds it (entryStoreOf) and
 * never from the other one: a project entry laid over a global one does not
 * take the global post's thread. The handoff key's thread is the one store
 * its replies go to in `scope` (handoffStoreOf), as `get` and the banner
 * read it, wherever its post is (#215 step 2). Undefined when no store in view has a
 * thread, so a store without `_replies/` costs a stat or two. Never fails the
 * bootstrap: a lookup that cannot run tags nothing.
 */
export function threadLookup(scope: Scope | undefined): ((key: string) => ThreadSummary | undefined) | undefined {
  try {
    const ids: ('project' | 'global')[] = scope === 'global' ? ['global']
      : scope === 'project' ? ['project']
        : hasProjectStore() ? ['project', 'global'] : ['global'];
    const byStore = new Map(ids.map(id => [id, threadSummariesOf(id)] as const));
    if ([...byStore.values()].every(m => m.size === 0)) return undefined;
    const storeOf = entryStoreOf(scope);
    const handoffStore = handoffStoreOf(scope);
    return key => {
      try {
        return byStore.get(isHandoffKey(key) ? handoffStore : storeOf(key))?.get(foldReplyKey(key));
      } catch (err) {
        debug(`no reply thread for ${key}: ${String(err)}`);
        return undefined;
      }
    };
  } catch (err) {
    debug(`no reply threads: ${String(err)}`);
    return undefined;
  }
}

/**
 * The handoff notes a front page in `scope` shows (#215 step 2): the `note`
 * replies on the handoff key in the one store a handoff note in that scope
 * goes to (handoffStoreOf), never the store a read falls through to. The
 * filename index is asked first, so a store with no handoff thread reads no
 * file. A note that cannot be read is left out without a word, as the front
 * page says nothing of unreadable reply files (`get` and `lint` do). Never
 * fails the bootstrap.
 */
export function handoffNotes(scope: Scope | undefined): HandoffNote[] {
  try {
    const id = handoffStoreOf(scope);
    if (!threadSummariesOf(id).has(foldReplyKey(HANDOFF_KEY))) return [];
    return threadFor(id, HANDOFF_KEY).replies
      .filter(r => r.type === 'note')
      .map(r => ({ text: r.text, created: r.created, by: r.by, ...(r.keptAside === true && { keptAside: true as const }) }));
  } catch (err) {
    debug(`no handoff notes: ${String(err)}`);
    return [];
  }
}

/**
 * The open questions of a front page in `scope` (#226), in front-page order:
 * the committed questions of the keys it lists (`keys`), and of the handoff
 * key when none of them folds to it (a handoff thread needs no post, #305
 * F55), from their threads as `threads` (threadLookup) finds them; and this machine's misses in the
 * store the page reads — its project, or the global store alone (`-G`, or no
 * project) — that the store does not answer now: no entry at the key, none
 * under it, and no alias by that name, in the view a default read of that
 * store takes. Never fails the bootstrap: a part that cannot run adds nothing.
 */
export function openQuestionsFor(
  scope: Scope | undefined,
  keys: Iterable<string>,
  threads: ((key: string) => ThreadSummary | undefined) | undefined,
  now: number = Date.now(),
): OpenQuestion[] {
  const found: OpenQuestion[] = [];
  if (threads) {
    try {
      const listed: [string, ThreadSummary][] = [];
      const handoff = foldReplyKey(HANDOFF_KEY);
      const names = [...keys];
      // One thread, whatever the spellings of the key across the two stores: listed once, under the post's own.
      const spelled = names.filter(k => foldReplyKey(k) === handoff);
      const handoffName = spelled.includes(HANDOFF_KEY) ? HANDOFF_KEY : spelled[0] ?? HANDOFF_KEY;
      for (const k of spelled.length === 0 ? [...names, HANDOFF_KEY] : names) {
        if (k !== handoffName && foldReplyKey(k) === handoff) continue;
        const t = threads(k);
        if (t && t.openQuestions > 0) listed.push([k, t]);
      }
      found.push(...replyQuestions(listed, now));
    } catch (err) {
      debug(`no committed questions: ${String(err)}`);
    }
  }
  try {
    const rows = loadMissPaths();
    const pageView = rows.length === 0 ? undefined : missViewOf(scope);
    if (pageView) {
      // One directory spelled two ways (a symbolic link, RVR_PROJECT) is one
      // project: compared by real path (review of #332, R7). Asked once per
      // spelling, and a directory that is gone keeps its spelling.
      const real = new Map<string, string>();
      const realOf = (dir: string): string => {
        let r = real.get(dir);
        if (r === undefined) {
          try { r = fs.realpathSync(dir); } catch { r = dir; }
          real.set(dir, r);
        }
        return r;
      };
      const view: MissView = pageView.project === undefined ? pageView : { ...pageView, project: realOf(pageView.project) };
      const inView = view.project === undefined ? rows : rows.map(r => (r !== null && typeof r === 'object' && typeof r.project === 'string'
        ? { ...r, project: realOf(r.project) } : r));
      const viewScope: Scope = view.project === undefined ? 'global' : 'auto';
      let names: Set<string> | undefined;
      const answered = (key: string): boolean => {
        names ??= answeringNames(viewScope);
        return names.has(foldReplyKey(key));
      };
      found.push(...missQuestions(inView, view, answered, now));
    }
  } catch (err) {
    debug(`no miss questions: ${String(err)}`);
  }
  return orderQuestions(found);
}

/** The store a front page in `scope` reads, as a miss row names it; undefined when it cannot be told. */
function missViewOf(scope: Scope | undefined): MissView | undefined {
  if (scope === 'global' || !hasProjectStore()) return { project: undefined };
  const file = projectStoreInUse();
  if (file === null) return undefined;
  const project = path.dirname(file);
  return { project, projectId: getProjectId(project) };
}

/**
 * Every name a read in `scope` answers, folded: each key, each namespace
 * above one, each alias, and the handoff key when its handoff store has a
 * thread, which `get` opens with no post (review of #332, R5).
 */
function answeringNames(scope: Scope): Set<string> {
  const names = new Set<string>();
  if (threadSummariesOf(handoffStoreOf(scope === 'global' ? 'global' : undefined)).has(foldReplyKey(HANDOFF_KEY))) {
    names.add(foldReplyKey(HANDOFF_KEY));
  }
  for (const k of Object.keys(getEntriesFlat(scope))) {
    const folded = foldReplyKey(k);
    names.add(folded);
    for (let dot = folded.indexOf('.'); dot !== -1; dot = folded.indexOf('.', dot + 1)) names.add(folded.slice(0, dot));
  }
  for (const a of Object.keys(loadAliases(scope))) names.add(foldReplyKey(a));
  return names;
}

/**
 * The `get` that opens the handoff thread a front page in `scope` shows. A
 * plain `get` of the handoff key reads the store a default-scope note goes
 * to (handoffStoreOf), so a front page of another store names its scope: in
 * a project, `-G` / `scope:"global"`.
 */
export function handoffGetHint(hints: SurfaceHints, scope: Scope | undefined): string {
  const get = hints.get.replace('<key>', HANDOFF_KEY);
  try {
    return handoffStoreOf(scope) !== handoffStoreOf(undefined) ? `${get} ${hints.global}` : get;
  } catch {
    return get;
  }
}

/**
 * The key a front page reads the handoff post from (#305 F56): HANDOFF_KEY
 * when an entry is stored so; else the one key that folds to it
 * (`CONTEXT.NEXT_SESSION`), whose thread is the handoff thread already.
 * Several such keys and none exact: none of them is the post, and each
 * stays an entry line. Returns HANDOFF_KEY when there is no post.
 */
export function handoffPostKey(flat: Record<string, string>): string {
  if (Object.hasOwn(flat, HANDOFF_KEY)) return HANDOFF_KEY;
  const handoff = foldReplyKey(HANDOFF_KEY);
  const spelled = Object.keys(flat).filter(k => foldReplyKey(k) === handoff);
  return spelled.length === 1 ? spelled[0] : HANDOFF_KEY;
}

/** The handoff banner of a front page: the post (under `postKey`) and the notes, the others gisted as index lines are. */
function handoffBannerOf(flat: Record<string, string>, meta: Record<string, number>, notes: readonly HandoffNote[] | undefined,
  gistChars: number, getHint: string, postKey: string, textPage: boolean): HandoffBanner | undefined {
  return buildHandoffBanner(flat, meta, Date.now(), {
    notes,
    // #305 F115, F117: on a text page a gist, the post's or a note's, spells a line holding a terminal control, as an index line's does.
    gist: t => (isEncrypted(t) ? ENCRYPTED_DISPLAY : formatIndexText(indexEntryOf(t, gistChars), textPage ? shownValueLines : undefined)),
    // #305 F58, F82: a leading note or post that holds ciphertext, masked as `get` masks it.
    show: shownReplyText,
    getHint,
    postKey,
    breakAtCr: textPage,
    // #305 F115, F117: on a text page a line holding a terminal control is spelled `$'…'`.
    ...(textPage && { shownLine: shownValueLine }),
  });
}

export function composeContext(flat: Record<string, string>, opts: ComposeOptions): ContextPayload {
  // Handoff banner runs against the unfiltered map — it must render
  // regardless of tier since its whole point is to be impossible to miss
  // on session bootstrap (#91). The post is dropped from the entry list
  // when the banner shows it, so the content isn't duplicated: it leads, or
  // a newer note does and the post is one of the earlier lines. A post the
  // banner does not show stays an ordinary entry line, so nothing is hidden.
  const postKey = handoffPostKey(flat);
  const handoff = handoffBannerOf(flat, opts.meta, opts.handoffNotes, opts.gistChars,
    opts.handoffGetHint ?? opts.hints.get.replace('<key>', HANDOFF_KEY), postKey, opts.textPage === true);
  const entries: Record<string, string> = { ...flat };
  const handoffValue = handoff?.value;
  if (handoff?.showsPost) delete entries[postKey];

  const unreadable = opts.unreadable ?? [];
  // The block leads the output on both surfaces; a blank line follows it.
  const unreadableLines = bootstrapUnreadableLines(unreadable);

  const pinned = resolvePinnedNamespaces(entries);
  const { full: fullRaw, rest } = partitionByTier(entries, opts.tier, pinned.prefixes);

  const displayOf = (v: string): string => (isEncrypted(v) ? ENCRYPTED_DISPLAY : v);
  const indexAt = (v: string, chars: number): IndexEntry => (isEncrypted(v)
    ? { gist: ENCRYPTED_DISPLAY, bytes: Buffer.byteLength(ENCRYPTED_DISPLAY, 'utf8'), truncated: false }
    : indexEntryOf(v, chars));
  const indexOf = (v: string): IndexEntry => indexAt(v, opts.gistChars);

  const full: Record<string, string> = {};
  for (const [k, v] of Object.entries(fullRaw)) full[k] = displayOf(v);
  const index: Record<string, IndexEntry> = {};
  for (const [k, v] of Object.entries(rest)) index[k] = indexOf(v);

  // Reply counts (#189 slice 5) go on every line, pinned or indexed (owner
  // decision 2026-12-01), after the age tag, and the budget sizes each line
  // with both. Looked up with Object.hasOwn: a key may be named `toString`.
  // Whether a thread is due for a fold (#227) is decided here, once, from the
  // pinned namespaces — not from where the budget puts the line — so the tag
  // the budget sizes is the tag that prints.
  const threads: Record<string, FrontPageThread> = {};
  if (opts.threads) {
    for (const k of Object.keys(entries)) {
      const t = opts.threads(k);
      if (t) threads[k] = isFoldDue(k, t, pinned.prefixes) ? { ...t, due: true } : t;
    }
  }

  // Open questions (#226): absent at essential; five at standard, every one
  // at full (review of #332, R3), which the collapsed line points to.
  const questions = opts.tier === 'essential' ? [] : [...(opts.questions ?? [])];
  let questionsListed = opts.tier === 'full' ? questions.length : Math.min(questions.length, OPEN_QUESTIONS_MAX);
  let questionLines = questionSectionLines(questions, questionsListed);
  let questionsCollapsed = false;

  let demoted: DemoteSegment[] = [];
  let shed: ShedSegment[] = [];
  let pathologicalOverflow = false;
  let gistChars = opts.gistChars;

  // Size budget (#100/#188/#211): tier "full" bypasses entirely. Otherwise
  // demote pinned namespaces to index lines first (nothing lost), then narrow
  // every index line's gist (every key still visible), then drop by the #100
  // priority order.
  if (opts.tier !== 'full') {
    const ageTag = (k: string): string => getStalenessTag(k, opts.meta) + (Object.hasOwn(threads, k) ? formatReplyTag(threads[k]) : '');
    // Sized as printed (#305 F54): a text page indents a value's further
    // lines, and spells one holding a terminal control (F115), an index
    // line's gist before its `… [+NB]`.
    const shown = (text: string): string => (opts.textPage === true ? indentValue(text) : text);
    const indexText = (ix: IndexEntry): string => (opts.textPage === true ? indentValue(formatIndexText(ix, shownValueLines)) : formatIndexText(ix));
    const display: Record<string, string> = {};
    for (const k of Object.keys(entries)) {
      if (Object.hasOwn(full, k)) display[k] = shown(full[k]);
      else if (Object.hasOwn(index, k)) display[k] = indexText(index[k]);
    }
    // What the page prints whatever the budget does, counted whole (#305 F121) or trimmed (F130).
    const standing = (opts.extraOverheadBytes ?? 0) + standingWarningBytes(unreadableLines, opts.problems ?? [], pinned.warning, opts.hints);
    // #305 F121: a page that fits as it is, with no notice, is left so.
    const whole = standing
      + wholePageOverheadBytes(handoff?.lines, opts.aliases, opts.tier, Object.keys(full).length, Object.keys(index).length, questionLines.length > 0, opts.hints)
      + Object.entries(display).reduce((n, [k, v]) => n + entryRenderBytes(k, v, ageTag(k)), 0);
    const fits = (): boolean => whole + questionSectionBytes(questionLines) <= opts.budgetBytes;

    const baseOverhead = standing
      + estimateBootstrapOverheadBytes(handoff?.lines, opts.aliases, opts.tier, Object.keys(display).length, opts.hints);
    let overhead = baseOverhead + questionSectionBytes(questionLines);

    // The questions collapse to one line before anything else gives way
    // (#226): before a namespace is demoted. Only when the line is shorter.
    if (questionLines.length > 0 && !fits()) {
      let projected = overhead;
      for (const [k, v] of Object.entries(display)) projected += entryRenderBytes(k, v, ageTag(k));
      const collapsed = [collapsedQuestionLine(questions.length, opts.hints.full)];
      if (projected > opts.budgetBytes && questionSectionBytes(collapsed) < questionSectionBytes(questionLines)) {
        questionLines = collapsed;
        questionsCollapsed = true;
        questionsListed = 0;
        overhead = baseOverhead + questionSectionBytes(questionLines);
      }
    }

    if (!fits()) {
      const demotion = demoteToFitBudget(
        display, Object.keys(full), (k) => indexText(indexOf(fullRaw[k])), ageTag, overhead, opts.budgetBytes, postKey);
      for (const k of demotion.demotedKeys) {
        index[k] = indexOf(fullRaw[k]);
        delete full[k];
      }
      demoted = demotion.segments;

      // Narrowed entries are written back into `index`: the lines and the JSON
      // index render from it, not from the sizing map.
      const shrink = shrinkIndexToFitBudget(
        demotion.display, Object.keys(index), (k, chars) => indexAt(entries[k], chars), ageTag, overhead, opts.budgetBytes, opts.gistChars, indexText);
      Object.assign(index, shrink.narrowed);
      gistChars = shrink.gistChars;
      if (gistChars !== opts.gistChars) {
        // The demote notice reports what the namespace costs now, not what it
        // cost at full gist width.
        demoted = demoted.map(s => ({
          ...s,
          bytesAfter: s.keys.reduce((sum, k) => sum + entryRenderBytes(k, shrink.display[k], ageTag(k)), 0),
        }));
      }

      let drop = shedToFitBudget(shrink.display, ageTag, overhead, opts.budgetBytes, postKey);
      // #305 F130 (#342's review): before a page that carries a merge or
      // pinned-list warning loses an entry, it is sized with the footer and
      // the notices it would print, not with the estimate's longest footer
      // and its allowance. With the warning counted on top of the allowance,
      // a page that fit once demoted and narrowed was shed to the floor,
      // printed over its budget, and said it still exceeded it. Tried with
      // the notice a first pass would print, since what is shed decides how
      // long the notice is; taken only when the page it leaves is counted in
      // full and fits. Without such a warning nothing changes.
      if (((opts.problems ?? []).length > 0 || pinned.warning !== undefined) && (drop.segments.length > 0 || drop.pathologicalOverflow)) {
        const line = (text: string): number => Buffer.byteLength(`${text}\n`, 'utf8');
        // The page beside its entries, as it prints: the warnings, the banner
        // and the aliases, the questions, the demote notice under its blank
        // line, and the footer of the page before anything is shed, which is
        // no shorter than the one after.
        const footer = tierFooter(opts.tier, Object.keys(full).length, Object.keys(index).length, gistChars !== opts.gistChars ? gistNote(gistChars) : '', opts.hints);
        const fixed = standing + bannerAndAliasBytes(handoff?.lines, opts.aliases) + questionSectionBytes(questionLines)
          + (footer === undefined ? 0 : line(`\n${footer}`))
          + (demoted.length > 0 ? 1 + line(formatDemoteNotice(demoted, opts.hints.get)) : 0);
        let noticeBytes = 0;
        for (let tries = 0; tries < 3; tries++) {
          const counted = shedToFitBudget(shrink.display, ageTag, fixed + noticeBytes, opts.budgetBytes, postKey);
          // A page with every entry gone prints a line this does not count (F75): the allowance stands.
          if (counted.pathologicalOverflow || (Object.keys(counted.kept).length === 0 && Object.keys(shrink.display).length > 0)) break;
          const needs = counted.segments.length > 0
            ? line(formatShedNotice(counted.segments, opts.hints.get, opts.hints.fetchFull)) + (demoted.length > 0 ? 0 : 1)
            : 0;
          if (needs <= noticeBytes) {
            drop = counted;
            break;
          }
          noticeBytes = needs;
        }
      }
      for (const k of Object.keys(shrink.display)) {
        if (!Object.hasOwn(drop.kept, k)) {
          delete full[k];
          delete index[k];
        }
      }
      shed = drop.segments;
      pathologicalOverflow = drop.pathologicalOverflow;
    }
  }

  // Object.hasOwn throughout: a key may be named `toString` (context.prototypeKeys).
  const order = Object.keys(entries).filter(k => Object.hasOwn(full, k) || Object.hasOwn(index, k));
  const replies: Record<string, FrontPageThread> = {};
  for (const k of order) if (Object.hasOwn(threads, k)) replies[k] = threads[k];
  const gistShrunk = gistChars !== opts.gistChars;
  return {
    tier: opts.tier,
    handoff,
    handoffValue,
    full,
    index,
    order,
    aliases: opts.aliases,
    pinnedNamespaces: pinned.namespaces,
    pinnedWarning: pinned.warning,
    demoted,
    shed,
    pathologicalOverflow,
    gistChars,
    gistShrunk,
    degraded: demoted.length > 0 || gistShrunk || shed.length > 0 || pathologicalOverflow || questionsCollapsed,
    unreadable,
    unreadableLines,
    replies,
    questions,
    questionLines,
    questionsCollapsed,
    questionsListed,
  };
}

// ── Rendering helpers (shared) ───────────────────────────────────────

export interface ContextLine {
  key: string;
  text: string;
  ageTag: string;
  /** ` (3 replies, last 2026-08-28 by ada-e814)`, or empty (#189 slice 5). Follows the age tag. */
  replyTag: string;
  kind: 'full' | 'index';
}

/** `textPage`: an index line's gist spells a line holding a terminal control, before its `… [+NB]` (#305 F115); a full value is spelled by indentValue. */
export function contextLines(payload: ContextPayload, meta: Record<string, number>, textPage = false): ContextLine[] {
  return payload.order.map(k => {
    const ageTag = getStalenessTag(k, meta);
    const replyTag = Object.hasOwn(payload.replies, k) ? formatReplyTag(payload.replies[k]) : '';
    return Object.hasOwn(payload.full, k)
      ? { key: spelledName(k), text: payload.full[k], ageTag, replyTag, kind: 'full' as const }
      : { key: spelledName(k), text: formatIndexText(payload.index[k], textPage ? shownValueLines : undefined), ageTag, replyTag, kind: 'index' as const };
  });
}

/** Notices in display order: demoted, trimmed, pathological. Empty when the budget didn't bite. */
export function contextNotices(payload: ContextPayload, hints: SurfaceHints): string[] {
  const notices: string[] = [];
  if (payload.demoted.length > 0) notices.push(formatDemoteNotice(payload.demoted, hints.get));
  // #305: each surface names its own commands.
  if (payload.shed.length > 0) notices.push(formatShedNotice(payload.shed, hints.get, hints.fetchFull));
  if (payload.pathologicalOverflow) {
    // #305 F89: name what is still on the page, the namespaces of its entries
    // in page order; the handoff post is named at the end either way.
    const left = [...new Set(payload.order.filter(k => k.toLowerCase() !== HANDOFF_KEY)
      .map(k => (k.includes('.') ? `${k.slice(0, k.indexOf('.'))}.*` : k)))];
    notices.push(pathologicalOverflowNotice(hints.page, hints.configSet, left));
  }
  return notices;
}

/** Tier footer; undefined for tier "full". Carries the in-band fetch hint (#188). */
export function formatContextFooter(payload: ContextPayload, hints: SurfaceHints): string | undefined {
  return tierFooter(payload.tier, Object.keys(payload.full).length, Object.keys(payload.index).length, payload.gistShrunk ? gistNote(payload.gistChars) : '', hints);
}

function tierFooter(tier: ContextTier, nFull: number, nIndex: number, width: string, hints: SurfaceHints): string | undefined {
  if (tier === 'full') return undefined;
  const entries = (n: number): string => `${n} ${n === 1 ? 'entry' : 'entries'}`;
  if (nIndex === 0) {
    return `[tier: ${tier} (${entries(nFull)}) — ${hints.full} for complete context]`;
  }
  return `[tier: ${tier} (${entries(nFull + nIndex)}: ${nFull} in full, ${nIndex} indexed${width}) — open an entry with ${hints.get}, or ${hints.full} for everything]`;
}

/** Per-call guardrail/telemetry signals for a composed payload (#100/#188). */
export function contextSignals(payload: ContextPayload): {
  tier: ContextTier;
  pinned: number;
  indexed: number;
  degraded?: boolean;
  shedNamespaces?: string[];
  demotedNamespaces?: string[];
  gistChars?: number;
} {
  return {
    tier: payload.tier,
    pinned: Object.keys(payload.full).length,
    indexed: Object.keys(payload.index).length,
    ...(payload.degraded && {
      degraded: true,
      shedNamespaces: payload.shed.map(s => s.label),
      ...(payload.demoted.length > 0 && { demotedNamespaces: payload.demoted.map(s => s.label) }),
      ...(payload.gistShrunk && { gistChars: payload.gistChars }),
    }),
  };
}

/** JSON `result` shape shared by `rvr context --json` and reverie_context consumers. */
export function contextJsonResult(payload: ContextPayload): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (payload.handoff) {
    // A post alone keeps the shape it always had; a leading note adds its
    // writer, and the other handoffs of the last 7 days come as `earlier`.
    result.handoff = {
      value: payload.handoffValue,
      ageDays: payload.handoff.ageDays,
      stale: payload.handoff.isStale,
      ...(payload.handoff.by !== undefined && { by: payload.handoff.by }),
      // #305 F48: every handoff is dated in the future, and the nearest leads; it has no age.
      ...(payload.handoff.future && { future: true }),
      ...(payload.handoff.earlier.length > 0 && {
        earlier: payload.handoff.earlier.map(e => ({
          from: e.from,
          created: new Date(e.created).toISOString(),
          ...(e.by !== undefined && { by: e.by }),
          gist: e.gist,
          // #305 F48: dated past the skew allowance, so it does not lead.
          ...(e.future && { future: true }),
        })),
      }),
      ...(payload.handoff.earlierMore > 0 && { earlierMore: payload.handoff.earlierMore }),
    };
  }
  if (Object.keys(payload.full).length > 0) result.entries = payload.full;
  if (Object.keys(payload.index).length > 0) result.index = payload.index;
  if (Object.keys(payload.replies).length > 0) {
    // Beside the entries, so `.entries[key]` stays a string (#189 slice 5).
    result.replies = Object.fromEntries(Object.entries(payload.replies).map(([k, t]) => [k, {
      count: t.count,
      last: new Date(t.last.created).toISOString(),
      by: t.last.by,
      ...(t.due && { due: true }),
    }]));
  }
  if (Object.keys(payload.aliases).length > 0) result.aliases = payload.aliases;
  if (payload.questions.length > 0) {
    // `shown` is what the text lists: at most five, every one at full, none when collapsed.
    result.questions = {
      count: payload.questions.length,
      shown: payload.questions.slice(0, payload.questionsListed).map(q => (q.from === 'reply'
        ? { key: q.key, from: q.from, count: q.count, last: new Date(q.last).toISOString(), by: q.by }
        : { key: q.key, from: q.from, sessions: q.sessions, last: new Date(q.last).toISOString(), local: true })),
    };
  }
  result.tier = payload.tier;
  if (payload.tier !== 'full') result.pinned = payload.pinnedNamespaces;
  if (payload.degraded) {
    result.degraded = true;
    result.shedNamespaces = payload.shed.map(s => s.label);
    if (payload.demoted.length > 0) result.demotedNamespaces = payload.demoted.map(s => s.label);
    if (payload.gistShrunk) result.gistChars = payload.gistChars;
  }
  if (payload.pathologicalOverflow) result.pathologicalOverflow = true;
  if (payload.unreadable.length > 0) {
    result.unreadable = payload.unreadable.map(f => ({
      kind: f.kind,
      ...(f.key !== undefined && { key: f.key }),
      file: displayPath(f.path),
      reason: f.reason,
      ...(f.listedAs !== undefined && { listedAs: f.listedAs }),
    }));
  }
  return result;
}

// ── Size projection (#127, shape-aware since #188) ───────────────────
// Answers "how big is my bootstrap" without paying for the bootstrap:
// per-namespace entry/byte counts as they would render at the tier (full
// for pinned namespaces, index lines otherwise), plus the effective budget.
// Shared by MCP sizeOnly and CLI --size-only.

export interface ContextSizeReport {
  tier: ContextTier;
  namespaces: { ns: string; entries: number; bytes: number; shape: 'full' | 'index' }[];
  totalEntries: number;
  totalBytes: number;
  /** Estimated non-entry response bytes (handoff banner, aliases, footer). */
  overheadBytes: number;
  budgetBytes: number;
  fitsBudget: boolean;
  pinned: string[];
  /** Open questions the page lists (#226), sized with the overhead. Absent when none. */
  questions?: number | undefined;
}

export function computeContextSizes(
  flat: Record<string, string>,
  tier: ContextTier,
  overheadBytes = 0,
  gistChars: number = resolveGistChars(),
  tagOf: (k: string) => string = () => '',
  textPage = true,
): ContextSizeReport {
  const pinned = resolvePinnedNamespaces(flat);
  const { full, rest } = partitionByTier(flat, tier, pinned.prefixes);
  const byNs = new Map<string, { entries: number; bytes: number; shape: 'full' | 'index' }>();
  let totalBytes = 0;
  const add = (k: string, text: string, shape: 'full' | 'index'): void => {
    // Byte cost as rendered in a bootstrap response: "key: text\n", the
    // text page's (#305 F54: a value's further lines indented) or the plain
    // one's (#305 F130: the value as stored), with the tags the line prints
    // after it (#305 F108).
    const bytes = Buffer.byteLength(`${spelledName(k)}: ${textPage ? indentValue(text) : text}${tagOf(k)}\n`, 'utf8');
    const ns = namespaceOf(k);
    const agg = byNs.get(ns) ?? { entries: 0, bytes: 0, shape };
    agg.entries += 1;
    agg.bytes += bytes;
    byNs.set(ns, agg);
    totalBytes += bytes;
  };
  for (const [k, v] of Object.entries(full)) add(k, isEncrypted(v) ? ENCRYPTED_DISPLAY : v, 'full');
  for (const [k, v] of Object.entries(rest)) {
    add(k, isEncrypted(v) ? ENCRYPTED_DISPLAY : formatIndexText(indexEntryOf(v, gistChars), textPage ? shownValueLines : undefined), 'index');
  }
  const budgetBytes = resolveBootstrapBudget();
  const totalEntries = Object.keys(full).length + Object.keys(rest).length;
  return {
    tier,
    namespaces: [...byNs.entries()]
      .map(([ns, a]) => ({ ns, entries: a.entries, bytes: a.bytes, shape: a.shape }))
      .sort((a, b) => b.bytes - a.bytes),
    totalEntries,
    totalBytes,
    overheadBytes,
    budgetBytes,
    fitsBudget: tier === 'full' || totalBytes + overheadBytes <= budgetBytes,
    pinned: pinned.namespaces,
  };
}

/**
 * Build the size report the way the real bootstrap accounts for itself:
 * handoff banner bytes move from the entry list to the overhead estimate
 * (mirroring the post's drop in composeContext), and `fitsBudget`
 * answers "would a bootstrap at this tier demote, shorten gists, or shed?" — the same
 * checks the budget step runs: the whole page as it is (`page`: what this
 * surface prints beside it, and `textPage: false` for the page `-p` or
 * `--json` gives, #305 F130), then `entries + fixed overhead <= budget`. At
 * `full`, which bypasses the budget, the overhead is still the banner, the
 * aliases and every question (#305 F57), and `fitsBudget` is true.
 */
export function computeContextSizeReport(
  flat: Record<string, string>,
  tier: ContextTier,
  scope?: Scope,
  hints: SurfaceHints = cliHints(),
  page: { extraOverheadBytes?: number; problems?: readonly string[]; textPage?: boolean } = {},
): ContextSizeReport {
  const meta = scope === undefined || scope === 'auto' ? loadMetaMerged() : loadMeta(scope);
  const postKey = handoffPostKey(flat);
  // #305 F130: the banner and the lines of the page asked about, the text one unless `-p`'s or `--json`'s.
  const textPage = page.textPage !== false;
  const handoff = handoffBannerOf(flat, meta, handoffNotes(scope), resolveGistChars(), handoffGetHint(hints, scope), postKey, textPage);
  const aliases = loadAliases(scope);
  const entries = handoff?.showsPost ? { ...flat } : flat;
  if (handoff?.showsPost) delete entries[postKey];
  const pinned = resolvePinnedNamespaces(entries);
  const { full, rest } = partitionByTier(entries, tier, pinned.prefixes);
  const entryCount = Object.keys(full).length + Object.keys(rest).length;
  // The open questions as listed (#226), every one at full: the bootstrap
  // collapses them before anything else when it does not fit, so a page
  // that EXCEEDs here may only lose its question list.
  // #305 F130: asked with the keys the page asks with, the post's included.
  // Without it, a second spelling of the handoff key (one in each store)
  // stood for the handoff thread alone, and the page listed it under both.
  const threads = threadLookup(scope);
  const questions = tier === 'essential' ? [] : openQuestionsFor(scope, Object.keys(flat), threads);
  const questionBytes = questionSectionBytes(tier === 'full' ? questionSectionLines(questions, questions.length) : questionSectionLines(questions));
  // The header and the warnings the page prints whatever the budget does: the
  // unreadable-file block (#305 F121), what a merge left and the pinned list's
  // warning (F130). Counted below `full`, as composeContext's budget step counts them.
  const unreadableLines = bootstrapUnreadableLines(listUnreadableFiles());
  const standing = (page.extraOverheadBytes ?? 0) + standingWarningBytes(unreadableLines, page.problems ?? [], pinned.warning, hints);
  const overhead = estimateBootstrapOverheadBytes(handoff?.lines, aliases, tier, entryCount, hints) + questionBytes + (tier === 'full' ? 0 : standing);
  // #305 F108: each line with the tags it prints, the age tag and the reply
  // tag, at every tier, as composeContext sizes and prints them.
  const tagOf = (k: string): string => {
    const t = threads?.(k);
    return getStalenessTag(k, meta) + (t ? formatReplyTag(isFoldDue(k, t, pinned.prefixes) ? { ...t, due: true } : t) : '');
  };
  const estimated = computeContextSizes(entries, tier, overhead, resolveGistChars(), tagOf, textPage);
  // A page that lists nothing is one line or two with no footer (emptyPageLines), and under -p nothing at all.
  if (entryCount === 0 && !handoff && Object.keys(aliases).length === 0 && questions.length === 0 && unreadableLines.length === 0) {
    const lines = emptyPageLines(flat, tier, scope, hints);
    const overheadBytes = (page.extraOverheadBytes ?? 0)
      + (textPage ? Buffer.byteLength(`${lines.length > 0 ? lines.join('\n') : hints.noEntries}\n`, 'utf8') : 0);
    return { ...estimated, overheadBytes, fitsBudget: true };
  }
  // #305 F121: a page that fits as it is, as composeContext asks it, has its own overhead, not the estimate's.
  const whole = standing
    + wholePageOverheadBytes(handoff?.lines, aliases, tier, Object.keys(full).length, Object.keys(rest).length, questions.length > 0, hints) + questionBytes;
  const report = tier !== 'full' && estimated.totalBytes + whole <= estimated.budgetBytes ? { ...estimated, overheadBytes: whole, fitsBudget: true } : estimated;
  return questions.length > 0 ? { ...report, questions: questions.length } : report;
}

/** "entry" for one, "entries" otherwise, padded so the table's columns stay aligned (#305 F71). */
function entriesWord(n: number): string {
  return (n === 1 ? 'entry' : 'entries').padEnd(7);
}

export function formatContextSizeReport(report: ContextSizeReport): string {
  const lines = [`Context size (tier: ${report.tier}):`];
  for (const n of report.namespaces) {
    const shape = n.shape === 'index' ? '  (index)' : '';
    lines.push(`  ${n.ns.padEnd(14)} ${String(n.entries).padStart(4)} ${entriesWord(n.entries)}  ${String(n.bytes).padStart(8)}B${shape}`);
  }
  lines.push(`  ${'total'.padEnd(14)} ${String(report.totalEntries).padStart(4)} ${entriesWord(report.totalEntries)}  ${String(report.totalBytes).padStart(8)}B`);
  if (report.tier !== 'full') {
    lines.push(`Pinned (rendered in full): ${report.pinned.join(', ')}`);
  }
  lines.push(report.tier === 'full'
    ? `Budget: ${report.budgetBytes}B (tier "full" bypasses the budget) — entries + ~${report.overheadBytes}B overhead`
    : `Budget: ${report.budgetBytes}B — entries + ~${report.overheadBytes}B overhead ${report.fitsBudget ? 'fit'
      : report.questions !== undefined
        // The section collapses first when that makes it shorter (review of #332, R4).
        ? 'EXCEED the budget; a bootstrap at this tier will collapse its open questions to one line, demote, shorten gists, or shed'
        : 'EXCEED the budget; a bootstrap at this tier will demote, shorten gists, or shed'}`);
  return lines.join('\n');
}

// ── A front page with nothing to list (#305 F55, F63) ────────────────

/**
 * What a front page that lists nothing says instead of "No entries stored"
 * when the store does hold something: the handoff thread with no post,
 * which `get` opens (a reply other than a note or a question, a question at
 * `essential` or past its age); and at `essential`, entries none of which is
 * in a pinned namespace. One line per fact; empty when neither holds, and
 * the caller says "No entries stored". No line holds an MCP miss phrase:
 * the store is not empty. Never fails the bootstrap.
 */
export function emptyPageLines(flat: Record<string, string>, tier: ContextTier, scope: Scope | undefined, hints: SurfaceHints): string[] {
  const lines: string[] = [];
  const thread = handoffThreadLine(scope, hints);
  if (thread !== undefined) lines.push(thread);
  if (tier === 'essential') {
    const pinned = resolvePinnedNamespaces(flat);
    const keys = Object.keys(flat);
    if (keys.length > 0 && !keys.some(k => pinned.prefixes.some(p => k.startsWith(p)))) {
      const others = keys.length === 1 ? '1 other entry' : `${keys.length} other entries`;
      lines.push(`No pinned entries (${pinned.namespaces.join(', ')}); ${others}: ${hints.standard} to list ${keys.length === 1 ? 'it' : 'them'}.`);
    }
  }
  return lines;
}

/**
 * The line naming the handoff thread when the page shows no banner (#305
 * F55): `context.next_session has no post, and 1 reply: open it with …`.
 * Undefined when the thread has no reply. Never fails the bootstrap.
 */
export function handoffThreadLine(scope: Scope | undefined, hints: SurfaceHints): string | undefined {
  try {
    const t = threadSummariesOf(handoffStoreOf(scope)).get(foldReplyKey(HANDOFF_KEY));
    if (t === undefined || t.count === 0) return undefined;
    const replies = t.count === 1 ? '1 reply: open it' : `${t.count} replies: open them`;
    return `${HANDOFF_KEY} has no post, and ${replies} with ${handoffGetHint(hints, scope)}.`;
  } catch (err) {
    debug(`no handoff thread line: ${String(err)}`);
    return undefined;
  }
}

// ── What a merge left in the store (#305 L42, L44) ───────────────────

/** How many alias-over-entry pairs the bootstrap names before it counts the rest. */
const STORE_PROBLEMS_CAP = 5;

/**
 * What a git merge (or a hand edit) left that the bootstrap names right
 * after the handoff banner — which leads, so it survives a 2 KB preview
 * (#212) — as `rvr lint` reports it: an alias in front of an entry
 * (#300), in the view `scope` reads; and keys git tracks as two files that
 * this disk keeps as one (#301), when the view reads the project store.
 * Never fails the bootstrap: a check that cannot run says nothing.
 */
/** The code of the warning that carries a LegacyMigrationRefusal's message: the code every command answers with it. */
export const GLOBAL_STORE_REFUSED = 'IO';

export function storeProblemWarnings(scope: Scope | undefined): { code: string; message: string }[] {
  const out: { code: string; message: string }[] = [];
  const lint = `\`${getBinaryName()} lint\``;
  try {
    const pairs = aliasesOverEntriesIn(scope);
    for (const p of pairs.slice(0, STORE_PROBLEMS_CAP)) out.push({ code: ALIAS_OVER_ENTRY, message: aliasOverEntryMessage(p) });
    const rest = pairs.length - STORE_PROBLEMS_CAP;
    if (rest > 0) out.push({ code: ALIAS_OVER_ENTRY, message: `… and ${rest} more alias${rest === 1 ? '' : 'es'} in front of an entry; ${lint} lists them.` });
    if (scope === 'project') loadAliases('global'); // not read above: for the refusal below
  } catch (err) {
    // #305 F138 (its review, F): a global store that is refused is said.
    // This look is the only one a project's page takes at the global store,
    // so MCP's page came without a word of it, where every other tool
    // refused. Anything else: the bootstrap goes on without it.
    if (err instanceof LegacyMigrationRefusal) out.push({ code: GLOBAL_STORE_REFUSED, message: err.message });
  }
  try {
    if (scope !== 'global' && hasProjectStore()) {
      const tracked = projectTrackedPairs();
      if (tracked.length > 0) {
        const more = tracked.length - STORE_PROBLEMS_CAP;
        const named = tracked.slice(0, STORE_PROBLEMS_CAP).map(([a, b]) => `'${a}' and '${b}'`).join('; ')
          + (more > 0 ? `; and ${more} more (${lint} lists them)` : '');
        out.push({
          code: 'CASE_COLLISION',
          message: `${tracked.length} pair${tracked.length === 1 ? '' : 's'} of keys cannot both be stored: ${named}. ${TRACKED_PAIR_FIX}`,
        });
      }
    }
  } catch { /* likewise */ }
  return out;
}

// ── CLI context command ──────────────────────────────────────────────

export interface ContextOptions {
  tier?: string | undefined;
  global?: boolean | undefined;
  plain?: boolean | undefined;
  json?: boolean | undefined;
  sizeOnly?: boolean | undefined;
}

export function showContext(options: ContextOptions = {}): void {
  const scope: Scope | undefined = options.global ? 'global' : undefined;
  const requestedTier = options.tier ?? 'standard';
  if (!isContextTier(requestedTier)) {
    printError(`Invalid tier ${quotedName(requestedTier)}. Expected one of: ${CONTEXT_TIERS.join(', ')}.`, 'INVALID_INPUT');
    return;
  }
  const tier: ContextTier = requestedTier;

  const flat = getEntriesFlat(scope);
  // #305 F54: a text page; `-p` and `--json` (RVR_OUTPUT=json too) give values as stored, and are budgeted so.
  const textPage = !options.plain && !isJsonMode();

  // Size projection (#127): report what a bootstrap would cost instead of
  // paying it. Estimates handoff/alias/footer overhead without rendering.
  if (options.sizeOnly) {
    // #305 F130: the size of the page `context` with the same flags prints and budgets.
    const report = computeContextSizeReport(flat, tier, scope, cliHints(), { problems: storeProblemWarnings(scope).map(p => p.message), textPage });
    if (isJsonMode()) {
      setResult(report);
    } else {
      console.log(formatContextSizeReport(report));
    }
    return;
  }

  const aliases = loadAliases(scope);
  const meta = scope === 'global' ? loadMeta('global') : loadMetaMerged();
  const hints = cliHints();
  const threads = threadLookup(scope);
  const problems = storeProblemWarnings(scope);
  const payload = composeContext(flat, {
    tier,
    meta,
    aliases,
    budgetBytes: resolveBootstrapBudget(),
    gistChars: resolveGistChars(),
    hints,
    textPage,
    // The loads above scanned the store(s); this reports what they found.
    unreadable: listUnreadableFiles(),
    problems: problems.map(p => p.message),
    threads,
    handoffNotes: handoffNotes(scope),
    handoffGetHint: handoffGetHint(hints, scope),
    questions: tier === 'essential' ? [] : openQuestionsFor(scope, Object.keys(flat), threads),
  });

  // #305 F75: a page the budget emptied is no empty store: its notices and footer say what was shed.
  const nothingListed = !payload.handoff && payload.order.length === 0 && Object.keys(aliases).length === 0
    && payload.unreadable.length === 0 && payload.questionLines.length === 0;
  if (nothingListed && payload.shed.length === 0 && payload.demoted.length === 0) {
    if (!options.plain) {
      const lines = emptyPageLines(flat, tier, scope, hints);
      console.log(color.gray(lines.length > 0 ? lines.join('\n') : hints.noEntries));
    }
    return;
  }

  // Telemetry/audit signals for the instrumentation wrapper (#188): the
  // CLI now records the same shape/degradation fields MCP rows carry.
  recordSignals(contextSignals(payload));

  const notices = contextNotices(payload, hints);

  // JSON output — payload goes inside the WS1 envelope's `result`. The
  // notices are surfaced both in the result (degraded/shedNamespaces/
  // demotedNamespaces, for MCP parity) and in the envelope's warnings[] so
  // agents that only inspect warnings still see them.
  if (isJsonMode()) {
    for (const p of problems) addWarning(p.message, p.code);
    if (payload.pinnedWarning) addWarning(payload.pinnedWarning, 'CONFIG');
    for (const n of notices) addWarning(n);
    setResult(contextJsonResult(payload));
    return;
  }

  if (payload.pinnedWarning) {
    console.error(`warning: ${payload.pinnedWarning}`);
  }

  // Unreadable store files lead everything (#215): the usual casualty is the
  // handoff itself, and what is said first is what survives a 2 KB preview.
  // JSON mode carries them in result.unreadable and warnings[].
  if (payload.unreadableLines.length > 0) {
    for (const line of payload.unreadableLines) {
      console.log(options.plain ? line : color.red(line));
    }
    console.log('');
    // Only what the block named. Past its cap it says "… and N more"; the
    // wrapper names those on stderr.
    markUnreadableShown(bootstrapListed(payload.unreadable));
  }

  // Handoff banner first (#212): when the harness persists a large result
  // and shows only a 2 KB preview, the banner is what survives. Shape
  // notices move to the end, beside the footer that carries the fetch hint.
  if (payload.handoff) {
    for (const line of payload.handoff.lines) {
      if (options.plain) {
        console.log(line);
      } else {
        const colored = line.startsWith('→')
          ? (payload.handoff.isStale ? color.yellow(line) : color.cyan(line))
          : color.white(line);
        console.log(colored);
      }
    }
    if (payload.order.length > 0 || Object.keys(aliases).length > 0 || payload.questionLines.length > 0) {
      console.log('');
    }
  }

  // #305 L42/L44: what a merge left, after the banner (#212) and before the entries.
  if (problems.length > 0) {
    for (const p of problems) console.log(options.plain ? `warning: ${p.message}` : color.yellow(`warning: ${p.message}`));
    console.log('');
  }

  for (const line of contextLines(payload, meta, !options.plain)) {
    if (options.plain) {
      console.log(`${line.key}: ${line.text}${line.ageTag}${line.replyTag}`);
    } else {
      console.log(`${color.cyan(line.key)}: ${indentValue(line.text)}${line.ageTag ? color.yellow(line.ageTag) : ''}${line.replyTag ? color.gray(line.replyTag) : ''}`);
    }
  }

  if (Object.keys(aliases).length > 0) {
    console.log('');
    if (!options.plain) {
      console.log(color.bold('Aliases:'));
    } else {
      console.log('Aliases:');
    }
    // #305 F83: a name holding a control character spelled `$'…'`, --plain
    // included: raw, it printed lines and terminal escapes of its own.
    for (const [a, t] of Object.entries(aliases)) {
      if (options.plain) {
        console.log(`  ${spelledName(a)} -> ${spelledName(t)}`);
      } else {
        console.log(`  ${color.green(spelledName(a))} ${color.gray('->')} ${color.yellow(spelledName(t))}`);
      }
    }
  }

  // Open questions (#226): after the aliases, before the notices. What came
  // before ends in a blank line unless it was entries or aliases.
  if (payload.questionLines.length > 0) {
    if (payload.order.length > 0 || Object.keys(aliases).length > 0) console.log('');
    const [header, ...rest] = payload.questionLines;
    console.log(options.plain ? header : color.bold(header));
    for (const line of rest) console.log(line);
  }

  // Notices — demoted, trimmed, pathological — after the entries so the
  // handoff leads; JSON mode carries them in warnings[] (#100, #212).
  if (notices.length > 0) {
    console.log('');
    for (const n of notices) {
      console.log(options.plain ? n : color.yellow(n));
    }
  }

  // #305 F75: a page the budget emptied still names the handoff thread with no post (F55).
  const thread = nothingListed ? handoffThreadLine(scope, hints) : undefined;
  if (thread !== undefined) {
    console.log('');
    console.log(options.plain ? thread : color.gray(thread));
  }

  const footer = formatContextFooter(payload, hints);
  if (footer) {
    console.log('');
    console.log(options.plain ? footer : color.gray(footer));
  }
}
