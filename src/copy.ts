/**
 * #305 F158 (owner, 2026-12-14: fix now): a copy carries the flag of what
 * it copies. `rvr copy cmd.deploy cmd.y` made an entry with no flag, and
 * `run cmd.y` ran the same command unasked; a rename has carried the flag
 * since #234.
 *
 * Which sources are gated is the run gate's own answer (gatedAmong: a flag
 * in either list, under the entry's name, case aside, or under a name that
 * opens its file), read before the write. A copy leaves its source where
 * it is, so a flag set or cleared by another process in between gives what
 * running the two one after the other gives; a rename, which moves the
 * entry out from under a flag, decides under both locks (#259).
 *
 * The flag is written with the value, in one store write, to the list of
 * the store the copy lands in: `set <key> <value> --confirm` does the same
 * (#268), and the entry is in that store. A flag already on the destination
 * stays; no copy takes one off.
 */
import { gatedAmong } from './confirm';
import { assertStoresAsGitHasThem } from './utils/trackedList';
import { StoreUnreadableError, listUnreadableFiles, type UnreadableFile } from './utils/unreadable';

const WHY = 'a copy flags the new key of every gated entry it copies, and the flag may be in that list';

/**
 * Those of `sources` (entry keys, as stored) that a run would ask for.
 * `asked`: the gate's names for the name the copy was asked by (the
 * resolver's gateNames: the name with a trailing colon dropped, the key,
 * and the global map's answer for the name where project aliases were
 * read). A run by that name asks for a flag under any of them, so a copy of
 * the one entry made by it is flagged: the list can hold an alias's own
 * name by an import or by hand, and a project alias can stand in front of
 * a global alias to a flagged entry (#279). Taken from the lookup that gave
 * the key, never rebuilt here: built from the typed string, `tt:` was no
 * name the list held and the global map's answer was not among them.
 *
 * Refuses where the run gate itself would not rely on what it reads, since
 * the copy would then be made with no flag and run unasked once that is
 * back: a list that does not parse (#215: it loads as empty; a rename
 * refuses the same, #245), what git shows of either store
 * (assertStoresAsGitHasThem), and an alias map that makes a run by that
 * name ask (`aliasesUnread`: alias.ts's unreadableGlobalAliasesFor, for the
 * lookup that gave the key). Both stores' lists, as the gate reads them.
 */
export function gatedCopySources(source: string, sources: readonly string[], asked: readonly string[] = [source], aliasesUnread?: UnreadableFile): { gated: Set<string>; by: string } {
  assertStoresAsGitHasThem(`copy '${source}'`, 'a copy takes the entry and its flag from those files');
  // The gate's own read of both lists; what it could not read is listed by it.
  const one = sources.length === 1 && sources[0] === source;
  const found = gatedAmong(one ? [...new Set([source, ...asked])] : sources);
  // The name the reply gives the flag: the one it is under.
  const by = one && !found.has(source) ? asked.find(name => found.has(name)) ?? source : source;
  const gated = one ? new Set(found.size > 0 ? [source] : []) : found;
  for (const store of ['project', 'global'] as const) {
    const broken = listUnreadableFiles(store).filter(f => f.kind === 'confirm');
    if (broken.length > 0) {
      throw new StoreUnreadableError(broken, 'write', `Refusing to copy '${source}' while the ${store} store's confirmation list cannot be read (${WHY})`);
    }
  }
  if (aliasesUnread !== undefined) {
    throw new StoreUnreadableError([aliasesUnread], 'write', `Refusing to copy '${source}' while an alias map its name is looked up in cannot be read (a run by that name asks, and the copy would be made with no flag)`);
  }
  return { gated, by };
}

/** What a copy says of the flags it carried. */
export function copyFlaggedLine(source: string, dest: string, flagged: readonly string[]): string {
  if (flagged.length === 1 && flagged[0] === dest) return `'${dest}' requires confirmation to run, as '${source}' does.`;
  const named = flagged.slice(0, 3).map(k => `'${k}'`).join(', ') + (flagged.length > 3 ? `, and ${flagged.length - 3} more` : '');
  return `${flagged.length === 1 ? 'One copied entry requires' : `${flagged.length} copied entries require`} confirmation to run, as ${flagged.length === 1 ? 'its source does' : 'their sources do'}: ${named}.`;
}
