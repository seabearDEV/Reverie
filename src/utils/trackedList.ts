/**
 * #305 F155, F156: what git tracks of a store's confirmation list, asked
 * before a run that would otherwise go unasked.
 *
 * On a disk that folds names git writes a tracked path through any
 * directory or file that differs from it by ASCII case. A merged branch that
 * adds `.Reverie/_confirm.json` puts its text in the store's list, without
 * a conflict (F155); a checkout of such a branch and back deletes the list
 * (F156). The store's directory then lists the right name, or nothing, and
 * a list that is not there flags nothing: no read of the store can tell.
 * Git can. It tracks two paths that open the list's one file, or it tracks
 * the list and the disk has none.
 *
 * Asked with one `git ls-files` of every tracked path, and decided by what
 * the disk opens (device and inode), never by folding a name here: which
 * spellings open a file is the disk's rule, and a narrower question
 * (`:(icase)`) misses the ones git itself does not fold: a ligature, a long
 * s, which a forced checkout still writes through.
 *
 * Three answers. Outside a git work tree nothing is asked. Inside one, a
 * git that gives no answer (not installed, timed out, a repository it
 * refuses, a `HEAD` on the way up: gitSafety.ts) makes the run ask, since
 * the two states above would go unseen (owner decision 2026-12-14). Not
 * sticky: every run asks git again.
 *
 * Its own spawn helper, as gitIndex.ts, trackedKeys.ts and committer.ts
 * each have (suites mock them apart), and the store directories from the
 * registry store.ts fills, so a suite that mocks the store asks nothing.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { GIT_SAFE_CONFIG, gitSafeEnv, headPathOnTheWayUp } from './gitSafety';
import { jsonName } from './keyCollision';
import { replyStoreDir } from './replyStoreDirs';
import { displayPath, gitPath, registerNewListProbe, spelledWord, type UnreadableFile } from './unreadable';

const CONFIRM_FILE = '_confirm.json';
const GIT_TIMEOUT_MS = 2000;
/** Every tracked path of a repository, NUL-separated: far past any real one. */
const MAX_LISTING_BYTES = 512 * 1024 * 1024;
/** See gitIndex.ts: never passed, so git finds the store's own repository from the store. */
const RELOCATING = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];

export type TrackedListFinding =
  /** git tracks more than one path that opens the list's file. `tracked`: each, as git prints it from the store. */
  | { kind: 'second'; store: string; tracked: string[] }
  /** git tracks the list, and the disk has none. */
  | { kind: 'missing'; store: string; tracked: string }
  /** Inside a work tree, and git was not asked (`head`: the `HEAD` in the way) or gave no answer (`said`: why, when known). */
  | { kind: 'unanswered'; store: string; head?: string; said?: string };

function gitEnv(): NodeJS.ProcessEnv {
  const env = gitSafeEnv(process.env);
  for (const name of RELOCATING) delete env[name];
  return env;
}

/** Whether a `.git` is at or above `dir`: as gitIndex.ts's walk, for a real path. */
function gitAbove(dir: string): boolean {
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return true;
    if (path.dirname(d) === d) return false;
  }
}

/** Where git is started from: home, or the root of the store's filesystem. Copied from trackedKeys.ts. */
function spawnDir(dir: string): string {
  const home = os.homedir();
  if (home && fs.existsSync(home)) return home;
  return path.parse(path.resolve(dir)).root;
}

/**
 * Every path git tracks in the repository `dir` is in, each once, relative
 * to `dir` (`../../.Reverie/_confirm.json`): the form git reads back as a
 * pathspec from there. Or why there is no answer.
 */
function trackedPaths(dir: string): string[] | { said?: string } {
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync('git', ['-C', dir, ...GIT_SAFE_CONFIG, 'ls-files', '-z', '--', ':(top)'], {
      cwd: spawnDir(dir),
      // Bun gives a child the environment the process started with unless
      // one is passed (context.bunSpawnEnv).
      env: gitEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_LISTING_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    return {};
  }
  // A mocked child_process answers nothing at all.
  if ((r as typeof r | undefined) === undefined) return {};
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    return { said: code === 'ENOENT' ? 'git was not found' : code === 'ETIMEDOUT' ? 'git did not answer in time' : `git could not be started (${String(code)})` };
  }
  if (r.status !== 0) {
    const line = (r.stderr as Buffer | string | null)?.toString().split('\n').find(l => l.trim() !== '')?.trim().slice(0, 200);
    return line === undefined ? {} : { said: `git said ${jsonName(line)}` };
  }
  return [...new Set((r.stdout as Buffer | string | null)?.toString().split('\0').filter(p => p !== '') ?? [])];
}

interface FileId { dev: bigint; ino: bigint }

function sameFile(a: FileId, b: FileId): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * The directory part of a path git printed from the store, when it can be
 * the store's own directory: as many names as steps up (`../../a/b`), so
 * the same depth; undefined for one above or below it. '' is the store.
 */
function dirAtStoreDepth(rel: string): string | undefined {
  const cut = rel.lastIndexOf('/');
  if (cut < 0) return '';
  const parts = rel.slice(0, cut).split('/');
  const ups = parts.filter(p => p === '..').length;
  return ups * 2 === parts.length && parts.slice(0, ups).every(p => p === '..') ? rel.slice(0, cut) : undefined;
}

/**
 * What git tracks that the store's confirmation list does not show:
 * undefined when nothing, or when `storeDir` is in no git work tree.
 */
export function trackedListFinding(storeDir: string): TrackedListFinding | undefined {
  let store: string;
  let storeId: FileId;
  try {
    store = fs.realpathSync(storeDir);
    storeId = fs.statSync(store, { bigint: true });
  } catch {
    return undefined; // no store there: no list was read from it
  }
  if (!gitAbove(store) && !gitAbove(path.resolve(storeDir))) return undefined;
  const head = headPathOnTheWayUp(store);
  if (head !== undefined) return { kind: 'unanswered', store, head };
  const paths = trackedPaths(store);
  if (!Array.isArray(paths)) return { kind: 'unanswered', store, ...paths };

  // The tracked paths whose directory is the store's, under any spelling.
  const isStore = new Map<string, boolean>([['', true]]);
  const inStore: { rel: string; base: string }[] = [];
  for (const rel of paths) {
    const dir = dirAtStoreDepth(rel);
    if (dir === undefined) continue;
    let same = isStore.get(dir);
    if (same === undefined) {
      try {
        const st = fs.statSync(path.join(store, dir), { bigint: true });
        same = st.isDirectory() && sameFile(st, storeId);
      } catch {
        same = false;
      }
      isStore.set(dir, same);
    }
    if (same) inStore.push({ rel, base: rel.slice(rel.lastIndexOf('/') + 1) });
  }

  let listId: FileId;
  try {
    listId = fs.lstatSync(path.join(store, CONFIRM_FILE), { bigint: true });
  } catch {
    // No list on this disk, under any spelling it opens.
    const tracked = inStore.find(t => t.base === CONFIRM_FILE);
    return tracked === undefined ? undefined : { kind: 'missing', store, tracked: tracked.rel };
  }
  // A tracked name the directory lists is that file, and no other spelling
  // of the list; one it does not list is a file that is gone, or a spelling
  // the disk opens another file for. A directory that cannot be listed
  // excludes none.
  let listed: Set<string>;
  try {
    listed = new Set(fs.readdirSync(store));
  } catch {
    listed = new Set();
  }
  const opens = inStore.filter(t => {
    if (t.base !== CONFIRM_FILE && listed.has(t.base)) return false;
    try {
      return sameFile(fs.lstatSync(path.join(store, t.rel), { bigint: true }), listId);
    } catch {
      return false;
    }
  });
  return opens.length > 1 ? { kind: 'second', store, tracked: opens.map(t => t.rel) } : undefined;
}

/** `git -C <store> <verb> -- <path>` to paste: `rel` as git printed it from the store, which it reads back from there, from any working directory. */
function gitFromStore(store: string, verb: string, rel: string): string {
  const word = gitPath(rel);
  // A spelling that prints like another (a ligature for two letters) is written out, when no quoting stands in the way.
  return `git -C ${spelledWord(displayPath(store))} ${verb} -- ${word === rel ? spelledWord(rel) : word}`;
}

/** The tracked path as the reader would name it. */
function shown(store: string, rel: string): string {
  return spelledWord(displayPath(path.resolve(store, rel)));
}

/**
 * Why a run asks, for a finding: a clause for "Entry requires confirmation:
 * …", with the commands that are its way out. Each was run in the state it
 * is printed for (#305 F155, F156): `git rm` without `--cached` deletes the
 * list's one file, and is never printed.
 */
export function trackedListReason(f: TrackedListFinding): string {
  const list = spelledWord(displayPath(path.join(f.store, CONFIRM_FILE)));
  if (f.kind === 'missing') {
    return `git tracks the confirmation list ${shown(f.store, f.tracked)} and this disk has none, so what that list flags was not checked `
      + `(\`${gitFromStore(f.store, 'checkout', f.tracked)}\` writes it back; if the list is meant to be gone, \`${gitFromStore(f.store, 'rm --cached', f.tracked)}\`)`;
  }
  if (f.kind === 'second') {
    const own = f.tracked.find(t => t === CONFIRM_FILE);
    const others = f.tracked.filter(t => t !== own);
    const paths = f.tracked.map(t => shown(f.store, t)).join(' and ');
    const lead = `git tracks ${f.tracked.length} paths that are one file on this disk (${paths}), so the confirmation list ${list} may hold the text of another, and what it flags was not relied on`;
    if (own === undefined) {
      return `${lead} (take all but one out of git, which leaves the file: \`git -C ${spelledWord(displayPath(f.store))} rm --cached -- <path>\`)`;
    }
    return `${lead} (take the other out of git, which leaves the file: ${others.map(t => `\`${gitFromStore(f.store, 'rm --cached', t)}\``).join(', ')}; `
      + `then \`${gitFromStore(f.store, 'checkout', own)}\` writes the list as git has it)`;
  }
  const unseen = 'so a list that a merge or a checkout replaced or removed would go unseen';
  if (f.head !== undefined) {
    return `git is not asked about the confirmation list ${list} while ${spelledWord(displayPath(f.head))} is on the way up from it, ${unseen} `
      + '(a file or a directory named `HEAD` there can pass for a repository of its own: remove or rename it if it does not belong)';
  }
  return `the confirmation list ${list} is in a git work tree and git gave no answer about it${f.said === undefined ? '' : ` (${f.said})`}, ${unseen}`;
}

/**
 * #305 F156: for the store's write that would make a confirmation list
 * where the disk has none. With the list deleted by a checkout, an
 * ordinary write (an alias, a removal, a reset) made a new, empty one; git
 * then tracked one path, the disk had a list, and nothing told the state
 * from an edit: the flagged entries ran unasked again.
 *
 * Undefined when the store may make the list: outside a git work tree, and
 * where git answers and tracks none. Else the file to refuse the write
 * with: git tracks the list, or git gave no answer on whether it does. The
 * hand-made list is for the second: a store that never had one could not
 * be written there otherwise.
 */
export function newListInGit(storeDir: string): UnreadableFile | undefined {
  const f = trackedListFinding(storeDir);
  if (f === undefined || f.kind === 'second') return undefined;
  const listPath = path.join(f.store, CONFIRM_FILE);
  if (f.kind === 'missing') {
    return {
      kind: 'confirm', path: listPath, reason: 'git',
      git: {
        why: `is not on this disk, and git tracks it (${shown(f.store, f.tracked)})`,
        fix: `\`${gitFromStore(f.store, 'checkout', f.tracked)}\` writes it back; if the list is meant to be gone, \`${gitFromStore(f.store, 'rm --cached', f.tracked)}\`.`,
      },
    };
  }
  const byHand = `if git tracks no confirmation list for this store, make an empty one by hand: \`printf '{}\\n' > ${spelledWord(displayPath(listPath))}\`.`;
  return {
    kind: 'confirm', path: listPath, reason: 'git',
    git: f.head !== undefined
      ? {
        why: `is not on this disk, and git is not asked whether it tracks one while ${spelledWord(displayPath(f.head))} is on the way up from it`,
        fix: `Remove or rename that \`HEAD\` if it does not belong; or, ${byHand}`,
      }
      : {
        why: `is not on this disk, and git gave no answer on whether it tracks one${f.said === undefined ? '' : ` (${f.said})`}`,
        fix: `Get git to answer; or, ${byHand}`,
      },
  };
}

/**
 * newListInGit for the write pre-flight (assertSidecarsWritable), which
 * names a store and looks before a command's first write: `set k v -a x`
 * over MCP wrote the value, then met the store's refusal at the alias.
 */
registerNewListProbe((sourceId) => {
  if (sourceId !== 'project' && sourceId !== 'global') return undefined;
  let dir: string | undefined;
  try {
    dir = replyStoreDir(sourceId);
  } catch {
    return undefined; // no project store: the write refuses on its own
  }
  if (dir === undefined) return undefined;
  try {
    fs.lstatSync(path.join(dir, CONFIRM_FILE));
    return undefined;
  } catch {
    return newListInGit(dir);
  }
});

/**
 * For the run gates: why a run asks, one clause for each store whose
 * confirmation list git shows more of than the store reads; none when git
 * shows nothing, when no store is in a work tree, and when no store is
 * registered (a suite that mocks the store). Starts git: called only for a
 * run that would otherwise go unasked.
 */
export function confirmListInGitReasons(): string[] {
  const reasons: string[] = [];
  const seen = new Set<string>();
  for (const id of ['project', 'global'] as const) {
    let dir: string | undefined;
    try {
      dir = replyStoreDir(id);
    } catch {
      continue; // no project store
    }
    if (dir === undefined || seen.has(dir)) continue;
    seen.add(dir);
    const finding = trackedListFinding(dir);
    if (finding !== undefined) reasons.push(trackedListReason(finding));
  }
  return reasons;
}
