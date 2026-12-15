/**
 * `rvr resolve` (#215 step 3, forum slice 7; design
 * docs/design-189-forum-threads.md, O5): the supported way out of a merge
 * conflict in a store file, the one case replies do not prevent, two edits
 * to one post.
 *
 * - An entry: both sides are git's index (stages 2 and 3) while git lists
 *   the file as unmerged, else the file's conflict markers (#305 L66). `--keep ours|theirs`
 *   writes that side, with its own timestamps, and saves the other as a
 *   `note` reply dated at the other side's own `updated` (owner decision
 *   2026-12-02), so nothing is discarded, and marked `keptAside`: a
 *   handoff's banner leads with it only when nothing else can (#305 F111).
 * - A sidecar (`_aliases`, `_confirm`): both maps merged name by name. A
 *   name the two sides point at different targets, or a target the two
 *   sides give different names (one alias per entry), is a clash, and
 *   `--keep` decides each. Flags are never dropped: the list is the union.
 * - A modify/delete conflict leaves no markers: reported, never written.
 *
 * The one writer allowed past #222's refusal, and only while the file is
 * still the conflict it read (the store checks the bytes under its lock).
 * It does not run `git add`. CLI only.
 */
import fs from 'fs';
import path from 'path';
import type { CodexValue } from './types';
import { type Scope, loadEntries, storeDirOf, updateStore } from './store';
import { resolveScopeForWrite } from './projectResolution';
import { loadConfig } from './config';
import { resolveCommitter } from './utils/committer';
import { resolveAgentIdentity } from './utils/agentIdentity';
import { isValidEntryKey, parseEntryWrapper } from './utils/directoryStore';
import { assertKeyWritable, jsonName, quotedName } from './utils/keyCollision';
import { setNestedValue } from './utils/objectPath';
import { splitConflict } from './utils/conflictSides';
import { gitBlob, gitUnmergedFiles, hasCommit, inProgressHead, inWorkTree, unmergedNamed, type UnmergedStages } from './utils/gitIndex';
import {
  StoreFileChangedError, byHandWayOut, classifyUnparseable, describeUnreadable, displayPath as displayRel, gitCommand, gitPath, listUnreadableFiles, listedUnderAnotherName,
  registerRebuildRefusal,
  resolutionHint, shellWord, type UnreadableFile,
} from './utils/unreadable';
import { cascadeNotRun, keyTakesReplies, REPLY_KEY_MAX_BYTES, removeReplyFiles, writeReply, type CascadeOutcome } from './utils/replies';
import { threadTwinRefusal, threadTwins } from './reply';

export type Side = 'ours' | 'theirs';

/** The sidecar names `resolve` takes: no entry key starts with `_`. */
export const SIDECAR_NAMES = { _aliases: 'aliases', _confirm: 'confirm' } as const;
export type SidecarName = keyof typeof SIDECAR_NAMES;

export function isSidecarName(name: string): name is SidecarName {
  return Object.hasOwn(SIDECAR_NAMES, name);
}

/** One side of a conflicted entry. */
export interface EntrySide {
  value: CodexValue;
  created?: number;
  updated?: number;
}

interface Located {
  store: 'project' | 'global';
  /** The conflicted file. */
  path: string;
}

/** What git called each side, from the first hunk's markers (`HEAD`, a branch). */
export interface SideLabels {
  ours?: string;
  theirs?: string;
}

export interface EntryConflict extends Located {
  kind: 'entry';
  /** The key as the file names it. */
  key: string;
  /** Where the sides came from: the file's markers, or git's index (stages 2 and 3). */
  from: 'markers' | 'index';
  labels: SideLabels;
  /** The file's bytes the sides were rebuilt from. */
  raw: string;
  ours: EntrySide;
  theirs: EntrySide;
}

/**
 * A name, or a target, the two sides of an alias map disagree on. A name's
 * side is undefined where that side removed the alias (known only from the
 * merge base).
 */
export type AliasClash =
  | { kind: 'name'; name: string; ours: string | undefined; theirs: string | undefined }
  | { kind: 'target'; target: string; ours: string[]; theirs: string[] };

export interface SidecarConflict extends Located {
  kind: 'aliases' | 'confirm';
  from: 'markers' | 'index';
  labels: SideLabels;
  raw: string;
  ours: Record<string, string>;
  theirs: Record<string, string>;
  /**
   * The merge base, when there is one: a diff3 section in every hunk, or
   * git's stage 1. With it, an alias one side removed or changed while the
   * other left it alone takes that side's change, as git's own merge would.
   */
  base?: Record<string, string>;
  /** Alias maps only; a confirmation list has none. */
  clashes: AliasClash[];
}

/** One side changed the entry, the other deleted it: no markers, nothing to rebuild. */
export interface DeletedConflict extends Located {
  kind: 'deleted';
  key: string;
  /** The side that deleted the file. */
  deletedBy: Side;
}

export type Conflict = EntryConflict | SidecarConflict | DeletedConflict;

/** `resolve` cannot do what was asked. Nothing was written. */
export class ResolveRefusal extends Error {
  readonly code: 'NOT_FOUND' | 'INVALID_INPUT' | 'STORE_UNREADABLE' | 'RUNTIME';
  /** The file the refusal is about, when there is one (the CLI marks it shown). */
  readonly file: UnreadableFile | undefined;

  constructor(message: string, code: 'NOT_FOUND' | 'INVALID_INPUT' | 'STORE_UNREADABLE' | 'RUNTIME', file?: UnreadableFile) {
    super(message);
    this.name = 'ResolveRefusal';
    this.code = code;
    this.file = file;
  }
}

// ── Reading the sides ──────────────────────────────────────────────────

/** The file's bytes, never through a link; undefined when it cannot be read. */
function readRaw(filePath: string): string | undefined {
  try {
    if (!fs.lstatSync(filePath).isFile()) return undefined;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

/** Two keys open one file on this disk (a case or Unicode variant). */
function sameFile(a: string, b: string): boolean {
  try {
    const x = fs.lstatSync(a, { bigint: true });
    const y = fs.lstatSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

function asEntrySide(raw: string | undefined): EntrySide | undefined {
  if (raw === undefined) return undefined;
  const w = parseEntryWrapper(raw);
  if (!w) return undefined;
  const side: EntrySide = { value: w.value };
  if (typeof w.meta?.created === 'number') side.created = w.meta.created;
  if (typeof w.meta?.updated === 'number') side.updated = w.meta.updated;
  return side;
}

/**
 * One side of a conflicted sidecar, or undefined when it is not a valid one:
 * what the store would not read as that file, `resolve` does not merge
 * either. For a confirmation list that is any value but `true` (#305 F128):
 * a side that is a `data export confirm` file gave the flags `$reverie` and
 * `confirm`, lost every flag inside it, and the merge said it kept them all.
 * For either file that is a side of no bytes, or of white space only (#305
 * F163; the review of #354, 1.1): the store no longer reads such a file as
 * a map that holds nothing, and a merge with one dropped every flag, or
 * every alias, the file held before it was cut, and ended the asking.
 */
function asSidecarSide(raw: string | undefined, kind: 'aliases' | 'confirm'): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const map = parsed as Record<string, unknown>;
    if (kind === 'aliases' && !Object.values(map).every(t => typeof t === 'string')) return undefined;
    if (kind === 'confirm' && !Object.values(map).every(flag => flag === true)) return undefined;
    return kind === 'aliases' ? map as Record<string, string> : Object.fromEntries(Object.keys(map).map(k => [k, 'true']));
  } catch {
    return undefined;
  }
}

/**
 * Both sides of a conflicted file, each checked by `parse`: git's stages of
 * the unmerged file (2 and 3, and the base, stage 1) (#305 L65, L66). The
 * side a merge brought in is bytes its author chose, and lines in it shaped
 * like markers move lines from one side to the other, so the file's markers
 * are read only outside a git work tree, where there is no git to ask. In a
 * work tree nothing is rebuilt when git does not answer (`noSides: 'git'`: a
 * store shaped like a bare repository fails under safe.bareRepository), or
 * lists no stages for the file (`'unlisted'`: it was added, committed with
 * its markers, or taken out of the index). git's resolve-undo record is not
 * read: it is matched by filename and outlives a commit, so it can belong to
 * an older conflict at the same path (#338 C1). `noSides` names why there
 * are no two valid sides.
 */
function rebuildSides<T>(raw: string, filePath: string, dir: string, parse: (raw: string | undefined) => T | undefined, withBase = false):
  { ours: T; theirs: T; base?: T; from: 'markers' | 'index'; labels: SideLabels } | { noSides: NoSides } {
  const split = splitConflict(raw);
  const labels: SideLabels = {};
  if (split?.oursLabel !== undefined) labels.ours = split.oursLabel;
  if (split?.theirsLabel !== undefined) labels.theirs = split.theirsLabel;
  const withBaseOf = <S extends { ours: T; theirs: T }>(sides: S, base: T | undefined): S & { base?: T } =>
    (base !== undefined ? { ...sides, base } : sides);
  const unmerged = gitUnmergedFiles(dir);
  if (unmerged === undefined && inWorkTree(dir)) return { noSides: 'git' };
  const name = path.basename(filePath);
  const s = unmergedNamed(unmerged, name)?.[1];
  // git answered, so this is a work tree: no stages, no sides.
  if (s === undefined && unmerged !== undefined) return { noSides: 'unlisted' };
  if (s !== undefined) {
    const ours = s[2] !== undefined ? parse(gitBlob(dir, s[2])) : undefined;
    const theirs = s[3] !== undefined ? parse(gitBlob(dir, s[3])) : undefined;
    if (ours === undefined || theirs === undefined) return { noSides: 'index' };
    // The base: git's stage 1. None for an add/add conflict.
    const base = withBase && s[1] !== undefined ? parse(gitBlob(dir, s[1])) : undefined;
    return withBaseOf({ ours, theirs, from: 'index' as const, labels }, base);
  }
  const ours = split ? parse(split.ours) : undefined;
  const theirs = split ? parse(split.theirs) : undefined;
  if (ours === undefined || theirs === undefined) return { noSides: 'markers' };
  const base = withBase && split?.base !== undefined ? parse(split.base) : undefined;
  return withBaseOf({ ours, theirs, from: 'markers' as const, labels }, base);
}

/** Why `rebuildSides` gives no two sides. */
type NoSides = 'markers' | 'index' | 'git' | 'unlisted';

/** What each ref inProgressHead names is the other side of. */
const IN_PROGRESS = { MERGE_HEAD: 'a merge', REBASE_HEAD: 'a rebase', CHERRY_PICK_HEAD: 'a cherry-pick' } as const;

function noSidesRefusal(file: UnreadableFile, why: NoSides, store: 'project' | 'global'): ResolveRefusal {
  return new ResolveRefusal(`Cannot rebuild both sides of ${displayRel(file.path)}: ${noSidesText(file, why, store)}`, 'STORE_UNREADABLE', file);
}

/** Why `resolve` cannot rebuild both sides of `file`, and the way out: noSidesRefusal's message past its lead. */
function noSidesText(file: UnreadableFile, why: NoSides, store: 'project' | 'global'): string {
  const p = file.path;
  // #305 F72: where git has nothing to name, the way out by hand, by kind.
  const kind = file.kind === 'aliases' || file.kind === 'confirm' ? file.kind : 'entry';
  const lead = kind === 'entry' ? 'Which side to keep is the user\'s call' : kind === 'aliases' ? 'Which aliases to keep is the user\'s call' : 'No flag either side has may be dropped';
  if (why === 'unlisted') {
    const unlisted = 'it holds conflict markers, but git has no unmerged stages for it, '
      + `and in a git work tree \`resolve\` takes the sides from git, never from the markers (either side's text can imitate them). `;
    // #305 F94: before the first commit git has no history of the file, and `log HEAD` exits 128.
    if (!hasCommit(path.dirname(p))) {
      return `${unlisted}The repository has no commit yet, so git has no history of it either. `
        + `${lead}: ${byHandWayOut(kind, file.key, store === 'global')}.`;
    }
    // Each command runs in the store directory, its path relative to it:
    // `<commit>:<path>` is read from the repository's root, and a store
    // reached through a link is in git only from inside it (#338 E1, E3).
    const git = `git -C ${shellWord(displayRel(path.dirname(p)))}`;
    const name = shellWord(`./${path.basename(p)}`);
    // #305 F123: `log` takes a pattern, `show <commit>:` a path.
    const only = gitPath(`./${path.basename(p)}`);
    // #305 F94: the other side's ref only when git has it; naming one it does not have exits 128.
    const head = inProgressHead(path.dirname(p));
    const log = head !== undefined
      ? `\`${git} log --oneline HEAD ${head} -- ${only}\` lists both sides' commits (${IN_PROGRESS[head]} is in progress)`
      : `\`${git} log --oneline HEAD -- ${only}\` lists the commits that changed it (no merge, rebase or cherry-pick is in progress)`;
    // #305 R5: a confirmation list keeps both sides: one side alone drops the other's flags, and those entries run unasked.
    const take = kind === 'confirm'
      ? 'take both sides from git\'s history, never from the markers, and keep every `"<key>": true` line either holds'
      : 'take each from git\'s history, never from the markers';
    return `${unlisted}${lead}: ${take}. `
      + `${log}, and \`${git} show <commit>:${name}\` prints the file as one holds it.`;
  }
  if (why === 'markers') {
    return 'its conflict markers do not give two valid store files, and there is no git work tree to ask. '
      + `${lead}: ${byHandWayOut(kind, file.key, store === 'global')}.`;
  }
  const reason = why === 'index'
    ? 'git\'s stages for it are not two valid store files'
    : 'it is in a git work tree, and git did not list the store\'s unmerged files';
  // #305 F102: one side of a confirmation list drops the other side's flags, and an entry only that side flagged runs unasked: never a one-side checkout.
  if (kind === 'confirm') {
    return `${reason}. ${lead}: ${byHandWayOut(kind, file.key, store === 'global')}, `
      + `then \`${gitCommand('add', [p])}\`.`;
  }
  return `${reason}. Which side to keep is the user's call: \`${gitCommand('checkout --ours --', [p])}\` `
    + `(or \`--theirs\`), then \`${gitCommand('add', [p])}\`.`;
}

/**
 * #305 F110: what `resolve` says of the conflicted entry or sidecar `f` when
 * it cannot rebuild both sides (noSidesText), from the decision readConflict
 * makes; undefined when it can, or when `f` is no such conflict. Outside a
 * git work tree (the only place unreadable.ts asks), the warnings name this
 * instead of `resolve` for such a file.
 */
function rebuildRefusalOf(f: UnreadableFile, global: boolean): string | undefined {
  if (f.reason !== 'conflict') return undefined;
  const kind = f.kind;
  if (kind !== 'entry' && kind !== 'aliases' && kind !== 'confirm') return undefined;
  const raw = readRaw(f.path);
  if (raw === undefined || classifyUnparseable(raw) !== 'conflict') return undefined;
  const dir = path.dirname(f.path);
  const sides = kind === 'entry'
    ? rebuildSides(raw, f.path, dir, asEntrySide)
    : rebuildSides(raw, f.path, dir, r => asSidecarSide(r, kind), kind === 'aliases');
  return 'noSides' in sides ? noSidesText(f, sides.noSides, global ? 'global' : 'project') : undefined;
}

registerRebuildRefusal(rebuildRefusalOf);

/** A file `resolve` found unreadable for another reason than a conflict: its own fix. */
function notConflictRefusal(file: UnreadableFile, what: string): ResolveRefusal {
  return new ResolveRefusal(`${what} has no merge conflict to resolve: ${describeUnreadable(file)}. ${resolutionHint(file)}`, 'STORE_UNREADABLE', file);
}

/**
 * Find and read the conflict `name` names in the store a write in `scope`
 * goes to: an entry key, or `_aliases` / `_confirm`. Throws a
 * ResolveRefusal when there is none to resolve, or its sides cannot be
 * rebuilt; a ProjectResolutionError as `set` would.
 */
export function readConflict(name: string, scope: Scope | undefined): Conflict {
  const store = resolveScopeForWrite(scope);
  const dir = storeDirOf(store);

  if (isSidecarName(name)) {
    const kind = SIDECAR_NAMES[name];
    const label = kind === 'aliases' ? 'The alias map' : 'The confirmation list';
    // Read fresh, as the store's own guard reads a sidecar (readSidecar):
    // the alias maps are read through alias.ts alone, and this is the file.
    const filePath = path.join(dir, `${name}.json`);
    const file = sidecarProblem(filePath, kind);
    if (!file) throw new ResolveRefusal(`${label} of the ${store} store has no merge conflict to resolve.`, 'INVALID_INPUT');
    if (file.reason !== 'conflict') throw notConflictRefusal(file, label);
    const raw = readRaw(file.path);
    if (raw === undefined || classifyUnparseable(raw) !== 'conflict') throw changedRefusal(file);
    const sides = rebuildSides(raw, file.path, dir, r => asSidecarSide(r, kind), kind === 'aliases');
    if ('noSides' in sides) throw noSidesRefusal(file, sides.noSides, store);
    const conflict: SidecarConflict = {
      kind, store, path: file.path, from: sides.from, labels: sides.labels, raw,
      ours: sides.ours, theirs: sides.theirs,
      clashes: kind === 'aliases' ? aliasClashes(sides.ours, sides.theirs, sides.base) : [],
    };
    if (sides.base !== undefined) conflict.base = sides.base;
    return conflict;
  }

  if (!isValidEntryKey(name)) {
    throw new ResolveRefusal(`Invalid key: ${jsonName(name)}. Name an entry, or _aliases or _confirm for the store's alias map or confirmation list.`, 'INVALID_INPUT');
  }
  const tree = loadEntries(store);
  const typedPath = path.join(dir, `${name}.json`);
  const file = listUnreadableFiles(store).find(f => f.kind === 'entry' && (f.key === name || sameFile(f.path, typedPath)));
  if (file) {
    const key = file.key ?? name;
    if (file.reason !== 'conflict') throw notConflictRefusal(file, `'${key}'`);
    const raw = readRaw(file.path);
    if (raw === undefined || parseEntryWrapper(raw) !== null || classifyUnparseable(raw) !== 'conflict') throw changedRefusal(file);
    const sides = rebuildSides(raw, file.path, dir, asEntrySide);
    if ('noSides' in sides) throw noSidesRefusal(file, sides.noSides, store);
    return { kind: 'entry', key, store, path: file.path, from: sides.from, labels: sides.labels, raw, ours: sides.ours, theirs: sides.theirs };
  }

  // No markers: a modify/delete conflict, if git says so.
  const match = unmergedNamed(gitUnmergedFiles(dir), `${name}.json`);
  const stages: UnmergedStages | undefined = match?.[1];
  const onDisk = match?.[0] ?? `${name}.json`;
  if (stages !== undefined && (stages[2] === undefined) !== (stages[3] === undefined)) {
    return { kind: 'deleted', key: onDisk.slice(0, -'.json'.length), store, path: path.join(dir, onDisk), deletedBy: stages[2] === undefined ? 'ours' : 'theirs' };
  }
  const exists = fs.existsSync(typedPath) || hasLeaf(tree, name);
  if (stages !== undefined) {
    throw new ResolveRefusal(`'${name}' has no conflict markers left: git still lists ${displayRel(path.join(dir, onDisk))} as unmerged. `
      + `If it holds what you want, mark it resolved: \`${gitCommand('add', [path.join(dir, onDisk)])}\`.`, 'INVALID_INPUT');
  }
  throw new ResolveRefusal(exists ? `${quotedName(name)} has no merge conflict to resolve.` : `Entry ${quotedName(name)} not found, and no conflicted file has that name.`,
    exists ? 'INVALID_INPUT' : 'NOT_FOUND');
}

/** A sidecar that exists and is no valid map, as the store classifies one (an empty file is none: #305 F163); undefined when it reads, or is missing. */
function sidecarProblem(filePath: string, kind: 'aliases' | 'confirm'): UnreadableFile | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return undefined;
  }
  const raw = st.isFile() ? readRaw(filePath) : undefined;
  if (raw === undefined) return { kind, path: filePath, reason: 'read' };
  // #305 F152: one its directory lists under another name is not the store's, markers in it or not.
  const misnamed = listedUnderAnotherName(filePath, kind);
  if (misnamed) return misnamed;
  if (asSidecarSide(raw, kind) !== undefined) return undefined;
  if (!raw.trim()) return { kind, path: filePath, reason: 'parse', empty: true };
  return { kind, path: filePath, reason: classifyUnparseable(raw) };
}

function hasLeaf(tree: Record<string, unknown>, key: string): boolean {
  let node: unknown = tree;
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, part)) return false;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string';
}

function changedRefusal(file: UnreadableFile): ResolveRefusal {
  return new ResolveRefusal(`${displayRel(file.path)} changed while the command ran: nothing was written. Run it again.`, 'RUNTIME', file);
}

// ── Alias maps ─────────────────────────────────────────────────────────

function namesOf(map: Record<string, string>, target: string): string[] {
  return Object.keys(map).filter(n => map[n] === target).sort();
}

const own = (map: Record<string, string>, name: string): string | undefined => (Object.hasOwn(map, name) ? map[name] : undefined);

/**
 * Both sides with the changes only one side made applied to the other, as
 * a three-way merge takes them: where one side left a name as the base has
 * it, that side takes the other's change, removal included. Without a base
 * nothing is known about removals, and the sides are as read.
 */
function settled(ours: Record<string, string>, theirs: Record<string, string>, base: Record<string, string> | undefined):
  [Record<string, string>, Record<string, string>] {
  if (base === undefined) return [ours, theirs];
  const o = new Map(Object.entries(ours));
  const t = new Map(Object.entries(theirs));
  for (const name of new Set([...Object.keys(ours), ...Object.keys(theirs), ...Object.keys(base)])) {
    const ov = own(ours, name);
    const tv = own(theirs, name);
    const bv = own(base, name);
    if (ov === tv) continue;
    const take = (side: Map<string, string>, v: string | undefined): void => {
      if (v === undefined) side.delete(name);
      else side.set(name, v);
    };
    if (ov === bv) take(o, tv);
    else if (tv === bv) take(t, ov);
  }
  return [Object.fromEntries(o), Object.fromEntries(t)];
}

/**
 * Where the two alias maps disagree, once each side's change that the other
 * left alone is taken (with the merge base):
 * - a name both sides changed differently: pointed at different entries,
 *   or one removed it and the other changed it;
 * - an entry both sides gave an alias, under different names, where neither
 *   kept the base's (one alias per entry, as `alias set` keeps it: the merge
 *   would give the entry both).
 * Without a base, a name only one side has is no disagreement (it is kept).
 */
export function aliasClashes(ours: Record<string, string>, theirs: Record<string, string>, base?: Record<string, string>): AliasClash[] {
  const [o, t] = settled(ours, theirs, base);
  const clashes: AliasClash[] = [];
  for (const name of [...new Set([...Object.keys(o), ...Object.keys(t)])].sort()) {
    const ov = own(o, name);
    const tv = own(t, name);
    if (ov === tv) continue;
    if (base !== undefined || (ov !== undefined && tv !== undefined)) clashes.push({ kind: 'name', name, ours: ov, theirs: tv });
  }
  const targets = new Set([...Object.values(ours), ...Object.values(theirs)]);
  for (const target of [...targets].sort()) {
    const on = namesOf(ours, target);
    const tn = namesOf(theirs, target);
    if (on.length === 0 || tn.length === 0 || on.join('\0') === tn.join('\0')) continue;
    if (base !== undefined) {
      const bn = namesOf(base, target).join('\0');
      if (on.join('\0') === bn || tn.join('\0') === bn) continue;   // one side left it as it was
    }
    clashes.push({ kind: 'target', target, ours: on, theirs: tn });
  }
  return clashes;
}

/**
 * The merged alias map, `kept` deciding each clash:
 * - every name in no clash, as the three-way merge leaves it (with no base,
 *   the union);
 * - a name the sides clash on, as `kept` has it (removed, if `kept` has none);
 * - an entry the sides name differently: `kept`'s own names for it, and no
 *   other (one alias per entry).
 * With no clash this is the same whichever side is `kept`.
 */
export function mergeAliases(kept: Record<string, string>, other: Record<string, string>, base?: Record<string, string>): Record<string, string> {
  const [k, o] = settled(kept, other, base);
  const clashes = aliasClashes(kept, other, base);
  const clashNames = new Set(clashes.flatMap(c => (c.kind === 'name' ? [c.name] : [])));
  const clashTargets = new Set(clashes.flatMap(c => (c.kind === 'target' ? [c.target] : [])));
  // A Map, never assignment to an object: a map read from a clone may name an alias `__proto__`.
  const merged = new Map<string, string>();
  for (const [name, target] of [...Object.entries(k), ...Object.entries(o)]) {
    if (!clashNames.has(name) && !clashTargets.has(target) && !merged.has(name)) merged.set(name, target);
  }
  for (const name of clashNames) {
    const target = own(kept, name);
    if (target !== undefined) merged.set(name, target);
  }
  for (const [name, target] of Object.entries(kept)) if (clashTargets.has(target)) merged.set(name, target);
  return Object.fromEntries(merged);
}

// ── Writing ────────────────────────────────────────────────────────────

export interface EntryResolution {
  key: string;
  store: 'project' | 'global';
  kept: Side;
  /** The other side's note in the entry's thread; absent when both sides held the same value. */
  note?: { file: string; by: string; created: number };
  /** Set when the writer of the note could not be told: for the caller to show. */
  warning?: string;
}

/** The note's text: the other side's value as stored, then where it came from. */
export function keptAsideText(conflict: EntryConflict, other: Side, bin: string): string {
  const v = conflict[other].value;
  const value = typeof v === 'string' ? v : JSON.stringify(v);
  const label = conflict.labels[other];
  return `${value}\n[the side \`${bin} resolve\` did not keep: ${other}${label !== undefined ? ` (${label})` : ''}]`;
}

/** A time a reply's filename can carry, else undefined. */
function replyTime(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isInteger(ms) || ms < 0) return undefined;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() > 9999 ? undefined : ms;
}

/**
 * Keep one side of a conflicted entry: the other side goes first, as a note
 * in the entry's thread (unless both sides hold the same value), then the
 * kept side replaces the file, with its own timestamps. A note that cannot
 * be written refuses the whole command; a post that cannot be written takes
 * the note back, so the conflict stays as it was.
 */
/** What `keepEntrySide` tells its caller on the way out of a failed write. */
export interface KeepHooks {
  /** Notes it tried to take back and could not: extra copies of the side not kept. */
  noteLeft?: (left: CascadeOutcome['left']) => void;
  /**
   * The error came after the kept side was written (the epoch, the cache):
   * the file holds it, so the note stays with it. Called with the note's
   * filename, or undefined when no note was needed.
   */
  written?: (note: string | undefined) => void;
}

export function keepEntrySide(conflict: EntryConflict, side: Side, bin: string, hooks: KeepHooks = {}): EntryResolution {
  const kept = conflict[side];
  const otherSide: Side = side === 'ours' ? 'theirs' : 'ours';
  const other = conflict[otherSide];
  if (typeof kept.value !== 'string') {
    throw new ResolveRefusal(`The ${side} side of '${conflict.key}' is not an entry's value (${typeof kept.value}): keep it through git.`, 'INVALID_INPUT');
  }
  const dir = path.dirname(conflict.path);
  const outcome: EntryResolution = { key: conflict.key, store: conflict.store, kept: side };

  const differ = JSON.stringify(kept.value) !== JSON.stringify(other.value);
  // #305 F39: a key stored beside a twin (case, Unicode form, a long s) is
  // refused whatever the two sides hold. With a note to write, the two would
  // share its thread; with none, the post alone went ahead beside some twins
  // and met #216's refusal beside a case twin.
  const twins = threadTwinRefusal(conflict.store, conflict.key);
  if (twins) throw new ResolveRefusal(differ ? `${twins.message} Nothing was written.` : sameValueTwinMessage(conflict), 'INVALID_INPUT');
  let noteName: string | undefined;
  if (differ) {
    if (!keyTakesReplies(conflict.key)) {
      throw new ResolveRefusal(`'${conflict.key}' is too long to take replies (over ${REPLY_KEY_MAX_BYTES} bytes), so the side not kept could not be saved as a note. `
        + `Nothing was written. Keep a side through git: \`${gitCommand(`checkout --${side} --`, [conflict.path])}\`.`, 'INVALID_INPUT');
    }
    const committer = resolveCommitter({ dir, configured: loadConfig().committer });
    const note = writeReply(dir, {
      key: conflict.key,
      type: 'note',
      text: keptAsideText(conflict, otherSide, bin),
      by: committer.handle,
      agent: resolveAgentIdentity().agent,
      // #305 F111: so a handoff's banner never leads with the side not kept.
      keptAside: true,
      // #305 F48: never dated after now (a side from a clock ahead, a hand edit): a future note would lead the handoff banner for good.
      ...(replyTime(other.updated) !== undefined && { now: Math.min(replyTime(other.updated)!, Date.now()) }),
    });
    noteName = note.name;
    outcome.note = { file: note.name, by: note.by, created: note.created };
    if (committer.warning !== undefined) outcome.warning = committer.warning;
  }

  try {
    updateStore(current => {
      // #216 / #224: no entry in the way, as `set` refuses one, decided under the lock.
      assertKeyWritable(current.entries, conflict.key);
      setNestedValue(current.entries, conflict.key, kept.value as string);
      const meta = { ...(current._meta ?? {}) };
      if (kept.updated !== undefined) meta[conflict.key] = kept.updated;
      else delete meta[conflict.key];
      return { ...current, _meta: meta, resolveConflict: { key: conflict.key, raw: conflict.raw, created: kept.created } };
    }, conflict.store);
  } catch (err) {
    // #215 review R1: a store error can come after the post was written (the
    // even epoch, the cache). Then the file holds the kept side, and the
    // note is the only copy of the other: it stays, and the caller says so.
    // #329 C1: the gate's refusal comes before anything is written, even
    // when the file was resolved to the same side meanwhile (git checkout,
    // a second resolve): that file is not this command's, nor its note.
    const now = err instanceof StoreFileChangedError ? undefined : readRaw(conflict.path);
    const parsed = now === undefined ? null : parseEntryWrapper(now);
    if (parsed !== null && JSON.stringify(parsed.value) === JSON.stringify(kept.value)) {
      hooks.written?.(noteName);
      throw err;
    }
    // The conflict stays as it was: take the note back. One that cannot be
    // removed is an extra copy of a side, never a loss; the caller says so.
    if (noteName !== undefined) {
      let outcome: CascadeOutcome;
      try {
        outcome = removeReplyFiles(dir, [noteName]);
      } catch (removal) {
        outcome = cascadeNotRun(dir, [noteName], removal);
      }
      if (outcome.left.length > 0) hooks.noteLeft?.(outcome.left);
    }
    throw err;
  }
  return outcome;
}

/** #305 F39: the twin refusal where both sides hold one value, so no note (and no thread) is involved. */
function sameValueTwinMessage(conflict: EntryConflict): string {
  const twins = threadTwins(conflict.store, conflict.key).map(t => `'${t}'`).join(', ');
  return `'${conflict.key}' and ${twins} are stored as separate entries whose keys differ only by case, Unicode form or letters such as a long s, `
    + `which a Mac stores as one file. Both sides of '${conflict.key}' hold the same value, so no note would be written, but \`resolve\` keeps no side `
    + 'of a key stored beside such a twin. Rename or remove one of them first. Nothing was written.';
}

export interface SidecarResolution {
  kind: 'aliases' | 'confirm';
  store: 'project' | 'global';
  /** The side that decided the clashes; absent when there were none. */
  kept?: Side;
  /** The map written. */
  merged: Record<string, string>;
  /** Names of the side not kept that lost a clash: the merge leaves them out. */
  dropped: string[];
  /**
   * Aliases one side removed since the merge base while the other left them
   * as they were: the merge leaves them out, as git's own merge would. By
   * the side that removed them; empty without a base.
   */
  removed: Record<Side, string[]>;
}

/**
 * Write the merge of a conflicted sidecar. An alias map with clashes needs
 * `side`, which decides each; a confirmation list is the union of both, and
 * no flag either side has is dropped.
 */
export function mergeSidecar(conflict: SidecarConflict, side: Side | undefined): SidecarResolution {
  let merged: Record<string, string>;
  let dropped: string[] = [];
  const removed: Record<Side, string[]> = { ours: [], theirs: [] };
  const decided = conflict.kind === 'aliases' && conflict.clashes.length > 0 ? side : undefined;
  if (conflict.kind === 'aliases') {
    if (conflict.clashes.length > 0 && side === undefined) {
      throw new ResolveRefusal(clashMessage(conflict), 'INVALID_INPUT');
    }
    const keep = side ?? 'ours';
    const other: Side = keep === 'ours' ? 'theirs' : 'ours';
    merged = mergeAliases(conflict[keep], conflict[other], conflict.base);
    const base = conflict.base ?? {};
    const clashNames = new Set(conflict.clashes.flatMap(c => (c.kind === 'name' ? [c.name] : [])));
    for (const n of Object.keys(base).sort()) {
      if (clashNames.has(n) || Object.hasOwn(merged, n)) continue;
      const o = own(conflict.ours, n);
      const t = own(conflict.theirs, n);
      if (o === undefined && t === base[n]) removed.ours.push(n);
      else if (t === undefined && o === base[n]) removed.theirs.push(n);
    }
    const gone = new Set([...removed.ours, ...removed.theirs]);
    // #215 review R2: only what the side not kept changed can be left out
    // of it. A name it left as the base has it took the kept side's change.
    const lost = (n: string): boolean => !gone.has(n) && own(merged, n) !== conflict[other][n]
      && (conflict.base === undefined || own(conflict.base, n) !== conflict[other][n]);
    dropped = Object.keys(conflict[other]).filter(lost).sort();
  } else {
    // Sides rebuilt from the markers may not hold every flag either side
    // had (#305 L65): every line of both sides is in the file, so a flag
    // line anywhere in it stays flagged. That can keep a flag both sides
    // removed (a diff3 base section); never drop one.
    merged = { ...conflict.ours, ...conflict.theirs, ...(conflict.from === 'markers' ? flagLines(conflict.raw) : {}) };
  }
  const written = Object.fromEntries(Object.keys(merged).sort().map(k => [k, merged[k]]));
  const resolveSidecar = { kind: conflict.kind, raw: conflict.raw };
  updateStore(current => (conflict.kind === 'aliases'
    ? { ...current, aliases: { ...written }, resolveSidecar }
    : { ...current, confirm: Object.fromEntries(Object.keys(written).map(k => [k, true as const])), resolveSidecar }), conflict.store);
  const result: SidecarResolution = { kind: conflict.kind, store: conflict.store, merged: written, dropped, removed };
  if (decided !== undefined) result.kept = decided;
  return result;
}

/** Every `"<key>": true` line of a confirmation list's text, as the store writes one, wherever it stands. */
function flagLines(raw: string): Record<string, string> {
  const flags: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*true\s*,?\s*$/.exec(line);
    if (!m) continue;
    try {
      const key: unknown = JSON.parse(m[1]);
      if (typeof key === 'string' && isValidEntryKey(key)) flags[key] = 'true';
    } catch { /* not a JSON string: no flag */ }
  }
  return flags;
}

/**
 * One line per clash, for the refusal and the listing. #305 F131: a side's
 * alias names and targets are whatever its file gave, so one holding a
 * control character is spelled `$'…'` in text (quotedName); JSON output
 * names it as it is.
 */
export function describeClash(c: AliasClash): string {
  const at = (t: string | undefined): string => (t === undefined ? 'removed it' : `points at ${quotedName(t)}`);
  const names = (list: string[]): string => list.map(n => quotedName(n)).join(', ');
  return c.kind === 'name'
    ? `alias ${quotedName(c.name)}: ours ${at(c.ours)}, theirs ${at(c.theirs)}`
    : `entry ${quotedName(c.target)}: ours calls it ${names(c.ours)}, theirs ${names(c.theirs)}`;
}

function clashMessage(conflict: SidecarConflict): string {
  const n = conflict.clashes.length;
  return `The two sides of ${displayRel(conflict.path)} disagree (${n} clash${n === 1 ? '' : 'es'}): `
    + `${conflict.clashes.map(describeClash).join('; ')}. Nothing was written. Which side wins is the user's call: `
    + `\`--keep ours\` or \`--keep theirs\` decides each clash; every other change either side made is kept.`;
}
