// The difference #215 step 3 (forum slice 7, `rvr resolve`) makes, against a build before it:
//   bun scripts/scope-differential/diff.mjs --against <main dist> --expect scripts/scope-differential/expect-215.mjs
//
//   README  The store's `_README.md` template tells the reader to run `rvr
//           resolve` for a file git left with conflict markers, where it
//           named `git checkout --ours` / `--theirs`. A README the build
//           before seeded with the old text is seeded with the new text.
//
// That is the only rule. The result, both alias and flag lists, every other
// file and every audit and telemetry row must be the same. Nothing else here
// covers the slice: no world is a git work tree or holds a conflicted file,
// and no invocation runs `resolve` or `lint`. Its tests are in
// src/__tests__/resolve-store.test.ts and resolve-cli.test.ts.

const STORES = ['proj/.reverie', 'data/store'];
/** The seeded README, as lib/exec.mjs records it: hashed from each build's seed. */
const README_BEFORE = 'F 25a864f9dbaffcff';
const README_AFTER = 'F ea08664cef1cec23';

const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const sortKeys = o => Object.fromEntries(Object.entries(o).sort(([x], [y]) => x.localeCompare(y)));

export default function expect215(inv, a, b) {
  const files = { ...b.files };
  let used = false;
  for (const dir of STORES) {
    const readme = `${dir}/_README.md`;
    if (files[readme] === README_BEFORE && a.files[readme] === README_AFTER) {
      files[readme] = README_AFTER;
      used = true;
    }
  }
  if (!used) return null;
  if (!same(sortKeys(files), sortKeys(a.files))) return null;
  if (!same(a.result, b.result) || !same(a.sidecars, b.sidecars)) return null;
  if (!same(a.audit, b.audit) || !same(a.telemetry, b.telemetry)) return null;
  return 'README';
}
