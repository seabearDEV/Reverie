/**
 * `data reset` / `reverie_reset` of the store sections (#305 L16, owner
 * decisions 2026-11-28): one store write that empties each section it names,
 * files the store cannot read included — the caller's backup holds their
 * bytes. It left them: invalid and conflicted entry files stayed, and a broken
 * alias map or confirmation list was reported reset and kept as it was. A
 * symbolic link in an entry's place goes (the link, never its target); a
 * directory stays, and its path is returned for the caller to name.
 *
 * #189: a reset of the entries takes every reply thread with them, once the
 * store write has committed. The same rules: a file named like a reply goes,
 * readable or not; a link goes as a link, `_replies` itself included; a
 * directory stays and is named.
 */
import { updateAll, type Scope } from '../store';
import { allReplyNames, cascadeNotRun, removeReplyFiles, removeStrayRepliesPath } from './replies';
import { replyStoreDir } from './replyStoreDirs';
import { debug } from './debug';

export type ResetSection = 'entries' | 'aliases' | 'confirm' | 'all';

export interface ResetOutcome {
  /** Paths left in place: directories where a store file belongs. */
  kept: string[];
  /** #189: reply files removed with the entries. */
  replies: number;
  /** #189: reply files left, each with why (a directory named like one, a refusal from the filesystem). */
  repliesLeft: { path: string; reason: string }[];
}

/** The store directory replies are kept in, or undefined (a store module mocked in a test registers none). */
function replyDir(scope: Scope | undefined): string | undefined {
  try {
    return replyStoreDir(scope === 'project' ? 'project' : 'global');
  } catch (err) {
    debug(`no reply directory to reset: ${String(err)}`);
    return undefined;
  }
}

export function resetSections(type: ResetSection, scope?: Scope): ResetOutcome {
  const entries = type === 'entries' || type === 'all';
  const aliases = type === 'aliases' || type === 'all';
  const confirm = type === 'confirm' || type === 'all';
  const kept: string[] = [];
  // Callers pass the store resolveScopeForWrite chose.
  const dir = entries ? replyDir(scope) : undefined;
  let replyNames: string[] = [];
  updateAll(current => {
    kept.length = 0;
    // A store mocked in a test may not report these.
    const stray = current.stray ?? [];
    kept.push(...stray.filter(s => s.directory).map(s => s.path));
    // #305 F66: a link is in both lists, now that the scan reports it.
    const unreadable = [...new Set([
      ...(current.unreadable ?? []).flatMap(f => (f.kind === 'entry' && f.key !== undefined ? [f.key] : [])),
      ...stray.filter(s => !s.directory).map(s => s.key),
    ])];
    replyNames = dir === undefined ? [] : allReplyNames(dir);
    return {
      ...(entries && { entries: {}, removeUnreadable: unreadable }),
      ...(aliases && { aliases: {} }),
      ...(confirm && { confirm: {} }),
      replaceUnreadable: [...(aliases ? ['aliases' as const] : []), ...(confirm ? ['confirm' as const] : [])],
    };
  }, scope);
  let replies = 0;
  const repliesLeft: { path: string; reason: string }[] = [];
  if (dir !== undefined) {
    // Reported, not thrown: the entries are gone, and lint names what is left.
    try {
      removeStrayRepliesPath(dir);
      const outcome = removeReplyFiles(dir, replyNames);
      replies = outcome.done;
      repliesLeft.push(...outcome.left);
    } catch (err) {
      debug(`replies not reset: ${String(err)}`);
      repliesLeft.push(...cascadeNotRun(dir, replyNames, err).left);
    }
  }
  return { kept: entries ? kept : [], replies, repliesLeft };
}
