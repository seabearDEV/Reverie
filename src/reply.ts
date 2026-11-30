/**
 * The reply verb (#189, forum slice 3; design docs/design-189-forum-threads.md):
 * `rvr reply` and `reverie_reply` share this module, as `rename` and
 * `reverie_rename` share rename.ts. Each surface keeps its own wording; this
 * module decides, and throws a ReplyRefusal (or a StoreUnreadableError, a
 * StoreWriteError, a ProjectResolutionError) when the reply cannot be written.
 *
 * Also here: the removal of an orphaned thread — replies whose post is gone,
 * after a merge or a cascade that failed — which `rm` does when no entry has
 * the key (owner decision 2026-11-30).
 */
import fs from 'fs';
import path from 'path';
import { type Scope, inspectBothStores, loadEntries, type LockedStore } from './store';
import { ensureDataDirectoryExists } from './utils/paths';
import { getValueWithStore } from './storage';
import { resolveScopeForWrite } from './projectResolution';
import { aliasTargetListed } from './alias';
import { loadConfig } from './config';
import { resolveCommitter } from './utils/committer';
import { resolveAgentIdentity } from './utils/agentIdentity';
import { HANDOFF_KEY } from './utils/handoff';
import { storedKeysOf, storedSpellingOf } from './utils/keyCollision';
import { StoreUnreadableError, listUnreadableFiles } from './utils/unreadable';
import { isSystemError, toStoreWriteError } from './utils/storeWriteError';
import {
  REPLIES_DIR, REPLY_KEY_MAX_BYTES, REPLY_TYPES, foldReplyKey, isReplyType, keyTakesReplies,
  removeReplyFiles, repliesGoingWith, writeReply, type CascadeOutcome, type ReplyType,
} from './utils/replies';
import { replyStoreDir } from './utils/replyStoreDirs';

/** The store directory replies go to: the store layer's (replyStoreDir). */
function storeDirOf(id: 'project' | 'global'): string {
  const dir = replyStoreDir(id);
  if (dir === undefined) throw new Error('No store is registered for replies');
  return dir;
}

/** A reply that cannot be written as asked. Nothing was written. */
export class ReplyRefusal extends Error {
  readonly code: 'NOT_FOUND' | 'INVALID_INPUT';

  constructor(message: string, code: 'NOT_FOUND' | 'INVALID_INPUT') {
    super(message);
    this.name = 'ReplyRefusal';
    this.code = code;
  }
}

export interface ReplyRequest {
  /** The entry key, aliases already resolved by the caller. */
  key: string;
  /** The name as written, when an alias may have given `key` (resolveTypedName's `name`). */
  typed?: string | undefined;
  text: string;
  /** Defaults to `note`. */
  type?: string | undefined;
  /** Required on `verified`, refused on any other type. */
  commit?: string | undefined;
}

export interface ReplyOutcome {
  /** The key as the post is stored, which the reply's filename carries. */
  key: string;
  type: ReplyType;
  /** The writer's handle. */
  by: string;
  store: 'project' | 'global';
  /** The reply's filename inside `_replies/`. */
  file: string;
  commit?: string;
  /** Set when the writer could not be told: for the caller to show. */
  warning?: string;
}

/** The keys a store holds, readable or not: an unreadable post still owns its thread. */
function keysHeld(id: 'project' | 'global'): string[] {
  const unreadable = listUnreadableFiles(id).flatMap(f => (f.kind === 'entry' && f.key !== undefined ? [f.key] : []));
  return [...storedKeysOf(id), ...unreadable];
}

/**
 * Write a reply to `req.key`'s thread. The key must name an existing entry —
 * a leaf, not a namespace — and the reply lands in the store that holds it:
 * in the default scope that is the project store, or the global one when the
 * entry is only there, as a read finds it. The one exception is the handoff
 * key, which takes a reply with no post (slice 6 builds on it).
 */
export function replyTo(req: ReplyRequest, scope: Scope | undefined): ReplyOutcome {
  const type = req.type ?? 'note';
  if (!isReplyType(type)) {
    throw new ReplyRefusal(`Invalid reply type: ${JSON.stringify(type)}. Use one of: ${REPLY_TYPES.join(', ')}.`, 'INVALID_INPUT');
  }
  if (typeof req.text !== 'string' || !req.text.trim()) throw new ReplyRefusal('A reply needs text.', 'INVALID_INPUT');
  if (type === 'verified' && (req.commit === undefined || !/^[0-9a-f]{7,64}$/.test(req.commit))) {
    throw new ReplyRefusal('A verified reply names the commit it checked: 7 to 64 lower-case hex digits (--commit, or commit).', 'INVALID_INPUT');
  }
  if (type !== 'verified' && req.commit !== undefined) {
    throw new ReplyRefusal('Only a verified reply names a commit.', 'INVALID_INPUT');
  }

  // Refused where `set` refuses: an unresolved or unused project (#99, #305 L48).
  const writeScope = resolveScopeForWrite(scope);
  const found = getValueWithStore(req.key, scope);
  let store: 'project' | 'global';
  if (found === undefined) {
    if (foldReplyKey(req.key) !== foldReplyKey(HANDOFF_KEY)) {
      throw new ReplyRefusal(`Entry '${req.key}' not found. A reply goes to an existing entry: write the entry first.`, 'NOT_FOUND');
    }
    store = writeScope;
  } else {
    if (typeof found.value !== 'string') {
      throw new ReplyRefusal(`'${req.key}' is a namespace. A reply goes to one entry: name a key under it.`, 'INVALID_INPUT');
    }
    store = found.store;
    // Owner decision 2026-11-30: a project alias — which a cloned
    // repository's `_aliases.json` can hold — does not take a default-scope
    // reply into the global store. `set` through one writes the project
    // store (#284); a reply would land beside the user's global post.
    if (store === 'global' && (scope === undefined || scope === 'auto') && req.typed !== undefined && req.typed !== req.key) {
      let viaProject: string | undefined;
      try {
        viaProject = aliasTargetListed(req.typed, 'project');
      } catch {
        viaProject = undefined;
      }
      if (viaProject !== undefined) {
        throw new ReplyRefusal(`'${req.typed}' is this project's alias for '${req.key}', which is only in the global store, `
          + `and a reply through a project alias does not write the global store. To reply there, name '${req.key}' in the global scope `
          + `(CLI -G, MCP scope "global").`, 'INVALID_INPUT');
      }
    }
  }
  // The store's own scan, not the one-file read above: the spelling and the
  // twin check below ask what it listed.
  loadEntries(store);
  // The key as the store lists it: the filename carries the post's spelling.
  const key = found === undefined ? HANDOFF_KEY : (storedSpellingOf(store, req.key) ?? req.key);
  if (!keyTakesReplies(key)) {
    throw new ReplyRefusal(`'${key}' is too long to take replies: over ${REPLY_KEY_MAX_BYTES} bytes, and a reply's filename must fit in 255.`, 'INVALID_INPUT');
  }
  // Two stored keys that differ only by Unicode normalization (or case, on a
  // disk that keeps both) would share one thread: refused, naming both.
  const folded = foldReplyKey(key);
  const twins = keysHeld(store).filter(k => k !== key && foldReplyKey(k) === folded);
  if (twins.length > 0) {
    throw new ReplyRefusal(`'${key}' and ${twins.map(t => `'${t}'`).join(', ')} are stored as separate entries but would share one thread `
      + `(their keys differ only by case or Unicode form). Rename or remove one of them first.`, 'INVALID_INPUT');
  }

  const dir = storeDirOf(store);
  // A store that has never been written has no directory yet; only the
  // handoff key, which takes a reply with no post, can meet one. Made as a
  // first write makes it (writeReply does not make the store directory).
  if (found === undefined && store === 'global' && !fs.existsSync(dir)) {
    try {
      ensureDataDirectoryExists();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw toStoreWriteError(err, true);   // a read-only data directory: IO, as `set -G` answers
    }
  }
  const committer = resolveCommitter({ dir, configured: loadConfig().committer });
  const agent = resolveAgentIdentity().agent;
  let reply;
  try {
    reply = writeReply(dir, { key, type, text: req.text, by: committer.handle, agent, commit: req.commit });
  } catch (err) {
    if (isSystemError(err)) throw toStoreWriteError(err, true);
    // The store directory gone (ensureRepliesDir's ENOENT): the filesystem's refusal, IO.
    const cause = err instanceof Error ? err.cause : undefined;
    if (isSystemError(cause)) throw toStoreWriteError(cause, true);
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('Refusing to write a reply:')) {
      throw new StoreUnreadableError([{ kind: 'reply', path: path.join(dir, REPLIES_DIR), reason: 'read' }], 'write',
        `Refusing to write a reply to '${key}'`);
    }
    throw new ReplyRefusal(message, 'INVALID_INPUT');
  }
  const outcome: ReplyOutcome = { key, type, by: committer.handle, store, file: reply.name };
  if (reply.commit !== undefined) outcome.commit = reply.commit;
  if (committer.warning !== undefined) outcome.warning = committer.warning;
  return outcome;
}

// ── Orphaned threads ──────────────────────────────────────────────────

/**
 * The keys whose threads stay in a store when nothing is removed: every key
 * it holds, readable or not, and the handoff key, whose notes have no post
 * by design (slice 6) — unless `key`, the one being removed, is that key.
 */
function owners(held: string[], key: string): string[] {
  return foldReplyKey(key) === foldReplyKey(HANDOFF_KEY) ? held : [...held, HANDOFF_KEY];
}

/** Whether the store `id` holds an entry at `key` or under it, readable or not (case and Unicode form aside). */
function holdsUnder(held: readonly string[], key: string): boolean {
  const k = foldReplyKey(key);
  return held.some(h => {
    const f = foldReplyKey(h);
    return f === k || f.startsWith(`${k}.`);
  });
}

/**
 * The replies `rm <key>` removes when the store a removal in `scope` writes
 * holds no entry at the key or under it — though the other store may — an
 * orphaned thread: the threads of the key and of keys under it that no
 * stored key owns. Unlocked: for the prompt and the choice of path. 0 when
 * the store cannot be resolved, or holds an entry there (`rm` removes that,
 * with its thread). Reads nothing more when `_replies/` names no such thread.
 */
export function orphanedRepliesUnder(key: string, scope: Scope | undefined): number {
  try {
    const id = resolveScopeForWrite(scope);
    const dir = storeDirOf(id);
    if (repliesGoingWith(dir, [key], []).length === 0) return 0;
    loadEntries(id);   // keysHeld asks the store's last scan
    const held = keysHeld(id);
    if (holdsUnder(held, key)) return 0;
    return repliesGoingWith(dir, [key], owners(held, key)).length;
  } catch {
    return 0;
  }
}

/**
 * How many replies a removal of `key` in `scope` would take with it, asked
 * before the removal (its prompt): the threads of the key and, unless
 * `exact`, of the keys under it, that no key the store keeps owns. Unlocked;
 * the removal decides again under its lock. 0 when the store cannot be
 * resolved.
 */
export function repliesGoingWithRemoval(key: string, scope: Scope | undefined, exact: boolean): number {
  try {
    const id = resolveScopeForWrite(scope);
    const dir = storeDirOf(id);
    if (repliesGoingWith(dir, [key], [], exact).length === 0) return 0;
    loadEntries(id);
    const held = keysHeld(id);
    const stays = (k: string): boolean => exact ? k !== key : k !== key && !k.startsWith(`${key}.`);
    const kept = held.filter(stays);
    // As the removal decides it (storage.ts threadOwners): the handoff
    // thread stays unless a key the removal takes is the handoff key.
    const handoff = foldReplyKey(HANDOFF_KEY);
    if (!held.some(k => !stays(k) && foldReplyKey(k) === handoff)) kept.push(HANDOFF_KEY);
    return repliesGoingWith(dir, [key], kept, exact).length;
  } catch {
    return 0;
  }
}

/**
 * Remove the orphaned threads `orphanedRepliesUnder` counts. Decided from the
 * store as it stands under its lock, so an entry written since keeps its
 * thread (and an entry at the key or under it means nothing is orphaned
 * there); the files go after.
 */
export function removeOrphanedThreads(key: string, scope: Scope | undefined): CascadeOutcome {
  const id = resolveScopeForWrite(scope);
  const dir = storeDirOf(id);
  const names = inspectBothStores((project: LockedStore | undefined, global: LockedStore) => {
    // No project view: the project store is the global store's directory.
    const store = id === 'project' ? (project ?? global) : global;
    const held = [...store.keys, ...store.unreadable.flatMap(f => (f.kind === 'entry' && f.key !== undefined ? [f.key] : []))];
    if (holdsUnder(held, key)) return [];
    return repliesGoingWith(dir, [key], owners(held, key));
  });
  return removeReplyFiles(dir, names);
}
