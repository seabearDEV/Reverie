/**
 * What git's index holds for a store file that a merge left unmerged (#215
 * step 3, `rvr resolve`): the stage of each side, and a stage's bytes.
 *
 * The posture of trackedKeys.ts (#305 L44), whose helpers are copied here as
 * committer.ts copies them (several suites mock trackedKeys.ts with a
 * factory): ask the filesystem for a work tree before starting git, start
 * git from the home directory, point it at the store with -C, no shell, a
 * timeout, and gitSafety.ts's options (#305 L68: no fsmonitor, no bare
 * repository found on the way up, no lazy fetch; F153: not started where a
 * git that does not know the second would find one). A stage is read by its
 * blob id with `cat-file blob`, which applies no filter or textconv a
 * repository's config could name, and needs no path quoting.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GIT_SAFE_CONFIG, gitSafeEnv, headOnTheWayUp } from './gitSafety';

/** How long a command waits on git before going on without it. */
const GIT_TIMEOUT_MS = 2000;

/** Store files are small; an entry is capped far below this. */
const MAX_BLOB_BYTES = 64 * 1024 * 1024;

/** Set once git could not be started or did not answer in time: this process asks it no more. */
let gitUnavailable = false;

/** For tests: forget that git was unavailable. */
export function resetGitIndexAvailability(): void {
  gitUnavailable = false;
}

/**
 * Variables that point git at another repository, index or work tree. With
 * `GIT_DIR` and no `GIT_WORK_TREE`, git takes the `-C` directory (the store)
 * for the top of the work tree and lists the repository's root files as the
 * store's (#215 review R3); a hook's relative `GIT_DIR` points nowhere from
 * there. Never passed: git finds the store's own repository from the store.
 */
const RELOCATING = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];

function gitEnv(): NodeJS.ProcessEnv {
  const env = gitSafeEnv(process.env);
  for (const name of RELOCATING) delete env[name];
  return env;
}

/**
 * Whether `dir` is inside a git work tree as far as the filesystem says.
 * Adapted from trackedKeys.ts. Walked up both as written and with symbolic
 * links resolved: git, started in `dir`, finds the repository its real path
 * is in, and a store reached through a link into one is in that work tree
 * (#338 D1: else `resolve` read the markers there).
 */
function inGitWorkTree(dir: string): boolean {
  let real: string | undefined;
  try { real = fs.realpathSync(dir); } catch { /* not there: as written only */ }
  return hasGitAbove(path.resolve(dir)) || (real !== undefined && hasGitAbove(real));
}

function hasGitAbove(start: string): boolean {
  return gitTopAbove(start) !== undefined;
}

/** The nearest directory at or above `start` that holds a `.git`, or undefined. */
function gitTopAbove(start: string): string | undefined {
  for (let d = start; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return undefined;
  }
}

/** Whether `dir` is in a git work tree as far as the filesystem says: where git is asked at all. */
export function inWorkTree(dir: string): boolean {
  return inGitWorkTree(dir);
}

/**
 * The top of the work tree `dir` is in, by inWorkTree's walk, as a real
 * path: the one git started in `dir` finds (from its real path), else the
 * one above it as written. Undefined when there is none.
 */
export function workTreeTop(dir: string): string | undefined {
  let real: string | undefined;
  try { real = fs.realpathSync(dir); } catch { /* not there: as written only */ }
  const top = (real !== undefined ? gitTopAbove(real) : undefined) ?? gitTopAbove(path.resolve(dir));
  if (top === undefined) return undefined;
  try { return fs.realpathSync(top); } catch { return top; }
}

/** Where git is started from: home, or the root of the store's filesystem. Copied from trackedKeys.ts. */
function spawnDir(dir: string): string {
  const home = os.homedir();
  if (home && fs.existsSync(home)) return home;
  return path.parse(path.resolve(dir)).root;
}

/**
 * git's stdout for `args` run against `dir`, or undefined when git cannot
 * say, or is not asked: a `HEAD` on the way up from `dir` (#305 F153).
 */
function git(dir: string, args: string[]): Buffer | undefined {
  if (gitUnavailable || !inGitWorkTree(dir) || headOnTheWayUp(dir)) return undefined;
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync('git', ['-C', path.resolve(dir), ...GIT_SAFE_CONFIG, ...args], {
      cwd: spawnDir(dir),
      // Bun gives a child the environment the process started with unless
      // one is passed (context.bunSpawnEnv): this one, without RELOCATING,
      // with gitSafeEnv's.
      env: gitEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BLOB_BYTES,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    gitUnavailable = true;
    return undefined;
  }
  if (r.error) {
    // ENOBUFS (a blob past the cap) is this file's, not git's absence.
    if ((r.error as NodeJS.ErrnoException).code !== 'ENOBUFS') gitUnavailable = true;
    return undefined;
  }
  if (r.status !== 0 || !r.stdout) return undefined;
  return Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout);
}

/** The blob id of each stage git holds for one unmerged file: 1 the merge base, 2 ours, 3 theirs. */
export interface UnmergedStages {
  1?: string;
  2?: string;
  3?: string;
}

/**
 * The unmerged files directly in the store directory `dir`, by filename, or
 * undefined when git cannot say (no git, not a work tree, a timeout). Empty
 * when nothing there is unmerged.
 */
export function gitUnmergedFiles(dir: string): Map<string, UnmergedStages> | undefined {
  const out = git(dir, ['ls-files', '-u', '-z', '--', '.']);
  if (out === undefined) return undefined;
  const files = new Map<string, UnmergedStages>();
  // `<mode> <object> <stage>\t<path>`, NUL-terminated; paths relative to `dir`.
  for (const record of out.toString('utf8').split('\0')) {
    const m = /^[0-7]+ ([0-9a-f]{40,64}) ([123])\t(.+)$/s.exec(record);
    if (!m) continue;
    const name = m[3];
    if (name.includes('/')) continue;
    const stages = files.get(name) ?? {};
    stages[Number(m[2]) as 1 | 2 | 3] = m[1];
    files.set(name, stages);
  }
  return files;
}

/**
 * The ref git keeps for the other side of the merge, rebase or cherry-pick
 * in progress in the repository `dir` is in, or undefined when none is (or
 * git cannot say). #305 F94: a command naming a ref git does not have
 * exits 128.
 */
export function inProgressHead(dir: string): 'MERGE_HEAD' | 'REBASE_HEAD' | 'CHERRY_PICK_HEAD' | undefined {
  return (['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD'] as const).find(ref => git(dir, ['rev-parse', '-q', '--verify', ref]) !== undefined);
}

/**
 * Whether the repository `dir` is in has a commit: false before the first
 * one, when HEAD names none (#305 F94: `log HEAD` exits 128 there), and when
 * git cannot say.
 */
export function hasCommit(dir: string): boolean {
  return git(dir, ['rev-parse', '-q', '--verify', 'HEAD']) !== undefined;
}

/** A blob's bytes as text, or undefined when git cannot give them. */
export function gitBlob(dir: string, id: string): string | undefined {
  if (!/^[0-9a-f]{40,64}$/.test(id)) return undefined;
  return git(dir, ['cat-file', 'blob', id])?.toString('utf8');
}

/** A store file one side of a merge changed and the other deleted: git leaves no markers in it. */
export interface UnmergedDeletion {
  /** Absolute path of the file. */
  path: string;
  /** The side that deleted it. */
  deletedBy: 'ours' | 'theirs';
}

/**
 * The modify/delete conflicts in the store directory `dir`: an entry file or
 * a sidecar git lists as unmerged with only one side. The file reads, or is
 * gone, so no store check sees one (#215 step 3); `lint` reports them. A
 * file with both sides is a conflict the store already reports, or one
 * `resolve` settled and git has not been told yet; neither is listed.
 */
export function unmergedDeletions(dir: string): UnmergedDeletion[] {
  const files = gitUnmergedFiles(dir);
  if (!files) return [];
  const out: UnmergedDeletion[] = [];
  for (const [name, stages] of files) {
    if (!name.endsWith('.json') || (stages[2] === undefined) === (stages[3] === undefined)) continue;
    out.push({ path: path.join(dir, name), deletedBy: stages[2] === undefined ? 'ours' : 'theirs' });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The unmerged file `filename` names, from `gitUnmergedFiles`: the file of
 * that exact name, else the only one that differs from it by case alone (a
 * disk that folds case stores the key as first written). Undefined when
 * there is none, or more than one by case alone (#215 review R5).
 */
export function unmergedNamed(unmerged: Map<string, UnmergedStages> | undefined, filename: string): [string, UnmergedStages] | undefined {
  if (unmerged === undefined) return undefined;
  const exact = unmerged.get(filename);
  if (exact !== undefined) return [filename, exact];
  const folded = [...unmerged].filter(([n]) => n.toLowerCase() === filename.toLowerCase());
  return folded.length === 1 ? folded[0] : undefined;
}
