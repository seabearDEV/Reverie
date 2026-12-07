/**
 * A thread as `get` shows it (#189, forum slice 4; design
 * docs/design-189-forum-threads.md, O2): the post first, as before, then its
 * replies, oldest first. `rvr get` and `reverie_get` share this module; each
 * surface keeps where it prints.
 *
 * - Only a `get` of one entry opens a thread. A listing or a subtree shows
 *   none, and neither does the front page, which carries a count.
 * - The replies are those of the store that holds the entry, as the read
 *   found it: a project entry over a global one does not show the global
 *   post's thread.
 * - Reply text is printed as stored. It is never interpolated, and no escape
 *   in it is interpreted: `run` cannot reach it, and a reference in it
 *   resolves to nothing. Ciphertext is masked (shownReplyText).
 * - A reply file that cannot be read is reported and left out. It never
 *   blocks the post, and the count is of the replies shown.
 */
import { isEncrypted } from './crypto';
import { readThread, repliesPhrase, type Reply } from './replies';
import { replyStoreDir } from './replyStoreDirs';
import { debug } from './debug';
import { shownValueLine } from './wordWrap';
import type { UnreadableFile } from './unreadable';

export interface ThreadView {
  /** The replies that read, oldest first. */
  replies: Reply[];
  /** Reply files of this thread that cannot be read, or `_replies` itself. */
  unreadable: UnreadableFile[];
}

/**
 * The thread of `key` in the store `id`. Never throws, and reads nothing
 * when no store is registered (a store module mocked in a test): a thread
 * that cannot be had must not fail the read of its post.
 */
export function threadFor(id: 'project' | 'global', key: string): ThreadView {
  try {
    const dir = replyStoreDir(id);
    if (dir === undefined) return { replies: [], unreadable: [] };
    const thread = readThread(dir, key);
    return {
      replies: thread.replies,
      unreadable: thread.unreadable.map(u => ({
        kind: 'reply' as const, path: u.path, reason: u.reason, ...(u.key !== undefined && { key: u.key }),
      })),
    };
  } catch (err) {
    debug(`no reply thread for ${key}: ${String(err)}`);
    return { replies: [], unreadable: [] };
  }
}

/**
 * A reply's text as a read shows it (#305 F58): when it is ciphertext (a
 * `resolve` note for an encrypted side not kept), its first line is
 * `[encrypted]`, the placeholder an export writes, and the lines after it,
 * where the note came from, stay. Any other text is shown as stored.
 */
export function shownReplyText(text: string): string {
  if (!isEncrypted(text)) return text;
  const end = text.search(/\r\n|\r|\n/);
  return end === -1 ? '[encrypted]' : `[encrypted]${text.slice(end)}`;
}

/** `2026-08-28 14:03Z`: a reply's time, to the minute, in UTC. */
function replyTime(created: number): string {
  const iso = new Date(created).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
}

/**
 * The lines under a post: `Replies (2):`, then one `- <time> <writer>
 * (<type>[ <commit>]): <text>` per reply. A reply's further lines are
 * indented (an empty one stays empty), so no text in a reply starts a line
 * the way a reply does. A carriage return breaks a line as a newline does:
 * on a terminal it would otherwise put what follows it at the start of the
 * line. A line holding a terminal control is spelled `$'…'`, as a value's
 * is (#305 F117). None when there are no replies.
 */
export function threadLines(replies: readonly Reply[]): string[] {
  if (replies.length === 0) return [];
  const lines = [`Replies (${replies.length}):`];
  for (const r of replies) {
    const [first, ...rest] = shownReplyText(r.text).split(/\r\n|\r|\n/).map(shownValueLine);
    const what = r.commit !== undefined ? `${r.type} ${r.commit}` : r.type;
    lines.push(`- ${replyTime(r.created)} ${r.by} (${what}):${first === '' ? '' : ` ${first}`}`);
    for (const line of rest) lines.push(line === '' ? '' : `  ${line}`);
  }
  return lines;
}

/** One reply in `get --json`'s `result._replies`. */
export interface ReplyJson {
  type: Reply['type'];
  by: string;
  /** ISO time, as `result.replies[key].last` on the front page. */
  created: string;
  text: string;
  agent?: string;
  commit?: string;
  /** #305 F111: `resolve` saved it, the side it did not keep. */
  keptAside?: true;
}

/** `result._replies`: no key can start with `_`, so it never collides with the entry's own. */
export function threadJson(replies: readonly Reply[]): ReplyJson[] {
  return replies.map(r => ({
    type: r.type,
    by: r.by,
    created: new Date(r.created).toISOString(),
    text: shownReplyText(r.text),
    ...(r.agent !== undefined && { agent: r.agent }),
    ...(r.commit !== undefined && { commit: r.commit }),
    ...(r.keptAside === true && { keptAside: true as const }),
  }));
}

/**
 * What `get -p` says on stderr about a thread it does not print: its stdout
 * stays the bare value, which scripts read. Undefined when there are no
 * replies.
 */
export function threadPointer(key: string, replies: readonly Reply[]): string | undefined {
  if (replies.length === 0) return undefined;
  const last = replies[replies.length - 1];
  const has = `${repliesPhrase(replies.length)} (last ${new Date(last.created).toISOString().slice(0, 10)} by ${last.by})`;
  return `note: '${key}' has ${has}, not shown with -p: get it without -p to read ${replies.length === 1 ? 'it' : 'them'}.`;
}
