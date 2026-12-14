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
import { StoreUnreadableError, listUnreadableFiles } from './utils/unreadable';

const WHY = 'a copy flags the new key of every gated entry it copies, and the flag may be in that list';

/**
 * Those of `sources` (entry keys, as stored) that a run would ask for.
 * `typed`: the name the copy was asked by, where it is another name for
 * `source` (an alias). A run by that name asks for a flag under it too
 * (the gates' gateNames), so a copy of the one entry made by it is
 * flagged: the list can hold such a name by an import or by hand.
 *
 * Refuses where the run gate itself would not rely on a list, since the
 * copy would then be made with no flag and run unasked once the list is
 * back: a list that does not parse (#215: it loads as empty; a rename
 * refuses the same, #245), and what git shows of either store
 * (assertStoresAsGitHasThem). Both stores' lists, as the gate reads them.
 */
export function gatedCopySources(source: string, sources: readonly string[], typed: string = source): { gated: Set<string>; by: string } {
  assertStoresAsGitHasThem(`copy '${source}'`, 'a copy takes the entry and its flag from those files');
  // The gate's own read of both lists; what it could not read is listed by it.
  const byName = typed !== source && sources.length === 1 && sources[0] === source;
  const gated = gatedAmong(byName ? [source, typed] : sources);
  const byTyped = byName && gated.delete(typed);
  // The name the reply gives the flag: the one it is under.
  const by = byTyped && !gated.has(source) ? typed : source;
  if (byTyped) gated.add(source);
  for (const store of ['project', 'global'] as const) {
    const broken = listUnreadableFiles(store).filter(f => f.kind === 'confirm');
    if (broken.length > 0) {
      throw new StoreUnreadableError(broken, 'write', `Refusing to copy '${source}' while the ${store} store's confirmation list cannot be read (${WHY})`);
    }
  }
  return { gated, by };
}

/** What a copy says of the flags it carried. */
export function copyFlaggedLine(source: string, dest: string, flagged: readonly string[]): string {
  if (flagged.length === 1 && flagged[0] === dest) return `'${dest}' requires confirmation to run, as '${source}' does.`;
  const named = flagged.slice(0, 3).map(k => `'${k}'`).join(', ') + (flagged.length > 3 ? `, and ${flagged.length - 3} more` : '');
  return `${flagged.length === 1 ? 'One copied entry requires' : `${flagged.length} copied entries require`} confirmation to run, as ${flagged.length === 1 ? 'its source does' : 'their sources do'}: ${named}.`;
}
