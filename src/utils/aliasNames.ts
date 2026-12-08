/**
 * Alias names that are entry keys (#279).
 *
 * resolveKey looks a name up in the alias map before it looks for an entry,
 * so an alias named after an entry stands in for that entry wherever the name
 * is used: `run`, `get`, a `${name}` in another value. A merge import or an
 * `alias set` could add one over a confirm-gated entry, and the name then ran
 * the alias's target unasked. The run gate now checks the name as written as
 * well, which closes that; an alias over an entry still hides the entry, and
 * nothing a user means to do needs one. So every write that adds an alias
 * refuses a name that is an entry's key in either store — under that
 * spelling, another case, or a spelling the filesystem opens its file under
 * (entryNamedBy).
 *
 * The store being written is checked as it stands under its lock; the other
 * store is read just before, without its lock.
 */
import { hasProjectStore, loadEntries } from '../store';
import type { CodexData } from '../types';
import { flattenObject } from './objectPath';
import { KeyCollisionError, printableName, quotedName } from './keyCollision';
import { entryNamedBy, entryOpenedBy } from './entryIdentity';
import { listUnreadableFiles } from './unreadable';
import { aliasTarget } from './nameResolver';
import { HANDOFF_KEY } from './handoff';

/** The entry keys of the store a write does not write; none outside a project when the global store is written. */
export function otherStoreEntryKeys(written: 'project' | 'global'): string[] {
  if (written === 'global' && !hasProjectStore()) return [];
  return Object.keys(flattenObject(loadEntries(written === 'project' ? 'global' : 'project')));
}

/** The entry keys a store's state holds: the leaves of its tree, and the entries hidden under another entry (#267). */
export function entryKeysIn(state: { entries: CodexData; hidden?: readonly string[] | undefined }): string[] {
  return [...Object.keys(flattenObject(state.entries)), ...(state.hidden ?? [])];
}

/**
 * Throw the refusal (INVALID_INPUT) for the first of `names` that names one
 * of `entryKeys`, or an entry file in either store. An entry whose file does
 * not parse counts (#291 item 4): its key is in no parsed state a caller
 * passes, but the file is there, and once it is resolved the alias would
 * stand in front of it. Those come from the stores this process has scanned,
 * which every caller has just done — the one written under its lock, the
 * other to list its keys.
 */
export function assertAliasNamesFree(names: Iterable<string>, entryKeys: Iterable<string>): void {
  const keys = new Set(entryKeys);
  for (const f of listUnreadableFiles()) if (f.kind === 'entry' && f.key !== undefined) keys.add(f.key);
  for (const name of names) {
    // #305 F135: the handoff key is never looked up as an alias, so one of
    // that name would do nothing. Before the entry check: this is so with a
    // handoff post and without one.
    if (name === HANDOFF_KEY) throw new KeyCollisionError({ kind: 'handoffAlias', key: name, existing: [] });
    const entry = entryNamedBy(name, keys);
    if (entry !== undefined) throw new KeyCollisionError({ kind: 'alias', key: name, existing: [entry] });
  }
}

/**
 * assertAliasNamesFree against both stores as they stand now, read without
 * a lock, plus `alsoKeys` (an entry the same command is about to write): for
 * a command whose alias is written after something else, so the refusal
 * comes before its first write. The alias write checks again under its lock.
 */
export function assertAliasNameFreeNow(name: string, alsoKeys: readonly string[] = []): void {
  const keys = [...Object.keys(flattenObject(loadEntries('global'))), ...alsoKeys];
  if (hasProjectStore()) keys.push(...Object.keys(flattenObject(loadEntries('project'))));
  assertAliasNamesFree([name], keys);
}

// ── #305 L42/L43 (#300): an alias in front of an entry ─────────────────

/** One store's alias map, as a lookup reads it. */
export interface StoreAliases {
  store: 'project' | 'global';
  aliases: Readonly<Record<string, string>>;
}

/**
 * The alias of `maps` that would stand in front of an entry stored as
 * `key`: one named exactly `key` (an alias is looked up by its own name),
 * pointing somewhere else. An alias to its own name hides nothing. `maps`
 * in lookup order (project, then global), so the first is the one a
 * default-scope name reads.
 */
export function aliasHiding(key: string, maps: readonly StoreAliases[]): { store: 'project' | 'global'; target: string } | undefined {
  if (key === HANDOFF_KEY) return undefined;   // #305 F135: never looked up as an alias, so none hides it
  for (const { store, aliases } of maps) {
    const target = aliasTarget(aliases, key);
    if (target !== undefined && target !== key) return { store, target };
  }
  return undefined;
}

/**
 * #305 L43 (owner decision 2026-11-28): refuse (INVALID_INPUT) a write that
 * would store an entry under an alias's name, in either store — the mirror
 * of #279. The alias is looked up first, so the entry could not be reached
 * by its name. `keys`: the entries the write adds; a write to an entry
 * already stored adds no hiding and is not asked about.
 */
export function assertNoAliasHides(keys: Iterable<string>, maps: readonly StoreAliases[]): void {
  for (const key of keys) {
    const hiding = aliasHiding(key, maps);
    if (hiding) throw new KeyCollisionError({ kind: 'aliasName', key, existing: [hiding.target], store: hiding.store });
  }
}

/** An alias that stands in front of an entry (#300): a merge, a hand edit or 1.3.0 left one. */
export interface AliasOverEntry {
  alias: string;
  aliasStore: 'project' | 'global';
  target: string;
  entry: string;
  entryStore: 'project' | 'global';
}

/**
 * #305 L42: every alias of `maps` named after an entry of `stores`, as #279
 * refuses to add one — under the entry's name, another case, or a spelling
 * the filesystem opens its file under (entryNamedBy). `maps` in lookup
 * order: an alias that an earlier map's alias of the same name stands in
 * front of is not looked up in this view, so it hides nothing here (a
 * project alias `a -> a` over a global `a -> j`). An alias to its own name,
 * or to the entry it is named after, hides nothing either. Each store's
 * keys are asked separately, so the pair names the store the entry is in;
 * a key's case is looked up in an index, not by a pass over every key.
 */
export function aliasesOverEntries(
  maps: readonly StoreAliases[],
  stores: readonly { store: 'project' | 'global'; keys: ReadonlySet<string> }[],
): AliasOverEntry[] {
  const indexed = stores.map(({ store, keys }) => {
    const byCase = new Map<string, string>();
    for (const key of keys) {
      const lower = key.toLowerCase();
      if (!byCase.has(lower)) byCase.set(lower, key);
    }
    return { store, keys, byCase };
  });
  const out: AliasOverEntry[] = [];
  const looked = new Set<string>();
  for (const { store: aliasStore, aliases } of maps) {
    for (const alias of Object.keys(aliases).sort()) {
      if (looked.has(alias)) continue;
      if (alias === HANDOFF_KEY) continue;   // #305 F135: never looked up, so it hides nothing (handoffAliases lists it)
      const target = aliases[alias];
      if (target === alias) continue;
      for (const { store: entryStore, keys, byCase } of indexed) {
        const entry = keys.has(alias) ? alias : byCase.get(alias.toLowerCase()) ?? entryOpenedBy(alias, keys);
        if (entry !== undefined && entry !== target) out.push({ alias, aliasStore, target, entry, entryStore });
      }
    }
    for (const alias of Object.keys(aliases)) looked.add(alias);
  }
  return out;
}

/** What `get`, `run`, the bootstrap and an import say about such a pair. */
export function aliasOverEntryMessage(p: AliasOverEntry): string {
  const entry = p.entry === p.alias ? 'an entry' : `the entry '${p.entry}'`;
  // #305 F83: a target holding a control character, spelled `$'…'`.
  return `'${p.alias}' is a ${p.aliasStore} alias (-> ${printableName(p.target)}) and also names ${entry} in the ${p.entryStore} store. `
    + `An alias is looked up before an entry, so '${p.alias}' means ${quotedName(p.target)}, and that entry cannot be reached by this name. `
    + `Remove the alias, or give it another name (\`alias rename\`).`;
}

/** An alias named after the handoff key (#305 F135): a merge, a hand edit or an older Reverie left one. */
export interface HandoffAlias {
  store: 'project' | 'global';
  target: string;
}

/**
 * #305 F135: each alias of `maps` named after the handoff key. It is never
 * looked up, so it does nothing; before, it sent the handoff's reads and
 * notes to its target. No write adds one, and lint fails on one.
 */
export function handoffAliases(maps: readonly StoreAliases[]): HandoffAlias[] {
  return maps.flatMap(({ store, aliases }) => {
    const target = aliasTarget(aliases, HANDOFF_KEY);
    return target === undefined ? [] : [{ store, target }];
  });
}

/** The warning code for such a pair, on every surface. */
export const ALIAS_OVER_ENTRY = 'ALIAS_OVER_ENTRY';
