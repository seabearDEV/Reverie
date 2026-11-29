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
import { isEntryFilename, isValidEntryKey, keyFromFilename } from './directoryStore';
import { storedSpellingOf } from './entryIdentity';
import { storedKeysOf } from './keyCollision';
import { findProjectStoreDir } from './paths';

/** How long the bootstrap waits on git before going on without the check. */
const GIT_TIMEOUT_MS = 5000;

/**
 * The entry keys git's index holds for the store directory `dir`, or
 * undefined when it cannot say (no git, not a work tree, a timeout). No
 * shell; `-z` keeps every name byte for byte. core.fsmonitor is off: it names
 * a program for git to start, and a repository's config could set one.
 */
export function gitTrackedEntryKeys(dir: string): string[] | undefined {
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--', '.'], {
      cwd: dir,
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
  if (r.error || r.status !== 0 || !r.stdout) return undefined;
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
  + 'the other value is only in git (`git show HEAD:.reverie/<key>.json`). Keep one key: `git rm --cached .reverie/<other key>.json`, '
  + 'commit, then set the value you want under the key you kept.';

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
