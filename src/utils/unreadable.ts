// Store files that exist but do not parse (#215, step 1).
//
// A store is committed to git, so two committers writing the same key leave
// conflict markers in `<key>.json` (or in a sidecar) at the next merge. The
// store used to skip such a file behind a debug line, which made a conflict
// indistinguishable from an absence: `get` said "not found", the bootstrap
// showed no handoff, and the next `set` replaced the file — discarding both
// sides of the conflict without a word. An unparseable store file is an
// error, and this module is the vocabulary for saying so.
//
// No store imports here: directoryStore.ts, store.ts and the commands all
// depend on this file.

import fs from 'fs';
import path from 'path';
import { getBinaryName } from './binaryName';
import { inWorkTree, workTreeTop } from './gitIndex';
import { shellSpelling } from './keyCollision';

/**
 * `reply` (#189): a reply file, or `_replies` itself (no key). The store's
 * scans never list one — only `lint`, a `get` of the reply's entry
 * (threadView.ts) and the reply commands read them — so no other command
 * warns about a broken reply, and none blocks its post.
 */
export type UnreadableKind = 'entry' | 'aliases' | 'confirm' | 'reply';

/**
 * `conflict`: git conflict markers. `parse`: anything else that fails to
 * parse. `read`: not a regular file the store can read — a symbolic link
 * (never followed, #159), a directory, or a file it may not read (#283).
 * `name` (#305 F152): an alias map or a confirmation list whose directory
 * lists it under another name, which a disk that folds names opens for the
 * store's path. Whatever it holds, it is not read as the store's.
 * `git` (#305 F156): a confirmation list that is not on the disk, where a
 * write would make a new one, while git tracks one or gives no answer
 * (trackedList.ts, which gives the words in `git`). Thrown for that write;
 * no scan reports it.
 */
export type UnreadableReason = 'conflict' | 'parse' | 'read' | 'name' | 'git';

export interface UnreadableFile {
  kind: UnreadableKind;
  /** Absolute path of the file on disk. */
  path: string;
  /** The entry's dotted key, for kind 'entry'; the key a reply's filename names, for kind 'reply'. */
  key?: string;
  reason: UnreadableReason;
  /** For reason 'name': the name the directory lists for the file, when the listing has it. */
  listedAs?: string;
  /** For reason 'git': what is the matter (a clause after the path), and the way out (sentences). */
  git?: { why: string; fix: string };
  /** For reason 'parse', a list or an alias map: the file holds no bytes, or white space only (#305 F163). */
  empty?: true;
  /**
   * Set by the run gates' lookup alone (alias.ts, unreadableGlobalAliasesFor):
   * the global alias map, for a run that reads no other map.
   */
  alone?: true;
}

/**
 * Classify a file that has ALREADY failed to parse. Never call this on a file
 * that parses: a valid entry can hold `<<<<<<<` inside its (escaped) value,
 * and a line-anchored match cannot tell on its own.
 */
export function classifyUnparseable(raw: string): UnreadableReason {
  return /^<{7}(?: |\r?$)/m.test(raw) && /^>{7}(?: |\r?$)/m.test(raw) ? 'conflict' : 'parse';
}

let absoluteDisplayPaths = false;

/**
 * Always name files by absolute path. The MCP server turns this on: it takes
 * its project from RVR_PROJECT or the client's roots, not from its own
 * working directory, so a path relative to that directory points nowhere the
 * reader is — and the fix the messages print is a command to paste.
 */
export function setAbsoluteDisplayPaths(on: boolean): void {
  absoluteDisplayPaths = on;
}

/**
 * Path as the user would type it: relative when it is under the cwd. Never
 * relative to a filesystem root — `path.relative('/', p)` only strips the
 * leading slash, which names a file that exists from nowhere else.
 */
export function displayPath(p: string): string {
  if (absoluteDisplayPaths) return p;
  const cwd = process.cwd();
  if (path.parse(cwd).root === cwd) return p;
  const rel = path.relative(cwd, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
}

/**
 * A key or a path as one word of a command the user pastes (#305 F23): as
 * it is when every character is plain, else in POSIX single quotes, so a
 * key such as `a b;echo x` is one argument and runs nothing.
 */
export function shellWord(s: string): string {
  // #305 R2: a leading `=` is zsh's `=command` expansion.
  return /^[\p{L}\p{M}\p{N}@%+=:,./_-]+$/u.test(s) && !s.startsWith('=') ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * `<cmd> <key><rest><opts>` as a command that runs (#305 R2): a key that
 * starts with `-` would be read as an option, so it goes after `--`, the
 * options before it. `opts` are options (` --keep ours`), `rest` the words
 * after the key (` <value>`).
 */
export function keyCommand(cmd: string, key: string, opts = '', rest = ''): string {
  return key.startsWith('-') ? `${cmd}${opts} -- ${shellWord(key)}${rest}` : `${cmd} ${shellWord(key)}${rest}${opts}`;
}

/**
 * #341 (#305 F126, F127, F133): the flag a hint's `set`, `rm`, `confirm
 * remove`, `confirm set` and `get` carry. The key such a command names came
 * from the store (a file's name, a list's key). Read as any typed name it goes through the aliases, and loses
 * one trailing colon: with an alias of that name, there when the hint was
 * printed or brought in since by a merge or a repaired map, the command
 * deleted, overwrote, ungated, flagged or showed the alias's target. With
 * `--exact` the name is the key itself.
 */
const EXACT = ' --exact';

/**
 * `<bin> set<opts> <key> <value>` as a command that runs: a key holding `=`
 * would be read as a `key=value` pair, and the set would write another
 * entry, so it is named with `--single` (#305 F116). `scope` is ` -G` or ''.
 * With `--exact` (#341): it writes that key, never an alias's target.
 */
export function setCommand(scope: string, key: string, opts = ''): string {
  return keyCommand(`${getBinaryName()} set${scope}${key.includes('=') ? ' --single' : ''}${EXACT}`, key, opts, ' <value>');
}

/**
 * setCommand for any one of `keys`, `<key>` standing for it: with --single
 * when one of them holds `=` (#305 F116).
 */
export function setAnyCommand(scope: string, keys: readonly (string | undefined)[], opts = ''): string {
  return `${getBinaryName()} set${scope}${keys.some(k => k?.includes('=')) ? ' --single' : ''}${EXACT} <key> <value>${opts}`;
}

/** `<bin> get<scope> --exact <key>` as a command that runs, and shows that key (#341, #305 F133). `scope` is ` -G` or ''. */
export function getCommand(scope: string, key: string): string {
  return keyCommand(`${getBinaryName()} get${scope}${EXACT}`, key);
}

/** getCommand for a key the reader fills in. */
export function getAnyCommand(scope: string): string {
  return `${getBinaryName()} get${scope}${EXACT} <key>`;
}

/** `<bin> confirm set<scope> --exact <key>` as a command that runs, and flags the entry of that key (#341, #305 F133). */
export function confirmSetCommand(scope: string, key: string): string {
  return keyCommand(`${getBinaryName()} confirm set${scope}${EXACT}`, key);
}

/** `<bin> rm<scope> --exact <key>` as a command that runs, and removes that key (#341). `scope` is ` -G` or ''. */
export function rmCommand(scope: string, key: string): string {
  return keyCommand(`${getBinaryName()} rm${scope}${EXACT}`, key);
}

/** rmCommand for a key the reader fills in, `placeholder` standing for it. */
export function rmAnyCommand(scope: string, placeholder = '<key>'): string {
  return `${getBinaryName()} rm${scope}${EXACT} ${placeholder}`;
}

/** `<bin> confirm remove<scope> --exact <key>` as a command that runs, and removes the flag listed under that name (#341). */
export function confirmRemoveCommand(scope: string, key: string): string {
  return keyCommand(`${getBinaryName()} confirm remove${scope}${EXACT}`, key);
}

/** confirmRemoveCommand for a flag the reader fills in, `placeholder` standing for its name. */
export function confirmRemoveAnyCommand(scope: string, placeholder = '<name>'): string {
  return `${getBinaryName()} confirm remove${scope}${EXACT} ${placeholder}`;
}

/**
 * `git <verb> <files>` for the user to paste (#305 F23, F51), each path one
 * word. From a working directory outside the work tree the files are in
 * (a project named by RVR_PROJECT or reached through a link, a global
 * store in a repository of its own), git would refuse their paths:
 * `git -C <dir> <verb> ./<name>` instead, the form #338 uses, its paths
 * relative to the first file's directory. `verb` may carry options
 * (`checkout --ours --`).
 */
export function gitCommand(verb: string, files: string[]): string {
  const dir = path.dirname(files[0]);
  if (cwdOutsideWorkTree(dir)) {
    return `git -C ${shellWord(displayPath(dir))} ${verb} ${files.map(f => gitPath(`./${path.relative(dir, f)}`)).join(' ')}`;
  }
  return `git ${verb} ${files.map(f => gitPath(displayPath(f))).join(' ')}`;
}

/**
 * `p` as one word that git reads as that path, from inside the store
 * directory too: `./-…` for one it would read as an option (#305 R2), and
 * `./:…` for one it would read as pathspec magic, `:x.json` being `x.json`,
 * another entry's file (F118). Git matches a wildcard itself, quoted or not,
 * so a path holding one is named `:(literal)…`: `a*.json` is `ab.json` too
 * (F123).
 */
export function gitPath(p: string): string {
  if (/[*?[\\]/.test(p)) return shellWord(`:(literal)${p}`);
  return shellWord(/^[-:]/.test(p) ? `./${p}` : p);
}

/**
 * Whether git started in the working directory finds another work tree than
 * the one `dir` is in: the cwd is outside it, or in a repository nested in it
 * (a submodule, a clone under `vendor/`; #305 R1), and git there would refuse
 * the store's paths. False when `dir` is in none.
 */
function cwdOutsideWorkTree(dir: string): boolean {
  const top = workTreeTop(dir);
  if (top === undefined) return false;
  let cwd: string;
  try {
    cwd = fs.realpathSync(process.cwd());
  } catch {
    return false;
  }
  return workTreeTop(cwd) !== top;
}

function subject(f: UnreadableFile): string {
  if (f.kind === 'entry') return `entry '${f.key ?? path.basename(f.path, '.json')}'`;
  if (f.kind === 'reply') return f.key !== undefined ? `a reply to '${f.key}'` : 'the replies directory';
  return f.kind === 'aliases' ? 'the alias map' : 'the confirmation list';
}

/** `_replies` itself, as opposed to a reply file in it. */
function isRepliesDir(f: UnreadableFile): boolean {
  return f.kind === 'reply' && f.key === undefined;
}

/**
 * #305 F152: the name its directory lists for the file `filePath` opens.
 * The path's own last part when the listing holds exactly that; else the
 * listed name of the same file (device and inode), which a disk that folds
 * names opened for it; undefined when the directory cannot be listed or
 * lists no such file. The listing decides: no name is folded here, since
 * which spellings open a file is the disk's rule (context.confirmGate).
 */
function listedNameOf(filePath: string): string | undefined {
  const dir = path.dirname(filePath);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const base = path.basename(filePath);
  if (names.includes(base)) return base;
  try {
    const opened = fs.lstatSync(filePath, { bigint: true });
    return names.find(name => {
      try {
        const st = fs.lstatSync(path.join(dir, name), { bigint: true });
        return st.dev === opened.dev && st.ino === opened.ino;
      } catch {
        return false;
      }
    });
  } catch {
    return undefined;
  }
}

/**
 * #305 F152: an alias map or a confirmation list that opens at `filePath`
 * and that its directory does not list by that name, as the file the store
 * reports; undefined when the listing holds the name. For a path that
 * opens: a missing file is the caller's to tell first.
 */
export function listedUnderAnotherName(filePath: string, kind: 'aliases' | 'confirm'): UnreadableFile | undefined {
  const listed = listedNameOf(filePath);
  if (listed === path.basename(filePath)) return undefined;
  return { kind, path: filePath, reason: 'name', ...(listed !== undefined ? { listedAs: listed } : {}) };
}

/** `<path> has unresolved git conflict markers` / `<path> is not a valid store file` / `<path> is not a regular file …` / `<path> is listed in its directory as …`. */
export function describeUnreadable(f: UnreadableFile): string {
  if (isRepliesDir(f)) return `${displayPath(f.path)} is not a directory the store can read (a symbolic link, a file, or a directory without permission)`;
  const why = f.reason === 'conflict' ? 'has unresolved git conflict markers'
    : f.reason === 'read' ? 'is not a regular file the store can read (a symbolic link, a directory, or a file without read permission)'
    : f.reason === 'name' ? listedUnder(f)
    : f.reason === 'git' ? f.git?.why ?? 'is not on this disk, and git may track it'
    : f.empty ? 'is an empty file, which is not a valid store file'
    : 'is not a valid store file';
  return `${displayPath(f.path)} ${why}`;
}

/** A path or a name as one word a shell reads back as it is: spelled `$'…'` when it holds anything but printable ASCII. */
export function spelledWord(s: string): string {
  return shellSpelling(s) ?? shellWord(s);
}

/**
 * #305 F152: what the directory lists for a sidecar it does not list by
 * the store's name. The listed name is spelled when it is not plain ASCII
 * (`$'_con\xef\xac\x81rm.json'`): a ligature prints like the letters it
 * stands for.
 */
function listedUnder(f: UnreadableFile): string {
  return f.listedAs !== undefined
    ? `is listed in its directory as ${spelledWord(f.listedAs)}, a name this disk opens for it`
    : 'opens a file its directory does not list under that name';
}

/**
 * #305 F152: the way out of a sidecar listed under another name. No store
 * command is one: the store's own write goes through the listed name and
 * leaves it (run on APFS). The file may be one a merge brought, holding
 * another list than the store's, so it is read before it is renamed; and a
 * confirmation list is never deleted (F122).
 */
function nameHint(f: UnreadableFile, named = false): string {
  const want = path.basename(f.path);
  const mv = f.listedAs !== undefined
    ? ` (\`mv ${spelledWord(displayPath(path.join(path.dirname(f.path), f.listedAs)))} ${spelledWord(displayPath(f.path))}\`)`
    : '';
  const never = f.kind === 'confirm' ? ' Never delete it: every entry it flags would then run unasked.' : '';
  const lead = named ? `The text of ${displayPath(f.path)} may be another file's: read it` : 'Its text may be another file\'s: read it';
  return `${lead}, then rename it to \`${want}\`${mv}.${never}`;
}

/**
 * How to get out of it. For a conflict in an entry or a sidecar, `resolve`
 * (#215 step 3): it shows both sides of an entry, keeps the one chosen and
 * saves the other as a note in the entry's thread, and merges a sidecar.
 * Hand-merging the JSON is not suggested — `_README.md` declares hand edits
 * unsupported. The commands are written so that copying the first one
 * verbatim is valid, and the choice of side is named as the user's: an agent
 * that picks one to unblock itself puts the other committer's entry aside.
 */
export function resolutionHint(f: UnreadableFile): string {
  if (f.reason === 'conflict') return conflictHint(f);
  if (isRepliesDir(f)) {
    return `Replace ${displayPath(f.path)} with a directory, or delete it by hand (the store does not follow a symbolic link or read through a file in its place).`;
  }
  // A reply is a file of its own, append-only, that nothing else refers to.
  if (f.kind === 'reply') {
    return f.reason === 'read' ? readHint(`Replace ${displayPath(f.path)}`, 'it')
      : `Restore ${displayPath(f.path)} from version control or a backup, or delete it: a reply is a file of its own that nothing else refers to.`;
  }
  // #305 F152: before the kinds: a sidecar listed under another name has one way out, whichever it is.
  if (f.reason === 'name') return nameHint(f);
  // #305 F156: trackedList.ts ran the commands it gives.
  if (f.reason === 'git') return f.git?.fix ?? '';
  if (f.kind === 'confirm') return f.empty ? emptyListHint([f], displayPath(f.path)) : confirmListHint(f.reason, displayPath(f.path));
  // Not "delete it": in a git work tree a run asks for a map that is not there, so that was a first step of two.
  if (f.reason === 'read' && f.kind === 'aliases') return aliasReadHint(`Replace ${displayPath(f.path)}`);
  return f.reason === 'read' ? readHint(`Replace ${displayPath(f.path)}`, 'it') : restoreHint(`Restore ${displayPath(f.path)}`, removalCommand(f));
}

/**
 * #305 F122 (owner decision 2026-12-06, in place of L17's for this file): the
 * way out of a confirmation list the store cannot read names no command or
 * delete that empties it, since every entry it flags would then run unasked.
 * F128: a list that parses but holds a value that is not `true` is reported
 * as invalid too, so the hint says what a list holds.
 */
function confirmListHint(reason: 'parse' | 'read', it: string): string {
  return reason === 'read'
    ? `Replace ${it} with a regular file that holds every flag of the list, from version control or a backup copy of it, not a \`data export\` file `
      + '(the store does not follow a symbolic link, read a directory, or read a file without permission). Never delete it: every entry it flags would then run unasked.'
    : `Restore ${it} from version control or a backup copy of it (not a \`data export\` file: that is no list, and the store refuses it too), or ${byHandWayOut('confirm', undefined, false)}.`
    + ' A list holds `"<key>": true` lines and nothing else: a line with any other value makes the file invalid.';
}

/**
 * #305 F163: the way out of a list that is an empty file. There is no line
 * in it to keep, so F122's "edit the file by hand, keeping every line" says
 * nothing, and its reason for naming no command that empties a list (every
 * entry it flags would then run unasked) does not hold for a file that
 * flags nothing as it is. Whether the flags it held are to be had back is
 * the user's to say: restore it, or state that there are none to keep by
 * making the list the store writes for none, as the message for a list that
 * is not on the disk prints (trackedList.ts).
 */
function emptyListHint(lists: UnreadableFile[], it: string): string {
  return `Restore ${it} from version control or a backup copy of it (not a \`data export\` file: that is no list, and the store refuses it too). `
    + `If this store has no flag to keep, a list that holds none ends this: ${emptyListCommands(lists)}.`;
}

/** The command that writes a list that holds no flag, for each of `lists`. */
function emptyListCommands(lists: UnreadableFile[]): string {
  return lists.map(f => `\`printf '{}\\n' > ${spelledWord(displayPath(f.path))}\``).join(' and ');
}

/**
 * A conflict `resolve` settles: an entry or a sidecar. A reply file never
 * conflicts unless edited by hand: git's whole-file way. Outside a git work
 * tree there is no `git add` to name, and `resolve` keeps no side of an
 * entry or an alias map, whose sides only the markers give there (#305
 * F53, F72).
 */
function conflictHint(f: UnreadableFile): string {
  const p = displayPath(f.path);
  const bin = getBinaryName();
  const global = inGlobalStore(f);
  const g = global ? ' -G' : '';
  const outside = !inWorkTree(path.dirname(f.path));
  const add = `\`${gitCommand('add', [f.path])}\``;
  // #305 F110: a file `resolve` cannot rebuild both sides of (outside a git
  // work tree, markers that give no two valid files): the way out its
  // refusal gives, never `resolve`.
  const cannot = rebuildRefusal(f, global);
  if (cannot !== undefined) return `\`resolve\` cannot rebuild both sides of it: ${cannot}`;
  if (f.kind === 'entry') {
    const key = f.key ?? path.basename(f.path, '.json');
    if (outside) {
      return `Which side to keep is the user's call: \`${keyCommand(`${bin} resolve${g}`, key)}\` shows both sides, but keeps neither here (it is not in a git work tree): `
        + `${outsideWorkTreeWayOut('entry', key, global, p)}.`;
    }
    // #305 R2: `--keep` after a key that starts with `-` would follow `--`: named whole.
    const keep = key.startsWith('-') ? keyCommand(`${bin} resolve${g}`, key, ' --keep ours') : '--keep ours';
    return `Which side to keep is the user's call: \`${keyCommand(`${bin} resolve${g}`, key)}\` shows both sides, and \`${keep}\` (or \`theirs\`) `
      + `keeps one and saves the other as a note in its thread; then ${add}.`;
  }
  if (f.kind === 'aliases') {
    if (outside) {
      return `Which side to keep is the user's call (it is not in a git work tree, so \`${bin} resolve${g} _aliases\` does not merge it): `
        + `${outsideWorkTreeWayOut('aliases', undefined, global, p)}.`;
    }
    return `\`${bin} resolve${g} _aliases\` merges both sides (where they disagree, which side wins is the user's call: \`--keep ours\` or \`theirs\`); `
      + `then ${add}.`;
  }
  if (f.kind === 'confirm') return `\`${bin} resolve${g} _confirm\` merges both sides, keeping every flag${outside ? '' : `; then ${add}`}.`;
  // #305 R3: a reply outside a git work tree: no `git checkout` to name.
  if (outside) return `Which side to keep is the user's call: ${outsideWorkTreeWayOut('reply', undefined, global, p)}.`;
  return gitConflictHint(f.path);
}

/**
 * #305 F72: outside a git work tree, the way out of a conflict that
 * `resolve` does not settle there, by hand and through the store. A
 * confirmation list is edited, never deleted: every entry it flags would
 * then run unasked.
 */
export function byHandWayOut(kind: 'entry' | 'aliases' | 'confirm' | 'reply', key: string | undefined, global: boolean, among: readonly (string | undefined)[] = []): string {
  const bin = getBinaryName();
  const g = global ? ' -G' : '';
  if (kind === 'entry') return `copy the value to keep from the file, delete the file by hand, then \`${key !== undefined ? setCommand(g, key) : setAnyCommand(g, among)}\``;
  if (kind === 'aliases') return `delete the file by hand, then re-add each alias to keep: \`${bin} alias set${g} <name> <key>\``;
  if (kind === 'reply') return 'restore it from a backup, or delete it by hand (a reply is a file of its own: nothing else goes with it)';
  return 'edit the file by hand, keeping every `"<key>": true` line in it (never delete it: every entry it flags would then run unasked)';
}

/**
 * #305 F53: outside a git work tree, how to keep a side of an entry or an
 * alias map, which `resolve` reads there only from the markers, or of a reply
 * (R3), which it does not read: the version control that tracks the store,
 * else by hand.
 */
export function outsideWorkTreeWayOut(kind: 'entry' | 'aliases' | 'reply', key: string | undefined, global: boolean, p: string): string {
  return `keep it with the version control that tracks the store (yadm, vcsh, git with \`--git-dir\`): its \`checkout --ours -- ${gitPath(p)}\` (or \`--theirs\`), `
    + `then its \`add\`; with none, ${byHandWayOut(kind, key, global)}`;
}

function gitConflictHint(file: string): string {
  return `Which side to keep is the user's call: \`${gitCommand('checkout --ours --', [file])}\` (or \`--theirs\`), then \`${gitCommand('add', [file])}\`.`;
}

/**
 * The fix for conflicts named in one list: `resolve`, by key or sidecar name.
 * #305 F53: outside a git work tree `resolve` keeps no side of an entry and
 * merges no alias map, so there the fix is the way out conflictHint names;
 * a list with files on both sides of that line says which holds where.
 */
function sharedConflictHint(files: UnreadableFile[], listed: readonly UnreadableFile[] = files): string {
  const bin = getBinaryName();
  const conflicted = files.filter(f => f.reason === 'conflict' && f.kind !== 'reply');
  // #305 F110: a file `resolve` cannot rebuild gets the way out its refusal gives, after the rest;
  // one the list leaves out (the bootstrap's `… and N more`) is not named.
  const cannot = conflicted.filter(f => listed.includes(f)).flatMap(f => {
    const text = rebuildRefusal(f, inGlobalStore(f));
    return text !== undefined ? [{ f, said: `\`resolve\` cannot rebuild both sides of ${displayPath(f.path)}: ${text}` }] : [];
  });
  const sided = conflicted.filter(f => !cannot.some(c => c.f === f));
  const own = cannot.map(c => ` ${c.said}`).join('');
  if (sided.length === 0 && cannot.length > 0) return own.slice(1);
  const inTree = sided.filter(f => inWorkTree(path.dirname(f.path)));
  const outside = sided.length - inTree.length;
  // #305 F93: a file of the global store is resolved with -G.
  const g = inTree.some(inGlobalStore) ? ', with -G in the global store' : '';
  // #305 F93: a store in a work tree the cwd is outside of (a global store in
  // a repository of its own) is added with `git -C`, as gitCommand names it.
  const dirs = [...new Set(inTree.map(f => path.dirname(f.path)))];
  const away = dirs.filter(cwdOutsideWorkTree);
  const near = away.length === 0 || away.length < dirs.length;
  const add = [
    ...(near ? ['`git add <file>`'] : []),
    ...away.map(d => `\`git -C ${shellWord(displayPath(d))} add ./<file>\`${near || away.length > 1 ? ` for a file in ${displayPath(d)}` : ''}`),
  ].join(', or ');
  const settles = `\`${bin} resolve <key>\` (or \`_aliases\`, \`_confirm\`${g}) shows both sides of a conflicted file, `
    + `and \`--keep ours\` (or \`theirs\`) settles it; then ${add}`;
  if (outside === 0) return `Which side to keep is the user's call: ${settles}.${own}`;
  const neither = `\`${bin} resolve <key>\` shows both sides of an entry but keeps neither, and does not merge \`_aliases\` (\`_confirm\` it still merges, keeping every flag): `
    + 'keep a side with the version control that tracks the store (yadm, vcsh, git with `--git-dir`): its `checkout --ours -- <file>` (or `--theirs`), then its `add`; '
    + `with none, for an entry, ${byHandWayOut('entry', undefined, false, sided.map(f => f.key))}; for the alias map, ${byHandWayOut('aliases', undefined, false)} (with -G in the global store)`;
  if (outside === sided.length) return `Which side to keep is the user's call, and here, outside a git work tree, ${neither}.${own}`;
  return `Which side to keep is the user's call. In a git work tree, ${settles}. Outside one, ${neither}.${own}`;
}

/**
 * For a file that is simply not valid (truncated, emptied, hand-edited):
 * restore it, or remove it through the store (#305 L17, owner decision
 * 2026-11-28) — `rm` removes an invalid entry file, `data reset` replaces an
 * invalid alias map (L16). Neither touches a conflict: that is the user's
 * call. A confirmation list is never removed (confirmListHint).
 */
function restoreHint(lead: string, removal: string): string {
  return `${lead} from version control or a backup, or remove it: ${removal}.`;
}

/** Whether the global store listed `f` (its fix needs -G). No I/O. */
function inGlobalStore(f: UnreadableFile): boolean {
  try {
    return sources.get('global')?.list().some(g => g.path === f.path) ?? false;
  } catch {
    return false;
  }
}

/**
 * The command that removes the invalid file `f` through the store.
 * `data reset` asks before it resets, and where there is no terminal to
 * answer at it refuses: the hint says what to add there
 * (the review of #353, owner decision 2026-12-14), since for a copy refused
 * for an alias map this is the one way out the refusal prints. sharedHints
 * says the same of it: that function states the fix once for several files,
 * and is printed on the front page and, in text, as the last line of the
 * warning for two or more files. The first fix round left it out (found by
 * the author and by the round's confirmation pass). There the reset stands
 * beside `rm --exact`, which needs nothing added where there is no terminal
 * (it removes the file at once there; at a terminal it asks), so the
 * sentence names the reset.
 */
const NO_TERMINAL = 'where there is no terminal to answer at, add `--force`';

function removalCommand(f: UnreadableFile): string {
  const bin = getBinaryName();
  const g = inGlobalStore(f) ? ' -G' : '';
  if (f.kind === 'entry') return `\`${rmCommand(g, f.key ?? path.basename(f.path, '.json'))}\``;
  return `\`${bin} data reset aliases${g}\`, which empties it (it asks first; ${NO_TERMINAL})`;
}

/** readHint for an alias map, which in a git work tree must be there: deleting it was a first step of two. */
function aliasReadHint(lead: string): string {
  return `${lead} with a regular file: the map from a backup, or \`{}\` for no alias (the store does not follow a symbolic link, read a directory, or remove a file it cannot read).`;
}

/**
 * For a path that is not a regular file (#283): a link a cloned repository
 * shipped, a directory in the file's place. Version control would only bring
 * the link back, so the way out is a real file or none.
 */
function readHint(lead: string, it: string): string {
  return `${lead} with a regular file, or delete ${it} by hand (the store does not follow a symbolic link, read a directory, or remove a file it cannot read).`;
}

/**
 * The fix stated once for a list of files: one line when they are all the
 * same kind of broken, one labelled line per kind when the list mixes them —
 * the git commands do nothing for a file that is merely invalid.
 */
function sharedHints(files: UnreadableFile[], listed: readonly UnreadableFile[] = files): string[] {
  // #305 F93: one file of a kind is "it", not "each".
  const each = (reason: UnreadableReason): string => (files.filter(f => f.reason === reason).length === 1 ? 'it' : 'each');
  // #305 F122: a confirmation list among them gets its own way out, alone or after the others'.
  const withConfirmList = (reason: 'parse' | 'read', hint: string): string => {
    const broken = files.filter(f => f.reason === reason);
    const lists = broken.filter(f => f.kind === 'confirm');
    if (lists.length === 0) return hint;
    // #305 F163: lists that are empty files have a way out of their own.
    // The review of #354, 1.3: with a list of each kind, each gets its own:
    // F122's alone says to keep every line of a file that has none.
    const empty = lists.filter(f => f.empty);
    const listHint = (it: string): string => (empty.length === lists.length ? emptyListHint(lists, it)
      : empty.length === 0 ? confirmListHint(reason, it)
        : `${confirmListHint(reason, it)} The empty file has no line to keep: if its store has no flag to keep, a list that holds none ends this for it: ${emptyListCommands(empty)}.`);
    if (lists.length === broken.length) return listHint(each(reason));
    return `${hint} Not the confirmation list: ${listHint('it').replace(/^./, c => c.toLowerCase())}`;
  };
  // Not "delete it" for an alias map, as resolutionHint.
  const readHintOf = (it: string): string => {
    const others = files.filter(f => f.reason === 'read' && f.kind !== 'confirm');
    const maps = others.filter(f => f.kind === 'aliases').length;
    if (maps === 0) return readHint(`Replace ${it}`, 'it');
    return maps === others.length ? aliasReadHint(`Replace ${it}`) : `${readHint(`Replace ${it}`, 'it')} Not the alias map: ${aliasReadHint('replace it')}`;
  };
  const hints: [UnreadableReason, string, string][] = [
    ['conflict', 'With conflict markers', sharedConflictHint(files, listed)],
    ['parse', 'Not a valid store file', withConfirmList('parse',
      restoreHint(`Restore ${each('parse')}`, `\`${rmAnyCommand('')}\` for an entry, \`${getBinaryName()} data reset aliases\` for the alias map (with -G in the global store; the reset asks first: ${NO_TERMINAL})`))],
    ['read', 'Not a regular file', withConfirmList('read', readHintOf(each('read')))],
    // #305 F152: each such file has its own listed name to rename from.
    ['name', 'Listed under another name', files.filter(f => f.reason === 'name').map(f => nameHint(f, true)).join(' ')],
  ];
  const present = hints.filter(([reason]) => files.some(f => f.reason === reason));
  if (present.length === 1) return [present[0][2]];
  const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);
  return present.map(([, label, hint]) => `${label}: ${lower(hint)}`);
}

/** What the store is doing without the file. */
function consequence(f: UnreadableFile): string {
  if (f.kind === 'entry') return `${subject(f)} is not being read`;
  if (f.kind === 'reply') return f.key !== undefined ? `it is left out of the thread of '${f.key}'` : 'no replies are being read';
  return f.kind === 'aliases' ? 'no aliases are being read' : 'every entry is treated as requiring confirmation to run';
}

/** One self-contained line per file — `warnings[]` and MCP text blocks. */
export function unreadableWarning(f: UnreadableFile): string {
  return `${describeUnreadable(f)} — ${consequence(f)}. ${resolutionHint(f)}`;
}

/**
 * The same report as one block, for a terminal: what is wrong with each file
 * and what it costs, then the fix once. Empty when there is nothing to say.
 */
export function unreadableWarningBlock(files: UnreadableFile[]): string[] {
  if (files.length === 0) return [];
  if (files.length === 1) return [`warning: ${unreadableWarning(files[0])}`];
  const lines = [`warning: ${files.length} store files cannot be read:`];
  for (const f of files) lines.push(`  ${describeUnreadable(f)} — ${consequence(f)}`);
  for (const hint of sharedHints(files)) lines.push(`  ${hint}`);
  return lines;
}

function buildMessage(files: UnreadableFile[], attempted: 'read' | 'write', lead?: string): string {
  const f = files[0];
  const more = files.length > 1 ? ` (and ${files.length - 1} more unreadable file${files.length > 2 ? 's' : ''})` : '';
  if (lead !== undefined) {
    return `${lead}: ${describeUnreadable(f)}${more}. Nothing was written. ${resolutionHint(f)} Then retry.`;
  }
  if (attempted === 'read') {
    return `Cannot read ${subject(f)}: ${describeUnreadable(f)}${more}. It exists; this is not "not found". ${resolutionHint(f)}`;
  }
  // A path that is not a regular file holds nothing of the store's to lose, and nor does an empty file (#305 F163).
  if (f.reason === 'read' || f.empty) {
    return `Refusing to write ${subject(f)}: ${describeUnreadable(f)}${more}. Nothing was written. ${resolutionHint(f)} Then retry.`;
  }
  // "Both sides" is true of a conflict only; a truncated file has no sides.
  const lost = f.kind === 'entry' || f.kind === 'reply' ? (f.reason === 'conflict' ? 'both sides of it' : 'what is left of it')
    : f.kind === 'aliases' ? 'every alias in it' : 'every confirmation flag in it';
  return `Refusing to write ${subject(f)}: ${describeUnreadable(f)}${more}, and writing would discard ${lost}. Nothing was written. ${resolutionHint(f)} Then retry.`;
}

/**
 * Thrown when a read targets, or a write would replace, a store file that
 * does not parse. Carries code 'STORE_UNREADABLE' — deliberately not
 * NOT_FOUND, which is what sends an agent off to write a fresh entry.
 */
export class StoreUnreadableError extends Error {
  readonly code = 'STORE_UNREADABLE';
  readonly files: UnreadableFile[];
  readonly attempted: 'read' | 'write';

  /**
   * `lead` replaces the opening clause for a refusal that is not "this very
   * file would be replaced" — a write beside an unreadable entry, or an
   * operation on its parent. It names what was refused and why.
   */
  constructor(files: UnreadableFile[], attempted: 'read' | 'write', lead?: string) {
    super(buildMessage(files, attempted, lead));
    this.name = 'StoreUnreadableError';
    this.files = files;
    this.attempted = attempted;
  }
}

/**
 * Existence pre-read for a key a command is about to write: the overwrite
 * prompt, a copy or rename destination. `read` looks the key up the way reads
 * do — in auto scope that falls through from the project store to the global
 * one — and the healthy path is exactly that lookup: a value that exists only
 * in the global store still counts as "already exists".
 *
 * A file that does not parse is a refused write only if it sits in the store
 * the write will land in. An unreadable global file must not block a write to
 * the project store, which would never touch it. So when the lookup fails on
 * one, ask again in the write's own store (`writeScope`; if that cannot be
 * resolved, its error is the precise one and propagates), and re-word a
 * failure there as the refused write it is.
 */
export function readForWrite<T, S>(read: (scope: S | undefined) => T | undefined, scope: S | undefined, writeScope: () => S): T | undefined {
  try {
    return read(scope);
  } catch (err) {
    if (!(err instanceof StoreUnreadableError) || err.attempted !== 'read') throw err;
    const target = writeScope();
    try {
      return read(target);
    } catch (inner) {
      if (inner instanceof StoreUnreadableError && inner.attempted === 'read') {
        // #305 F66 (owner decision 2026-12-04): a symbolic link in the
        // entry's place is unreadable to every read, and a write replaces
        // the link, never its target (#159, #283): it holds nothing to lose.
        if (inner.files.every(isSymlinkedEntry)) return undefined;
        throw new StoreUnreadableError(inner.files, 'write');
      }
      throw inner;
    }
  }
}

/** An entry file the store did not read because it is a symbolic link (#159). */
function isSymlinkedEntry(f: UnreadableFile): boolean {
  if (f.kind !== 'entry' || f.reason !== 'read') return false;
  try {
    return fs.lstatSync(f.path).isSymbolicLink();
  } catch {
    return false;
  }
}

// ── Bootstrap block ────────────────────────────────────────────────────

const BOOTSTRAP_LIST_CAP = 8;

/**
 * Lines that lead a bootstrap when the store holds unreadable files. They go
 * first, ahead of the handoff banner: the usual casualty is the handoff
 * itself, and a harness that persists a large result shows only its opening
 * 2 KB. Empty when there is nothing to report.
 */
export function bootstrapUnreadableLines(files: UnreadableFile[]): string[] {
  if (files.length === 0) return [];
  const n = files.length;
  const lines = [
    `!! ${n} store file${n === 1 ? '' : 's'} cannot be read. ${n === 1 ? 'It is' : 'They are'} NOT shown below and NOT missing — do not write over ${n === 1 ? 'it' : 'them'}:`,
  ];
  for (const f of bootstrapListed(files)) {
    const what = f.kind === 'entry' ? (f.key ?? path.basename(f.path, '.json'))
      : f.kind === 'reply' ? (f.key !== undefined ? `(reply to ${f.key})` : '(replies directory)')
      : f.kind === 'aliases' ? '(alias map)' : '(confirmation list)';
    lines.push(`   ${what} — ${describeUnreadable(f)}`);
  }
  if (n > BOOTSTRAP_LIST_CAP) lines.push(`   … and ${n - BOOTSTRAP_LIST_CAP} more`);
  for (const hint of sharedHints(files, bootstrapListed(files))) lines.push(`   ${hint}`);
  return lines;
}

/**
 * The files the bootstrap block names; past the cap it only counts the rest.
 * Callers mark these — not all of them — as shown, so the files the block
 * left out are still named by the surface's own warning channel.
 */
export function bootstrapListed(files: UnreadableFile[]): UnreadableFile[] {
  return files.slice(0, BOOTSTRAP_LIST_CAP);
}

// ── "Already shown" bookkeeping ────────────────────────────────────────
// The CLI wrapper warns about unreadable files after any command whose reads
// turned some up. Output that already named a file — the text bootstrap and
// `lint` list them all; a refusal names its own — records it here, so the
// wrapper does not print the same file twice.

let shownAll = false;
const shownPaths = new Set<string>();

/** Record files as already shown to the user; with no argument, all of them. */
export function markUnreadableShown(files?: UnreadableFile[]): void {
  if (!files) {
    shownAll = true;
    return;
  }
  for (const f of files) shownPaths.add(f.path);
}

/** A refused write was rendered by a command's own error handling (the wrapper never saw the throw). */
let writeRefused = false;

export function noteWriteRefused(): void {
  writeRefused = true;
}

/** Read and clear: did this command render a refused write? */
export function takeWriteRefused(): boolean {
  const was = writeRefused;
  writeRefused = false;
  return was;
}

/** Drop the files already shown, and reset the bookkeeping. */
export function withoutShown(files: UnreadableFile[]): UnreadableFile[] {
  const rest = shownAll ? [] : files.filter(f => !shownPaths.has(f.path));
  shownAll = false;
  shownPaths.clear();
  return rest;
}

// ── Registry ───────────────────────────────────────────────────────────
// store.ts registers one source per store singleton; everything else asks
// here. Keeping the question out of store.ts means the many suites that mock
// that module need no new export, and a mocked store simply reports nothing.

/**
 * #305 F110: resolve.ts registers what `resolve` says of a conflicted file it
 * cannot rebuild both sides of (undefined when it can). Every CLI and MCP
 * process loads it (index.ts through the commands, mcp-server.ts itself);
 * where nothing is registered (a module tested alone) the hints are as before.
 * Asked outside a git work tree only, where the markers alone decide and no
 * git runs: in one, a hint would ask git of each conflicted file, and a slow
 * git, once, would turn it off for the rest of a long-lived server; there
 * `resolve`'s own refusal names the way out.
 */
let rebuildRefusalSource: ((f: UnreadableFile, global: boolean) => string | undefined) | undefined;

export function registerRebuildRefusal(source: (f: UnreadableFile, global: boolean) => string | undefined): void {
  rebuildRefusalSource = source;
}

function rebuildRefusal(f: UnreadableFile, global: boolean): string | undefined {
  if (inWorkTree(path.dirname(f.path))) return undefined;
  try {
    return rebuildRefusalSource?.(f, global);
  } catch {
    return undefined;
  }
}

interface UnreadableSource {
  list: () => UnreadableFile[];
  /** Scan the store now, so `list` is current. */
  refresh?: (() => void) | undefined;
}

const sources = new Map<string, UnreadableSource>();

/**
 * Register (or replace) a named source of unreadable files — store.ts uses
 * the ids 'project' and 'global'. Listed in registration order.
 */
export function registerUnreadableSource(id: string, list: () => UnreadableFile[], refresh?: () => void): void {
  sources.set(id, { list, refresh });
}

/**
 * Store files that exist but did not parse, across every store this process
 * has already scanned — or only the store `sourceId` names. Does no I/O: it
 * reports what the command's own reads turned up, and never fails.
 */
export function listUnreadableFiles(sourceId?: string): UnreadableFile[] {
  const files: UnreadableFile[] = [];
  const seen = new Set<string>();
  for (const [id, source] of sources) {
    if (sourceId !== undefined && id !== sourceId) continue;
    try {
      for (const f of source.list()) {
        if (seen.has(f.path)) continue;
        seen.add(f.path);
        files.push(f);
      }
    } catch { /* a source that cannot answer has nothing to report */ }
  }
  return files;
}

/**
 * Pre-flight for a command that writes more than one store file. save()
 * refuses to rewrite an unreadable sidecar, but it is called once per file:
 * `set k v -a alias` writes the value and only then meets the refusal on the
 * alias map; `rename` moves the value before it reaches the flags. Checking
 * every sidecar the command will touch before its first write keeps "nothing
 * was written" true for the command, not just for one save.
 *
 * `target` resolves the store the command writes to ('project' | 'global').
 * If it throws, the write has no resolvable target and will refuse on its own
 * with the precise error (PROJECT_UNRESOLVED) — this check stays out of the
 * way. Scans that store first. A no-op when no such store is registered (a
 * mocked store). 'project' with no project store reports nothing either: the
 * store refuses that write before it writes anything (#294).
 *
 * Also asked before the backup of `data reset` (#305 F152, F156; review of
 * #351): the store's refusal came after it, so each refused try left a
 * backup and rotated the oldest one out. `kinds` may be empty, and then
 * nothing is scanned: any write of the whole store is still refused where
 * a sidecar is not on the disk and git tracks it.
 */
export function assertSidecarsWritable(target: () => string, kinds: ('aliases' | 'confirm')[], replacing = false): void {
  let sourceId: string;
  try {
    sourceId = target();
  } catch {
    return;
  }
  // `replacing`: the write puts a new sidecar in place of one it cannot
  // read (`data reset`, #305 L16), all but one its directory lists under
  // another name, which a write goes through and leaves (F152).
  const broken = kinds.length === 0 ? [] : unreadableSidecars(sourceId, kinds).filter(f => !replacing || f.reason === 'name');
  if (broken.length > 0) throw new StoreUnreadableError(broken, 'write');
  // #305 F156, F157: what git shows of the sidecars this command writes,
  // which no read of the store can: one the disk does not have and git
  // tracks, one git tracks a second path for. The store refuses the write
  // itself; asked here too, before the value lands.
  assertSidecarsAsGitHasThem(sourceId, kinds);
}

/**
 * The git half of assertSidecarsWritable, alone: for a replacing import,
 * whose own check has read the sidecars it rewrites (assertReplaceStorable)
 * and refuses only those. `kinds`: the sections the import names.
 */
export function assertSidecarsAsGitHasThem(sourceId: string, kinds: readonly ('aliases' | 'confirm')[]): void {
  const refusal = sidecarProbe?.(sourceId, kinds);
  if (refusal !== undefined) throw refusal;
}

let sidecarProbe: ((sourceId: string, kinds: readonly ('aliases' | 'confirm')[]) => StoreUnreadableError | undefined) | undefined;

/**
 * trackedList.ts registers its question here: that module imports this
 * one, so this one does not import it. Unset under a mocked store, as the
 * sources are.
 */
export function registerSidecarProbe(probe: (sourceId: string, kinds: readonly ('aliases' | 'confirm')[]) => StoreUnreadableError | undefined): void {
  sidecarProbe = probe;
}

/**
 * The sidecars of `kinds` that the store `sourceId` names cannot read, from a
 * scan made now. Empty when it reads them, and when no such store is
 * registered (a mocked store, or 'project' with no project store).
 */
export function unreadableSidecars(sourceId: string, kinds: ('aliases' | 'confirm')[]): UnreadableFile[] {
  const source = sources.get(sourceId);
  if (!source) return [];
  source.refresh?.();
  return source.list().filter(f => (f.kind === 'aliases' || f.kind === 'confirm') && kinds.includes(f.kind));
}

/**
 * The refusal for a write to an ancestor or a descendant of an unreadable
 * entry. `a.b` and `a.b.c` cannot both be stored: one is a leaf where the
 * other needs a subtree. While `a.b.json` cannot be read the store does not
 * know it is there, so a write to `a.b.c` would land beside it — and once the
 * file is resolved, the next full save deletes one of the two.
 */
export function nameCollisionError(key: string, file: UnreadableFile): StoreUnreadableError {
  const other = file.key ?? path.basename(file.path, '.json');
  const lower = key.toLowerCase();
  const otherLower = other.toLowerCase();
  // Keys compare case-insensitively (#216): a spelling that differs only by
  // case is the same file on a case-insensitive filesystem.
  const message = lower === otherLower
    ? `Refusing to write '${key}': it differs only by case from ${subject(file)}, which cannot be read (the two cannot both exist)`
    : `Refusing to write '${key}' ${lower.startsWith(`${otherLower}.`) ? 'under' : 'over'} ${subject(file)}, which cannot be read (the two cannot both exist)`;
  return new StoreUnreadableError([file], 'write', message);
}

/**
 * #305 F113: the write's step 3c, asked before work of the caller's own (an
 * import's backup): nameCollisionError for the first of `keys` that is an
 * ancestor or a descendant of an entry the store `sourceId` names cannot
 * read, as the write throws it. Scans that store first. Undefined when there
 * is none, when no such store is registered (a mocked store) or it cannot
 * be scanned (the write reports that), or when the backup cannot copy the
 * entry's file (backupCopies): it fails on it first, as before. The write
 * decides again under the lock.
 */
export function unreadableCollisionRefusal(sourceId: string, keys: readonly string[]): StoreUnreadableError | undefined {
  const source = sources.get(sourceId);
  if (!source) return undefined;
  let entries: UnreadableFile[];
  try {
    source.refresh?.();
    entries = source.list().filter(f => f.kind === 'entry' && f.key !== undefined);
  } catch {
    return undefined;   // a store that cannot be scanned: the write reports it
  }
  for (const key of keys) {
    for (const f of entries) {
      if (keysCollide(key, f.key!)) return backupCopies(f) ? nameCollisionError(key, f) : undefined;
    }
  }
  return undefined;
}

/**
 * #305 F113: whether an automatic backup copies `f`, a file a write would
 * refuse: one that does not parse, and a directory or a symbolic link in its
 * place, so the refusal must come before the backup. Not a file the store
 * cannot read at all (no read permission), on which the backup fails first
 * (IO), as before.
 */
export function backupCopies(f: UnreadableFile): boolean {
  if (f.reason !== 'read') return true;
  try {
    const st = fs.lstatSync(f.path);
    return st.isDirectory() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Can `key` and `other` not both be stored? True when one is an ancestor of
 * the other in the dotted-key tree, or when they differ only by case —
 * compared case-insensitively, as every key collision is (#216). The same
 * key, spelled the same way, is not a collision.
 */
export function keysCollide(key: string, other: string): boolean {
  if (key === other) return false;
  const lower = key.toLowerCase();
  const otherLower = other.toLowerCase();
  return lower === otherLower || lower.startsWith(`${otherLower}.`) || otherLower.startsWith(`${lower}.`);
}

/**
 * Pre-flight for a command that removes or moves a whole subtree. The command
 * sees only the entries it can read: an unreadable one under `key` would be
 * left on disk while the cascade drops (or re-points) its alias and its
 * confirmation flag — so that once the file is resolved, an entry that
 * required confirmation runs without it. Refuse before anything changes.
 * Same contract as assertSidecarsWritable: scans the target store first, and
 * stays out of the way when the target cannot be resolved or is not registered.
 */
export function assertSubtreeReadable(target: () => string, key: string, verb: 'remove' | 'rename'): void {
  let sourceId: string;
  try {
    sourceId = target();
  } catch {
    return;
  }
  const source = sources.get(sourceId);
  if (!source) return;
  source.refresh?.();
  const refusal = unreadableUnderRefusal(source.list(), key, verb);
  if (refusal) throw refusal;
}

/**
 * assertSubtreeReadable's refusal, from a list of unreadable files: one
 * of them an entry under `key`. Undefined when none is. #305 L62: `rm`
 * asks it again of the scan under the store's lock, as rename does (#215).
 */
export function unreadableUnderRefusal(files: UnreadableFile[], key: string, verb: 'remove' | 'rename'): StoreUnreadableError | undefined {
  const prefix = `${key}.`;
  const broken = files.filter(f => f.kind === 'entry' && f.key?.startsWith(prefix));
  return broken.length > 0
    ? new StoreUnreadableError(broken, 'write', `Refusing to ${verb} '${key}' while ${subject(broken[0])} under it cannot be read`)
    : undefined;
}

/**
 * #305 L17: the invalid entry file `rm` decided to remove reads again by the
 * time the store holds its lock (repaired while the prompt waited). The
 * store writes nothing; the command reports this message as its refusal.
 */
export class StoreFileChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreFileChangedError';
  }
}

/**
 * #305 L15: a set of `key`, which names no entry, while the alias maps the
 * lookup read (`maps`) cannot be read. `key` may be an alias in one of them,
 * and the write would land under the alias's name: refused, as `get` of
 * such a name is (L13). The fix for the map is the user's; then retry.
 */
export function unreadableAliasSetRefusal(key: string, maps: UnreadableFile[]): StoreUnreadableError {
  return new StoreUnreadableError(maps, 'write', `Refusing to set '${key}', which may be an alias in an alias map that cannot be read`);
}

/**
 * #305 L17: `key`'s own entry file in the store `target()` names, when it is
 * simply not valid (truncated, emptied) — the one unreadable file `rm`
 * removes. A conflict or a path that is no regular file is not returned:
 * those stay refused. From a scan made now; undefined when the target cannot
 * be resolved (the command's own resolution reports that).
 */
export function invalidEntryFile(target: () => string, key: string): UnreadableFile | undefined {
  let sourceId: string;
  try {
    sourceId = target();
  } catch {
    return undefined;
  }
  const source = sources.get(sourceId);
  if (!source) return undefined;
  source.refresh?.();
  // The key as typed, or another spelling of it that opens the same file on
  // a filesystem that folds names (#305 L23): the hint names the spelling
  // the read was asked for.
  const sameFile = (f: UnreadableFile): boolean => {
    if (/[/\\]/.test(key)) return false;
    try {
      const a = fs.lstatSync(f.path, { bigint: true });
      const b = fs.lstatSync(path.join(path.dirname(f.path), `${key}.json`), { bigint: true });
      return a.dev === b.dev && a.ino === b.ino;
    } catch {
      return false;
    }
  };
  return source.list().find(f => f.kind === 'entry' && f.reason === 'parse' && (f.key === key || sameFile(f)));
}

/**
 * The alias map of the store `sourceId` names, when it cannot be read, from
 * a scan made now (as assertSidecarsWritable scans): undefined when it reads,
 * or when no such store is registered (a mocked store).
 */
export function unreadableAliasMap(sourceId: string): UnreadableFile | undefined {
  const source = sources.get(sourceId);
  if (!source) return undefined;
  source.refresh?.();
  return source.list().find(f => f.kind === 'aliases');
}

/**
 * #305 F160, the third fix round of #353 (owner decision 2026-12-14): is `f`
 * the project's own alias map, not read for what the file is or holds? That
 * is the one reason a run asks for an alias map that no run asked for before
 * F160. A run gate that would ask for it alone still asks git about the
 * stores first, as it did before F160 (confirmListInGitReasons), and names
 * what git shows before the map, at a terminal as well as where there is
 * none: a second tracked spelling of the map, or a list git tracks that the
 * disk has not, has its own way out, and the reset the map's hint names is
 * refused while git shows the first. A map listed under another name (F152)
 * and the global map (#303) made a run ask before F160, and a run that asks
 * for one of them is not asked of git, as before.
 *
 * One state is not as before (the confirmation pass on the third round,
 * 2.2): with the global map unreadable as well as the project's. The reason
 * a gate carries is that of the first map the lookup meets, the project's,
 * so that run is asked of git too. Before F160 it asked for the global map,
 * and git was not asked. What git shows there is true and its way out
 * works, so it is named.
 *
 * The review of #354, 1.2: the same holds of the global map for a run that
 * reads no other (`alone`). No run asked for it before, so such a run is
 * still asked of git.
 */
export function ownAliasMapUnread(f: UnreadableFile | undefined): boolean {
  return f !== undefined && f.reason !== 'name' && (f.alone === true || unreadableAliasMap('project')?.path === f.path);
}

/**
 * True while any scanned store's confirmation list is unreadable. The `run`
 * gates OR this with the entry's own flag, so they fail closed: a conflicted
 * `_confirm.json` loads as empty, and "no flag" would run entries that
 * required confirmation. Call after the flag lookup, which does the scan.
 * Kept apart from hasConfirm(), which answers from the list as loaded. A
 * rename does not answer at all while a list is unreadable: it refuses
 * (rename.ts, #245).
 */
export function confirmListUnreadable(): boolean {
  return listUnreadableFiles().some(f => f.kind === 'confirm');
}
