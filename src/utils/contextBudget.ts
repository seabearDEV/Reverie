// reverie_context size-budget (#100, #188, #211). When the projected response
// exceeds the configured byte budget AND tier !== 'full': first demote pinned
// namespaces from full values to index lines (#188, nothing lost), then
// narrow every index line's gist one rung at a time (#211, every key still
// visible), and only then drop entries by priority (files.* → arch.* → large
// context.*) until under budget. Never dropped: project.*, conventions.*,
// commands.*, deps.*, context.next_session.

import { HANDOFF_KEY } from './handoff';
import { spelledName } from './keyCollision';

const NEVER_SHED_PREFIXES = ['project.', 'conventions.', 'commands.', 'deps.'];

// Priority-ordered shed list. Each entry names a label (for the notice),
// a predicate (which keys it covers), and a sort hint (for "largest first"
// within the namespace).
interface ShedRule {
  label: string;
  matches: (k: string, v: string) => boolean;
  largestFirst: boolean;
}

const SHED_ORDER: ShedRule[] = [
  {
    label: 'files.*',
    matches: (k) => k.startsWith('files.'),
    largestFirst: false,
  },
  {
    label: 'arch.*',
    matches: (k) => k.startsWith('arch.'),
    largestFirst: false,
  },
  {
    label: 'context.*',
    matches: (k) => k.startsWith('context.') && k !== HANDOFF_KEY,
    largestFirst: true,
  },
];

export interface ShedSegment {
  label: string;
  keys: string[];
  bytes: number;
}

export interface ShedDecision {
  kept: Record<string, string>;
  segments: ShedSegment[];
  pathologicalOverflow: boolean;
}

/**
 * Compute the byte cost of rendering a single entry as a `${k}: ${v}${ageTag}\n`
 * line. Caller passes a function to look up the age tag because staleness
 * metadata lives outside this module. `ageTag` is the whole suffix the line
 * renders with: the age tag, then the reply tag (#189 slice 5).
 */
export function entryRenderBytes(k: string, v: string, ageTag: string): number {
  // Use Buffer.byteLength to correctly count UTF-8 bytes (not UTF-16 code
  // units), so the budget is accurate for non-ASCII keys/values/age tags.
  return Buffer.byteLength(`${spelledName(k)}: ${v}${ageTag}\n`, 'utf8');
}

/**
 * Drop entries by priority until the total fits within the budget.
 *
 * Inputs:
 *  - `entries`: tier-filtered entry map (already excludes arch.* on standard,
 *    everything-but-essential on essential; full bypasses this function entirely)
 *  - `ageTag`: function from key → staleness suffix used for sizing
 *  - `fixedOverheadBytes`: cost of headers/banners/aliases/footer (non-sheddable)
 *  - `budgetBytes`: cap from config.bootstrap_max_response_bytes
 *
 * Returns the kept entries plus a summary of what was shed. `segments` is
 * empty when no shedding occurred. `pathologicalOverflow` is true when even
 * after shedding all sheddable namespaces the response still exceeds budget
 * (means the never-shed namespaces alone exceed the budget).
 */
export function shedToFitBudget(
  entries: Record<string, string>,
  ageTag: (k: string) => string,
  fixedOverheadBytes: number,
  budgetBytes: number,
  /** The key the page reads the handoff post from (handoffPostKey, #305 F76): never shed under any spelling. */
  postKey: string = HANDOFF_KEY,
): ShedDecision {
  const kept: Record<string, string> = { ...entries };

  let projected = fixedOverheadBytes;
  for (const [k, v] of Object.entries(kept)) {
    projected += entryRenderBytes(k, v, ageTag(k));
  }

  if (projected <= budgetBytes) {
    return { kept, segments: [], pathologicalOverflow: false };
  }

  const segments: ShedSegment[] = [];

  for (const rule of SHED_ORDER) {
    if (projected <= budgetBytes) break;

    const candidates = Object.entries(kept)
      .filter(([k, v]) => rule.matches(k, v) && k !== postKey && !NEVER_SHED_PREFIXES.some(p => k.startsWith(p)));

    if (candidates.length === 0) continue;

    if (rule.largestFirst) {
      candidates.sort(([ka, va], [kb, vb]) =>
        entryRenderBytes(kb, vb, ageTag(kb)) - entryRenderBytes(ka, va, ageTag(ka))
      );
    }

    const segment: ShedSegment = { label: rule.label, keys: [], bytes: 0 };
    for (const [k, v] of candidates) {
      if (projected <= budgetBytes) break;
      const cost = entryRenderBytes(k, v, ageTag(k));
      delete kept[k];
      segment.keys.push(k);
      segment.bytes += cost;
      projected -= cost;
    }
    if (segment.keys.length > 0) {
      segments.push(segment);
    }
  }

  return {
    kept,
    segments,
    pathologicalOverflow: projected > budgetBytes,
  };
}

/**
 * Format the shed segments into a one-line notice for the response. Returns
 * empty string if nothing was shed.
 *
 *   "[trimmed: files.* (12 entries, 8.2K), arch.* (5 entries, 2.1K) —
 *    fetch via reverie_get <key> or reverie_context tier:\"full\"]"
 */
export function formatShedNotice(
  segments: ShedSegment[],
  getHint = 'reverie_get <key>',
  fullHint = 'reverie_context tier:"full"',
): string {
  if (segments.length === 0) return '';
  const parts = segments.map(s => `${s.label} (${s.keys.length} ${s.keys.length === 1 ? 'entry' : 'entries'}, ${formatBytes(s.bytes)})`);
  return `[trimmed: ${parts.join(', ')} — fetch via ${getHint} or ${fullHint}]`;
}

/**
 * Notice for the pathological case where even after shedding every
 * sheddable namespace the response still exceeds the budget. Surfaces
 * the situation explicitly rather than silently truncating a never-shed
 * namespace (per #100 design pathological-case requirement).
 *
 * `left`: what is still on the page after shedding, one `ns.*` (or a key
 * with no namespace) each, in page order, to audit (#305 F89, owner
 * 2026-12-04): none leaves `context.next_session` alone. A page left with
 * only the never-shed namespaces names those it holds, not all four.
 */
export function pathologicalOverflowNotice(page: string, configSet: string, left: readonly string[]): string {
  const audit = left.length === 0 ? 'context.next_session'
    : `${left.join(', ')}${left.length > 1 ? ',' : ''} and context.next_session`;
  return `[warning: ${page} still exceeds budget after shedding all sheddable namespaces. ` +
    `Increase bootstrap_max_response_bytes (${configSet}) or audit ${audit} for over-long entries.]`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  return `${(n / 1024).toFixed(1)}K`;
}

// ── Index lines (#188) ─────────────────────────────────────────────────
// Standard tier renders every unpinned entry as one line: the key, a gist
// of the value (its first line, cut at a word boundary), a marker with the
// bytes an agent gets by opening the entry, and the usual age tag. The
// gist is the author's own headline — no generation; the key is already
// the title and lint --seed-quality polices the first sentence.

/** Default cap for the gist, in characters. Config key bootstrap_gist_chars. */
export const DEFAULT_BOOTSTRAP_GIST_CHARS = 160;

export interface GistResult {
  gist: string;
  truncated: boolean;
}

/**
 * First line of `value`, cut at the last whitespace within `cap` characters.
 * A single-line value that fits is returned untouched (so short entries
 * render exactly as they always have). Falls back to a hard cut when the
 * first half of the line has no whitespace (URLs, hashes).
 */
export function gistOf(value: string, cap: number): GistResult {
  if (!value.includes('\n') && value.length <= cap) return { gist: value, truncated: false };
  const trimmed = value.trim();
  const nl = trimmed.indexOf('\n');
  const line = (nl === -1 ? trimmed : trimmed.slice(0, nl)).trimEnd();
  if (line.length <= cap) return { gist: line, truncated: line !== trimmed };
  const head = line.slice(0, cap);
  let cut = head.search(/\s\S*$/);
  if (cut < cap / 2) cut = cap;
  return { gist: head.slice(0, cut).trimEnd(), truncated: true };
}

export interface IndexEntry {
  gist: string;
  /** Full value size in bytes — what opening the entry costs. */
  bytes: number;
  truncated: boolean;
}

export function indexEntryOf(value: string, cap: number): IndexEntry {
  const { gist, truncated } = gistOf(value, cap);
  return { gist, truncated, bytes: Buffer.byteLength(value, 'utf8') };
}

/** Display text for an index line (everything after `key: `, before the age tag). */
/**
 * An index line's text: the gist, and what it leaves out. `shown` is how the
 * page prints the gist (#305 F115: a text page spells a line holding a
 * terminal control), applied before the `… [+NB]` that follows it; the bytes
 * left out are counted from the gist as stored.
 */
export function formatIndexText(ix: IndexEntry, shown: (gist: string) => string = gist => gist): string {
  if (!ix.truncated) return shown(ix.gist);
  const remaining = Math.max(0, ix.bytes - Buffer.byteLength(ix.gist, 'utf8'));
  return `${shown(ix.gist)}… [+${formatBytes(remaining)}]`;
}

export function namespaceOf(key: string): string {
  const dot = key.indexOf('.');
  return dot === -1 ? key : key.slice(0, dot);
}

// ── Demotion (#188, budget step 1) ─────────────────────────────────────
// Before the #100 drop order runs, whole pinned namespaces fall back from
// full values to index lines, largest rendered namespace first. Nothing is
// lost — the agent still sees every key — so this always runs ahead of
// dropping, and the pathological "never-shed alone exceeds budget" case
// becomes unreachable for any realistic store.

export interface DemoteSegment {
  label: string;
  keys: string[];
  bytesBefore: number;
  bytesAfter: number;
}

export interface DemoteDecision {
  /** Display map with demoted keys replaced by their index text. */
  display: Record<string, string>;
  demotedKeys: string[];
  segments: DemoteSegment[];
}

export function demoteToFitBudget(
  display: Record<string, string>,
  fullKeys: Iterable<string>,
  indexText: (k: string) => string,
  ageTag: (k: string) => string,
  fixedOverheadBytes: number,
  budgetBytes: number,
  /** As shedToFitBudget's: the handoff post is never demoted under any spelling (#305 F76). */
  postKey: string = HANDOFF_KEY,
): DemoteDecision {
  const next: Record<string, string> = { ...display };
  let projected = fixedOverheadBytes;
  for (const [k, v] of Object.entries(next)) projected += entryRenderBytes(k, v, ageTag(k));
  if (projected <= budgetBytes) return { display: next, demotedKeys: [], segments: [] };

  const byNs = new Map<string, string[]>();
  for (const k of fullKeys) {
    if (k === HANDOFF_KEY || k === postKey || !(k in next)) continue;
    const ns = namespaceOf(k);
    const list = byNs.get(ns) ?? [];
    list.push(k);
    byNs.set(ns, list);
  }
  const groups = [...byNs.entries()]
    .map(([ns, keys]) => ({
      ns,
      keys,
      bytes: keys.reduce((sum, k) => sum + entryRenderBytes(k, next[k], ageTag(k)), 0),
    }))
    .sort((a, b) => b.bytes - a.bytes);

  const demotedKeys: string[] = [];
  const segments: DemoteSegment[] = [];
  for (const g of groups) {
    if (projected <= budgetBytes) break;
    // Skip namespaces whose entries already fit on one line — demoting
    // them saves nothing and would only add a misleading notice.
    const texts = g.keys.map(k => indexText(k));
    const after = g.keys.reduce((sum, k, i) => sum + entryRenderBytes(k, texts[i], ageTag(k)), 0);
    if (after >= g.bytes) continue;
    g.keys.forEach((k, i) => {
      next[k] = texts[i];
      demotedKeys.push(k);
    });
    projected += after - g.bytes;
    segments.push({ label: `${g.ns}.*`, keys: g.keys, bytesBefore: g.bytes, bytesAfter: after });
  }
  return { display: next, demotedKeys, segments };
}

/**
 *   "[demoted to index: project.* (21 entries, 21.7K → 4.1K) — open entries
 *    with reverie_get <key>]"
 */
export function formatDemoteNotice(segments: DemoteSegment[], getHint: string): string {
  if (segments.length === 0) return '';
  const parts = segments.map(s =>
    `${s.label} (${s.keys.length} ${s.keys.length === 1 ? 'entry' : 'entries'}, ${formatBytes(s.bytesBefore)} → ${formatBytes(s.bytesAfter)})`);
  return `[demoted to index: ${parts.join(', ')} — open entries with ${getHint}]`;
}

// ── Gist shrink (#211, budget step 2) ──────────────────────────────────
// An index line costs ~225 B at the default 160-char gist, so a 300-entry
// store cannot fit a channel-sized budget at full width and the drop order
// would make most of it invisible again — the failure #188 set out to fix.
// So between demotion and dropping, every index line narrows to one shared
// width, a rung at a time, until the response fits. The configured
// bootstrap_gist_chars is the maximum; only rungs below it apply. The last
// rung keeps the key and the open-cost marker and no gist at all.

/** Widths tried in order, strictly below the configured cap. 0 = keys only. */
export const GIST_SHRINK_RUNGS: readonly number[] = [80, 40, 0];

export interface ShrinkDecision {
  /** Display map with narrowed keys replaced by their shorter index text. */
  display: Record<string, string>;
  /** Index entries that were narrowed — the caller writes these back so the
   *  rendered lines and the JSON index match what was sized here. */
  narrowed: Record<string, IndexEntry>;
  /** Width in effect: `startChars` when nothing was narrowed; 0 = keys only. */
  gistChars: number;
}

export function shrinkIndexToFitBudget(
  display: Record<string, string>,
  indexKeys: Iterable<string>,
  entryAt: (k: string, chars: number) => IndexEntry,
  ageTag: (k: string) => string,
  fixedOverheadBytes: number,
  budgetBytes: number,
  startChars: number,
  /** An index line's text as the page prints it (#305 F54: a text page indents a value's further lines; F115: spells a control). */
  render: (entry: IndexEntry) => string = entry => formatIndexText(entry),
): ShrinkDecision {
  const next: Record<string, string> = { ...display };
  let projected = fixedOverheadBytes;
  for (const [k, v] of Object.entries(next)) projected += entryRenderBytes(k, v, ageTag(k));

  const narrowed: Record<string, IndexEntry> = {};
  let gistChars = startChars;
  const keys = [...indexKeys].filter(k => k in next);

  for (const rung of GIST_SHRINK_RUNGS) {
    if (projected <= budgetBytes) break;
    if (rung >= startChars) continue;
    let changed = false;
    for (const k of keys) {
      const entry = entryAt(k, rung);
      const text = render(entry);
      // Never lengthen a line: a short value rendered whole is cheaper than
      // its own "… [+12B]" marker, and stays whole.
      const saved = Buffer.byteLength(next[k], 'utf8') - Buffer.byteLength(text, 'utf8');
      if (saved <= 0) continue;
      next[k] = text;
      narrowed[k] = entry;
      projected -= saved;
      changed = true;
    }
    if (changed) gistChars = rung;
  }
  return { display: next, narrowed, gistChars };
}
