import { deepMerge } from './deepMerge';
import { expandFlatKeys, flattenObject } from './objectPath';
import { assertKeysWritable, keyTooLong } from './keyCollision';
import { aliasHiding, assertAliasNamesFree, assertNoAliasHides, entryKeysIn, type StoreAliases } from './aliasNames';
import { entryNamedBy } from './entryIdentity';
import { StoreUnreadableError, backupCopies, unreadableCollisionRefusal, type UnreadableFile } from './unreadable';
import type { CodexData } from '../types';

export interface ImportSections {
  entries?: CodexData;
  aliases?: Record<string, string>;
  confirm?: Record<string, true>;
  /** #267: the hidden entries a replace drops (see UnifiedData.removed). */
  removed?: string[];
}

/**
 * Compute the final per-section payloads for an import — the single
 * cross-surface contract (#133). A section the import file OMITS is left
 * untouched, on both surfaces, for every type including 'all' with
 * merge:false. "Replace" replaces the sections present in the file, never
 * the ones absent from it: the preview only ever diffs present sections,
 * and deliberate wipes are reset's job.
 *
 * Current-state loaders are passed lazily so this stays pure (the alias
 * check aside, which asks the filesystem which file a name opens) and a
 * surface never pays a load for a section its file doesn't carry. CLI and
 * MCP import must both build their payload here, inside updateAll, from the
 * state it hands them under the store lock (#254) — do not reintroduce
 * surface-local section math, or a merge base loaded before the lock.
 */
export function computeImportSections(
  sections: {
    entries?: Record<string, unknown> | undefined;
    aliases?: Record<string, string> | undefined;
    confirm?: Record<string, true> | undefined;
  },
  merge: boolean,
  current: {
    entries: () => CodexData;
    aliases: () => Record<string, string>;
    confirm: () => Record<string, true>;
    /** #267: entries stored under another entry, which `entries()` cannot show. */
    hidden?: () => readonly string[];
    /** #279: the entry keys of the store the import does not write, read before the lock. */
    otherEntryKeys?: () => readonly string[];
    /** #305 F8: the store written, which the refusal names. */
    written?: 'project' | 'global';
    /** #305 F8: the alias map of the store the import does not write, read before the lock. */
    otherAliases?: () => StoreAliases | undefined;
  },
): ImportSections {
  const next: ImportSections = {};
  const incoming = sections.entries ? expandFlatKeys(sections.entries) : undefined;
  assertImportedAliasesFree(sections, merge, current);
  assertImportedEntriesUnhidden(sections, merge, current);
  if (sections.entries && incoming) {
    if (merge) {
      const existing = current.entries();
      // An empty group names no entry. Merged as-is it replaced a leaf at
      // that key with nothing; it is a no-op.
      const incomingEntries = pruneEmptyBranches(incoming);
      // #216 / #224: a merge adds and overwrites keys; it does not get to
      // remove the entries under a key it flattens, the leaf above a key it
      // nests, or a key that differs only by case. Checked against the store
      // as it stands, before anything is merged. `current` must be the one
      // store being written, never a view layered over another store.
      assertKeysWritable(existing, Object.keys(flattenObject(incomingEntries)));
      next.entries = deepMerge(existing, incomingEntries) as CodexData;
    } else {
      next.entries = incoming as CodexData;
      // #267: a replace replaces every entry, the ones stored under another
      // entry (`ns.k.sub` beside `ns.k`) too. The tree cannot show them, so
      // the store keeps them unless the write names them: a replace that
      // kept `ns.k` kept a hidden `ns.k.sub` — and dropped its flag when the
      // file replaced the confirmation list, so it ran unconfirmed.
      const kept = flattenObject(incoming);
      const removed = (current.hidden?.() ?? []).filter(k => !Object.hasOwn(kept, k));
      if (removed.length > 0) next.removed = removed;
    }
  }
  if (sections.aliases) {
    next.aliases = merge ? { ...current.aliases(), ...sections.aliases } : sections.aliases;
  }
  if (sections.confirm) {
    next.confirm = merge ? { ...current.confirm(), ...sections.confirm } : sections.confirm;
  }
  return next;
}

/**
 * #279: an imported alias must not be named after an entry. An alias stands
 * in for the entry of its name wherever the name is used, and a merge import
 * could put one over a confirm-gated entry. Refused, merge or replace: a name
 * that is the key of an entry the store will hold after the import (its
 * entries now, or the file's in place of them for a replace that brings
 * entries), of one this file brings, or of one in the other store — under
 * that spelling, another case, or a spelling the filesystem opens its file
 * under. An alias the store already has, with the same target, adds nothing
 * and passes (a file imported back into the store it came from). Throws the
 * refusal (KeyCollisionError, INVALID_INPUT).
 *
 * computeImportSections runs it under the store lock; a preview runs it on
 * the store as it stands, so a preview does not show an import that the
 * apply then refuses.
 */
export function assertImportedAliasesFree(
  sections: { entries?: Record<string, unknown> | undefined; aliases?: Record<string, unknown> | undefined },
  merge: boolean,
  current: {
    entries: () => CodexData;
    aliases: () => Record<string, string>;
    hidden?: () => readonly string[];
    otherEntryKeys?: () => readonly string[];
  },
): void {
  const aliases = sections.aliases;
  if (!aliases) return;
  const have = current.aliases();
  const added = Object.keys(aliases).filter(name => !(Object.hasOwn(have, name) && have[name] === aliases[name]));
  if (added.length === 0) return;
  const incoming = sections.entries ? Object.keys(flattenObject(expandFlatKeys(sections.entries))) : [];
  const kept = merge || !sections.entries ? entryKeysIn({ entries: current.entries(), hidden: current.hidden?.() }) : [];
  const other = current.otherEntryKeys?.() ?? [];
  // #305 L45 (#291 item 3): a file that brings both halves of a pair — an
  // alias and the entry it is named after — into a store that does not
  // hold that entry restores what a store held (1.3.0 allowed the pair; a
  // merge can make one, #300): an export, reset and import of that store
  // was refused. The pair goes back as it was, and the import says so. An
  // alias in front of an entry the store already holds is still refused —
  // the file bringing the same key again (a merge) is no restore — and so
  // is one in front of an entry of the other store.
  const brought = new Set(incoming);
  const restored = added.filter(name => entryNamedBy(name, brought) !== undefined);
  const rest = added.filter(name => !restored.includes(name));
  assertAliasNamesFree(rest, [...kept, ...incoming, ...other]);
  assertAliasNamesFree(restored, [...kept, ...other]);
}

/**
 * #305 F8: L43 for import — an imported entry must not be stored under an
 * alias's name, in either store: the alias is looked up first, so the
 * entry could not be reached by its name, and a `run` of that name runs
 * the alias's target. Refused (KeyCollisionError, INVALID_INPUT), merge or
 * replace. Only the entries the import adds are asked about: a key the
 * store already holds is a write to that entry (assertNoAliasHidesNow's
 * rule for `set`). The written store's aliases are the ones it keeps
 * after the import; an alias this file brings is exempt, so a file that
 * brings both halves of a pair restores it (L45, assertImportedAliasesFree).
 * The store's entries are read only when an alias names an incoming key.
 *
 * computeImportSections runs it under the store lock; a preview runs it on
 * the store as it stands.
 */
export function assertImportedEntriesUnhidden(
  sections: { entries?: Record<string, unknown> | undefined; aliases?: Record<string, unknown> | undefined },
  merge: boolean,
  current: {
    entries: () => CodexData;
    aliases: () => Record<string, string>;
    hidden?: () => readonly string[];
    written?: 'project' | 'global';
    otherAliases?: () => StoreAliases | undefined;
  },
): void {
  if (!sections.entries) return;
  const incoming = Object.keys(flattenObject(expandFlatKeys(sections.entries)));
  if (incoming.length === 0) return;
  const brought = sections.aliases;
  const kept = brought && !merge ? {} : current.aliases();
  const own: StoreAliases = {
    store: current.written ?? 'project',
    aliases: Object.fromEntries(Object.entries(kept).filter(([name]) => !(brought && Object.hasOwn(brought, name)))),
  };
  const other = current.otherAliases?.();
  // Lookup order: the project's aliases, then the global store's.
  const maps = !other ? [own] : own.store === 'project' ? [own, other] : [other, own];
  const named = incoming.filter(k => aliasHiding(k, maps) !== undefined);
  if (named.length === 0) return;
  const stored = new Set(entryKeysIn({ entries: current.entries(), hidden: current.hidden?.() }));
  assertNoAliasHides(named.filter(k => !stored.has(k)), maps);
}

/**
 * #305 S1: what the apply refuses of a replace's entries and aliases,
 * asked of the written store as it stands, before the replace's backup: a
 * refused file leaves no backup behind and rotates none out. In the
 * apply's order: an imported alias named after an entry (#279, F105), an
 * entry under an alias's name (F8), a key whose file name would not fit
 * (F12), then a store file the write would replace that does not parse
 * (#215, F113): an entry file at a key it writes, the alias map or the
 * confirmation list it rewrites. The write refuses a key only when it
 * writes it, so a key the store holds at the same value, with its
 * timestamp, is not asked about (stampImportMeta keeps the timestamp, and
 * the write skips the file). `stored`: every key the store holds, the
 * hidden ones too. A file the backup cannot read at all fails the backup
 * first, as before. The apply decides again under the lock.
 */
export function assertReplaceStorable(
  sections: {
    entries?: Record<string, unknown> | undefined;
    aliases?: Record<string, unknown> | undefined;
    confirm?: Record<string, unknown> | undefined;
  },
  current: {
    entries: () => CodexData;
    meta: () => Record<string, number>;
    aliases: () => Record<string, string>;
    stored: () => readonly string[];
    written: 'project' | 'global';
    otherAliases: () => StoreAliases | undefined;
    otherEntryKeys: () => readonly string[];
    /** unreadableWriteTargets on the written store's directory. */
    unreadable: (keys: readonly string[], sidecars: { aliases: boolean; confirm: boolean }) => UnreadableFile[];
  },
): void {
  if (sections.aliases) {
    assertImportedAliasesFree(sections, false, {
      entries: current.entries,
      aliases: current.aliases,
      hidden: current.stored,
      otherEntryKeys: current.otherEntryKeys,
    });
  }
  const written: string[] = [];
  if (sections.entries) {
    assertImportedEntriesUnhidden(sections, false, {
      entries: current.entries,
      aliases: current.aliases,
      hidden: current.stored,
      written: current.written,
      otherAliases: current.otherAliases,
    });
    const held = flattenObject(current.entries());
    const meta = current.meta();
    for (const [key, value] of Object.entries(flattenObject(expandFlatKeys(sections.entries)))) {
      if (held[key] === value && meta[key] !== undefined) continue;
      const tooLong = keyTooLong(key);
      if (tooLong) throw tooLong;
      written.push(key);
    }
  }
  // The store reads such a sidecar as empty, so a section with anything in it rewrites it.
  const refused = current.unreadable(written, {
    aliases: sections.aliases !== undefined && Object.keys(sections.aliases).length > 0,
    confirm: sections.confirm !== undefined && Object.keys(sections.confirm).length > 0,
  });
  // #305 F113: unless the backup fails on one first (backupCopies), as before.
  if (refused.length > 0 && refused.every(backupCopies)) throw new StoreUnreadableError(refused, 'write');
  // Step 3c: nor a key under or over an entry the store cannot read.
  const collision = unreadableCollisionRefusal(current.written, written);
  if (collision) throw collision;
}

/**
 * A copy of `node` without groups that hold no entry at any depth. Exported
 * for the reply preview (replyData.ts), which must merge as this module does.
 */
export function pruneEmptyBranches(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const pruned = pruneEmptyBranches(value as Record<string, unknown>);
      if (Object.keys(pruned).length > 0) out[key] = pruned;
    } else {
      out[key] = value;
    }
  }
  return out;
}
