// Cross-session handoff banner (#91).
//
// Agents using Reverie via MCP converged on writing `context.next_session`
// at session end to leave a note for the next session's bootstrap. This
// module formalizes that convention: when the key is present, reverie_context
// renders it as a banner above the regular entries list so it cannot be
// missed, with age labeling to signal whether the handoff is still fresh.
//
// Since #215 step 2 (forum slice 6) a handoff is a `note` reply on the key
// (`rvr reply context.next_session …`): one file per note, so two committers
// never conflict on it. The banner leads with the newest of the post and the
// notes; a writer's next note removes their older ones (reply.ts).

export const HANDOFF_KEY = 'context.next_session';

// Handoff entries are ephemeral by design. Past ~1 week they're probably
// stale relative to current project state — surface that to the reader
// rather than silently trusting a forgotten note.
export const HANDOFF_STALE_DAYS = 7;

/**
 * How many other handoffs the banner lists, one line each, before it counts
 * the rest (owner decision 2026-12-01). The banner is never dropped and
 * leads the bootstrap, so it has to stay short enough for a 2 KB preview
 * (#212): notes by `unknown` are never retired and would otherwise add a
 * line per handoff for 7 days.
 */
export const HANDOFF_EARLIER_MAX = 5;

/**
 * How far after now a handoff may be dated and still lead the banner: clock
 * skew between machines (#305 F48). One dated later leads only when no other
 * can (a note retires only older ones, so it would lead for good), and is
 * shown as dated in the future; a cloned store can ship one.
 */
export const HANDOFF_FUTURE_SKEW_MS = 5 * 60_000;

/** Format an age-in-milliseconds as a short human-readable string. */
export function formatHandoffAge(ageMs: number): string {
  if (ageMs < 60_000) return 'just now';
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/**
 * A handoff note (#215 step 2, O3): a `note` reply on the handoff key, from
 * the one store a view writes them to (handoffStoreOf in reply.ts).
 */
export interface HandoffNote {
  text: string;
  created: number;
  /** The writer's handle. */
  by: string;
  /** #305 F111: `resolve` saved it, the side it did not keep. */
  keptAside?: true | undefined;
}

/** A handoff from the last 7 days that does not lead the banner: one line of it. */
export interface HandoffEarlier {
  from: 'post' | 'note';
  created: number;
  /** A note's writer; a post has none. */
  by?: string | undefined;
  /** Its first line, cut (the caller's gist). */
  gist: string;
  /** Dated more than HANDOFF_FUTURE_SKEW_MS after now (#305 F48). */
  future?: true;
}

export interface HandoffBanner {
  /** Rendered lines ready to emit (no trailing blank line — caller inserts). */
  lines: string[];
  /** True when the handoff crossed the staleness threshold. */
  isStale: boolean;
  /** Age in whole days, or undefined when the entry has no meta timestamp or is dated in the future. */
  ageDays: number | undefined;
  /** The handoff that leads: the post's value, or the newest note's text. */
  value: string;
  /** The one that leads is dated in the future: every handoff is (#305 F48). */
  future?: true;
  /** The writer, when a note leads; undefined when the post does. */
  by: string | undefined;
  /** The other handoffs from the last 7 days, newest first, then those dated in the future, nearest first; at most HANDOFF_EARLIER_MAX. */
  earlier: HandoffEarlier[];
  /** How many more of them the banner counts and does not list. */
  earlierMore: number;
  /**
   * Whether the banner shows the post: it leads, or it is one of the earlier
   * lines. When it does not (it lost to a note and is older than 7 days, or
   * has no timestamp, or is past the cap), the post stays on the front page
   * as an ordinary entry line, so nothing in the store is hidden (#188).
   */
  showsPost: boolean;
}

export interface HandoffBannerOptions {
  /** The handoff notes, in any order. */
  notes?: readonly HandoffNote[] | undefined;
  /** One line of a handoff that does not lead, the post's or a note's. Defaults to its first line. */
  gist?: ((text: string, from: 'post' | 'note') => string) | undefined;
  /**
   * #305 F115: a line of the post as the banner prints it when it leads: a
   * text page spells one holding a terminal control. A note's lines are a
   * reply's, as they are. Defaults to the line as it is.
   */
  postLine?: ((line: string) => string) | undefined;
  /**
   * The leading handoff's text as the banner shows it, in its lines and
   * `value` (#305 F58, F82: ciphertext masked). Defaults to the text as
   * stored. A handoff that does not lead is `gist`'s, from the stored text.
   */
  show?: ((text: string) => string) | undefined;
  /** How to open the whole thread, e.g. `rvr get context.next_session`. */
  getHint?: string | undefined;
  /**
   * The key the post is stored under, when another case of HANDOFF_KEY
   * (`CONTEXT.NEXT_SESSION`, #305 F56): its thread is the handoff thread, as
   * replies fold case. The caller resolves it (handoffPostKey in context.ts:
   * this module cannot import foldReplyKey). Defaults to HANDOFF_KEY.
   */
  postKey?: string | undefined;
  /**
   * #305 F54: a post's carriage return breaks a line, as a note's does: a
   * text page (indentValue). -p prints the post's lines as stored.
   */
  breakAtCr?: boolean | undefined;
}

interface Candidate {
  from: 'post' | 'note';
  text: string;
  created: number | undefined;
  by?: string | undefined;
  keptAside?: true | undefined;
}

const DAY_MS = 86_400_000;

/**
 * Build banner lines for the handoff: the newest of the post and the notes
 * leads in full (#215 step 2, O3), and the others from the last 7 days follow
 * as one line each, newest first: at most HANDOFF_EARLIER_MAX, then a line
 * counting the rest. A post with no meta timestamp loses to any note and,
 * having no age, is not listed; a note wins a tie with the post. One dated
 * more than HANDOFF_FUTURE_SKEW_MS after `now` leads only when every one is
 * (#305 F48): then the nearest leads, dated in the future. Otherwise it is an
 * earlier line, dated in the future, after the dated ones. A note `resolve`
 * saved (keptAside, #305 F111) leads only when no other handoff can; else it
 * is an earlier line, at its own date.
 *
 * Returns undefined when there is neither a post nor a note, so callers can
 * skip the banner block entirely. A post alone renders as it always has.
 * When the leading post's meta timestamp is missing (legacy entry, or
 * hand-edited store), age labels as "untracked" and `isStale` stays false —
 * we don't know it's stale, only that we don't know its age.
 *
 * Note: `entries` should be the full flat map (pre-tier-filter). The banner
 * must render regardless of requested tier since its whole point is to be
 * impossible to miss on session bootstrap.
 */
export function buildHandoffBanner(
  entries: Record<string, string>,
  meta: Record<string, number>,
  now: number = Date.now(),
  opts: HandoffBannerOptions = {},
): HandoffBanner | undefined {
  // Object.hasOwn: the map is a plain object (context.prototypeKeys).
  const postKey = opts.postKey ?? HANDOFF_KEY;
  const post: Candidate | undefined = Object.hasOwn(entries, postKey)
    ? { from: 'post', text: entries[postKey], created: Object.hasOwn(meta, postKey) ? meta[postKey] : undefined }
    : undefined;
  // Oldest first (a stable sort keeps the caller's order for equal times), so the newest is last.
  const notes: Candidate[] = [...(opts.notes ?? [])]
    .sort((a, b) => a.created - b.created)
    .map(n => ({ from: 'note', text: n.text, created: n.created, by: n.by, ...(n.keptAside === true && { keptAside: true as const }) }));
  // #305 F48: one dated past the skew allowance never leads.
  const future = (c: Candidate): boolean => c.created !== undefined && c.created - now > HANDOFF_FUTURE_SKEW_MS;
  const leadOf = (among: Candidate[]): Candidate | undefined => {
    const newestNote = among.filter(n => !future(n)).at(-1);
    const leadPost = post !== undefined && !future(post) ? post : undefined;
    // When every one is dated in the future, the nearest leads (a note wins a tie).
    const nearestFuture = [...among, ...(post ? [post] : [])].filter(future)
      .reduce<Candidate | undefined>((a, c) => a === undefined || c.created! < a.created! ? c : a, undefined);
    return (newestNote === undefined || (leadPost?.created !== undefined && newestNote.created !== undefined && leadPost.created > newestNote.created)
      ? leadPost
      : newestNote) ?? nearestFuture;
  };
  // #305 F111: a note `resolve` saved, the side it did not keep, leads only
  // when nothing else can; dated at that side's own time, it would otherwise
  // lead over the side kept whenever it was the newer.
  const lead = leadOf(notes.filter(n => n.keptAside !== true)) ?? leadOf(notes);
  if (lead === undefined) return undefined;
  const leadFuture = future(lead);

  const ts = leadFuture ? undefined : lead.created;
  const ageMs = ts !== undefined ? now - ts : undefined;
  const ageDays = ageMs !== undefined ? Math.floor(ageMs / DAY_MS) : undefined;
  const isStale = ageDays !== undefined && ageDays >= HANDOFF_STALE_DAYS;

  const ageTag = leadFuture ? 'dated in the future' : ageMs !== undefined ? formatHandoffAge(ageMs) : 'untracked';
  const staleMarker = isStale ? ` [likely stale — ${ageDays}d]` : '';
  const by = lead.from === 'note' ? lead.by : undefined;
  const header = `→ Handoff from previous session (${ageTag}${by !== undefined ? `, by ${by}` : ''})${staleMarker}:`;

  // Indent each line of the value so the banner visually groups. Multi-line
  // handoffs are common — agents write paragraphs, not one-liners. A note's
  // carriage return breaks a line, as in a thread (threadView.ts): on a
  // terminal it would put what follows at the start of the line. So does a
  // post's on a text page (#305 F54).
  const leadText = (opts.show ?? (t => t))(lead.text);
  const line = lead.from === 'post' && opts.postLine !== undefined ? opts.postLine : (l: string) => l;
  const leadLines = [header, ...(lead.from === 'note' || opts.breakAtCr === true ? leadText.split(/\r\n|\r|\n/) : leadText.split('\n')).map(l => `  ${line(l)}`)];

  const gist = opts.gist ?? ((t: string) => t.trim().split('\n')[0]);
  const others: HandoffEarlier[] = [...(post ? [post] : []), ...notes]
    .filter((c): c is Candidate & { created: number } => c !== lead && c.created !== undefined
      && Math.floor((now - c.created) / DAY_MS) < HANDOFF_STALE_DAYS)
    // Newest first; those dated in the future after them, nearest first (#305 F48).
    .sort((a, b) => Number(future(a)) - Number(future(b)) || (future(a) ? a.created - b.created : b.created - a.created))
    .map(c => ({
      from: c.from, created: c.created, ...(c.by !== undefined && { by: c.by }), gist: gist(c.text.replace(/\r\n?/g, '\n'), c.from),
      ...(future(c) && { future: true as const }),
    }));
  const earlier = others.slice(0, HANDOFF_EARLIER_MAX);
  const earlierMore = others.length - earlier.length;
  const earlierLines = earlier.length === 0 ? [] : [
    `  Earlier, last ${HANDOFF_STALE_DAYS} days${opts.getHint ? ` (${opts.getHint})` : ''}:`,
    ...earlier.map(e => `  - ${e.future ? 'dated in the future' : formatHandoffAge(now - e.created)}${e.by !== undefined ? ` by ${e.by}` : ', the post'}: ${e.gist}`),
    ...(earlierMore > 0 ? [`  … and ${earlierMore} more`] : []),
  ];

  return {
    lines: [...leadLines, ...earlierLines],
    isStale,
    ageDays,
    value: leadText,
    by,
    ...(leadFuture && { future: true as const }),
    earlier,
    earlierMore,
    showsPost: post !== undefined && (lead === post || earlier.some(e => e.from === 'post')),
  };
}
