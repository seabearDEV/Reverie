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
 * #305 F159: a store git ignores. Git holds an ignored file to be
 * expendable: a branch that tracks a path there is written over it by a
 * merge or a checkout with no conflict, on any disk, and the way back
 * deletes it. Two more things are looked for, then. Git tracks a path that
 * is a file of the store while its own rules ignore that file (asked with
 * one `git check-ignore`, only where git tracks something of the store).
 * And the list or the alias map is not on the disk at all, where git
 * tracks none: nothing shows there was one, and a store in a work tree is
 * made with both (owner decision 2026-12-14). Not seen by either: a branch
 * that also changes the ignore rules, which leaves the state of a store git
 * tracks, and one that puts a link where the store's directory was.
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
import { getBinaryName } from './binaryName';
import { StoreUnreadableError, displayPath, gitPath, registerSidecarProbe, spelledWord, type UnreadableFile } from './unreadable';

const CONFIRM_FILE = '_confirm.json';
const ALIASES_FILE = '_aliases.json';
/** The two files a store keeps beside its entries, and never removes. */
const SIDECARS = [CONFIRM_FILE, ALIASES_FILE] as const;
type Sidecar = typeof SIDECARS[number];
const GIT_TIMEOUT_MS = 2000;
/** Every tracked path of a repository, NUL-separated: far past any real one. */
const MAX_LISTING_BYTES = 512 * 1024 * 1024;
/** See gitIndex.ts: never passed, so git finds the store's own repository from the store. */
const RELOCATING = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];
/**
 * Never passed either: they change how git reads `:(top)`. Under
 * `GIT_LITERAL_PATHSPECS=1` (set by `git --literal-pathspecs`, so by a git
 * alias run under it) it is a file of that name, git lists nothing and
 * exits 0, and "tracks none" let every run go on and a write make a new
 * list (#305 F155, review of #351). The option is passed as well.
 */
const PATHSPEC_MODES = ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'];

/**
 * `store`: the store's real path, which git's paths are relative to.
 * `named`: the store as Reverie names it (`…/.reverie`), which a reader is
 * shown and a printed command starts from. The two differ where the disk
 * lists the directory under another spelling: a fresh checkout of a
 * repository that tracks `.Reverie/x` makes `.Reverie`.
 */
interface Where { store: string; named: string }

export type TrackedListFinding =
  /**
   * git tracks more than one path that opens one file of the store: the
   * list, the alias map or an entry file (F157). `file`: the name the store
   * reads it by. `tracked`: each path, as git prints it from the store.
   * `keep`: the one of them that is the store's own, when exactly one is.
   */
  | Where & { kind: 'second'; file: string; tracked: string[]; keep?: string }
  /** git tracks the list or the alias map, and the disk has none. */
  | Where & { kind: 'missing'; file: Sidecar; tracked: string }
  /**
   * git tracks one path that opens the list or the alias map, and it is
   * not the file's own name: the store's own file is not in git (ignored),
   * and git writes it through the other spelling all the same.
   */
  | Where & { kind: 'foreign'; file: Sidecar; tracked: string }
  /**
   * git tracks a path that is a file of the store (the list, the alias map,
   * an entry file) and its own rules ignore that file (F159). `tracked`:
   * the path. `rule`: the rule, as git names it. Only for a file with no
   * finding above: those have their own way out.
   */
  | Where & { kind: 'ignored'; file: string; tracked: string; rule: string }
  /** The list or the alias map is not on the disk, and git tracks none (F159). */
  | Where & { kind: 'absent'; file: Sidecar }
  /** Inside a work tree, and git was not asked (`head`: the `HEAD` in the way) or gave no answer (`said`: why, when known). */
  | Where & { kind: 'unanswered'; head?: string; said?: string };

function gitEnv(): NodeJS.ProcessEnv {
  const env = gitSafeEnv(process.env);
  for (const name of [...RELOCATING, ...PATHSPEC_MODES]) delete env[name];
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
 * git, started in `dir` with `args`: what it printed, split at NUL, or why
 * there is no answer. `answers`: the exit codes that are an answer.
 * `input`: its standard input.
 */
function gitFields(dir: string, args: readonly string[], answers: readonly number[] = [0], input?: string): string[] | { said?: string } {
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync('git', ['--no-literal-pathspecs', '-C', dir, ...GIT_SAFE_CONFIG, ...args], {
      cwd: spawnDir(dir),
      // Bun gives a child the environment the process started with unless
      // one is passed (context.bunSpawnEnv).
      env: gitEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_LISTING_BYTES,
      ...(input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] as const } : { input, stdio: ['pipe', 'pipe', 'pipe'] as const }),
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
  if (r.status === null || !answers.includes(r.status)) {
    const line = (r.stderr as Buffer | string | null)?.toString().split('\n').find(l => l.trim() !== '')?.trim().slice(0, 200);
    return line === undefined ? {} : { said: `git said ${jsonName(line)}` };
  }
  return (r.stdout as Buffer | string | null)?.toString().split('\0') ?? [];
}

/**
 * Every path git tracks in the repository `dir` is in, each once, relative
 * to `dir` (`../../.Reverie/_confirm.json`): the form git reads back as a
 * pathspec from there. Or why there is no answer.
 */
function trackedPaths(dir: string): string[] | { said?: string } {
  const fields = gitFields(dir, ['ls-files', '-z', '--', ':(top)']);
  return Array.isArray(fields) ? [...new Set(fields.filter(p => p !== ''))] : fields;
}

/**
 * #305 F159: which of `names`, files of the store `dir`, git's own rules
 * ignore, each with the rule as git names it; or why there is no answer.
 *
 * `--no-index`: a path git tracks is otherwise never called ignored, and
 * that pair is what is looked for. Every place a rule can be kept is read,
 * the user's own files too (run with each). The names are the store's own,
 * from the store's real path: git decided by the rules when it wrote the
 * file, and under `core.ignorecase`, which a disk that folds names is given
 * when a repository is made on it, the spelling of the path it tracks
 * matches where this one does. Each as `./name`: this command reads a
 * path it is given as it is, but for a leading `:`, which it takes for
 * pathspec magic and then refuses the whole question (it knows no
 * `--literal-pathspecs`). Exit 1 is an answer: none of them.
 */
function ignoredAmong(dir: string, names: readonly string[]): Map<string, string> | { said?: string } {
  const fields = gitFields(dir, ['check-ignore', '--no-index', '-v', '-z', '--stdin'], [0, 1], names.map(n => `./${n}\0`).join(''));
  if (!Array.isArray(fields)) return fields;
  const ignored = new Map<string, string>();
  // source, line, pattern, path: a path that matches a rule. A rule that
  // starts with `!` takes the path back in: not ignored.
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [source, line, pattern, asked] = fields.slice(i, i + 4);
    if (pattern.startsWith('!')) continue;
    ignored.set(asked.startsWith('./') ? asked.slice(2) : asked, `${jsonName(pattern)}, line ${line.replace(/\D/g, '')} of ${jsonName(source)}`);
  }
  return ignored;
}

/** A name the store reads an entry from: as directoryStore.ts's isEntryFilename, which imports this module. */
function entryFileName(name: string): boolean {
  return name.endsWith('.json') && !name.startsWith('_');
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
 * What git tracks that the store's files do not show, and what a store in
 * a work tree lacks: none when nothing, or when `storeDir` is in no git
 * work tree. One `unanswered` alone where git said nothing of what it
 * tracks; else any number of the others, with an `unanswered` after them
 * where git said that and not what it ignores.
 *
 * A deleted entry file is not among them: git tracks it and the disk has
 * none after an `rvr rm` that is not committed yet, too.
 */
export function trackedFindings(storeDir: string): TrackedListFinding[] {
  let store: string;
  let storeId: FileId;
  try {
    store = fs.realpathSync(storeDir);
    storeId = fs.statSync(store, { bigint: true });
  } catch {
    return []; // no store there: nothing was read from it
  }
  const named = path.resolve(storeDir);
  if (!gitAbove(store) && !gitAbove(named)) return [];
  const head = headPathOnTheWayUp(store);
  if (head !== undefined) return [{ kind: 'unanswered', store, named, head }];
  const paths = trackedPaths(store);
  if (!Array.isArray(paths)) return [{ kind: 'unanswered', store, named, ...paths }];
  // The store's own path among several that open one file: the one git has
  // through the directory name Reverie itself uses. Read off the names git
  // printed, with no folding: `.reverie/x`, not `.Reverie/x`, whichever of
  // the two the disk happens to list the directory as. A printed command
  // that kept the disk's spelling took the store's own list out of git and
  // wrote the other branch's in its place (review of #351).
  const ownDir = path.basename(named);
  const dirNameOf = (rel: string): string => {
    const cut = rel.lastIndexOf('/');
    if (cut < 0) return path.basename(store);
    return rel.slice(rel.lastIndexOf('/', cut - 1) + 1, cut);
  };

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

  const findings: TrackedListFinding[] = [];
  const idOf = (rel: string): string | undefined => {
    try {
      const st = fs.lstatSync(path.join(store, rel), { bigint: true });
      return `${st.dev}:${st.ino}`;
    } catch {
      return undefined;
    }
  };
  // A sidecar that no spelling opens. Git tracks it by its name: through
  // the store's own directory name, where it has it so. Or git tracks none
  // (F159): a checkout takes away a file git ignores, and nothing then
  // says there was one. A store is made with both (init, a migration, the
  // global store's first write), so one without is not an ordinary state.
  for (const file of SIDECARS) {
    if (idOf(file) !== undefined) continue;
    const tracked = inStore.filter(t => t.base === file);
    const mine = tracked.find(t => dirNameOf(t.rel) === ownDir) ?? tracked.at(0);
    findings.push(mine !== undefined ? { kind: 'missing', store, named, file, tracked: mine.rel } : { kind: 'absent', store, named, file });
  }

  // A tracked path is a file's own when git names it in the store's own
  // spelling and the directory lists that name: it is that file, and no
  // other spelling of one. Any other tracked path (the directory spelled
  // another way, or a name the directory does not list) is a file that is
  // gone, or a second path to a file the store has. Only those are looked
  // at, so a store with none costs no stat. A directory that cannot be
  // listed makes every path one of them.
  let listed: Set<string>;
  try {
    listed = new Set(fs.readdirSync(store));
  } catch {
    listed = new Set();
  }
  const own = new Set<string>();
  const others = new Map<string, { rel: string; base: string }[]>();
  for (const t of inStore) {
    if (t.rel === t.base && listed.has(t.base)) {
      own.add(t.base);
      continue;
    }
    const id = idOf(t.rel);
    if (id === undefined) continue;
    others.set(id, [...(others.get(id) ?? []), t]);
  }
  // The listed, tracked name of what a group opens: the group's own
  // basename where the directory lists it (`../.Reverie/x.json`), else the
  // listed name with that file behind it (`_Confirm.json` for a tracked
  // `_confirm.json`, `X.json`).
  let listedById: Map<string, string> | undefined;
  const sidecarIds = SIDECARS.map(file => [file, idOf(file)] as const);
  const second: (TrackedListFinding & { kind: 'second' })[] = [];
  // Each store file that one tracked path opens, and that has no finding
  // here: by the name the store reads it by, for the question below.
  const alone = new Map<string, string>([...own].map(base => [base, base]));
  for (const [id, group] of others) {
    let ownName = group.map(t => t.base).find(base => listed.has(base) && idOf(base) === id);
    if (ownName === undefined) {
      if (listedById === undefined) {
        listedById = new Map();
        // Sidecars first: a hard link beside one does not take its place.
        for (const name of [...SIDECARS.filter(n => listed.has(n)), ...[...listed].sort()]) {
          const nameId = idOf(name);
          if (nameId !== undefined && !listedById.has(nameId)) listedById.set(nameId, name);
        }
      }
      ownName = listedById.get(id);
    }
    const tracked = [...(ownName !== undefined && own.has(ownName) ? [ownName] : []), ...group.map(t => t.rel)];
    const sidecar = sidecarIds.find(([, sidecarId]) => sidecarId === id)?.[0];
    const isOwn = (t: string): boolean => dirNameOf(t) === ownDir && (sidecar === undefined || t.slice(t.lastIndexOf('/') + 1) === sidecar);
    if (tracked.length < 2) {
      // One path. The store's own, where the disk lists the directory
      // under another spelling (a fresh checkout): nothing to tell. For an
      // entry file, also an entry whose key was renamed by case while git
      // still has the old name. A sidecar has one name and is never
      // renamed: any other path that opens it is one git writes the
      // store's file through, with the file's own name not in git.
      const name = sidecar ?? ownName;
      if (sidecar !== undefined && !isOwn(tracked[0])) findings.push({ kind: 'foreign', store, named, file: sidecar, tracked: tracked[0] });
      else if (name !== undefined) alone.set(name, tracked[0]);
      continue;
    }
    // Named as the store reads it: a sidecar by its own name, whatever the directory lists for it (F152).
    const file = sidecar ?? ownName ?? group[0].base;
    const mine = tracked.filter(isOwn);
    second.push({ kind: 'second', store, named, file, tracked, ...(mine.length === 1 ? { keep: mine[0] } : {}) });
    if (ownName !== undefined) alone.delete(ownName);
  }
  // The list, the alias map, then the entry files by name.
  const rank = (file: string): number => file === CONFIRM_FILE ? 0 : file === ALIASES_FILE ? 1 : 2;
  const byFile = (a: { file: string }, b: { file: string }): number => rank(a.file) - rank(b.file) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  second.sort(byFile);

  // #305 F159: of those, the ones git's own rules ignore. A file git
  // ignores and tracks all the same is one a branch may have written: git
  // takes a tracked path over an ignored file with no conflict. Asked only
  // of the files the store reads (a tracked `_epoch.json` is ignored by the
  // store's own `.gitignore`, and is no finding), and only where git
  // tracks one: a store git tracks nothing of costs no second start.
  const asked = [...alone.keys()].filter(name => SIDECARS.some(file => file === name) || entryFileName(name));
  const ignored: (TrackedListFinding & { kind: 'ignored' })[] = [];
  let unanswered: TrackedListFinding[] = [];
  if (asked.length > 0) {
    const rules = ignoredAmong(store, asked);
    if (rules instanceof Map) {
      for (const [file, rule] of rules) {
        const tracked = alone.get(file);
        if (tracked !== undefined) ignored.push({ kind: 'ignored', store, named, file, tracked, rule });
      }
      ignored.sort(byFile);
    } else {
      unanswered = [{ kind: 'unanswered', store, named, ...rules }];
    }
  }
  return [...findings, ...second, ...ignored, ...unanswered];
}

/** The first of trackedFindings that is about the confirmation list or about git itself: what F155 and F156 look for. */
export function trackedListFinding(storeDir: string): TrackedListFinding | undefined {
  return trackedFindings(storeDir).find(f => f.kind === 'unanswered' || f.file === CONFIRM_FILE);
}

type Second = TrackedListFinding & { kind: 'second' };
type Missing = TrackedListFinding & { kind: 'missing' };
type Foreign = TrackedListFinding & { kind: 'foreign' };
type Ignored = TrackedListFinding & { kind: 'ignored' };
type Absent = TrackedListFinding & { kind: 'absent' };
/** How many paths a message names before it counts the rest. */
const MAX_NAMED = 5;

/** A path git printed, as a word to paste: a spelling that prints like another (a ligature for two letters) is written out, when no quoting stands in the way. */
function gitWord(rel: string): string {
  const word = gitPath(rel);
  return word === rel ? spelledWord(rel) : word;
}

/**
 * `git -C <store> <verb> -- <path>` to paste: `rel` as git printed it from
 * the store, which it reads back from there, from any working directory.
 * The store under Reverie's name for it: git starts in the directory that
 * opens, and reads the path from where it then is.
 */
function gitFromStore(f: Where, verb: string, rel: string): string {
  return `git -C ${spelledWord(displayPath(f.named))} ${verb} -- ${gitWord(rel)}`;
}

/**
 * `git -C <store> show :<path>` to paste: the text git's index has for
 * `rel`. `:` with `./` or `../` reads the path from the store, as the
 * other printed commands do; it names an object, and is no pathspec.
 */
function gitShowFromStore(f: Where, rel: string): string {
  return `git -C ${spelledWord(displayPath(f.named))} show ${spelledWord(`:${rel.startsWith('../') ? rel : `./${rel}`}`)}`;
}

/** The tracked path as the reader would name it. */
function shown(f: Where, rel: string): string {
  return spelledWord(displayPath(path.resolve(f.store, rel)));
}

/** The store's file `file`, as the reader would name it. */
function here(f: Where, file: string): string {
  return spelledWord(displayPath(path.join(f.named, file)));
}

/** What a store file is, for a reader: `the confirmation list`, `the alias map`, `the entry file`. */
function fileWords(file: string): { what: string; short: string; lost: string } {
  if (file === CONFIRM_FILE) return { what: 'the confirmation list', short: 'the list', lost: 'what it flags' };
  if (file === ALIASES_FILE) return { what: 'the alias map', short: 'the map', lost: 'what a name runs by it' };
  return { what: 'the entry file', short: 'the entry', lost: 'what it holds' };
}

/**
 * Why a run asks, for a finding: a clause for "Entry requires confirmation:
 * …", with the commands that are its way out. Each was run in the state it
 * is printed for (#305 F155 to F157): `git rm` without `--cached` deletes
 * the file, and is never printed.
 */
export function trackedListReason(f: TrackedListFinding): string {
  if (f.kind === 'missing') {
    const { what, short, lost } = fileWords(f.file);
    // Out of git and not on the disk is the `absent` state: the empty one made by hand ends that.
    return `git tracks ${what} ${shown(f, f.tracked)} and this disk has none, so ${f.file === CONFIRM_FILE ? 'what that list flags' : lost} was not checked `
      + `(\`${gitFromStore(f, 'checkout', f.tracked)}\` writes it back; if ${short} is meant to be gone, \`${gitFromStore(f, 'rm --cached', f.tracked)}\` takes it out of git, and an empty one stands in for it: ${emptyByHand([f])})`;
  }
  if (f.kind === 'second') {
    const { what, lost } = fileWords(f.file);
    const paths = f.tracked.map(t => shown(f, t)).join(' and ');
    return `git tracks ${f.tracked.length} paths that are one file on this disk (${paths}), so ${what} ${here(f, f.file)} may hold the text of another, and ${lost} was not relied on (${secondWayOut(f)})`;
  }
  if (f.kind === 'foreign') {
    const { what, short, lost } = fileWords(f.file);
    return `git tracks ${shown(f, f.tracked)}, which is ${what} ${here(f, f.file)} on this disk, and does not track ${short} under its own name, so ${short} may hold that path's text, and ${lost} was not relied on (${foreignWayOut(f)})`;
  }
  if (f.kind === 'ignored') return ignoredReason([f]);
  if (f.kind === 'absent') return absentReason([f]);
  const list = here(f, CONFIRM_FILE);
  const unseen = 'so a list that a merge or a checkout replaced or removed would go unseen';
  if (f.head !== undefined) {
    return `git is not asked about the confirmation list ${list} while ${spelledWord(displayPath(f.head))} is on the way up from it, ${unseen} `
      + '(a file or a directory named `HEAD` there can pass for a repository of its own: remove or rename it if it does not belong)';
  }
  return `the confirmation list ${list} is in a git work tree and git gave no answer about it${f.said === undefined ? '' : ` (${f.said})`}, ${unseen}`;
}

/** Why git's word on a file it ignores is not taken: said once in a message. */
const OVER_IGNORED = 'git writes a path it tracks over a file it ignores, with no conflict';
/** Why a sidecar that is not there is not taken for one that never was. */
const NO_TRACE = 'the store is in a git work tree, where a checkout takes away a file git ignores and leaves no trace';

/**
 * Why a run asks, for the `ignored` findings of one store, as one clause:
 * a store that was taken out of git by a rule alone has one for every file.
 */
function ignoredReason(found: readonly Ignored[]): string {
  const [f] = found;
  if (found.length === 1) {
    const { what, short, lost } = fileWords(f.file);
    const path_ = shown(f, f.tracked);
    const file = here(f, f.file);
    const tracks = path_ === file ? `git tracks ${what} ${file}` : `git tracks ${path_}, which is ${what} ${file} on this disk`;
    return `${tracks}, and its own rules ignore that file (${f.rule}): ${OVER_IGNORED}, so ${short} may hold the text of a branch, and ${lost} was not relied on (${ignoredWayOut(found)})`;
  }
  const named = found.slice(0, MAX_NAMED).map(g => here(g, g.file));
  const more = found.length - named.length;
  return `git tracks ${found.length} files of the store ${spelledWord(displayPath(f.named))} that its own rules ignore (${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}; the first by ${f.rule}): `
    + `${OVER_IGNORED}, so each may hold the text of a branch, and none was relied on (${ignoredWayOut(found)})`;
}

/**
 * The way out of `ignored` findings, as a clause: the paths leave git,
 * which leaves the files, and what they hold is the reader's to look over;
 * or the store leaves the rule, where git is meant to track it. Past
 * MAX_NAMED paths, one command for the store's directory where every path
 * is a plain name in it, else the first of them: the rest are named once
 * those are out.
 */
function ignoredWayOut(found: readonly Ignored[]): string {
  const [f] = found;
  const paths = found.map(g => g.tracked);
  const few = paths.length <= MAX_NAMED;
  const plain = found.every(g => g.tracked === g.file);
  const from = `git -C ${spelledWord(displayPath(f.named))}`;
  const out = few ? `\`${from} rm --cached -- ${paths.map(gitWord).join(' ')}\` takes ${paths.length > 1 ? 'the paths' : 'the path'} out of git, which leaves the ${paths.length > 1 ? 'files' : 'file'}`
    : plain ? `\`${from} rm -r --cached -- .\` takes every path under the store's directory out of git, which leaves the files`
      : `\`${from} rm --cached -- ${paths.slice(0, MAX_NAMED).map(gitWord).join(' ')}\` takes the first of the paths out of git, which leaves the files, and the rest are named once those are out`;
  const lists = [
    ...(found.some(g => g.file === CONFIRM_FILE) ? [`\`${getBinaryName()} confirm list\``] : []),
    ...(found.some(g => g.file === ALIASES_FILE) ? [`\`${getBinaryName()} alias list\``] : []),
  ];
  const look = found.length === 1 ? `look over what ${fileWords(f.file).short} holds` : 'look over what they hold';
  return `${out}; then ${look}${lists.length > 0 ? `: ${lists.join(', ')}` : ''}; or, if git is meant to track this store, take the store out of that rule`;
}

/** `ignored` findings as files a write is refused with: the first MAX_NAMED, with the one way out. */
function ignoredFiles(found: readonly Ignored[]): UnreadableFile[] {
  if (found.length === 0) return [];
  const way = ignoredWayOut(found);
  const more = found.length - MAX_NAMED;
  const fix = `${way.charAt(0).toUpperCase()}${way.slice(1)}.${more > 0 ? ` (${more} more of the store's files are as these.)` : ''}`;
  return found.slice(0, MAX_NAMED).map((f): UnreadableFile => {
    const path_ = shown(f, f.tracked);
    return {
      kind: f.file === CONFIRM_FILE ? 'confirm' : f.file === ALIASES_FILE ? 'aliases' : 'entry',
      path: path.join(f.named, f.file),
      reason: 'git',
      git: {
        why: `is a file git tracks${path_ === here(f, f.file) ? '' : ` (${path_})`} while its own rules ignore it (${f.rule}), and may hold the text of a branch`,
        fix,
      },
    };
  });
}

/** `printf '{}\n' > <file>` for each, to paste: an empty list, an empty map. */
function emptyByHand(found: readonly (Where & { file: Sidecar })[]): string {
  return found.map(f => `\`printf '{}\\n' > ${spelledWord(displayPath(path.join(f.named, f.file)))}\``).join(' and ');
}

/** Why a run asks, for the `absent` findings of one store, as one clause. */
function absentReason(found: readonly Absent[]): string {
  const both = found.length > 1;
  const list = found[0].file === CONFIRM_FILE;
  const files = found.map(f => `${fileWords(f.file).what} ${here(f, f.file)}`).join(' and ');
  const unknown = both ? 'what they held' : list ? 'what a list there flagged' : 'what a name ran by a map there';
  return `${files} ${both ? 'are' : 'is'} not on this disk, and ${NO_TRACE}, so ${unknown} is not known `
    + `(if this store has ${both ? 'neither' : 'none'} to keep, ${both ? 'empty ones end' : 'an empty one ends'} this: ${emptyByHand(found)})`;
}

/**
 * The way out of a `second` finding, as a clause. With the store's own
 * path known (`keep`), the others leave git and that one is written back.
 * Without it (an entry file tracked under two names in the store's own
 * directory is two keys, #300; a store two levels down whose parent git
 * has under two spellings) which path stays is the reader's to say: a way
 * is printed for each path kept, each a pair that was run. Every command
 * names its paths: one printed with a placeholder failed when pasted (the
 * confirmation pass on #351). Past MAX_NAMED paths the first of them are
 * printed, each still taking every other path out of git.
 */
function secondWayOut(f: Second): string {
  const { short } = fileWords(f.file);
  if (f.keep === undefined) {
    // Neither is put first as the likely one: which of them this disk
    // lists is the order git wrote them in a checkout, and a fresh clone
    // has the other (review of #351).
    const untold = `which of them is the store's own cannot be told from here, and the one that stays is what ${short} will hold`;
    const from = `git -C ${spelledWord(displayPath(f.named))}`;
    const keeping = (kept: string): string => `\`${from} rm --cached -- ${f.tracked.filter(t => t !== kept).map(gitWord).join(' ')}\` then \`${gitFromStore(f, 'checkout', kept)}\``;
    const shows = (paths: readonly string[]): string => paths.map(t => `\`${gitShowFromStore(f, t)}\``).join(', ');
    if (f.tracked.length === 2) {
      return `${untold}: read each as git has it (${shows(f.tracked)}), then take the one that does not belong out of git, which leaves the file, and write the other back as git has it: `
        + `${keeping(f.tracked[0])}, or ${keeping(f.tracked[1])}`;
    }
    const named = f.tracked.slice(0, MAX_NAMED);
    const more = f.tracked.length - named.length;
    return `${untold}: read each as git has it (${shows(named)}${more > 0 ? `, and the other ${more} the same way` : ''}), then take all but the one that belongs out of git, which leaves the file, and write that one back as git has it: `
      + `${named.map(keeping).join(', or ')}${more > 0 ? `, or the same with one of the other ${more} kept` : ''}`;
  }
  const others = f.tracked.filter(t => t !== f.keep);
  return `take the other out of git, which leaves the file: ${others.map(t => `\`${gitFromStore(f, 'rm --cached', t)}\``).join(', ')}; `
    + `then \`${gitFromStore(f, 'checkout', f.keep)}\` writes ${short} as git has it`;
}

/** A `second` finding as a file a write is refused with. */
function secondFile(f: Second): UnreadableFile {
  const way = secondWayOut(f);
  return {
    kind: f.file === CONFIRM_FILE ? 'confirm' : f.file === ALIASES_FILE ? 'aliases' : 'entry',
    path: path.join(f.named, f.file),
    reason: 'git',
    git: {
      why: `is one file on this disk under ${f.tracked.length} paths that git tracks (${f.tracked.map(t => shown(f, t)).join(' and ')}), and may hold the text of another`,
      fix: `${way.charAt(0).toUpperCase()}${way.slice(1)}.`,
    },
  };
}

/**
 * The way out of a `foreign` finding, as a clause. Git has no path of the
 * store's own to write the file back from, so there is one command, and
 * what the file holds is the reader's to look over.
 */
function foreignWayOut(f: Foreign): string {
  const { short } = fileWords(f.file);
  return `\`${gitFromStore(f, 'rm --cached', f.tracked)}\` takes the path out of git, which leaves the file; git tracks no path of the store's own to write ${short} back from, so look over what it holds: `
    + `\`${getBinaryName()} ${f.file === CONFIRM_FILE ? 'confirm' : 'alias'} list\``;
}

/** A `foreign` finding as a file a write is refused with. */
function foreignFile(f: Foreign): UnreadableFile {
  const way = foreignWayOut(f);
  return {
    kind: f.file === CONFIRM_FILE ? 'confirm' : 'aliases',
    path: path.join(f.named, f.file),
    reason: 'git',
    git: {
      why: `is one file on this disk with ${shown(f, f.tracked)}, which git tracks, while git does not track it under its own name, and may hold that path's text`,
      fix: `${way}.`,
    },
  };
}

/**
 * #305 F156, F157: for the store's write that would make a confirmation
 * list or an alias map where the disk has none (`absent`: which). With the
 * list deleted by a checkout, an ordinary write (an alias, a removal, a
 * reset) made a new, empty one; git then tracked one path, the disk had a
 * list, and nothing told the state from an edit: the flagged entries ran
 * unasked again. An alias map made the same way hides that the names it
 * held are gone, and a name can then run another store's entry.
 *
 * Empty when the store may make them: outside a git work tree. Inside
 * one, the files to refuse the write with: git tracks them, or git gave no
 * answer on whether it does, or git tracks none and nothing says whether
 * there was one (F159: a checkout and back took the list of a store git
 * ignores, and the next write made an empty one). The file to make by hand
 * is for the last two: a store that never had one could not be written
 * there otherwise. A store's first write is not here: `born`, in
 * sidecarRefusal.
 */
function absentFiles(found: readonly TrackedListFinding[], absent: readonly Sidecar[]): UnreadableFile[] {
  if (absent.length === 0) return [];
  const kindOf = (file: Sidecar): 'confirm' | 'aliases' => file === CONFIRM_FILE ? 'confirm' : 'aliases';
  const missing = found.filter((f): f is Missing => f.kind === 'missing' && absent.includes(f.file));
  const none = found.filter((f): f is Absent => f.kind === 'absent' && absent.includes(f.file));
  const unanswered = found.find(f => f.kind === 'unanswered');
  // Git said nothing of what it tracks: that is then the one finding.
  if (unanswered?.kind === 'unanswered' && missing.length === 0 && none.length === 0) {
    const { named, head, said } = unanswered;
    const files = absent.map(file => path.join(named, file));
    const make = files.map(file => `\`printf '{}\\n' > ${spelledWord(displayPath(file))}\``).join(' and ');
    const none = absent.length > 1 ? 'neither file' : absent[0] === CONFIRM_FILE ? 'no confirmation list' : 'no alias map';
    const byHand = `if git tracks ${none} for this store, make ${absent.length > 1 ? 'empty ones' : 'an empty one'} by hand: ${make}.`;
    return absent.map((file, n): UnreadableFile => ({
      kind: kindOf(file), path: files[n], reason: 'git',
      git: head !== undefined
        ? {
          why: `is not on this disk, and git is not asked whether it tracks one while ${spelledWord(displayPath(head))} is on the way up from it`,
          fix: `Remove or rename that \`HEAD\` if it does not belong; or, ${byHand}`,
        }
        : {
          why: `is not on this disk, and git gave no answer on whether it tracks one${said === undefined ? '' : ` (${said})`}`,
          fix: `Get git to answer; or, ${byHand}`,
        },
    }));
  }
  // One command for all of them: each is read back from the store.
  const all = (verb: string): string => missing.slice(1).reduce((cmd, f) => `${cmd} ${gitWord(f.tracked)}`, gitFromStore(missing[0], verb, missing[0].tracked));
  const gone = missing.length > 1 ? 'they are' : missing.length === 1 ? `${fileWords(missing[0].file).short} is` : '';
  // F159: git tracks none, and nothing says whether there was one.
  const keep = none.length > 1 ? 'neither to keep' : none.length === 1 ? `no ${none[0].file === CONFIRM_FILE ? 'list' : 'map'} to keep` : '';
  return [
    ...missing.map((f): UnreadableFile => ({
      kind: kindOf(f.file), path: path.join(f.named, f.file), reason: 'git',
      git: {
        why: `is not on this disk, and git tracks it (${shown(f, f.tracked)})`,
        fix: `\`${all('checkout')}\` writes ${missing.length > 1 ? 'them' : 'it'} back; if ${gone} meant to be gone, \`${all('rm --cached')}\` takes ${missing.length > 1 ? 'them' : 'it'} out of git, and ${missing.length > 1 ? 'empty ones stand in for them' : 'an empty one stands in for it'}: ${emptyByHand(missing)}.`,
      },
    })),
    ...none.map((f): UnreadableFile => ({
      kind: kindOf(f.file), path: path.join(f.named, f.file), reason: 'git',
      git: {
        why: `is not on this disk, and ${NO_TRACE}`,
        fix: `If this store has ${keep}, make ${none.length > 1 ? 'empty ones' : 'an empty one'} by hand: ${emptyByHand(none)}.`,
      },
    })),
  ];
}

/** What a write is refused with where the confirmation list or the alias map is gone and may be in git. */
function missingSidecarLead(absent: readonly UnreadableFile[]): string {
  const what = absent.length > 1 ? 'confirmation list and alias map are' : absent[0]?.kind === 'aliases' ? 'alias map is' : 'confirmation list is';
  return `Refusing to write to a store whose ${what} missing`;
}

/**
 * The refusal of a store write, asked of git once, or undefined.
 *
 * `absent`: the sidecars the disk does not have, which the write would
 * make (absentFiles).
 *
 * `changing`: the sidecars on the disk that the write changes. Refused
 * while git tracks a second path that is that file (#305 F155, review of
 * #351): the list on the disk may be another branch's, and the way out
 * printed for that state writes the file back as git has it, over the
 * change. A flag set there was gone again, and its entry ran unasked.
 * A git that gives no answer refuses nothing here: the file is on the
 * disk, and git has shown nothing wrong with it. Nor does a file git
 * tracks and ignores (F159): its way out leaves the file as it is.
 *
 * `born`: this write made the store's directory. Its list and its map are
 * not there because nothing is, and the write makes them, unless git
 * tracks one or gives no answer.
 */
export function sidecarRefusal(storeDir: string, absent: readonly Sidecar[], changing: readonly Sidecar[], born = false): StoreUnreadableError | undefined {
  if (absent.length === 0 && changing.length === 0) return undefined;
  const found = trackedFindings(storeDir).filter(f => !(born && f.kind === 'absent'));
  const gone = absentFiles(found, absent);
  if (gone.length > 0) return new StoreUnreadableError(gone, 'write', missingSidecarLead(gone));
  const twice = found.filter((f): f is Second => f.kind === 'second' && changing.some(file => file === f.file));
  if (twice.length === 0) return undefined;
  const what = twice.length > 1 ? 'a confirmation list and an alias map' : twice[0].file === CONFIRM_FILE ? 'a confirmation list' : 'an alias map';
  return new StoreUnreadableError(twice.map(secondFile), 'write', `Refusing to change ${what} that git tracks under more than one path`);
}

/** The store `id` names, from the registry store.ts fills: undefined with no project store, and under a mocked store. */
function storeDirOf(id: 'project' | 'global'): string | undefined {
  try {
    return replyStoreDir(id);
  } catch {
    return undefined; // no project store
  }
}

function onDisk(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * sidecarRefusal for the write pre-flight (assertSidecarsWritable), which
 * names a store and the sidecars the command will write, and looks before
 * its first write: `set k v -a x` over MCP wrote the value, then met the
 * store's refusal at the alias.
 */
registerSidecarProbe((sourceId, kinds) => {
  if (sourceId !== 'project' && sourceId !== 'global') return undefined;
  const store = storeDirOf(sourceId);
  if (store === undefined) return undefined; // the write refuses on its own
  const absent = SIDECARS.filter(file => !onDisk(path.join(store, file)));
  const written = kinds.map(kind => kind === 'confirm' ? CONFIRM_FILE : ALIASES_FILE);
  return sidecarRefusal(store, absent, written.filter(file => !absent.includes(file)));
});

/**
 * #305 F155, F157 (review of #351): for a write that takes what it writes
 * from the stores' own files. A rename moves an entry with its alias and
 * its flag; a copy copies an entry and its flag. Made while git tracks a
 * second path that is the list's file, the rename found no flag in the
 * other branch's list, and once the printed commands had written the list
 * back the command ran unasked under its new name; made out of an entry
 * file that may hold another branch's text, it took that text to a key
 * git says nothing about. Refused where the run gate would not rely on
 * those files, for everything the gate asks git about: any path tracked
 * twice, a list or a map that the disk does not have, one git tracks only
 * under a path that is not its own, a file git tracks and ignores (F159),
 * and a list that is not on the disk where git gives no answer. One
 * exception: a git that gives no answer while the files are on the disk
 * refuses nothing. Both stores: the flag may be in either list.
 *
 * `doing`: `rename 'a'`. `because`: why it needs the files, a clause.
 */
export function assertStoresAsGitHasThem(doing: string, because: string): void {
  const seen = new Set<string>();
  for (const id of ['project', 'global'] as const) {
    const dir = storeDirOf(id);
    if (dir === undefined || seen.has(dir)) continue;
    seen.add(dir);
    const found = trackedFindings(dir);
    if (found.length === 0) continue;
    const absent = SIDECARS.filter(file => !onDisk(path.join(dir, file)));
    const gone = absentFiles(found, found.every(f => f.kind === 'unanswered') ? absent.filter(file => file === CONFIRM_FILE) : absent);
    if (gone.length > 0) {
      const what = gone.length > 1 ? 'confirmation list and alias map are' : gone[0].kind === 'aliases' ? 'alias map is' : 'confirmation list is';
      throw new StoreUnreadableError(gone, 'write', `Refusing to ${doing} while the ${id} store's ${what} missing (${because})`);
    }
    // Every other thing the run gate asks for. A list by name here would
    // go stale with the next kind: a copy made where git tracks the list
    // only under another path carried no flag (review of #351).
    const files: UnreadableFile[] = [];
    const ignored: Ignored[] = [];
    let twice = false;
    for (const f of found) {
      switch (f.kind) {
        case 'second':
          files.push(secondFile(f));
          twice = true;
          break;
        case 'foreign':
          files.push(foreignFile(f));
          break;
        case 'ignored':
          ignored.push(f);
          break;
        case 'missing': // refused above: the file is not on the disk
        case 'absent': // refused above, too
        case 'unanswered': // the exception: the files are on the disk, and git has shown nothing wrong with them
          break;
        default:
          f satisfies never;
      }
    }
    const foreign = files.length > 0;
    files.push(...ignoredFiles(ignored));
    if (files.length > 0) {
      const how = twice ? `git tracks more than one path for a file of the ${id} store`
        : foreign ? `git tracks a file of the ${id} store only under a path that is not its own`
          : `git tracks a file of the ${id} store that its own rules ignore`;
      throw new StoreUnreadableError(files, 'write', `Refusing to ${doing} while ${how} (${because})`);
    }
  }
}

/**
 * For the run gates: why a run asks, one clause for each thing git shows
 * of a store that the store does not read; none when git shows nothing,
 * when no store is in a work tree, and when no store is registered (a
 * suite that mocks the store). Starts git: called only for a run that
 * would otherwise go unasked, or that asks for one alias map alone that no
 * run asked for before: the project's own (#305 F160), or the global one
 * for a run that reads no other (the review of #354). Which those are:
 * unreadable.ts, ownAliasMapUnread.
 */
export function confirmListInGitReasons(): string[] {
  const reasons: string[] = [];
  const seen = new Set<string>();
  for (const id of ['project', 'global'] as const) {
    const dir = storeDirOf(id);
    if (dir === undefined || seen.has(dir)) continue;
    seen.add(dir);
    const found = trackedFindings(dir);
    const absent = found.filter((f): f is Absent => f.kind === 'absent');
    const ignored = found.filter((f): f is Ignored => f.kind === 'ignored');
    for (const finding of found) {
      if (finding.kind !== 'absent' && finding.kind !== 'ignored') reasons.push(trackedListReason(finding));
      // In the order found: each kind's clause where its first one is.
      else if (finding === absent[0]) reasons.push(absentReason(absent));
      else if (finding === ignored[0]) reasons.push(ignoredReason(ignored));
    }
  }
  return reasons;
}
