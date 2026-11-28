/**
 * `data reset` / `reverie_reset` of the store sections (#305 L16, owner
 * decisions 2026-11-28): one store write that empties each section it names,
 * files the store cannot read included — the caller's backup holds their
 * bytes. It left them: invalid and conflicted entry files stayed, and a broken
 * alias map or confirmation list was reported reset and kept as it was. A
 * symbolic link in an entry's place goes (the link, never its target); a
 * directory stays, and its path is returned for the caller to name.
 */
import { updateAll, type Scope } from '../store';

export type ResetSection = 'entries' | 'aliases' | 'confirm' | 'all';

export function resetSections(type: ResetSection, scope?: Scope): { kept: string[] } {
  const entries = type === 'entries' || type === 'all';
  const aliases = type === 'aliases' || type === 'all';
  const confirm = type === 'confirm' || type === 'all';
  const kept: string[] = [];
  updateAll(current => {
    kept.length = 0;
    // A store mocked in a test may not report these.
    const stray = current.stray ?? [];
    kept.push(...stray.filter(s => s.directory).map(s => s.path));
    const unreadable = [
      ...(current.unreadable ?? []).flatMap(f => (f.kind === 'entry' && f.key !== undefined ? [f.key] : [])),
      ...stray.filter(s => !s.directory).map(s => s.key),
    ];
    return {
      ...(entries && { entries: {}, removeUnreadable: unreadable }),
      ...(aliases && { aliases: {} }),
      ...(confirm && { confirm: {} }),
      replaceUnreadable: [...(aliases ? ['aliases' as const] : []), ...(confirm ? ['confirm' as const] : [])],
    };
  }, scope);
  return { kept: entries ? kept : [] };
}
