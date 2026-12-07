/**
 * `rvr resolve <key>` (#215 step 3, forum slice 7): show both sides of a
 * conflicted store file, keep one, or merge a sidecar. The decisions are
 * resolve.ts's; this is the CLI's wording. CLI only: no MCP tool.
 */
import path from 'path';
import {
  type Conflict, type EntryConflict, type EntrySide, type SidecarConflict, type Side,
  ResolveRefusal, describeClash, keepEntrySide, mergeSidecar, readConflict,
} from '../resolve';
import { printError, printSuccess } from './helpers';
import { handleError } from '../storage';
import { isJsonMode, setResult, addWarning } from '../utils/output';
import { getBinaryName } from '../utils/binaryName';
import { jsonName, printableName, quotedName } from '../utils/keyCollision';
import { shownValueLine } from '../utils/wordWrap';
import { isEncrypted } from '../utils/crypto';
import { REPLIES_DIR } from '../utils/replies';
import { isSystemError, toStoreWriteError } from '../utils/storeWriteError';
import {
  StoreFileChangedError, StoreUnreadableError, displayPath, getCommand, gitCommand, keyCommand, rmCommand, markUnreadableShown, outsideWorkTreeWayOut, type UnreadableFile,
} from '../utils/unreadable';

export interface ResolveOptions {
  keep?: string | undefined;
  global?: boolean | undefined;
}

/** `2026-08-28 14:03Z`, as a thread prints a reply's time. */
function minute(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
}

/** The file as the store's warnings name it, so the wrapper does not name it again. */
function shownFile(c: Conflict): UnreadableFile {
  const kind = c.kind === 'deleted' ? 'entry' : c.kind;
  return { kind, path: c.path, ...(c.kind === 'entry' || c.kind === 'deleted' ? { key: c.key } : {}), reason: 'conflict' };
}

/**
 * A side as a message names it, with what its marker called it. #305 F131:
 * outside a git work tree that label is text either side could have written,
 * so one holding a control character is spelled `$'…'`, as a name is.
 */
function sideName(c: EntryConflict | SidecarConflict, side: Side): string {
  const label = c.labels[side];
  return label !== undefined ? `${side} (${printableName(label)})` : side;
}

/**
 * A value as stored, every line indented: never interpolated, an encrypted
 * one never shown. A line that holds a terminal control is spelled `$'…'`
 * (shownValueLine), as a value's line is on the other text surfaces (#305
 * F131): a side is what a merge brought in. `--json` gives the value exactly.
 */
function valueLines(value: unknown, indent: string): string[] {
  if (typeof value === 'string' && isEncrypted(value)) return [`${indent}[encrypted]`];
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.split(/\r\n|\r|\n/).map(line => `${indent}${shownValueLine(line)}`);
}

function sideJson(c: EntryConflict, side: Side): Record<string, unknown> {
  const s: EntrySide = c[side];
  const out: Record<string, unknown> = {};
  if (c.labels[side] !== undefined) out.label = c.labels[side];
  // As `get --json` shows one: an encrypted value is never printed.
  out.value = typeof s.value === 'string' && isEncrypted(s.value) ? '[encrypted]' : s.value;
  if (s.created !== undefined) out.created = new Date(s.created).toISOString();
  if (s.updated !== undefined) out.updated = new Date(s.updated).toISOString();
  return out;
}

function gitAdd(c: Conflict): string {
  return `\`${gitCommand('add', [c.path])}\``;
}

/** `git add` of the file and the replies directory beside it: the note is a new file there. */
function gitAddWithNote(c: Conflict): string {
  return `\`${gitCommand('add', [c.path, path.join(path.dirname(c.path), REPLIES_DIR)])}\``;
}

function scopeFlag(c: Conflict): string {
  return c.store === 'global' ? ' -G' : '';
}

/** The refusals a resolve can end in, each in its own words and code. */
function refuse(err: unknown): undefined {
  if (err instanceof ResolveRefusal) {
    if (err.file) markUnreadableShown([err.file]);
    printError(err.message, err.code);
    return undefined;
  }
  // The file the sides came from changed under the lock (resolved through
  // git, merged again): nothing was written.
  if (err instanceof StoreFileChangedError) {
    printError(err.message);
    return undefined;
  }
  handleError('Failed to resolve:', err);
  return undefined;
}

export function resolveConflict(name: string, options: ResolveOptions = {}): unknown {
  const scope = options.global ? 'global' as const : undefined;
  let side: Side | undefined;
  if (options.keep !== undefined) {
    if (options.keep !== 'ours' && options.keep !== 'theirs') {
      printError(`--keep takes ours or theirs, not ${jsonName(options.keep)}.`, 'INVALID_INPUT');
      return undefined;
    }
    side = options.keep;
  }
  let conflict: Conflict;
  try {
    conflict = readConflict(name, scope);
  } catch (err) {
    return refuse(err);
  }
  markUnreadableShown([shownFile(conflict)]);
  // #305 F53: sides read from the markers (no git work tree above the store:
  // yadm, vcsh, a `--git-dir` repository, a store in no repository) are
  // whatever either side's text made them. They are shown, never written:
  // a confirmation list alone is merged, by every flag line in the file.
  if (conflict.kind !== 'deleted' && conflict.from === 'markers' && (conflict.kind === 'aliases' || (conflict.kind === 'entry' && side !== undefined))) {
    return refuse(untrustedRefusal(conflict));
  }
  try {
    if (conflict.kind === 'deleted') return showDeleted(conflict, side);
    if (conflict.kind === 'entry') return side === undefined ? showEntry(conflict) : keepEntry(conflict, side);
    return mergeSidecarFile(conflict, side);
  } catch (err) {
    return refuse(err);
  }
}

// ── An entry ───────────────────────────────────────────────────────────

function showEntry(c: EntryConflict): unknown {
  const bin = getBinaryName();
  const result = { key: c.key, file: displayPath(c.path), store: c.store, from: c.from, sides: { ours: sideJson(c, 'ours'), theirs: sideJson(c, 'theirs') } };
  if (isJsonMode()) {
    setResult(result);
    return result;
  }
  const lines = [`${displayPath(c.path)} has a merge conflict. Both sides${c.from === 'markers'
    ? ', untrusted: read from the conflict markers in the file, which either side could have written (it is not in a git work tree)' : ''}:`, ''];
  for (const side of ['ours', 'theirs'] as const) {
    const s = c[side];
    lines.push(`  ${sideName(c, side)}${s.updated !== undefined ? `, updated ${minute(s.updated)}` : ''}:`);
    lines.push(...valueLines(s.value, '    '), '');
  }
  lines.push('Which side to keep is the user\'s call (under a rebase, ours is the branch being rebased onto).');
  lines.push(c.from === 'markers'
    ? `\`${bin} resolve\` keeps neither side here: ${vcsWayOut(c)}.`
    : `\`${keyCommand(`${bin} resolve${scopeFlag(c)}`, c.key, ' --keep ours')}\` (or \`theirs\`) keeps one and saves the other as a note in its thread; then ${gitAdd(c)}.`);
  console.log(lines.join('\n'));
  return result;
}

/** #305 F53: where the sides could come only from the markers, the way to keep one that does not read them. */
function vcsWayOut(c: EntryConflict | SidecarConflict): string {
  return outsideWorkTreeWayOut(c.kind === 'entry' ? 'entry' : 'aliases', c.kind === 'entry' ? c.key : undefined, c.store === 'global', displayPath(c.path));
}

/** #305 F53: `--keep` of an entry, or any merge of an alias map, whose sides could come only from the markers. Nothing is written. */
function untrustedRefusal(c: EntryConflict | SidecarConflict): ResolveRefusal {
  const what = c.kind === 'entry' ? `keeps no side of '${c.key}'` : `does not merge ${displayPath(c.path)}`;
  return new ResolveRefusal(`\`${getBinaryName()} resolve\` ${what}: ${c.kind === 'entry' ? displayPath(c.path) : 'it'} is not in a git work tree, `
    + 'so its two sides could be read only from its conflict markers, which either side\'s text can imitate. Nothing was written. '
    + `Which side to keep is the user's call: ${vcsWayOut(c)}.`, 'STORE_UNREADABLE', shownFile(c));
}

function keepEntry(c: EntryConflict, side: Side): unknown {
  const bin = getBinaryName();
  const left: { path: string; reason: string }[] = [];
  let written: { note: string | undefined } | undefined;
  let outcome;
  try {
    outcome = keepEntrySide(c, side, bin, { noteLeft: l => left.push(...l), written: note => { written = { note }; } });
  } catch (err) {
    for (const l of left) warn(`The note ${displayPath(l.path)} could not be taken back (${l.reason}): it is an extra copy of the side not kept, in the thread of '${c.key}'.`);
    if (written !== undefined) {
      const other: Side = side === 'ours' ? 'theirs' : 'ours';
      warn(`${sideName(c, side)} of '${c.key}' was written before the error below${written.note !== undefined
        ? `, and the other side, ${sideName(c, other)}, stays a note in its thread: \`${getCommand(scopeFlag(c), c.key)}\` shows it` : ''}. `
        + `Once the error is dealt with, mark the file resolved: ${written.note !== undefined ? gitAddWithNote(c) : gitAdd(c)}.`);
    }
    throw replyWriteError(err, c);
  }
  if (outcome.warning !== undefined) warn(outcome.warning, 'COMMITTER_UNKNOWN');
  const other: Side = side === 'ours' ? 'theirs' : 'ours';
  const result: Record<string, unknown> = { key: outcome.key, store: outcome.store, kept: side };
  if (outcome.note) result.note = { file: outcome.note.file, by: outcome.note.by, created: new Date(outcome.note.created).toISOString() };
  const said = outcome.note
    ? `The other side, ${sideName(c, other)}, is a note in its thread: \`${getCommand(scopeFlag(c), c.key)}\` shows it.`
    : 'Both sides held the same value, so no note was needed.';
  // The note is a new file under `_replies/`: committed with the post, or it stays on this clone.
  const add = outcome.note ? gitAddWithNote(c) : gitAdd(c);
  printSuccess(`Kept ${sideName(c, side)} of '${c.key}' in the ${c.store} store. ${said} Mark the file resolved: ${add}.`);
  if (isJsonMode()) setResult(result);
  return result;
}

/** A note the filesystem would not write is the store's refusal, as `reply` reports one. */
function replyWriteError(err: unknown, c: EntryConflict): unknown {
  if (isSystemError(err)) return toStoreWriteError(err, true);
  const cause = err instanceof Error ? err.cause : undefined;
  if (isSystemError(cause)) return toStoreWriteError(cause, true);
  if (err instanceof Error && err.message.startsWith('Refusing to write a reply:')) {
    return new StoreUnreadableError([{ kind: 'reply', path: path.join(path.dirname(c.path), REPLIES_DIR), reason: 'read' }], 'write',
      `Refusing to resolve '${c.key}', whose other side would go in its thread`);
  }
  return err;
}

function warn(message: string, code?: string): void {
  // stderr, as every warning a write gives, so `> /dev/null` does not hide it.
  if (isJsonMode()) addWarning(message, code);
  else console.error(`warning: ${message}`);
}

// ── A modify/delete conflict ───────────────────────────────────────────

function showDeleted(c: Extract<Conflict, { kind: 'deleted' }>, side: Side | undefined): unknown {
  const bin = getBinaryName();
  const changed: Side = c.deletedBy === 'ours' ? 'theirs' : 'ours';
  const message = `${displayPath(c.path)} has a modify/delete conflict: ${c.deletedBy} deleted '${c.key}' and ${changed} changed it. `
    + `There are no two values to choose between, so \`${bin} resolve\` writes nothing here. Which to keep is the user's call: `
    + `keep the entry with ${gitAdd(c)}, or drop it with \`${rmCommand(scopeFlag(c), c.key)}\`, then \`${gitCommand('rm', [c.path])}\`.`;
  if (side !== undefined) {
    printError(message, 'INVALID_INPUT');
    return undefined;
  }
  const result = { key: c.key, file: displayPath(c.path), store: c.store, conflict: 'modify/delete', deletedBy: c.deletedBy };
  if (isJsonMode()) setResult(result);
  else console.log(message);
  return result;
}

// ── A sidecar ──────────────────────────────────────────────────────────

function mergeSidecarFile(c: SidecarConflict, side: Side | undefined): unknown {
  const r = mergeSidecar(c, side);
  const n = Object.keys(r.merged).length;
  const what = c.kind === 'aliases' ? `${n} alias${n === 1 ? '' : 'es'}` : `${n} flag${n === 1 ? '' : 's'}, every one either side had`;
  const result: Record<string, unknown> = { file: displayPath(c.path), store: c.store, kind: c.kind, merged: c.kind === 'aliases' ? r.merged : Object.keys(r.merged) };
  // #305 F131: an alias name a side holds is whatever its file gave: one holding a control character is spelled.
  const quote = (names: string[]): string => names.map(n => quotedName(n)).join(', ');
  const removers = (['ours', 'theirs'] as const).filter(sd => r.removed[sd].length > 0);
  const nRemoved = r.removed.ours.length + r.removed.theirs.length;
  // A removal one side made since the merge base, the other side's copy unchanged: taken, as git takes it.
  const removedText = removers.length === 0 ? ''
    : `; ${removers.map(sd => `${sideName(c, sd)} removed ${quote(r.removed[sd])}`).join(' and ')}, so the merge leaves ${nRemoved === 1 ? 'it' : 'them'} out`;
  if (removers.length > 0) result.removed = Object.fromEntries(removers.map(sd => [sd, r.removed[sd]]));
  let decided = '';
  if (r.kept !== undefined) {
    result.kept = r.kept;
    result.clashes = c.clashes.map(describeClash);
    if (r.dropped.length > 0) result.dropped = r.dropped;
    const other: Side = r.kept === 'ours' ? 'theirs' : 'ours';
    decided = ` ${c.clashes.length} clash${c.clashes.length === 1 ? '' : 'es'} went to ${sideName(c, r.kept)}`
      + `${r.dropped.length > 0 ? `; left out of ${sideName(c, other)}: ${quote(r.dropped)}` : ''}.`;
  }
  // Outside a git work tree (a confirmation list, merged from its markers) there is no `git add` to name (#305 F72):
  // the version control that tracks the store, if any, is told (R4).
  const mark = c.from === 'markers' ? ' Mark it resolved with the version control that tracks the store, if any (its `add`).' : ` Mark the file resolved: ${gitAdd(c)}.`;
  printSuccess(`Merged both sides of ${displayPath(c.path)}: ${what}${removedText}.${decided}${mark}`);
  if (isJsonMode()) setResult(result);
  return result;
}
