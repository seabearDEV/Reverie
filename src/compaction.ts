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
import { type Scope, hasProjectStore, loadEntries } from './store';
import { resolveScopeForWrite } from './projectResolution';
import { ReplyRefusal, isHandoffKey, threadTwinRefusal } from './reply';
import { HANDOFF_KEY } from './utils/handoff';
import { storedSpellingOf } from './utils/keyCollision';
import { FOLD_DUE_REPLIES, foldReplyKey, isFoldDue, repliesPhrase, type CascadeOutcome, type Reply } from './utils/replies';
import { getBinaryName } from './utils/binaryName';
import { displayPath } from './utils/unreadable';
import { projectStoreInUse } from './utils/paths';
import { queryAuditLog } from './utils/audit';
import { threadSummariesOf } from './utils/replyIndexes';
import { getValue, getValueWithStore } from './storage';
import { debug } from './utils/debug';
import { PINNED_CONFIG_KEY, resolvePinnedNamespaces, threadLookup } from './commands/context';

// ── The fold ──────────────────────────────────────────────────────────

/**
 * Why `set <key> … --fold` cannot fold, or undefined when it can: asked
 * before the value is written, so a refusal writes nothing. Not the handoff
 * key (owner decision 2026-12-02): its notes retire per writer, and a fold
 * would delete other writers' current handoffs. Not a global-only entry with
 * replies, in the default scope inside a project: the front page shows that
 * thread, but the write would make a project entry over the global one and
 * fold nothing, leaving the replies behind it. Not a key whose thread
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
  if (id === 'project' && scope !== 'project') {
    const found = getValueWithStore(key, scope);
    const thread = found?.store === 'global' ? threadSummariesOf('global').get(foldReplyKey(key)) : undefined;
    if (thread) {
      return new ReplyRefusal(`'${key}' is only in the global store, with its thread (${repliesPhrase(thread.count)}): `
        + 'this write would make a project entry over it and fold nothing. Fold it in the global scope (CLI -G, MCP scope "global").', 'INVALID_INPUT');
    }
  }
  loadEntries(id);   // threadTwinRefusal asks the store's last scan
  return threadTwinRefusal(id, storedSpellingOf(id, key) ?? key);
}

/** What `set --fold` says once the post is written: how many replies it folded. */
export function foldedLine(key: string, folded: CascadeOutcome): string {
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

/** A key as a shell word: bare when it is plain, else single-quoted. */
function shellWord(s: string): string {
  return /^[A-Za-z0-9._:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The line `get` prints under a thread due for a fold: what to do, with the
 * command. Names the global scope when the post is in the global store and a
 * default-scope write would go to the project's (foldRefusal refuses that).
 */
export function foldDueNote(key: string, store: 'project' | 'global', surface: 'cli' | 'mcp'): string {
  const global = store === 'global' && hasProjectStore();
  const what = 'Due for a fold: rewrite the entry to take in what these replies settled, then ';
  return surface === 'cli'
    ? `${what}\`${getBinaryName()} set${global ? ' -G' : ''} ${shellWord(key)} <value> --fold\`.`
    : `${what}reverie_set it with fold: true${global ? ' and scope "global"' : ''}.`;
}

export interface DueThread {
  key: string;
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
  const due: DueThread[] = [];
  for (const key of Object.keys(flat)) {
    const t = lookup(key);
    if (t && isFoldDue(key, t, pinned)) due.push({ key, replies: t.count, changed: t.changed, last: { ...t.last } });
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
