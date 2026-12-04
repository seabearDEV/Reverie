/**
 * What every git command Reverie starts is given, so that a repository's own
 * config can never make git start a program (#305 L68). The store sits in a
 * repository someone else may have written: a cloned one, an archive, a
 * shared checkout. No imports: trackedKeys.ts, gitIndex.ts and committer.ts
 * each keep their own copy of the spawn helpers (suites mock them apart).
 *
 * - `core.fsmonitor=false`: the hook names a program for git to start.
 * - `safe.bareRepository=explicit`: git never takes a directory it finds on
 *   its way up from the store (the store itself, if it holds HEAD, objects
 *   and refs) for a bare repository, with a config of its own.
 * - `GIT_NO_LAZY_FETCH=1` (git 2.44 and later): an object the index names
 *   and the repository lacks is not fetched from a promisor remote. A fetch
 *   starts that remote's transport, which the config names
 *   (`core.sshCommand`, `remote.<name>.uploadpack`). `ls-files` reads trees
 *   to expand a sparse index; `cat-file blob` reads a stage's blob.
 * - `GIT_ALLOW_PROTOCOL=none`: every transport is refused (git 2.6.1 and
 *   later), which also stops the `git fetch` a lazy fetch starts, for git
 *   before 2.44, which knows no `GIT_NO_LAZY_FETCH`. The commands Reverie
 *   runs never need a transport.
 */

/** Options for every git command, before its subcommand. */
export const GIT_SAFE_CONFIG: readonly string[] = ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit'];

/** `env`, with what keeps git from fetching. */
export function gitSafeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
}
