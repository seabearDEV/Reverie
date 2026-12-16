/**
 * #305 L44 (#301): keys git tracks as two files that this disk keeps as one.
 *
 * Reverie refuses a key that differs only by case from another (#216), but
 * that check sees one machine's store. Two branches can each add one
 * spelling, git merges them cleanly, and on a disk that folds names (default
 * macOS, Windows) the checkout holds one file under both: one side's value,
 * the other's only in git, gone at the next `git add -A`. The store's own
 * scan lists one key there, so the lint that compares keys (findCollidingPairs)
 * sees nothing. Owner decision 2026-11-28: lint and the bootstrap ask git.
 *
 * A pair is two tracked spellings that open the same file on this disk,
 * asked of the filesystem (entryIdentity), so a case pair and a Unicode fold
 * are found alike. One tracked spelling whose file now holds another one —
 * an entry removed and written again under another case, not yet staged —
 * is no pair. Project store only: that is the store a repository holds.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isEntryFilename, isValidEntryKey, keyFromFilename } from './directoryStore';
import { storedSpellingOf } from './entryIdentity';
import { storedKeysOf } from './keyCollision';
import { findProjectStoreDir } from './paths';
import { GIT_SAFE_CONFIG, gitSafeEnv, headOnTheWayUp } from './gitSafety';

/** How long the bootstrap waits on git before going on without the check. */
const GIT_TIMEOUT_MS = 2000;

/** Set once git could not be started or did not answer in time: this process asks it no more. */
let gitUnavailable = false;

/**
 * Whether `dir` is inside a git work tree as far as the filesystem says: a
 * `.git` (directory or file) in it or above it, or GIT_DIR set (a hook).
 * Asked first, so a store outside a repository never starts git — and a
 * machine whose `git` is only an installer stub is not prompted by it.
 * Walked up both as written and with symbolic links resolved, as gitIndex.ts
 * does: git, pointed at `dir`, finds the repository its real path is in, and
 * a store reached through a link into one (RVR_PROJECT naming the link) is
 * in that work tree (#305 F50).
 */
function inGitWorkTree(dir: string): boolean {
  if (process.env.GIT_DIR) return true;
  let real: string | undefined;
  try { real = fs.realpathSync(dir); } catch { /* not there: as written only */ }
  return hasGitAbove(path.resolve(dir)) || (real !== undefined && hasGitAbove(real));
}

function hasGitAbove(start: string): boolean {
  for (let d = start; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return true;
    if (path.dirname(d) === d) return false;
  }
}

/**
 * Where git is started from: the home directory, or — where that does not
 * exist (a service account's `/nonexistent`) — the root of the filesystem
 * the store is on. A missing working directory fails the spawn before git
 * runs, which read as "no git" and turned the check off (#315 D1).
 */
function spawnDir(dir: string): string {
  const home = os.homedir();
  if (home && fs.existsSync(home)) return home;
  return path.parse(path.resolve(dir)).root;
}

/**
 * The entry keys git's index holds for the store directory `dir`, or
 * undefined when it cannot say (no git, not a work tree, a timeout). No
 * shell; `-z` keeps every name byte for byte. git is started from the home
 * directory (spawnDir) and pointed at the store with `-C`: a program is
 * looked up in the working directory first on some systems (Windows), and
 * the store is the repository's to fill. gitSafety.ts's options keep a
 * repository's config from making git start a program (core.fsmonitor, a
 * bare repository found on the way up, a lazy fetch: #305 L68). Not asked
 * with a `HEAD` on the way up from the store (#305 F153): a git that does
 * not know the second option would list another index's files.
 */
export function gitTrackedEntryKeys(dir: string): string[] | undefined {
  if (gitUnavailable || !inGitWorkTree(dir) || headOnTheWayUp(dir)) return undefined;
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync('git', ['-C', dir, ...GIT_SAFE_CONFIG, 'ls-files', '-z', '--', '.'], {
      cwd: spawnDir(dir),
      // Passed, or Bun gives git the environment the process started with.
      env: gitSafeEnv(process.env),
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    gitUnavailable = true;
    return undefined;
  }
  if (r.error) {
    gitUnavailable = true;
    return undefined;
  }
  if (r.status !== 0 || !r.stdout) return undefined;
  return r.stdout.toString('utf8').split('\0')
    // Paths are relative to `dir`: an entry file is a name directly in it.
    .filter(name => name !== '' && !name.includes('/') && isEntryFilename(name))
    .map(keyFromFilename)
    .filter(isValidEntryKey);
}

/**
 * The pairs of `tracked` keys that are one file on this disk: grouped by the
 * key the store's scan listed for the file each one opens — itself, when
 * listed (`onDisk`), or `spellingOnDisk`'s answer. Pure, for the tests.
 */
export function trackedCollidingPairs(
  tracked: readonly string[],
  onDisk: ReadonlySet<string>,
  spellingOnDisk: (key: string) => string | undefined,
): [string, string][] {
  const byFile = new Map<string, Set<string>>();
  for (const key of new Set(tracked)) {
    const file = onDisk.has(key) ? key : spellingOnDisk(key);
    if (file === undefined) continue;
    const group = byFile.get(file);
    if (group) group.add(key);
    else byFile.set(file, new Set([key]));
  }
  const pairs: [string, string][] = [];
  for (const group of byFile.values()) {
    const keys = [...group].sort();
    for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) pairs.push([keys[i], keys[j]]);
  }
  return pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** What to do about a tracked pair, after the case-collision fix. */
export const TRACKED_PAIR_FIX = 'Git tracks both files of each pair, and this disk keeps one file for both, holding one side\'s value; '
  + 'the other value is only in git (`git show HEAD:.reverie/<key>.json` shows each). The name the disk lists does not say which key was meant, so choose by the two values: '
  + '`git rm --cached .reverie/<the other spelling>.json`, commit, then `git checkout -- .reverie/<the spelling you keep>.json`.';

/**
 * The tracked pairs of the project store, as its last scan left the disk;
 * none outside a project, outside a git work tree, or with a legacy file.
 */
export function projectTrackedPairs(): [string, string][] {
  const dir = findProjectStoreDir();
  if (!dir) return [];
  const tracked = gitTrackedEntryKeys(dir);
  if (!tracked || tracked.length < 2) return [];
  const onDisk = new Set(storedKeysOf('project'));
  return trackedCollidingPairs(tracked, onDisk, key => storedSpellingOf(dir, key, onDisk));
}
