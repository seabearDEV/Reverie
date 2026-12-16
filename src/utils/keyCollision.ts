/**
 * Key collisions (#216, #224): the writes that would silently remove or
 * overwrite another entry, and the refusal they get instead.
 *
 * A key is a leaf with a value or a parent of other keys, never both, and a
 * key maps to its filename verbatim. Two ways a single write used to destroy
 * entries it did not name:
 *
 *   - **parent / child** — writing a value to a key that has entries under it
 *     removed all of them; writing a key under an existing leaf removed the
 *     leaf. Both reported success.
 *   - **case** — on a case-insensitive filesystem (default macOS, Windows)
 *     two keys that differ only by case are one file, so the second write
 *     replaced the first under a key that listings then did not contain.
 *
 * Keys stay case-preserving and compare case-insensitively: the check is the
 * same on every filesystem, so a store behaves the same on every machine.
 *
 * This module has no store imports on purpose — several test suites mock the
 * store modules with explicit factories.
 */
import type { CodexData } from '../types';
import { flattenObject } from './objectPath';
import { NAME_MAX_BYTES, TEMP_SUFFIX_BYTES } from './atomicWrite';
import { isJsonMode } from './output';

export type KeyCollisionKind = 'case' | 'fold' | 'form' | 'parent' | 'child' | 'alias' | 'aliasName' | 'handoffAlias' | 'tooLong';

/**
 * #305 F12: the longest key a write stores, in UTF-8 bytes. Its file,
 * `<key>.json`, is written through a temp file named `<key>.json` and
 * TEMP_SUFFIX_BYTES more, and both must fit in NAME_MAX_BYTES on every
 * filesystem. A longer key failed at the write, as IO; APFS counts
 * characters, so a longer one in multi-byte characters stored there and
 * could not be checked out on Linux. Not a rule of isValidEntryKey, the
 * scan's filter too: a longer key already stored stays readable, removable
 * and renameable.
 */
export const ENTRY_KEY_MAX_BYTES = NAME_MAX_BYTES - TEMP_SUFFIX_BYTES - '.json'.length;

/** The refusal for a write of `key`, when it is longer than ENTRY_KEY_MAX_BYTES; else undefined. */
export function keyTooLong(key: string): KeyCollisionError | undefined {
  return Buffer.byteLength(key, 'utf8') > ENTRY_KEY_MAX_BYTES ? new KeyCollisionError({ kind: 'tooLong', key, existing: [] }) : undefined;
}

export interface KeyCollision {
  kind: KeyCollisionKind;
  /** The key the caller tried to write (for 'alias', the alias name). */
  key: string;
  /** The existing key(s) in the way, as they are spelled in the store (for 'aliasName', the alias's target). */
  existing: string[];
  /** For 'aliasName': the store whose alias map holds the alias. */
  store?: 'project' | 'global' | undefined;
}

/**
 * #305 L61, L63: a key as a disk that folds names (APFS) compares it: NFC,
 * then case mapped up and down, twice, so `ſ` meets `s`, `ﬁ` meets `fi` and
 * `ẞ` meets `ss`; U+0131 (dotless i) is kept, as APFS keeps it apart from
 * `i`. Measured on APFS (macOS, 2026-12-03) for every character of the
 * BMP and plane 1: it joins no two that APFS keeps apart and splits none
 * that APFS joins. HFS+ was not measured. ASCII folds by case alone.
 */
export function foldForDisk(key: string): string {
  let ascii = true;
  for (let i = 0; i < key.length && ascii; i++) ascii = key.charCodeAt(i) < 128;
  if (ascii) return key.toLowerCase();
  const once = (s: string): string => s.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
  return key.split(DOTLESS_I).map(part => once(once(part))).join(DOTLESS_I);
}

const DOTLESS_I = String.fromCodePoint(0x131);
const BACKSLASH = String.fromCharCode(92);

/**
 * `key` as bash and zsh read it, `$'…'` with its UTF-8 bytes past ASCII as
 * `\xHH`, so a refusal names a spelling that can be told apart from the
 * key typed and pasted into a command (#336 review F3). Undefined when the
 * key is ASCII and printable: it is typed as it is.
 */
export function shellSpelling(key: string): string | undefined {
  let plain = true;
  const out = [...key].map(ch => {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x20 && cp < 0x7f && ch !== "'" && ch !== BACKSLASH) return ch;
    plain = false;
    return [...new TextEncoder().encode(ch)].map(b => `${BACKSLASH}x${b.toString(16).padStart(2, '0')}`).join('');
  }).join('');
  return plain ? undefined : `$'${out}'`;
}

/**
 * #305 F70: does `s` hold a C0 control character (U+0000 to U+001F) or DEL
 * (U+007F)? Not a key, an alias name or a flag name: a newline in one
 * printed lines of its own, an ESC a terminal escape. No filesystem folds
 * one away: on APFS, `a<ctl>b` opens neither `ab` nor anything but itself,
 * case aside (measured for each of them).
 *
 * #305 F106: nor a C1 control character (U+0080 to U+009F): U+009B is CSI,
 * an escape sequence's start on its own, on terminals that read C1.
 */
export function hasControlCharacter(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) return true;
  }
  return false;
}

/**
 * #305 F106: JSON.stringify(value) as a refusal quotes a name or a value
 * it was given, with the C1 controls escaped as well: JSON escapes U+0000 to
 * U+001F only, and printed raw U+009B begins a terminal escape. DEL (U+007F)
 * too (#305 F131), the other control JSON leaves as it is. A value JSON
 * has no text for (undefined) is named as a template literal names it.
 */
export function jsonName(value: unknown): string {
  const json = JSON.stringify(value) as string | undefined;
  return (json ?? String(value)).replace(/[\x7f-\x9f]/g, c => `${BACKSLASH}u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * #305 F83: `name` as a line of text prints it. One that holds a control
 * character — an alias target a clone shipped, a name typed — is spelled
 * as bash and zsh read it, `$'…'`: printed raw, it made lines and terminal
 * escapes of its own. Any other as it is, and in JSON output every one:
 * JSON escapes it. Spell the bare name, before colour or highlighting.
 */
export function printableName(name: string): string {
  return isJsonMode() ? name : spelledName(name);
}

/**
 * #305 F83: printableName whatever the output mode, for text that is
 * counted as well as printed (the context page's aliases and their budget),
 * so the count and the page agree in every mode.
 */
export function spelledName(name: string): string {
  return hasControlCharacter(name) ? shellSpelling(name) ?? name : name;
}

/**
 * #305 F103: a command as a run shows it for approval: the `$` line, the
 * confirm prompt, `--dry`, the MCP preview. A line of it that holds a
 * control character (C0 but the tab, DEL, C1) is spelled as bash and zsh
 * read it, `$'…'` (shellSpelling): printed raw, an escape sequence moved
 * the cursor and erased what was printed, so the line shown was not the
 * line run (`touch X #ESC[1GESC[2Kecho hello` showed `echo hello`). A
 * carriage return is spelled too. A tab is shown: it moves the cursor on
 * and hides nothing. Lines stay lines (F54 indents the further ones).
 *
 * So is a line holding a Unicode format character (Cf: the bidi controls,
 * which reorder what follows on a terminal that applies bidi, the zero
 * widths, tags), a line or paragraph separator (U+2028, U+2029), or any
 * other code point a terminal shows as nothing (Default_Ignorable): the
 * line shown could read otherwise than the line run.
 */
export function shownCommand(command: string): string {
  return command.split('\n').map(line => (hidesText(line) ? shellSpelling(line) ?? line : line)).join('\n');
}

/** Format characters, line and paragraph separators, and the other code points shown as nothing. */
const HIDDEN_CODE_POINT = /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** Does `line` hold a C0 control other than the tab, DEL, a C1 control (U+0080 to U+009F), or a HIDDEN_CODE_POINT? */
function hidesText(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09) || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return HIDDEN_CODE_POINT.test(line);
}

/**
 * #305 F107: stored text that a message quotes whole, a `${x:?message}`'s
 * message: spelled `$'…'` as shownCommand spells a line, when it holds a
 * control, bidi or invisible character (hidesText). Printed raw, it made
 * lines and terminal escapes of its own. JSON output keeps it as stored.
 */
export function shownText(text: string): string {
  return isJsonMode() || !hidesText(text) ? text : shellSpelling(text) ?? text;
}

/** `text` with each control character but the newline and the tab written out (`\x1b`): for a message that holds typed text at no known place. */
export function withoutControls(text: string): string {
  return [...text].map(c => (c !== '\n' && c !== '\t' && hasControlCharacter(c) ? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}` : c)).join('');
}

/** printableName in quotes, as a message names a key: `'name'`, or `$'…'`, which is its own quoting. */
export function quotedName(name: string): string {
  const printed = printableName(name);
  return printed === name ? `'${name}'` : printed;
}

/** NFC, NFD, or neither, for a refusal that names the forms of two keys. */
function formOf(key: string): string {
  if (key === key.normalize('NFC')) return 'NFC';
  return key === key.normalize('NFD') ? 'NFD' : 'mixed';
}

/**
 * `key` with each letter spelled as case mapping spells it, its case kept:
 * `ſ` → `s`, `ﬁ` → `fi`, `ß` → `ss`, `ẞ` → `SS`. Two keys a disk that folds
 * names reads as one, spelled so, differ by case where they still differ.
 */
function lettersCaseKept(key: string): string {
  return [...key.normalize('NFC')].map(ch => {
    const lower = ch.toLowerCase(), upper = ch.toUpperCase();
    if (ch === lower && ch !== upper) return upper.toLowerCase();
    if (ch === upper && ch !== lower) return lower.toUpperCase();
    return ch;
  }).join('').normalize('NFC');
}

/**
 * #305 F38: how two keys a disk that folds names reads as one differ when
 * they differ in letters (`ſ` for `s`, `ﬁ` for `fi`): those letters, and
 * case and Unicode form too when they differ by those as well.
 */
function lettersAnd(key: string, other: string, forms: string): string {
  const [keptKey, keptOther] = [lettersCaseKept(key), lettersCaseKept(other)];
  const parts: string[] = [];
  if (keptKey !== keptOther && keptKey.toLowerCase() === keptOther.toLowerCase()) parts.push('by case');
  if (formOf(key) !== formOf(other)) parts.push(`by Unicode normalization ${forms}`);
  const letters = 'in letters such a disk reads as the same (a long s for s, a ligature for its letters)';
  return parts.length === 0 ? letters : `${parts.join(', ')} and ${letters}`;
}

/** How many existing keys a refusal names before it summarizes the rest. */
const NAMED_KEYS_CAP = 5;

function describeCollision(c: KeyCollision): string {
  const key = `'${c.key}'`;
  if (c.kind === 'tooLong') {
    return `Refusing to write ${key}: it is ${Buffer.byteLength(c.key, 'utf8')} bytes in UTF-8, and a key may be at most ${ENTRY_KEY_MAX_BYTES}, `
      + `so that its file name fits in ${NAME_MAX_BYTES} bytes on every filesystem. Pick a shorter key.`;
  }
  if (c.kind === 'alias') {
    // #279: an alias is looked up before an entry, so it would stand in for
    // the entry under that name.
    const entry = c.existing[0];
    const names = entry === c.key
      ? 'an entry is stored under that key'
      : `it names the entry '${entry}' (they differ only by case, or are one file on this filesystem)`;
    return `Refusing to add the alias ${key}: ${names}, and an alias is looked up before an entry, so it would stand in `
      + `for that entry wherever the name is used. Pick another name for the alias.`;
  }
  if (c.kind === 'handoffAlias') {
    // #305 F135: the handoff key is read as itself, whatever the alias maps hold.
    return `Refusing to add the alias ${key}: that name is the handoff's key, which is never looked up as an alias, `
      + `so the alias would do nothing. Pick another name for the alias.`;
  }
  if (c.kind === 'aliasName') {
    // #305 L43 (#300): the mirror of 'alias' — an entry written under the
    // name of an alias that stands in front of it.
    return `Refusing to write ${key}: it is the name of the ${c.store ?? 'project'} alias ${key} (-> ${printableName(c.existing[0])}), `
      + `and an alias is looked up before an entry, so the entry would be hidden behind it. `
      + `Remove that alias first, or pick another key.`;
  }
  if (c.kind === 'case') {
    const other = `'${c.existing[0]}'`;
    return `Refusing to write ${key}: it differs only by case from the existing key ${other}, `
      + `and on a case-insensitive filesystem the two are one file. Write to ${other}, or rename it first.`;
  }
  if (c.kind === 'fold') {
    // #246: a spelling no name comparison catches (APFS folds `ſ` to `s`,
    // `ﬁ` to `fi`, …): the filesystem opened the existing key's file.
    const other = `'${c.existing[0]}'`;
    return `Refusing to write ${key}: on this filesystem it opens the file of the existing key ${other}, `
      + `so the write would replace that entry. Write to ${other}, or pick another key.`;
  }
  if (c.kind === 'form') {
    // #305 L61, L63: a spelling a disk that folds names (APFS) reads as the
    // stored key, which this disk would keep as a second file.
    const other = c.existing[0];
    const forms = `(${formOf(c.key)}; the stored key is ${formOf(other)})`;
    const [nfcKey, nfcOther] = [c.key.normalize('NFC'), other.normalize('NFC')];
    const how = nfcKey === nfcOther
      ? `only by Unicode normalization ${forms}`
      : nfcKey.toLowerCase() === nfcOther.toLowerCase()
        ? `only by case and Unicode normalization ${forms}`
        : `only ${lettersAnd(c.key, other, forms)}`;
    const typed = shellSpelling(other);
    const spelled = typed === undefined ? '' : ` (in bash or zsh: ${typed})`;
    return `Refusing to write ${key}: it differs from the existing key '${other}' ${how}, and on a disk that folds names (APFS) `
      + `the two are one file, so a checkout there would keep only one of them. Write to the stored key${spelled}, or pick another key.`;
  }
  if (c.kind === 'child') {
    const other = `'${c.existing[0]}'`;
    return `Refusing to write ${key}: ${other} holds a value, and a key under it would remove that value. `
      + `Rename or remove ${other} first, or pick another key.`;
  }
  const n = c.existing.length;
  const named = c.existing.slice(0, NAMED_KEYS_CAP).map(k => `'${k}'`).join(', ')
    + (n > NAMED_KEYS_CAP ? `, and ${n - NAMED_KEYS_CAP} more` : '');
  return n === 1
    ? `Refusing to write ${key}: it is the parent of an entry (${named}), and a value there would remove it. `
      + `Remove or rename that entry first, or write to a key under ${key}.`
    : `Refusing to write ${key}: it is the parent of ${n} entries (${named}), and a value there would remove them. `
      + `Remove or rename those entries first, or write to a key under ${key}.`;
}

/**
 * A write refused because it would remove or overwrite an entry it did not
 * name. Carries an existing envelope code: this is a request the caller has
 * to change, not a store fault.
 */
export class KeyCollisionError extends Error {
  readonly code = 'INVALID_INPUT' as const;
  readonly collision: KeyCollision;

  constructor(collision: KeyCollision) {
    super(describeCollision(collision));
    this.name = 'KeyCollisionError';
    this.collision = collision;
  }
}

/**
 * What a leaf value written at `key` would collide with among `existingKeys`
 * (the store's leaf keys), or null.
 *
 * The comparison is flat, over every stored key, and case-insensitive. A walk
 * down the tree is not enough: it follows one branch per segment, and a store
 * can hold both `a.*` and `A.*` — then `A.x` has to be compared with `a.x`,
 * which sits in the other branch.
 *
 * Writing over a key that already exists, spelled the same way, is an
 * ordinary overwrite and never a collision, whatever else is in the store: a
 * pair that already differs only by case is `lint`'s to report, and refusing
 * here would leave the entry unwritable.
 */
export function findKeyCollisionAmong(existingKeys: Iterable<string>, key: string): KeyCollision | null {
  const lower = key.toLowerCase();
  const under: string[] = [];
  let leafAbove: string | undefined;
  let caseTwin: string | undefined;
  for (const other of existingKeys) {
    if (other === key) return null;
    const otherLower = other.toLowerCase();
    if (otherLower === lower) caseTwin ??= other;
    else if (otherLower.startsWith(lower + '.')) under.push(other);
    else if (lower.startsWith(otherLower + '.')) leafAbove ??= other;
  }
  if (leafAbove !== undefined) return { kind: 'child', key, existing: [leafAbove] };
  // Sorted: the store's load order is not stable, and the message names these.
  if (under.length > 0) return { kind: 'parent', key, existing: under.sort() };
  if (caseTwin !== undefined) return { kind: 'case', key, existing: [caseTwin] };
  return null;
}

/** findKeyCollisionAmong against the leaf keys of a loaded tree. */
export function findKeyCollision(data: CodexData, key: string): KeyCollision | null {
  return findKeyCollisionAmong(Object.keys(flattenObject(data)), key);
}

/** Throw the refusal for `key` if writing a leaf there collides with `data`. */
export function assertKeyWritable(data: CodexData, key: string): void {
  assertKeysWritable(data, [key]);
}

/**
 * The same check for several keys about to be written together — the leaves
 * of a copied or renamed subtree, or of a merge import. Checked against the
 * store as it stands, before any of them is set, so a refusal leaves nothing
 * half-written. Flattens the tree once.
 */
export function assertKeysWritable(data: CodexData, keys: Iterable<string>): void {
  const existing = Object.keys(flattenObject(data));
  for (const key of keys) {
    const collision = findKeyCollisionAmong(existing, key);
    if (collision) throw new KeyCollisionError(collision);
  }
}

/**
 * Would a single-file write of `key` collide with any of `existingKeys`?
 * The cheap form of the check, for a caller that has a list of keys (a
 * directory listing) and not the tree: it only answers yes or no.
 */
export function collidesWithAny(key: string, existingKeys: Iterable<string>): boolean {
  const lower = key.toLowerCase();
  for (const other of existingKeys) {
    if (other === key) continue;
    const otherLower = other.toLowerCase();
    if (otherLower === lower) return true;
    if (otherLower.startsWith(lower + '.') || lower.startsWith(otherLower + '.')) return true;
  }
  return false;
}

/**
 * Pairs of keys in one list that cannot both exist: equal but for case, or
 * one the parent of the other once case is ignored. For `lint`, and for an
 * import file checked against itself.
 */
export function findCollidingPairs(keys: Iterable<string>): [string, string][] {
  // A key listed twice is one key, not a pair (an import file can name the
  // same entry flat and nested: {"a.b": …, "a": {"b": …}}).
  const sorted = [...new Set(keys)].sort((a, b) => {
    const la = a.toLowerCase(), lb = b.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0;
  });
  const pairs: [string, string][] = [];
  for (let i = 0; i < sorted.length; i++) {
    const lower = sorted[i].toLowerCase();
    for (let j = i + 1; j < sorted.length; j++) {
      const otherLower = sorted[j].toLowerCase();
      if (otherLower === lower || otherLower.startsWith(lower + '.')) {
        pairs.push([sorted[i], sorted[j]]);
      } else if (!otherLower.startsWith(lower)) {
        break;   // sorted: nothing later can match this prefix
      }
    }
  }
  return pairs;
}

/**
 * #305 L61, L63: pairs of keys in one list that a disk that folds names
 * (APFS) reads as one (foldForDisk) — not by case alone, which
 * findCollidingPairs reports. A disk that keeps both stores them as two
 * files. For an import file checked against itself.
 */
export function findFormPairs(keys: Iterable<string>): [string, string][] {
  const byFold = new Map<string, string[]>();
  for (const key of new Set(keys)) {
    const folded = foldForDisk(key);
    const seen = byFold.get(folded);
    if (seen) seen.push(key);
    else byFold.set(folded, [key]);
  }
  const pairs: [string, string][] = [];
  for (const group of byFold.values()) {
    group.sort();
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (group[i].toLowerCase() !== group[j].toLowerCase()) pairs.push([group[i], group[j]]);
      }
    }
  }
  return pairs;
}

/**
 * Keys in one list that cannot both be stored, as one sentence naming each
 * pair after `lead` ("Import contains"): first those that differ only by
 * case (findCollidingPairs), else those a disk that folds names reads as one
 * (findFormPairs). Undefined when there are none. An import file checked
 * against itself (#216, #305 L61, L63), and the leaves a copy writes (F37).
 */
export function pairsProblem(keys: Iterable<string>, lead: string): string | undefined {
  const list = (pairs: [string, string][]): string => pairs.map(([a, b]) => `'${a}' and '${b}'`).join('; ');
  const all = [...keys];
  const pairs = findCollidingPairs(all);
  if (pairs.length > 0) return `${lead} keys that differ only by case and cannot both be stored: ${list(pairs)}.`;
  const formPairs = findFormPairs(all);
  if (formPairs.length > 0) {
    return `${lead} keys that a disk that folds names (APFS) reads as one, by Unicode normalization or letters such as a long s, and cannot both be stored: ${list(formPairs)}.`;
  }
  return undefined;
}

/**
 * #267: entries stored under another entry. A key is an entry or a
 * namespace, never both, yet a hand edit or a git merge can leave
 * `ns.k.json` beside `ns.k.sub.json`. The tree the store hands its callers
 * holds the entry, and everything stored under it is hidden. Maps each
 * hidden key to the entry it is hidden under (the topmost one). Exact names:
 * keys that differ by case are lint's case check.
 */
export function entriesUnderEntries(keys: Iterable<string>): Map<string, string> {
  const all = new Set(keys);
  const hidden = new Map<string, string>();
  for (const key of all) {
    for (let i = key.indexOf('.'); i !== -1; i = key.indexOf('.', i + 1)) {
      const prefix = key.slice(0, i);
      if (all.has(prefix)) {
        hidden.set(key, prefix);
        break;
      }
    }
  }
  return hidden;
}

// The entry keys each store's last scan listed, one per file (#267), for
// lint: the tree it reads cannot show both halves of such a pair. Fed by
// store.ts, as the unreadable-file registry is, so that lint.ts needs no new
// import from '../store' — which several suites mock with explicit factories.
const storedKeySources = new Map<'project' | 'global', () => string[]>();
const storedSpellingSources = new Map<'project' | 'global', (key: string) => string | undefined>();

export function registerStoredKeysSource(id: 'project' | 'global', list: () => string[], spelling?: (key: string) => string | undefined): void {
  storedKeySources.set(id, list);
  if (spelling) storedSpellingSources.set(id, spelling);
}

/** The keys `id`'s last scan in this process listed; none when it has not scanned. No I/O. */
export function storedKeysOf(id: 'project' | 'global'): string[] {
  return storedKeySources.get(id)?.() ?? [];
}

/**
 * #305 L23: the key `id` stores the entry `key`'s path opens under — `key`
 * itself, or the spelling its last scan listed when the filesystem folds
 * names (case, Unicode form) — or undefined. `get` finds an entry under any
 * such spelling; `rm` removes it by the stored one.
 */
export function storedSpellingOf(id: 'project' | 'global', key: string): string | undefined {
  return storedSpellingSources.get(id)?.(key);
}

/**
 * #305 L22: the keys `id`'s last scan listed under `key` that its tree
 * cannot show — each stored under another entry (#267). Removing `key`
 * removes them too. No I/O.
 */
export function hiddenKeysUnder(id: 'project' | 'global', key: string): string[] {
  const prefix = `${key}.`;
  return [...entriesUnderEntries(storedKeysOf(id)).keys()].filter(k => k.startsWith(prefix)).sort();
}

/**
 * Why `oldKey` cannot be renamed to `newKey`, or null when it can be tried.
 *
 * A rename removes the old key with everything under it. When it wrote the
 * new keys first and removed the old one after (before #259), a destination
 * under the source (`arch` → `arch.sub`) wrote the subtree and then deleted
 * it along with the original, and a destination that is not a storable key
 * wrote nothing and still removed the source — both reporting success. A destination that differs from the source only by case
 * is the same file on a case-insensitive filesystem.
 *
 * `isValidKey` is passed in so this module keeps no store imports.
 */
export function renameDestinationProblem(oldKey: string, newKey: string, isValidKey: (key: string) => boolean): string | null {
  if (!isValidKey(newKey)) return `Cannot rename ${quotedName(oldKey)} to ${quotedName(newKey)}: that is not a valid key.`;
  const oldLower = oldKey.toLowerCase();
  const newLower = newKey.toLowerCase();
  if (newKey === oldKey) return `Cannot rename '${oldKey}' to itself.`;
  if (newLower === oldLower) {
    return `Cannot rename '${oldKey}' to '${newKey}': they differ only by case, which is one file on a case-insensitive filesystem. Rename through a temporary key.`;
  }
  if (newLower.startsWith(oldLower + '.')) {
    return `Cannot rename '${oldKey}' to '${newKey}': the new key is under the old one. Rename through a temporary key.`;
  }
  return null;
}
