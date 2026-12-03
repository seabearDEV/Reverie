// The difference #305 F26 makes (owner decision 2026-12-02, in #333), against a build before it:
//   bun scripts/scope-differential/diff.mjs --against <main dist> --expect scripts/scope-differential/expect-305-f26.mjs
//
// The module rebuilds the record of the build before (`b`) into the record
// the change predicts, from the invocation alone; the difference is expected
// only when that is exactly the record of the build under test (`a`): the
// result, every file, both alias and flag lists, every audit and telemetry row.
//
//   F26   `reverie_import` with `merge: false` (a replace, not a preview)
//         writes the CLI's `pre-import` backup before it writes, as the CLI's
//         replace import (#74) and `reverie_reset` (L16) do. The build before
//         wrote none. So where the replace resolves to the project store (cwd
//         `proj`, scope omitted or "project"), `proj/.reverie.backups` is
//         there afterwards, whether the write then lands or is refused under
//         the lock (an alias collision: the world's imports of aliases are
//         built to collide), as the CLI's backup is. Nothing else changes: no
//         output, store file, alias, flag, audit or telemetry row.
//
// A replace with scope "global" backs up to `<dataDir>/.backups`, which the
// record does not hold; one that resolves no store (cwd `out`, unscoped) is
// refused before the backup, as before. Neither differs. The backup's
// contents, and a replace refused for its replies (no world has replies),
// are covered by src/__tests__/forum-export-import.test.ts.

const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const sortKeys = o => Object.fromEntries(Object.entries(o).sort(([x], [y]) => x.localeCompare(y)));
const clone = o => JSON.parse(JSON.stringify(o));
const BACKUPS = 'proj/.reverie.backups';

export default function expect305f26(inv, a, b) {
  if (inv.surface !== 'mcp' || inv.tool !== 'reverie_import') return null;
  if (inv.args.merge !== false || inv.args.preview === true) return null;
  if (inv.cwd !== 'proj') return null;
  const scope = inv.args.scope ?? 'auto';
  if (scope !== 'auto' && scope !== 'project') return null;
  if (b.files[BACKUPS] !== undefined) return null;   // the build before made none

  const pred = clone(b);
  pred.files[BACKUPS] = 'not a file';                // a directory, as cwdFiles records one
  if (!same(pred.result, a.result)) return null;
  if (!same(sortKeys(pred.files), sortKeys(a.files))) return null;
  if (!same(pred.sidecars, a.sidecars)) return null;
  if (!same(pred.audit, a.audit) || !same(pred.telemetry, a.telemetry)) return null;
  return 'F26';
}
