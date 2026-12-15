import { debug } from './utils/debug';
import { Scope, loadAliasMap, saveAliasMap, updateAliasMap, updateStore, loadAliasMapMerged, hasProjectStore, loadEntries } from './store';
import { assertAliasNamesFree, assertNoAliasHides, aliasesOverEntries, entryKeysIn, otherStoreEntryKeys, type AliasOverEntry, type StoreAliases } from './utils/aliasNames';
import { isValidEntryKey } from './utils/directoryStore';
import { jsonName, printableName, quotedName } from './utils/keyCollision';
import { resolveScopeForWrite, unusedProjectStore } from './projectResolution';
import { StoreUnreadableError, assertSidecarsWritable, describeUnreadable, listUnreadableFiles, unreadableAliasMap, type UnreadableFile } from './utils/unreadable';
import { flattenObject, storedKindAt } from './utils/objectPath';
import { type AliasMap, type NameContext, type NameView, type Resolution, type StoreName, aliasListedIn, aliasTarget, aliasStoresSeen, aliasesPointingAt, aliasesSeen, defaultScopeInProject, exactName, readsProjectAliases, referenceContext, resolveName, typedContext, withAlias } from './utils/nameResolver';

/**
 * The resolver's view of the stores as they stand now (utils/nameResolver).
 * Each part is loaded when the resolver first asks for it, and only then: a
 * lookup with -G never touches the project store, nor a default-scope
 * lookup outside a project its alias map. A new view for every question,
 * so a lookup never answers from a map read before something else wrote.
 */
export function nameView(): NameView {
  let has: boolean | undefined;
  let project: AliasMap | undefined;
  let global: AliasMap | undefined;
  let unused: { path: string | undefined } | undefined;
  return {
    get hasProjectStore() { return has ??= hasProjectStore(); },
    // Project scope with no project store throws the store's refusal (#294).
    get projectAliases() { return project ??= loadAliasMap('project'); },
    get globalAliases() { return global ??= loadAliasMap('global'); },
    get unusedProject() { return (unused ??= { path: unusedProjectStore() }).path; },
  };
}

/**
 * The alias map that makes a run ask, whose names are looked up in `ctx`;
 * undefined when none does.
 *
 * #303 item 1 (owner decision, 2026-11-27): the global alias map, when it
 * cannot be read and the run reads project aliases. The gate checks a
 * name's global target too (#279), so that a project alias cannot take the
 * name away from the user's global alias to a flagged entry, and with the
 * global map unreadable it cannot see that target. The run then asks, as it
 * does while a confirmation list cannot be read. A global-only run (-G, MCP
 * scope "global", a global chain's members) reads no project alias, and
 * outside a project there is none. Decide it from the context the run's
 * first name was looked up in: a global chain's members are global names,
 * but the chain's own name was not.
 *
 * #305 F152 (the confirmation pass on #351): and any map the lookup reads
 * that its directory lists under another name. Until F152's fix such a map
 * was read, so a name it holds for a flagged entry asked; not read, the
 * name is looked up as an entry, and one of that name in the other store
 * ran unasked. No name typed can be told from an alias there, so every run
 * that reads the map asks.
 *
 * #305 F160 (owner decision, 2026-12-14): and the project's alias map,
 * whatever keeps it from being read. A map that does not parse (a merge
 * conflict in it) holds names no lookup sees, and one of them that is an
 * entry in the global store ran unasked, where the day before it was an
 * alias of a flagged entry. So every run that reads the project's map asks
 * until it can be read, as the rule for the global map has it.
 *
 * The review of #354, 1.2 (owner decision, 2026-12-14: "Fix in #354"): and
 * the global alias map for a run that reads no other: a `-G` run, MCP scope
 * "global", a run outside a project. The global store of a user of 1.3.0 can
 * hold an alias and an entry of one name (1.4.0 makes none); with the map
 * not read, the name is the entry, and it ran unasked where the alias led
 * to a flagged entry. So the rule has no exception left: every
 * run asks while an alias map it reads cannot be read. `alone` marks that
 * case for the reason's sentence, which #303's does not fit.
 */
export function unreadableGlobalAliasesFor(ctx: NameContext): UnreadableFile | undefined {
  const projectAliasesRead = readsProjectAliases(ctx) && hasProjectStore();
  for (const store of aliasStoresSeen(nameView(), ctx)) {
    const map = unreadableAliasMap(store);
    if (map !== undefined) return store === 'global' && !projectAliasesRead && map.reason !== 'name' ? { ...map, alone: true } : map;
  }
  if (!projectAliasesRead) return undefined;
  return unreadableAliasMap('global');
}

/** Why a run asks while an alias map cannot be read (unreadableGlobalAliasesFor). */
export function unreadableGlobalAliasesReason(f: UnreadableFile): string {
  if (f.reason === 'name') {
    return `an alias map is not read while its directory lists it under another name, so the gate cannot see whether a name is an alias there of an entry that requires confirmation (${describeUnreadable(f)})`;
  }
  if (unreadableAliasMap('project')?.path === f.path) {
    return `the project's alias map cannot be read, so the gate cannot see whether a name is an alias there of an entry that requires confirmation (${describeUnreadable(f)})`;
  }
  if (f.alone) {
    return `the global alias map cannot be read, so the gate cannot see whether a name is an alias there of an entry that requires confirmation (${describeUnreadable(f)})`;
  }
  return `the global alias map cannot be read, so the gate cannot see whether a project alias stands in front of a global alias to an entry that requires confirmation (${describeUnreadable(f)})`;
}

/**
 * The alias maps a name typed with `scope` is looked up in that cannot be
 * read (#305 L13). A name that is no entry may be an alias in one of them,
 * so `get` answers that the map cannot be read (STORE_UNREADABLE) rather
 * than "not found", which sends an agent off to write a fresh entry.
 */
export function unreadableAliasMapsFor(scope?: Scope): UnreadableFile[] {
  // The lookup that found nothing has just read these maps, so their stores
  // are scanned: no new scan.
  return aliasStoresSeen(nameView(), typedContext(scope))
    .flatMap(store => listUnreadableFiles(store).filter(f => f.kind === 'aliases'));
}

/**
 * #305 F6: L13's answer for every other command that looks a name typed with
 * `scope` up and finds nothing: run (a chain's members with the scope their
 * lookup had), rm, copy, rename, edit, reply, confirm set, confirm remove,
 * the flag- or alias-only set, and their MCP tools. The name may be an alias in a map that cannot be
 * read: STORE_UNREADABLE, never NOT_FOUND. Returns while every map is read.
 */
export function assertAliasMapsReadable(scope?: Scope): void {
  const maps = unreadableAliasMapsFor(scope);
  if (maps.length > 0) throw new StoreUnreadableError(maps, 'read');
}

/** What `written` means in `ctx`, as the stores stand now. */
export function resolveNameNow(ctx: NameContext, written: string): Resolution {
  // Each alias found is printed under --debug as it is looked up: the
  // name's own, and the global map's answer for the gate when a run reads
  // the gate names.
  return resolveName(nameView(), ctx, written, (name, target) => debug(`Alias resolved: "${name}" -> "${target}"`));
}

/**
 * What a name typed with `scope` (CLI -G, an MCP scope; undefined or 'auto':
 * the default) means. `exact` (#341, the CLI's `--exact`): the key itself,
 * and no store is read to say so.
 */
export function resolveTypedName(written: string, scope?: Scope, exact = false): Resolution {
  return exact ? exactName(scope, written) : resolveNameNow(typedContext(scope), written);
}

/** What a `${name}` / `$(name)` in an entry stored in `from` means (#280). */
export function resolveReferenceName(written: string, from: StoreName): Resolution {
  return resolveNameNow(referenceContext(from), written);
}


export function loadAliases(scope?: Scope  ): Record<string, string> {
  if (!scope || scope === 'auto') {
    return loadAliasMapMerged();
  }
  return loadAliasMap(scope);
}

/** Replace the map wholesale (reset). A change to the map goes through updateAliasMap (#254). */
export function saveAliases(data: Record<string, string>, scope?: Scope  ): void {
  const effectiveScope = resolveScopeForWrite(scope);
  saveAliasMap(data, effectiveScope);
}

/**
 * Whether `name` is an alias in the map `scope` shows — both maps in the
 * default view — asked as the alias commands always have (aliasListedIn).
 * Decides "not found" for an alias removal or rename that changed nothing.
 */
export function aliasListed(name: string, scope?: Scope): boolean {
  return aliasListedIn(aliasesSeen(nameView(), typedContext(scope)), name);
}

/**
 * The target the map `scope` shows for alias `name` — an own property only:
 * the audit row's before-value. Indexed, `__proto__` gave the map's
 * prototype, and the row recorded `{}` (#305 L40).
 */
export function aliasTargetListed(name: string, scope?: Scope): string | undefined {
  return aliasTarget(aliasesSeen(nameView(), typedContext(scope)), name);
}

/**
 * #260: the global alias named `name` that an alias command in the default
 * scope left alone — it changes the project's list only — or undefined (an
 * explicit scope, or no such global alias). Asked after the command, so
 * outside a project the command has refused before this reads anything.
 */
export function globalAliasLeft(name: string, scope?: Scope): string | undefined {
  // In the default scope the command wrote the project's list, or refused before this.
  if (!defaultScopeInProject(typedContext(scope), 'project')) return undefined;
  return aliasTarget(loadAliasMap('global'), name);
}

/** What a default-scope alias removal says about a global alias of the name: refused when only the global store has it, a note when both do. `how`: the scope option on this surface. */
export function globalAliasRemovalMessage(name: string, target: string, removed: boolean, how: string): string {
  return removed
    ? `A global alias '${name}' (-> ${printableName(target)}) still resolves here. To remove it too, pass ${how}.`
    : `Alias '${name}' is a global alias (-> ${printableName(target)}), not one of this project's, so nothing was removed. To remove it, pass ${how}.`;
}

/**
 * The structured half of a refusal that names a global alias (#305 L39): the
 * alias, the store it lives in and its target, so a caller can tell "a
 * global alias, pass the global scope" from "no such alias" without reading
 * the message. The CLI puts it in the envelope's `error.alias`, MCP in a
 * JSON block after the message.
 */
export interface AliasErrorDetail {
  name: string;
  scope: 'global';
  target: string;
}

/** Why an alias rename by name changed nothing: the message, its code, and the global alias it names, if any. */
export interface AliasRefusal {
  message: string;
  code: 'NOT_FOUND' | 'INVALID_INPUT';
  alias?: AliasErrorDetail;
}

/**
 * The answer to an alias rename (`alias rename`, `rename -a`, MCP
 * `reverie_rename` with `is_alias`): undefined when it renamed, else why
 * not. `how`: the global scope option on this surface.
 *
 * Decided from the list the rename writes. In the default scope that is the
 * project's (#260): a global-only alias is refused as a removal of it is —
 * NOT_FOUND, naming it as global (#305 L31) — where the default view's
 * answer used to report the new name as taken. The new name is checked as
 * an alias name is (setAlias): with the commands asking `Object.hasOwn`
 * (L29), `__proto__` is no longer turned away as "already exists".
 */
export function renameAliasAnswer(oldName: string, newName: string, scope: Scope | undefined, how: string): AliasRefusal | undefined {
  if (!isValidEntryKey(newName)) return { message: `Invalid alias name: ${jsonName(newName)}`, code: 'INVALID_INPUT' };
  if (renameAlias(oldName, newName, scope)) return undefined;
  if (aliasListedIn(loadAliasMap(resolveScopeForWrite(scope)), oldName)) {
    return { message: `Alias '${newName}' already exists.`, code: 'INVALID_INPUT' };
  }
  const global = globalAliasLeft(oldName, scope);
  if (global === undefined) return { message: `Alias ${quotedName(oldName)} not found.`, code: 'NOT_FOUND' };
  return {
    message: `Alias '${oldName}' is a global alias (-> ${printableName(global)}), not one of this project's, so nothing was renamed. To rename it, pass ${how}.`,
    code: 'NOT_FOUND',
    alias: { name: oldName, scope: 'global', target: global },
  };
}

/**
 * #305 F7: why `alias set` (and reverie_alias_set) cannot name `target`
 * `alias`, decided before anything is read: a name or a target no key may
 * have (setAlias's own check). INVALID_INPUT, as renameAliasAnswer answers
 * such a new name; undefined when both may be keys.
 */
export function aliasSetRefusal(alias: string, target: string): AliasRefusal | undefined {
  if (!isValidEntryKey(alias)) return { message: `Invalid alias name: ${jsonName(alias)}`, code: 'INVALID_INPUT' };
  if (!isValidEntryKey(target)) return { message: `Invalid alias target: ${jsonName(target)}`, code: 'INVALID_INPUT' };
  return undefined;
}

/** A global alias a write to the project store left pointing at a key it moved or removed (#260, #305 L32/L33). */
export interface GlobalAliasLeft {
  alias: string;
  target: string;
  /** The target of the project's alias of the same name, which this project reads instead. */
  shadowedBy?: string | undefined;
  /** What the global store holds at `target`: in this project the alias now reaches it (#305 L38: a namespace is not an entry). */
  reaches?: 'entry' | 'namespace' | undefined;
}

/**
 * #305 L32: the global aliases a removal of `key` from the project store
 * left pointing at it, or at a key under it. The removal takes the
 * project's aliases with it (#268), never the global ones: in another
 * project they may mean that project's entry. Asked after the removal; a
 * removal from the global store (-G) took its own aliases, and gets none.
 * A note only: what cannot be read is not reported here.
 */
export function globalAliasesLeftByRemoval(key: string, scope?: Scope): GlobalAliasLeft[] {
  try {
    if (resolveScopeForWrite(scope) !== 'project') return [];
    const pointing = aliasesPointingAt(loadAliasMap('global'), key);
    if (pointing.length === 0) return [];
    const project = loadAliasMap('project');
    const globalEntries = loadEntries('global');
    return pointing.map(([alias, target]) => ({
      alias,
      target,
      shadowedBy: aliasTarget(project, alias),
      reaches: storedKindAt(globalEntries, target),
    }));
  } catch {
    return [];
  }
}

/**
 * What a removal from the project store says of each global alias it left
 * (#305 L32), as a rename says it (renameNotes). `requested`: the scope the
 * removal was asked in — without one, or MCP scope "project";
 * `removeAlias`: how this surface removes that global alias. Not the
 * removal again with the global scope: that removes the global entry of
 * the key, with its aliases, when there is one, and nothing otherwise.
 */
export function removalNotes(left: GlobalAliasLeft[], requested: 'auto' | 'project', removeAlias: (alias: string) => string): string[] {
  const asked = requested === 'project' ? 'a removal with scope: "project"' : 'a removal without a scope';
  return left.map(({ alias, target, shadowedBy, reaches }) => {
    const only = `${asked} removes only this project's aliases`;
    const remedy = `To remove it too: ${removeAlias(alias)}.`;
    const head = `The global alias '${alias}' still points at ${quotedName(target)}`;
    if (shadowedBy !== undefined) return `${head}. In this project the project's alias '${alias}' (-> ${printableName(shadowedBy)}) is read instead; ${only}. ${remedy}`;
    if (reaches !== undefined) return `${head}, and in this project it now reaches the global ${reaches} ${quotedName(target)}: ${only}. ${remedy}`;
    // As the rename note says it: the alias may still mean something elsewhere.
    return `${head}: ${only} (in another project ${quotedName(target)} may be that project's own entry). ${remedy}`;
  });
}

// Create or update an alias (one alias per entry — replaces any existing alias for the same target)
//
// Validates BOTH the alias name and the target path so the same key validation
// rules that protect entries also protect the alias map. Pre-fix, the alias
// map happily accepted "__proto__", ".dotleading", slashes, and the empty
// string as alias names, with downstream behavior ranging from "silently
// dropped on JSON serialization" to "creates a phantom alias visible in the
// list as `  -> target`."
//
// #279: and not under a name that is an entry's key, in either store (see
// utils/aliasNames.ts) — the alias would stand in for that entry. Refused
// with INVALID_INPUT (a KeyCollisionError).
export function setAlias(alias: string, path: string, scope?: Scope  ): void {
  if (!isValidEntryKey(alias)) {
    throw new Error(`Invalid alias name: ${jsonName(alias)}`);
  }
  if (!isValidEntryKey(path)) {
    throw new Error(`Invalid alias target: ${jsonName(path)}`);
  }
  const effectiveScope = resolveScopeForWrite(scope);
  const otherKeys = otherStoreEntryKeys(effectiveScope);
  // #254: decided against the map as it stands under the lock — and #279,
  // against the entries of that store as they stand there.
  updateStore(current => {
    assertAliasNamesFree([alias], [...entryKeysIn(current), ...otherKeys]);
    // One alias per entry: every other alias of `path` goes (#305 L34).
    return { ...current, aliases: withAlias(current.aliases, alias, path) };
  }, effectiveScope);
  console.log(`Alias '${alias}' added successfully.`);
}

// Remove an alias
export function removeAlias(alias: string, scope?: Scope  ): boolean {
  // Auto collapses to 'project' when resolution succeeds, throws when it
  // fails (#99). Pre-#99 project-then-global fallthrough is dropped to keep
  // remove semantics aligned with set: if you want to touch global, ask for it.
  const effectiveScope = resolveScopeForWrite(scope);
  // #215: an unreadable map loads as empty, and "no such alias" is the wrong
  // answer about a file that could not be read. Refuse instead.
  assertSidecarsWritable(() => effectiveScope, ['aliases']);
  if (!aliasListedIn(loadAliasMap(effectiveScope), alias)) return false;
  // #254: removed from the map as it stands under the lock.
  return changeAliasMap(effectiveScope, aliases => {
    if (!aliasListedIn(aliases, alias)) return null;
    const next = { ...aliases };
    delete next[alias];
    return next;
  });
}

// Rename an alias. #279: not to a name that is an entry's key (setAlias's rule).
// Nor to a name no alias may have, as setAlias refuses (renameAliasAnswer
// checks it first, and answers INVALID_INPUT).
export function renameAlias(oldName: string, newName: string, scope?: Scope  ): boolean {
  if (!isValidEntryKey(newName)) {
    throw new Error(`Invalid alias name: ${jsonName(newName)}`);
  }
  const effectiveScope = resolveScopeForWrite(scope);
  assertSidecarsWritable(() => effectiveScope, ['aliases']); // #215, as removeAlias
  const rename = (aliases: Record<string, string>): Record<string, string> | null => {
    if (!aliasListedIn(aliases, oldName)) return null;
    if (aliasListedIn(aliases, newName)) return null;
    const next = { ...aliases, [newName]: aliases[oldName] };
    delete next[oldName];
    return next;
  };
  if (rename(loadAliasMap(effectiveScope)) === null) return false;
  const otherKeys = otherStoreEntryKeys(effectiveScope);
  // #254: checked again, and renamed, in the map as it stands under the lock.
  let renamed = false;
  updateStore(current => {
    const next = rename(current.aliases);
    renamed = next !== null;
    if (next === null) return null;
    assertAliasNamesFree([newName], [...entryKeysIn(current), ...otherKeys]);
    return { ...current, aliases: next };
  }, effectiveScope);
  return renamed;
}

// Resolve a key that might be an alias: the key resolveTypedName gives it.
// With 'auto' scope: checks project aliases first, then global.
export function resolveKey(key: string, scope?: Scope  ): string {
  return resolveTypedName(key, scope).key;
}

// Remove any aliases whose target matches `key` or is a child of `key` (cascade delete).
//
// Called as a post-step from removeEntry — that caller already passed its
// scope through resolveScopeForWrite, so by the time we get here the entry
// remove either succeeded with an explicit scope or threw. Re-applying the
// guard here keeps independent callers honest while making cascade calls a
// no-cost passthrough.
export function removeAliasesForKey(key: string, scope?: Scope  ): void {
  const effectiveScope = resolveScopeForWrite(scope);
  removeAliasesFromScope(key, effectiveScope);
}

function removeAliasesFromScope(key: string, scope: 'project' | 'global'): void {
  const dropPointing = (aliases: Record<string, string>): Record<string, string> | null => {
    const pointing = aliasesPointingAt(aliases, key);
    if (pointing.length === 0) return null;
    const next = { ...aliases };
    for (const [alias] of pointing) delete next[alias];
    return next;
  };
  // Nothing points at the key: nothing to write.
  if (dropPointing(loadAliasMap(scope)) === null) return;
  changeAliasMap(scope, dropPointing);
}

/**
 * Apply `change` to the map as it stands under the store lock (#254), never
 * to a copy loaded earlier: an alias set in between would be dropped.
 * `change` returns the new map, or null when there is nothing to change.
 * True when it wrote.
 */
function changeAliasMap(
  scope: 'project' | 'global',
  change: (aliases: Record<string, string>) => Record<string, string> | null,
): boolean {
  let changed = false;
  updateAliasMap(aliases => {
    const next = change(aliases);
    changed = next !== null;
    return next;
  }, scope);
  return changed;
}

// Build inverted map from target paths to alias name (one alias per entry)
export function buildKeyToAliasMap(aliases?: Record<string, string>): Record<string, string> {
  const resolved = aliases ?? loadAliases();
  const keyToAliasMap: Record<string, string> = {};
  for (const [alias, target] of Object.entries(resolved)) {
    keyToAliasMap[target] = alias;
  }
  return keyToAliasMap;
}

// ── #305 L42/L43 (#300): an alias in front of an entry ─────────────────

/** The alias maps a name typed with `scope` reads, in lookup order (aliasStoresSeen). */
function aliasMapsSeen(scope?: Scope): StoreAliases[] {
  const view = nameView();
  return aliasStoresSeen(view, typedContext(scope)).map(store => ({
    store,
    aliases: store === 'project' ? view.projectAliases : view.globalAliases,
  }));
}

/** The stores whose entries a name typed with `scope` reads. */
function entryStoresSeen(scope?: Scope): StoreName[] {
  if (scope === 'global') return ['global'];
  if (scope === 'project') return ['project'];
  return hasProjectStore() ? ['project', 'global'] : ['global'];
}

function entryKeysOf(store: StoreName): ReadonlySet<string> {
  return new Set(Object.keys(flattenObject(loadEntries(store))));
}

/**
 * #305 L42: the aliases that stand in front of an entry, in the view `scope`
 * reads: the default view in a project pairs either store's aliases with
 * either store's entries, as a name typed there is looked up; -G the global
 * store alone. A map that cannot be read holds nothing here.
 */
export function aliasesOverEntriesIn(scope?: Scope): AliasOverEntry[] {
  return aliasesOverEntries(aliasMapsSeen(scope), entryStoresSeen(scope).map(store => ({ store, keys: entryKeysOf(store) })));
}

/**
 * The pair `written`, typed with `scope`, reads through — the alias it
 * resolved by stands in front of an entry — or undefined. Asked of that one
 * alias (the first map in lookup order that holds it), on every `get` and
 * `run` of a name.
 */
export function aliasOverEntryFor(written: string, scope?: Scope): AliasOverEntry | undefined {
  const r = resolveTypedName(written, scope);
  if (r.key === r.name) return undefined;
  const used = aliasMapsSeen(scope).find(({ aliases }) => aliasTarget(aliases, r.name) !== undefined);
  if (!used) return undefined;
  const only: StoreAliases = { store: used.store, aliases: Object.fromEntries([[r.name, r.key]]) };
  return aliasesOverEntries([only], entryStoresSeen(scope).map(store => ({ store, keys: entryKeysOf(store) })))[0];
}

/**
 * #305 L43: refuse a write of `keys` to the store `written` that would put
 * an entry under the name of an alias in either store (assertNoAliasHides).
 * A key the store already holds is a write to that entry, not a new one.
 * Read without the store lock, before the write — as the other store is
 * read for #279.
 */
export function assertNoAliasHidesNow(keys: readonly string[], written: StoreName): void {
  const stored = entryKeysOf(written);
  const adding = keys.filter(k => !stored.has(k));
  if (adding.length === 0) return;
  const maps: StoreAliases[] = [];
  if (hasProjectStore()) maps.push({ store: 'project', aliases: loadAliasMap('project') });
  maps.push({ store: 'global', aliases: loadAliasMap('global') });
  assertNoAliasHides(adding, maps);
}

/**
 * #305 F8: the alias map of the store a write does not touch, named, for
 * an import's check that no entry it adds is named by an alias. Read before
 * the written store's lock, as otherStoreEntryKeys reads that store's keys.
 * None when the global store is written and there is no project.
 */
export function otherStoreAliases(written: StoreName): StoreAliases | undefined {
  if (written === 'global' && !hasProjectStore()) return undefined;
  const store: StoreName = written === 'project' ? 'global' : 'project';
  return { store, aliases: loadAliasMap(store) };
}

/**
 * #305 L45: of the aliases an import just wrote to `written`, those that
 * stand in front of an entry of that store — a pair the file brought back.
 */
export function restoredAliasesOverEntries(imported: readonly string[], written: StoreName): AliasOverEntry[] {
  const names = new Set(imported);
  return aliasesOverEntriesIn(written).filter(p => names.has(p.alias));
}
