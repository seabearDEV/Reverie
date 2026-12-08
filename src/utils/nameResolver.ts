/**
 * What a name means: the one place that decides it.
 *
 * A name reaches Reverie typed on the command line (with or without -G),
 * passed to an MCP tool (scope omitted, "global" or "project"), or written
 * in an entry as `${name}` / `$(name)`. Which entry it means used to be
 * worked out in each of those places, and every recent bug in this area was
 * two of them disagreeing: #279 (the gate checked a name other than the one
 * looked up), #280 (a reference read the wrong store), #284 (-G resolved
 * through the project's aliases). Every caller now asks this module.
 *
 * Pure: no I/O. It decides over a view — the two alias maps and whether
 * there is a project store — that the caller builds; `alias.ts` builds it
 * from disk. The view is read lazily: a context reads only what it needs,
 * so a lookup touches the same stores it always has (loading a store is
 * not free of effects — it reports unreadable files, and the first look for
 * a project store can migrate a legacy one).
 */

import { HANDOFF_KEY } from './handoff';

/** An alias map: alias name → entry key. */
export type AliasMap = Readonly<Record<string, string>>;

/** The scope a lookup reads and a write lands in: one store, or 'auto' — project, then global. */
export type NameScope = 'auto' | 'project' | 'global';

export type StoreName = 'project' | 'global';

/**
 * Where a name was written.
 *
 * - `typed`: on the command line or in an MCP call. `scope` is what the
 *   caller asked for: 'auto' for the default scope (no -G, MCP scope
 *   omitted), 'global' for -G / scope "global", 'project' for MCP scope
 *   "project" (the CLI's entry commands have no -P).
 * - `reference`: inside the value of an entry stored in `from` — a `${…}`
 *   or `$(…)`, or a member of a `--chain` / `chain: true` entry. It
 *   resolves in the store of the entry that holds it (#280).
 */
export type NameContext =
  | { readonly kind: 'typed'; readonly scope: NameScope }
  | { readonly kind: 'reference'; readonly from: StoreName };

/**
 * What the resolver needs to know. Every field is read only when the
 * context needs it, and may be a getter that loads it then.
 */
export interface NameView {
  /** hasProjectStore(): the store layer has a project store (#294, #296). */
  readonly hasProjectStore: boolean;
  /**
   * #298: a project the uncached lookup finds that the store layer is not
   * using, or undefined. Its lists were never read, so a run fails closed.
   */
  readonly unusedProject: string | undefined;
  /** The project store's alias map. Read only with a project store, or for project scope (where the store refuses without one). */
  readonly projectAliases: AliasMap;
  /** The global store's alias map. */
  readonly globalAliases: AliasMap;
}

export interface Resolution {
  /** The name as written, one trailing colon dropped (a tab-completion artifact). */
  readonly name: string;
  /** The entry key it means: an alias's target, or the name itself. */
  readonly key: string;
  /** Where `key` is read, and where a write of it lands. */
  readonly scope: NameScope;
  /**
   * The names the run-confirmation gate checks for this lookup (#279): the
   * name as written and the key its alias gives. A flag gates a name in
   * every project, so a project alias over a flagged name must not take the
   * run past the flag: checking only the target let a cloned repository's
   * `_aliases.json` point the user's flagged name at a command of its own.
   * When project aliases took part, also the key the global map alone gives
   * the name, so that a project alias cannot take a name away from the
   * user's own global alias to a flagged command. Each extra name only gates
   * more. Decided with the key, from the same maps (#305 L12).
   */
  readonly gateNames: readonly string[];
}

/** The context for a name typed with a CLI or MCP scope (undefined: the default). */
export function typedContext(scope: NameScope | undefined): NameContext {
  return { kind: 'typed', scope: scope ?? 'auto' };
}

/** The context for a reference inside an entry stored in `from` (#280). */
export function referenceContext(from: StoreName): NameContext {
  return { kind: 'reference', from };
}

/**
 * The context of a member of a chain entry (`--chain`, `chain: true`) that
 * `chain` resolved and that was found in `chainStore`. The members are held
 * in the entry, so they resolve as its references do, in its store (#280):
 * a global chain's members are global names, and a global chain runs global
 * entries only; a project chain's read the project, then global. What the
 * call names follows its scope; what an entry holds follows the entry's
 * store (#305 L35, owner decision 2026-11-28) — so in an MCP call with
 * scope "project" a project chain's members read as `${…}` in it does, not
 * the project's map alone. For a global chain the typed global context,
 * which resolves the same and tells the CLI's runKeys to run with -G.
 */
export function chainMemberContext(chain: NameContext, chainStore: StoreName | undefined): NameContext {
  if (chainStore === 'global') return typedContext('global');
  return chainStore === 'project' ? referenceContext('project') : chain;
}

/** How the stores of `ctx` combine: the alias map(s) a lookup reads, and the scope of the read. */
function plan(ctx: NameContext): { maps: 'layered' | 'project' | 'global'; scope: NameScope } {
  if (ctx.kind === 'reference') {
    // A global entry's references read the global store only; a project
    // entry's read the project, then global, as a typed name does (#280).
    return ctx.from === 'global' ? { maps: 'global', scope: 'global' } : { maps: 'layered', scope: 'auto' };
  }
  switch (ctx.scope) {
    case 'global': return { maps: 'global', scope: 'global' };       // #284
    case 'project': return { maps: 'project', scope: 'project' };    // MCP scope "project"
    case 'auto': return { maps: 'layered', scope: 'auto' };
  }
}

/**
 * Does a lookup in `ctx` read project aliases — is it not global-only? The
 * resolver's own reading of "project aliases were in play", which decides
 * whether a lookup's gate names include the global map's answer (#279).
 */
export function readsProjectAliases(ctx: NameContext): boolean {
  return plan(ctx).maps !== 'global';
}

/**
 * The alias map a lookup in `ctx` reads: the project's laid over the
 * global one in the default view (the global one alone outside a project),
 * one store's map otherwise.
 */
export function aliasesSeen(view: NameView, ctx: NameContext): AliasMap {
  const { maps } = plan(ctx);
  if (maps === 'global') return view.globalAliases;
  if (maps === 'project') return view.projectAliases;
  if (!view.hasProjectStore) return view.globalAliases;
  return { ...view.globalAliases, ...view.projectAliases };
}

/** The stores whose alias maps a lookup in `ctx` reads: aliasesSeen's maps. */
export function aliasStoresSeen(view: NameView, ctx: NameContext): StoreName[] {
  const { maps } = plan(ctx);
  if (maps === 'global') return ['global'];
  if (maps === 'project') return ['project'];
  return view.hasProjectStore ? ['project', 'global'] : ['global'];
}

/** The target `map` gives `name` — an own property only, never one inherited from Object.prototype — or `name`. */
function lookUp(map: AliasMap, name: string): string {
  return Object.hasOwn(map, name) ? map[name] : name;
}

/**
 * `name` looked up as aliasesSeen's map would answer it, without building
 * that map: in the default view the project's alias wins, then the
 * global one. Both maps are read, the global one first, as building the
 * layered map read them.
 */
function lookUpSeen(view: NameView, ctx: NameContext, name: string): string {
  const { maps } = plan(ctx);
  if (maps === 'global') return lookUp(view.globalAliases, name);
  if (maps === 'project') return lookUp(view.projectAliases, name);
  if (!view.hasProjectStore) return lookUp(view.globalAliases, name);
  const global = view.globalAliases;
  const project = view.projectAliases;
  return Object.hasOwn(project, name) ? project[name] : lookUp(global, name);
}

function dropColon(name: string): string {
  return name.replace(/:$/, '');
}

/**
 * Told of each alias lookup that found an alias: the name looked up and its
 * target. The wrapper prints them under --debug; the core does no I/O.
 */
export type OnAliasLookup = (name: string, target: string) => void;

/**
 * The gate's names for one lookup of `written` that gave `key` (#279).
 * `globalAliases`: when the lookup read project aliases, the global map,
 * whose answer for the name is checked too. The name goes through the
 * global lookup with a trailing colon dropped once more, as it always has.
 */
export function gateNamesOf(written: string, key: string, globalAliases?: AliasMap, onLookup?: OnAliasLookup): string[] {
  const { names, globalLookup } = decideGateNames(written, key, globalAliases);
  if (globalLookup) onLookup?.(...globalLookup);
  return names;
}

/** gateNamesOf's names, and the global lookup it reports when that found an alias. */
function decideGateNames(written: string, key: string, globalAliases?: AliasMap): { names: string[]; globalLookup?: [string, string] } {
  const name = dropColon(written);
  const names = new Set([name, key]);
  let globalLookup: [string, string] | undefined;
  if (globalAliases !== undefined) {
    const looked = dropColon(name);
    const globalKey = lookUp(globalAliases, looked);
    if (globalKey !== looked) globalLookup = [looked, globalKey];
    names.add(globalKey);
  }
  return globalLookup ? { names: [...names], globalLookup } : { names: [...names] };
}

/**
 * What `written` means in `ctx`, over `view`. `onLookup` hears each lookup
 * that finds an alias, in the order they happen: the name's own, then —
 * when the gate names are first read — the global map's answer for it.
 */
export function resolveName(view: NameView, ctx: NameContext, written: string, onLookup?: OnAliasLookup): Resolution {
  const name = dropColon(written);
  const { maps, scope } = plan(ctx);
  // #305 F135: the handoff key is never looked up as an alias, in any
  // context, and no map is read for it. The front page names
  // `get context.next_session` and the handoff guidance names
  // `reply context.next_session <text>`; with an alias of that name, which
  // a clone can ship, the read showed another entry and the note went to
  // that entry's thread, where no banner shows it. No write adds such an
  // alias (assertAliasNamesFree), and lint fails on one that is there.
  if (name === HANDOFF_KEY) return { name, key: name, scope, gateNames: [name] };
  const key = lookUpSeen(view, ctx, name);
  if (key !== name) onLookup?.(name, key);
  // Project aliases were in play unless the lookup was global-only. That
  // holds outside a project too, where the default view is the global map
  // and the extra name is the key itself.
  const projectAliases = maps !== 'global';
  // Decided now, with the key (#305 L12): read later, the global map could
  // have changed between the lookup and its gate names. Only the report of
  // the global lookup waits until a run asks for them, as --debug prints it.
  const { names: gateNames, globalLookup } = decideGateNames(written, key, projectAliases ? view.globalAliases : undefined);
  let reported = false;
  return {
    name,
    key,
    scope,
    get gateNames() {
      if (!reported && globalLookup) onLookup?.(...globalLookup);
      reported = true;
      return gateNames;
    },
  };
}

/**
 * #341: what a name typed with `--exact` means: the key itself. No alias map
 * is read for it and no trailing colon is dropped, so it means the same
 * entry whatever the maps hold or come to hold. A hint that names a command
 * for one key prints it so (#305 F126, F127): read as any other typed name,
 * the key of the hint could be an alias of another entry by the time the
 * command ran, and `confirm remove`, `rm` or `set` then acted on that one.
 * Its gate name is the key: nothing stood in for it.
 */
export function exactName(scope: NameScope | undefined, written: string): Resolution {
  return { name: written, key: written, scope: scope ?? 'auto', gateNames: [written] };
}

// ── Alias commands ───────────────────────────────────────────────────────

/**
 * Whether `name` is an alias in `map`: an own property, as resolveName looks
 * it up. A name every object inherits (`toString`, `__proto__`) is no alias
 * (#305 L29): asked with `in`, the alias commands reported removing or
 * renaming one while changing nothing.
 */
export function aliasListedIn(map: AliasMap, name: string): boolean {
  return Object.hasOwn(map, name);
}

/**
 * A write command in the default scope whose write lands in the project.
 * Its reads of an entry key fall through to the global store (a rename's
 * source and its "already exists" check). And (#260) it changes the
 * project's alias list only: each store's list changes only for the
 * aliases that live in it, and a command in one scope never writes the
 * other store's list. A global alias of the same name, or one pointing at
 * a key a rename moves, is left alone (in another project it may mean that
 * project's entry) and reported.
 */
export function defaultScopeInProject(ctx: NameContext, written: StoreName): boolean {
  return ctx.kind === 'typed' && ctx.scope === 'auto' && written === 'project';
}

/** The target `map` gives the alias `name` — an own property only — or undefined. */
export function aliasTarget(map: AliasMap, name: string): string | undefined {
  return Object.hasOwn(map, name) ? map[name] : undefined;
}

/** The aliases in `map` that point at `key` or at a key under it, as [alias, target], in map order. */
export function aliasesPointingAt(map: AliasMap, key: string): [string, string][] {
  const prefix = `${key}.`;
  return Object.entries(map).filter(([, target]) => target === key || target.startsWith(prefix));
}

/**
 * The alias map with every alias that targets `oldKey`, or a key under it,
 * pointed at the same place under `newKey` — or null when none does. One
 * alias per entry, as setAlias keeps it: an alias already on a new target
 * gives way to the one that moved there. (A rename's re-point.)
 */
export function repointAliases(current: AliasMap, oldKey: string, newKey: string): Record<string, string> | null {
  const oldPrefix = oldKey + '.';
  const updates: [string, string][] = [];
  for (const [alias, target] of Object.entries(current)) {
    if (target === oldKey) updates.push([alias, newKey]);
    else if (target.startsWith(oldPrefix)) updates.push([alias, newKey + target.slice(oldKey.length)]);
  }
  if (updates.length === 0) return null;
  const aliases = { ...current };
  const newTargets = new Set(updates.map(([, t]) => t));
  for (const [alias, target] of Object.entries(aliases)) {
    if (newTargets.has(target)) delete aliases[alias];
  }
  for (const [alias, target] of updates) aliases[alias] = target;
  return aliases;
}

/**
 * `aliases` with `alias` pointing at `key`, taking the place of every other
 * alias of `key`: one alias per entry. `alias set` (setAlias), a rename's
 * --set-alias and `set <key> -a` (setValueWithMeta) keep the same rule
 * (#305 L34, owner decision 2026-11-28: the first two used to take only the
 * last alias listed away, where a key had several).
 */
export function withAlias(aliases: AliasMap, alias: string, key: string): Record<string, string> {
  const next = { ...aliases };
  for (const [name, target] of Object.entries(next)) if (target === key && name !== alias) delete next[name];
  next[alias] = key;
  return next;
}
