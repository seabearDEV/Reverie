/**
 * Where each store's reply threads live (#189): the store directories,
 * registered by store.ts as it loads. A registry, as keyCollision.ts keeps
 * for the stored keys, so the suites that mock that module need no new
 * export, and a mocked store has no threads to touch. No imports: store.ts
 * loads in the middle of utils/replies.ts's own import chain.
 */

let lookup: ((id: 'project' | 'global') => string) | undefined;

export function registerReplyStoreDirs(fn: (id: 'project' | 'global') => string): void {
  lookup = fn;
}

/**
 * The directory of the store `id` names, as the store layer resolves it
 * (paths.ts, with its checks on the project directory): the directory every
 * reply read and write of that store is given. Undefined when no store is
 * registered; a project scope with no project store throws its refusal.
 */
export function replyStoreDir(id: 'project' | 'global'): string | undefined {
  return lookup?.(id);
}
