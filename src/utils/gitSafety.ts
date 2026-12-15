/**
 * What every git command Reverie starts is given, so that a repository's own
 * config can never make git start a program (#305 L68). The store sits in a
 * repository someone else may have written: a cloned one, an archive, a
 * shared checkout. No imports of the project's own: trackedKeys.ts,
 * gitIndex.ts and committer.ts each keep their own copy of the spawn helpers
 * (suites mock them apart).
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
 * - `headOnTheWayUp`: a git older than 2.38 does not know
 *   `safe.bareRepository`, so where such a directory would be found git is
 *   not started at all (#305 F153).
 */
import fs from 'fs';
import path from 'path';

/** Options for every git command, before its subcommand. */
export const GIT_SAFE_CONFIG: readonly string[] = ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit'];

/** `env`, with what keeps git from fetching. */
export function gitSafeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
}

/**
 * #305 F153: whether a directory git passes on its way up from `dir` holds a
 * `HEAD`. Asked before git is started; with one in the way git is not asked.
 *
 * Started in a directory, git looks in it and then in each directory above
 * it: first for a `.git`, then whether the directory is a repository itself
 * (`HEAD`, with `objects/` and `refs/` beside it, or in the directory a
 * `commondir` file names). `safe.bareRepository=explicit` makes git refuse
 * one of the second kind. A git older than 2.38 does not know the setting
 * and takes it, with its index and its config, and a merged branch can put
 * those files in the store or in a directory above it: the index then named
 * the sides `resolve` merged a conflicted confirmation list from, and
 * flagged entries ran unasked. Not tried on a git that old: a stand-in that
 * drops the setting showed it.
 *
 * Every such shape has a `HEAD`, so that one name is asked for, by lstat:
 * whatever is at it, under any spelling this disk opens for it, as git
 * would find it. More than git needs (a `HEAD` alone is no repository), and
 * then git is not asked where a current one would have answered. Walked on
 * the real path, where git started with `-C` finds itself, up to and not
 * including the directory that holds `.git`, which git looks at before that
 * directory's own `HEAD`; to the root when no directory holds one.
 */
export function headOnTheWayUp(dir: string): boolean {
  return headPathOnTheWayUp(dir) !== undefined;
}

/** headOnTheWayUp's `HEAD`, by its path, for a message that names it; undefined when there is none. */
export function headPathOnTheWayUp(dir: string): string | undefined {
  let start: string;
  try {
    start = fs.realpathSync(dir);
  } catch {
    start = path.resolve(dir);
  }
  for (let d = start; ; d = path.dirname(d)) {
    if (stopsGit(path.join(d, '.git'))) return undefined;
    const head = path.join(d, 'HEAD');
    try {
      fs.lstatSync(head);
      return head;
    } catch { /* none here */ }
    if (path.dirname(d) === d) return undefined;
  }
}

/**
 * Whether git stops at this `.git` and never looks at the `HEAD` beside it:
 * a regular file (git reads it, or fails on it), or a directory with a
 * `HEAD` of its own. A directory without one is no repository to git, which
 * then takes the directory that holds it for one, as shown with the stand-in
 * for an empty `.git`. git tracks no path named `.git`, so a merge brings
 * none; whether git takes every `.git` directory that has a `HEAD` is not
 * checked here.
 */
function stopsGit(dotGit: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return false;
  }
  if (st.isFile()) return true;
  return st.isDirectory() && fs.existsSync(path.join(dotGit, 'HEAD'));
}
