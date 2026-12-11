/**
 * Compaction (#227, forum slice 9; design docs/design-189-forum-threads.md):
 * a post's settled replies are folded into it, so a reader never walks a
 * thread to learn what is true now.
 *
 * - `set <key> <value> --fold` (MCP `fold: true`) writes the post and deletes
 *   the key's replies in the store it writes (O7): the new value is meant to
 *   take in what they said. storage.ts decides the files under the store lock
 *   and removes them after the write; this module refuses a fold before the
 *   value lands and words what happened, for both surfaces.
 * - A thread is due for a fold at five replies, or at any `changed` reply on
 *   a pinned post (isFoldDue, utils/replies.ts). The front page tags it,
 *   `get` says so under the thread (foldDueNote), and `stale` lists the
 *   threads due (dueThreads).
 * - Superseded replies retire on their own when the new one is written: a
 *   writer's older handoff notes, and older `verified` replies (reply.ts).
 */
import path from 'path';
import { type Scope, loadEntries } from './store';
import { resolveScopeForWrite } from './projectResolution';
import { ReplyRefusal, isHandoffKey, threadTwinRefusal } from './reply';
import { HANDOFF_KEY } from './utils/handoff';
import { quotedName, storedSpellingOf } from './utils/keyCollision';
import { FOLD_DUE_REPLIES, foldReplyKey, isFoldDue, repliesPhrase, type CascadeOutcome, type Reply } from './utils/replies';
import { displayPath, getAnyCommand, setAnyCommand, setCommand } from './utils/unreadable';
import { projectStoreInUse } from './utils/paths';
import { queryAuditLog } from './utils/audit';
import { threadSummariesOf } from './utils/replyIndexes';
import { entryStoreOf, getValue, getValueWithStore } from './storage';
import { debug } from './utils/debug';
import { PINNED_CONFIG_KEY, resolvePinnedNamespaces, threadLookup } from './commands/context';

// ── The fold ──────────────────────────────────────────────────────────

/**
 * Why `set <key> … --fold` cannot fold, or undefined when it can: asked
 * before the value is written, so a refusal writes nothing. Not the handoff
 * key (owner decision 2026-12-02): its notes retire per writer, and a fold
 * would delete other writers' current handoffs. Not a global-only entry with
 * replies, written to the project store (the default scope inside a project,
 * or the project scope named, owner 2026-12-02 on review R4): the front page
 * shows that thread, but the write would make a project entry over the
 * global one and fold nothing, leaving the replies behind it. Not a key whose thread
 * another stored key shares (case or Unicode form, as `reply` refuses it):
 * the fold would take that post's replies too. A project that cannot be
 * resolved throws, as the write would.
 */
export function foldRefusal(key: string, scope: Scope | undefined): ReplyRefusal | undefined {
  if (isHandoffKey(key)) {
    return new ReplyRefusal(`'${HANDOFF_KEY}' takes no fold: each writer's new handoff note already removes their older ones, `
      + 'and a fold would delete the other writers\' current notes.', 'INVALID_INPUT');
  }
  const id = resolveScopeForWrite(scope);
  if (id === 'project') {
    // Where a read finds the entry: a named project scope would only look in the project store.
    const found = getValueWithStore(key, scope === 'project' ? undefined : scope);
    const thread = found?.store === 'global' ? threadSummariesOf('global').get(foldReplyKey(key)) : undefined;
    if (thread) {
      return new ReplyRefusal(`'${key}' is only in the global store, with its thread (${repliesPhrase(thread.count)}): `
        + 'this write would make a project entry over it and fold nothing. Fold it in the global scope (CLI -G, MCP scope "global").', 'INVALID_INPUT');
    }
  }
  loadEntries(id);   // threadTwinRefusal asks the store's last scan
  return threadTwinRefusal(id, storedSpellingOf(id, key) ?? key);
}

/**
 * What `set --fold` says once the post is written: how many replies it
 * folded, and of how many when some could not be removed (each is named in a
 * warning, foldLeftNote).
 */
export function foldedLine(key: string, folded: CascadeOutcome): string {
  const left = folded.left.length;
  if (left > 0) return `Folded ${folded.done} of ${repliesPhrase(folded.done + left)} into '${key}'.`;
  return folded.done > 0 ? `Folded ${repliesPhrase(folded.done)} into '${key}'.` : `No replies to fold on '${key}'.`;
}

/**
 * What `set --fold` says about a reply it could not remove. The post stands;
 * the reply is still in the thread, where `get` shows it.
 */
export function foldLeftNote(left: { path: string; reason: string }): string {
  return `${displayPath(left.path)} was left: ${left.reason}. The post was written; this reply is still in its thread.`;
}

// ── Threads due ───────────────────────────────────────────────────────

/**
 * The pinned prefixes a front page in `scope` uses: from the store entry
 * `system.bootstrap.pinned` as a read finds it, else the defaults. Never
 * fails: a value that cannot be read gives the defaults.
 */
function pinnedPrefixesOf(scope: Scope | undefined): string[] {
  try {
    const v = getValue(PINNED_CONFIG_KEY, scope);
    return resolvePinnedNamespaces(typeof v === 'string' ? { [PINNED_CONFIG_KEY]: v } : {}).prefixes;
  } catch {
    return resolvePinnedNamespaces({}).prefixes;
  }
}

/**
 * Whether the thread a `get` shows is due for a fold (isFoldDue), counted
 * from the replies it read. The pinned set is asked only when it decides:
 * a thread with `changed` replies and fewer than FOLD_DUE_REPLIES.
 */
export function threadFoldDue(key: string, replies: readonly Pick<Reply, 'type'>[], scope: Scope | undefined): boolean {
  if (replies.length === 0) return false;
  const t = { count: replies.length, changed: replies.filter(r => r.type === 'changed').length };
  const pinnedDecides = t.count < FOLD_DUE_REPLIES && t.changed > 0;
  return isFoldDue(key, t, pinnedDecides ? pinnedPrefixesOf(scope) : []);
}

/**
 * The line `get` prints under a thread due for a fold: what to do, with the
 * command. A post in the global store always names the global scope: inside
 * a project a default-scope write goes to the project's store (foldRefusal
 * refuses it), and outside one it is refused (#99) (review of #331, R2).
 * For MCP too the call names the key and `exact` (#305 F149). The key is
 * what the name was read as, an alias's target after a read through one, and
 * a write of it without `exact` goes through an alias of that name to
 * another entry.
 */
export function foldDueNote(key: string, store: 'project' | 'global', surface: 'cli' | 'mcp'): string {
  const global = store === 'global';
  const what = 'Due for a fold: rewrite the entry to take in what these replies settled, then ';
  return surface === 'cli'
    // #305 F23: the key as the other hints name one (setCommand): after `--` when it starts with `-`, with --single when it holds `=` (F116).
    ? `${what}\`${setCommand(global ? ' -G' : '', key, ' --fold')}\`.`
    : `${what}reverie_set ${quotedName(key)} with ${global ? 'fold: true, exact: true and scope "global"' : 'fold: true and exact: true'}.`;
}

export interface DueThread {
  key: string;
  /** The store that holds the thread (and its post), as a read finds it. */
  store: 'project' | 'global';
  /** Replies in the thread, by filename (as the front page counts them). */
  replies: number;
  /** `changed` replies among them. */
  changed: number;
  /** The newest reply: when, and by whom. */
  last: { created: number; by: string };
}

/**
 * The read counts of `keys` on this machine (folded key → reads): `get` rows
 * of the audit log in the last 30 days, in this project (none outside one).
 * They only order the list (design: they differ per machine and decide
 * nothing). Empty when the log cannot be read.
 */
export function localReadCounts(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  try {
    const want = new Set(keys.map(foldReplyKey));
    const file = projectStoreInUse();
    const project = file ? path.dirname(file) : undefined;
    for (const row of queryAuditLog({ periodDays: 30, limit: Number.POSITIVE_INFINITY })) {
      if (row.op !== 'read' || row.success === false || row.key === undefined || row.project !== project) continue;
      const k = foldReplyKey(row.key);
      if (want.has(k)) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  } catch (err) {
    debug(`no local read counts: ${String(err)}`);
  }
  return counts;
}

/**
 * The threads due for a fold among the entries in view (`flat`, as `stale`
 * lists them), each from the store that holds its entry as a read finds it
 * (threadLookup). Most read on this machine first, then the longest thread,
 * then by key. The read counts are only asked when there are two to order.
 * Never fails: a lookup that cannot run lists nothing.
 */
export function dueThreads(
  scope: Scope | undefined,
  flat: Record<string, string>,
  readCounts: (keys: readonly string[]) => Map<string, number> = localReadCounts,
): DueThread[] {
  const lookup = threadLookup(scope);
  if (!lookup) return [];
  const pinned = resolvePinnedNamespaces(flat).prefixes;
  const storeOf = entryStoreOf(scope);
  const due: DueThread[] = [];
  for (const key of Object.keys(flat)) {
    const t = lookup(key);
    if (t && isFoldDue(key, t, pinned)) due.push({ key, store: storeOf(key), replies: t.count, changed: t.changed, last: { ...t.last } });
  }
  if (due.length < 2) return due;
  const reads = readCounts(due.map(d => d.key));
  const readsOf = (d: DueThread): number => reads.get(foldReplyKey(d.key)) ?? 0;
  return due.sort((a, b) => readsOf(b) - readsOf(a) || b.replies - a.replies || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** `6 replies` or `2 replies, 2 changed`: what a due thread holds. */
export function dueSummary(d: Pick<DueThread, 'replies' | 'changed'>): string {
  return `${repliesPhrase(d.replies)}${d.changed > 0 ? `, ${d.changed} changed` : ''}`;
}

/** The heading of the list of threads due. */
export function dueHeading(n: number): string {
  return `${n} thread${n === 1 ? '' : 's'} due for a fold:`;
}

/** Whether the list holds threads of both stores: then each global one is marked `[global]`. */
function mixedStores(due: readonly DueThread[]): boolean {
  return due.some(d => d.store === 'global') && due.some(d => d.store === 'project');
}

/** A due thread's line ends ` [global]` when the list holds both stores' threads and this is the global one's. */
export function dueStoreMark(d: DueThread, due: readonly DueThread[]): string {
  return d.store === 'global' && mixedStores(due) ? ' [global]' : '';
}

/**
 * How to fold one of the threads `stale` lists, naming the global scope for
 * a thread in the global store: a default-scope write goes to the project's
 * store inside a project and is refused outside one (review of #331, R2).
 * All global: the commands carry it. Mixed: global threads are marked, and
 * the hint says what to add for them, and that both steps take it (#305
 * F150: with the scope on one alone the read and the write can name two
 * entries).
 */
export function dueFoldHint(due: readonly DueThread[], surface: 'cli' | 'mcp'): string {
  const allGlobal = due.length > 0 && due.every(d => d.store === 'global');
  const mixed = mixedStores(due);
  if (surface === 'cli') {
    const g = allGlobal ? ' -G' : '';
    // --exact on both steps (#341, #305 F133): the recipe reads a listed key
    // and rewrites it, and both have to name that entry. With an alias of
    // the key's name a plain `get` shows the alias's entry; with --exact on
    // the set alone, the set then rewrote the listed one and folded replies
    // the reader never saw.
    return `To fold one: read it with \`${getAnyCommand(g)}\`, rewrite the entry to take in what its replies settled, `
      + `then \`${setAnyCommand(g, due.map(d => d.key), ' --fold')}\`.${mixed ? ' For one marked [global], add -G to both.' : ''}`;
  }
  // exact on both calls, as the commands above (#305 F149).
  return allGlobal
    ? 'To fold one: reverie_get it with exact: true and scope "global", rewrite the entry to take in what its replies settled, then reverie_set it with fold: true, exact: true and scope "global".'
    : `To fold one: reverie_get it with exact: true, rewrite the entry to take in what its replies settled, then reverie_set it with fold: true and exact: true.${mixed ? ' For one marked [global], use scope "global" on both calls.' : ''}`;
}
