/**
 * One reply index per store for this process (#189 slice 5). The front page
 * asks for thread summaries on every bootstrap, and a running MCP server
 * keeps the cache between calls: one lstat of `_replies/` when nothing
 * changed. Each index is made on first use, not at load, because store.ts
 * registers the store directories as it loads (replyStoreDirs.ts).
 */
import { createReplyIndex, type ReplyIndex, type ThreadSummary } from './replies';
import { replyStoreDir } from './replyStoreDirs';
import { debug } from './debug';

const indexes = new Map<'project' | 'global', ReplyIndex>();

function indexOf(id: 'project' | 'global'): ReplyIndex {
  let ix = indexes.get(id);
  if (!ix) {
    ix = createReplyIndex(() => {
      const dir = replyStoreDir(id);
      if (dir === undefined) throw new Error('No store is registered for replies');
      return dir;
    });
    indexes.set(id, ix);
  }
  return ix;
}

/**
 * The thread summaries of the store `id`, keyed by foldReplyKey. Empty when
 * there is no such store (no project, or a store module mocked in a test)
 * and when its `_replies/` cannot be read: `get` and `lint` report that, and
 * the front page says nothing of it (design, An unreadable reply file).
 */
export function threadSummariesOf(id: 'project' | 'global'): ReadonlyMap<string, ThreadSummary> {
  try {
    return indexOf(id).summaries();
  } catch (err) {
    debug(`no reply threads for ${id}: ${String(err)}`);
    return new Map();
  }
}
